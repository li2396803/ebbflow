import { monitor } from './monitor.mjs';
import { inspect, dispatch, slotFor } from "./policy.mjs";
import { exchange, serve, setup } from "./exchange.mjs";

// 每个部署只用一个 SQLite Durable Object。唯一键在发送请求前写入，
// 即使 POST 超时、进程重启或触发器同时送达，也不自动重发。
export class Slots {
  constructor(ctx) {
    this.storage = ctx.storage;
    setup(ctx.storage.sql);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS sent (slot TEXT PRIMARY KEY)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS publication_checks (minute INTEGER PRIMARY KEY, summary TEXT NOT NULL)");
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET") return exchange(this.storage, url.pathname);
    // Internal binding only. Public fetch() only serves fixed authenticated GET paths.
    if (req.method === "POST" && req.url === "https://slots.internal/check") {
      const {scheduledTime, health} = await req.json();
      const minute = Math.floor(scheduledTime / 60000);
      const summary = JSON.stringify(health);
      if (!Number.isSafeInteger(scheduledTime) || ![67,87,107,167,947].includes(minute % 1440) ||
          !summary || summary.length > 1024) return new Response(null, {status:400});
      const sql = this.storage.sql;
      sql.exec("INSERT OR IGNORE INTO publication_checks VALUES (?,?)", minute, summary);
      // All five UTC triggers are on the same calendar day in Shanghai. Keep 30 days including today.
      sql.exec("DELETE FROM publication_checks WHERE minute < (SELECT (MAX(minute)/1440-29)*1440 FROM publication_checks)");
      const [counts] = sql.exec(`SELECT COUNT(*) AS checks,
        COUNT(*) FILTER (WHERE json_extract(summary, '$.problem')=1) AS problems
        FROM publication_checks`).toArray();
      await this.storage.sync();
      return Response.json(counts);
    }
    const key = url.pathname.slice(1);
    if (req.method !== "POST" || !/^\d{4}-\d\d-\d\d:(am|pm)$/.test(key)) return new Response(null, { status: 400 });
    const row = this.storage.sql.exec("INSERT OR IGNORE INTO sent VALUES (?) RETURNING slot", key).toArray();
    await this.storage.sync();
    return new Response(null, { status: row.length ? 201 : 409 });
  }
}

export async function tick(scheduledTime, env, now = Date.now(), request = fetch) {
  // 提前检查每 20 分钟一次，迟到超过 15 分钟不追赶。
  const time = new Date(scheduledTime).toISOString().slice(11, 16);
  const early = ["01:07", "01:27", "01:47"].includes(time) && env.EARLY_ENABLED === "true";
  if ((!early && !["02:47", "15:47"].includes(time)) || now < scheduledTime || now - scheduledTime > 900000) {
    return "outside-check";
  }
  const readOnly = env.MONITOR_ENABLED === "true" && env.DISPATCH_ENABLED !== "true";
  let slot;
  try {
    slot = slotFor(scheduledTime, early ? "early" : time === "02:47" ? "am" : "pm");
  } catch (error) {
    // A missing trading calendar disables dispatch and exchange probes, never public integrity checks.
    if (!readOnly || !["calendar-unknown", "calendar-gap", "outside-slot"].includes(error.message)) throw error;
    slot = {target:null, am:false, early, calendar:error.message};
  }
  if (readOnly) {
    const health = await monitor(slot, env, now, request);
    if (slot.calendar) health.calendar = slot.calendar;
    health.problem = health.site !== "in-sync" ||
      Boolean(health.audit && health.audit !== "verified") ||
      (!early && slot.am && health.origin < slot.target);
    try {
      const stub = env.SLOTS.get(env.SLOTS.idFromName("ebbflow"));
      const reply = await stub.fetch("https://slots.internal/check", {
        method:"POST", body:JSON.stringify({scheduledTime, health})
      });
      if (!reply.ok) throw Error("history-failed");
      const count = await reply.json();
      health.checks30d = count.checks;
      health.problems30d = count.problems;
    } catch { health.history = "unavailable"; }
    if (health.problem || health.history) {
      console.warn("publication-check", JSON.stringify(health));
    }
    return JSON.stringify(health);
  }
  const { reason, runsToday } = await inspect(slot, now, env.GITHUB_TOKEN, request);
  if (reason !== "eligible") return reason;
  if (runsToday >= 2) return "insufficient-budget";
  if (env.DISPATCH_ENABLED !== "true") return "would-dispatch";
  // 09:07 提前补齐与 23:47 当日晚间快更都必须先看到两市官方来源。
  // 10:47 仍是既有补偿路径，不把一次探针不可达升级为阻断。
  if (early || !slot.am) {
    if (!env.SLOTS) throw Error("missing-binding");
    const probe = env.SLOTS.get(env.SLOTS.idFromName("ebbflow"));
    for (const path of ["/sse/" + slot.target, "/v1/szse/" + slot.target + "/metadata.json",
      "/v1/szse/" + slot.target + "/report.xlsx"]) {
      const response = await probe.fetch("https://slots.internal" + path);
      await response.body?.cancel();
      if (response.status !== 200) return "exchange-pending";
    }
  }
  if (!env.GITHUB_TOKEN?.trim() || !env.SLOTS) throw Error("missing-binding");
  const stub = env.SLOTS.get(env.SLOTS.idFromName("ebbflow"));
  const lock = await stub.fetch("https://slots.internal/" + slot.key.replace(/:early$/, ":am"), { method: "POST" });
  if (lock.status === 409) return "already-reserved";
  if (lock.status !== 201) throw Error("reservation-failed");
  await dispatch(slot, env.GITHUB_TOKEN, request);
  return "dispatched";
}

export default {
  async fetch(request, env) { return serve(request, env); },
  async scheduled(controller, env) {
    controller.noRetry();
    try {
      console.log(new Date(controller.scheduledTime).toISOString(), await tick(controller.scheduledTime, env));
    } catch (error) {
      // 网络异常可能带有请求上下文，不记录原始响应、URL、头或凭据。
      const code = /^[a-z]+(-[a-z0-9]+)+$/.test(error.message) ? error.message : "network-or-input-error";
      throw new Error("watchdog: " + code);
    }
  },
};
