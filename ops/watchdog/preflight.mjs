// 此文件仅在 Actions 或本地 Node 下运行。线上调用前已有 workflow 级 concurrency 锁。
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { inspect, slotFor, coveredByWatchdog, repo } from "./policy.mjs";

export async function check(env, now = Date.now(), request = fetch) {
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
  if (kind && env.GITHUB_EVENT_NAME === "schedule" && env.GITHUB_REPOSITORY === repo && env.ENABLED === "true") {
    try {
      if (await coveredByWatchdog(slotFor(now, kind), now, env.GH_TOKEN, request)) {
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
  if (slot.key !== env.WATCHDOG_SLOT || now > slot.start + 90 * 60000 || now < slot.start + 30 * 60000 ||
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "cache") checkCache(process.env);
  else {
    const result = await check(process.env);
    console.log("schedule:", result.reason);
    for (const [key, value] of Object.entries(result)) fs.appendFileSync(process.env.GITHUB_OUTPUT, key + "=" + value + "\n");
  }
}
