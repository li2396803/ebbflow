// 此文件仅在 Actions 或本地 Node 下运行。线上调用前已有 workflow 级 concurrency 锁。
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { inspect, slotFor, coveredByWatchdog, inWindow, repo, nativeEarly, nativeReady } from "./policy.mjs";
import { exchangesReady } from "./exchange.mjs";

const skip = reason => ({ run: false, reason });
const validEarly = env => env.ENABLED !== "true" && env.GITHUB_REPOSITORY === repo &&
  env.GITHUB_REF === "refs/heads/master" && env.GITHUB_EVENT_NAME === "schedule" &&
  env.SCHEDULE === nativeEarly && env.GITHUB_RUN_ATTEMPT === "1" && /^\d+$/.test(env.GITHUB_RUN_ID);
const validReady = env => env.GITHUB_REPOSITORY === repo && env.GITHUB_REF === "refs/heads/master" &&
  env.GITHUB_EVENT_NAME === "schedule" && env.SCHEDULE === nativeReady &&
  env.GITHUB_RUN_ATTEMPT === "1" && /^\d+$/.test(env.GITHUB_RUN_ID);

export async function check(env, now = Date.now(), request = fetch) {
  if (env.SCHEDULE === nativeEarly || env.SCHEDULE === nativeReady) {
    const early = env.SCHEDULE === nativeEarly;
    if (!(early ? validEarly(env) : validReady(env)) || env.WATCHDOG_SLOT || !env.GH_TOKEN) {
      return skip(early ? "native-early-disabled" : "native-ready-disabled");
    }
    try {
      const slot = slotFor(now, early ? "early" : "pm");
      if (!inWindow(slot, now)) return skip("expired-slot");
      const state = await inspect(slot, now, env.GH_TOKEN, request, env.GITHUB_RUN_ID, early ? "early" : "ready");
      if (state.reason !== "eligible") return skip(state.reason);
      if (state.runsToday >= 2) return skip("insufficient-budget");
      // 仅发出精确缓存键。第二步核对本地数据库与两市官方来源之后才能置 run=true。
      return { ...state, run: false, early_slot: slot.key, reason: "verify-early-cache" };
    } catch {
      return skip("native-early-unconfirmed");
    }
  }
  if (env.WATCHDOG_SLOT) {
    if (env.ENABLED !== "true" || env.GITHUB_REPOSITORY !== repo || env.GITHUB_REF !== "refs/heads/master" ||
        env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_RUN_ATTEMPT !== "1" ||
        !/^\d+$/.test(env.GITHUB_RUN_ID) || env.LOOKBACK !== "15") throw Error("unauthorized-slot");
    const slot = slotFor(now, env.WATCHDOG_SLOT.split(":")[1]);
    if (slot.key !== env.WATCHDOG_SLOT) throw Error("invalid-slot");
    const state = await inspect(slot, now, env.GH_TOKEN, request, env.GITHUB_RUN_ID);
    return { ...state, run: state.reason === "eligible" };
  }
  const kind = { "17 2 * * 1-6": "am", "17 15 * * 1-5": "pm" }[env.SCHEDULE];
  if (kind && env.GITHUB_EVENT_NAME === "schedule" && env.GITHUB_REPOSITORY === repo &&
      (kind === "am" || env.ENABLED === "true")) {
    try {
      if (await coveredByWatchdog(slotFor(now, kind), now, env.GH_TOKEN, request, env.ENABLED === "true")) {
        return { run: false, reason: "covered-by-watchdog" };
      }
    } catch {
      // 原生定时必须保留，无法证明已被补偿时继续。
      return { run: true, reason: "native-fallback" };
    }
  }
  return { run: true, reason: "normal" };
}

export function checkCache(env, now = Date.now(), file = "data/etf.db") {
  const slot = slotFor(now, env.WATCHDOG_SLOT.split(":")[1]);
  if (slot.key !== env.WATCHDOG_SLOT || !inWindow(slot, now) ||
      !/^etf-db-v3-\d+$/.test(env.EXPECTED_CACHE) || env.MATCHED_CACHE !== env.EXPECTED_CACHE) {
    throw Error("expired-or-missing-cache");
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const meta = key => {
      const row = db.prepare("SELECT v FROM meta WHERE k=?").get(key);
      return row ? JSON.parse(row.v) : undefined;
    };
    const updated = meta("updatedAt");
    if (!meta("historyComplete") || !Number.isFinite(Date.parse(updated)) || updated !== env.EXPECTED_UPDATED) {
      throw Error("cold-or-inconsistent-cache");
    }
    const date = new Date(now).toISOString().slice(0, 10);
    const count = Number(env.RUNS_TODAY);
    // update 的 UTC 日计数已持久化。reconcile 独立运行且未绑定计数，逐次按上限预留。
    // 禁止补偿用种子或空库起跑；不调高任何既有预算。
    const used = meta("ts:calls:" + date) ?? (count === 0 && updated.slice(0, 10) < date ? 0 : NaN);
    if (!/^\d+$/.test(env.RUNS_TODAY) || !Number.isSafeInteger(used) || used < 0 ||
        used + 800 * (count + 1) + 4200 > 6000) throw Error("insufficient-or-unknown-budget");
  } finally {
    db.close();
  }
}

// 原生早班遇缓存缺失、时间不明、超预算、上游拒绝或接口异常都正常跳过。
export async function confirmEarly(env, clock = Date.now, request = fetch, file = "data/etf.db") {
  const early = env.SCHEDULE === nativeEarly;
  if (!(early ? validEarly(env) : validReady(env))) return skip(early ? "native-early-disabled" : "native-ready-disabled");
  try {
    const now = clock(), slot = slotFor(now, early ? "early" : "pm");
    if (slot.key !== env.WATCHDOG_SLOT) return skip("invalid-slot");
    checkCache(env, now, file);
    if (!await exchangesReady(slot.target, now, request)) return skip("exchange-pending");
    if (!inWindow(slot, clock())) return skip("expired-slot");
    return { run: true, reason: early ? "native-early-ready" : "native-evening-ready" };
  } catch {
    return skip("native-early-unconfirmed");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "cache") checkCache(process.env);
  else {
    const result = process.argv[2] === "early" ? await confirmEarly(process.env) : await check(process.env);
    console.log("schedule:", result.reason);
    for (const [key, value] of Object.entries(result)) fs.appendFileSync(process.env.GITHUB_OUTPUT, key + "=" + value + "\n");
  }
}
