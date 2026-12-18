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
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET") return exchange(this.storage, url.pathname);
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
  const slot = slotFor(scheduledTime, early ? "early" : time === "02:47" ? "am" : "pm");
  if (env.MONITOR_ENABLED === "true" && env.DISPATCH_ENABLED !== "true") {
    const health = await monitor(slot, env, now, request);
    if (health.site !== "in-sync" || (!early && slot.am && health.origin < slot.target)) {
      console.warn("publication-check", JSON.stringify(health));
    }
    return JSON.stringify(health);
  }
  const { reason, runsToday } = await inspect(slot, now, env.GITHUB_TOKEN, request);
  if (reason !== "eligible") return reason;
  if (runsToday >= 2) return "insufficient-budget";
  if (early) {
    if (!env.SLOTS) throw Error("missing-binding");
    const probe = env.SLOTS.get(env.SLOTS.idFromName("ebbflow"));
    for (const path of ["/sse/" + slot.target, "/v1/szse/" + slot.target + "/metadata.json",
      "/v1/szse/" + slot.target + "/report.xlsx"]) {
      const response = await probe.fetch("https://slots.internal" + path);
      await response.body?.cancel();
      if (response.status !== 200) return "exchange-pending";
    }
  }
  if (env.DISPATCH_ENABLED !== "true") return "would-dispatch";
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
