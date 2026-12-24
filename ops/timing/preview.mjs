// Private service binding. The timer handles origin policy and cooldowns. Parsing
// the two full reports in independent requests keeps them off the sampler's CPU budget.
import { validate } from "./validate.mjs";
import { trading } from "../watchdog/calendar.mjs";
import { previewBook } from "./preview-book.mjs";

export async function publishPreview(env, source, bytes, header, now = Date.now()) {
  const { target, at, count, pairs } = header;
  const sh = source === "sse";
  const time = Date.parse(at);
  if ((!sh && source !== "szse") || !trading(target) || !Number.isFinite(time) ||
      time < Date.parse(target + "T15:00:00+08:00") || time > now || now - time > 120000 ||
      !Number.isInteger(count) || count < 100 || count > 2000 ||
      !Array.isArray(pairs) || !pairs.length || pairs.length > count ||
      !bytes.length || bytes.length > (sh ? 4194304 : 524288)) throw Error("invalid-capture");
  let rows;
  if (sh) {
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    rows = validate("sse", data, target).pairs;
    const full = new Map(rows);
    if (pairs.length !== 5 || pairs.some(([code, value]) => full.get(code) !== value))
      throw Error("page-mismatch");
  } else {
    rows = await previewBook(bytes, {target, count, pairs});
  }
  if (rows.length !== count || !rows.some(([, amount]) => amount > 0)) throw Error("incomplete");
  const value = { target, at, source, count, unit: "万份", rows };
  const key = "latest/" + source;
  const old = await env.PREVIEW.get(key, "json");
  if (old && (target < old.target || time <= Date.parse(old.at))) return false;
  await env.PREVIEW.put(key, JSON.stringify(value), { expirationTtl: 7 * 86400 });
  return true;
}

export default {
  async fetch(req, env) {
    const match = /^https:\/\/preview\.internal\/(sse|szse)$/.exec(req.url);
    if (!match || req.method !== "POST") return new Response(null, {status:404});
    try {
      const header = JSON.parse(req.headers.get("X-Capture"));
      const bytes = new Uint8Array(await req.arrayBuffer());
      await publishPreview(env, match[1], bytes, header);
      return new Response(null, {status:204});
    } catch {
      return new Response(null, {status:422});
    }
  },
};
