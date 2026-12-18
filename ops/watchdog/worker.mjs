import { inspect, dispatch, slotFor } from "./policy.mjs";

// 每个部署只用一个 SQLite Durable Object。唯一键在发送请求前写入，
// 即使 POST 超时、进程重启或触发器同时送达，也不自动重发。
export class Slots {
  constructor(ctx) {
    this.storage = ctx.storage;
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS sent (slot TEXT PRIMARY KEY)");
  }

  async fetch(req) {
    const key = new URL(req.url).pathname.slice(1);
    if (req.method !== "POST" || !/^\d{4}-\d\d-\d\d:(am|pm)$/.test(key)) return new Response(null, { status: 400 });
    const row = this.storage.sql.exec("INSERT OR IGNORE INTO sent VALUES (?) RETURNING slot", key).toArray();
    await this.storage.sync();
    return new Response(null, { status: row.length ? 201 : 409 });
  }
}

export async function tick(scheduledTime, env, now = Date.now(), request = fetch) {
  // 仅接受指定的 02:47 / 15:47 UTC 事件；错过 15 分钟的外部检查不做追赶。
  const time = new Date(scheduledTime).toISOString().slice(11, 16);
  if (!["02:47", "15:47"].includes(time) || now < scheduledTime || now - scheduledTime > 900000) {
    return "outside-check";
  }
  const slot = slotFor(scheduledTime, time === "02:47" ? "am" : "pm");
  const { reason } = await inspect(slot, now, env.GITHUB_TOKEN, request);
  if (reason !== "eligible") return reason;
  if (env.DISPATCH_ENABLED !== "true") return "would-dispatch";
  if (!env.GITHUB_TOKEN?.trim() || !env.SLOTS) throw Error("missing-binding");
  const stub = env.SLOTS.get(env.SLOTS.idFromName("ebbflow"));
  const lock = await stub.fetch("https://slots.internal/" + slot.key, { method: "POST" });
  if (lock.status === 409) return "already-reserved";
  if (lock.status !== 201) throw Error("reservation-failed");
  await dispatch(slot, env.GITHUB_TOKEN, request);
  return "dispatched";
}

export default {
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
