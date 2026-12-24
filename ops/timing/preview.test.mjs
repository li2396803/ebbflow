import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import verifier, { publishPreview } from "./preview.mjs";
import { run } from "./worker.mjs";
import pages from "../pages/data.mjs";

const target = "2026-12-17";
const at = target + "T15:30:00.000Z";
const start = Date.parse(at);
const fixture = suffix => readFileSync(new URL("../../data/szse/raw/" + target + suffix, import.meta.url));
const szPage = fixture(".metadata.json"), szBook = fixture(".xlsx");
const rows = Array.from({ length: 948 }, (_, i) => ({
  SEC_CODE: String(510001 + i), STAT_DATE: target, TOT_VOL: String(i + 0.5),
}));
const shHeader = { target, at, count: rows.length, pairs: rows.slice(0, 5).map(r => [r.SEC_CODE, +r.TOT_VOL]) };
function shData(first, data = rows) {
  const pageSize = first ? 5 : 2000;
  return { result: data.slice(0, pageSize), pageHelp: {
    total: data.length, pageSize, pageNo: 1, pageCount: Math.ceil(data.length / pageSize),
  } };
}
const bytes = data => new TextEncoder().encode(JSON.stringify(data));

function kv() {
  const values = new Map();
  return {
    values,
    get: async key => structuredClone(values.get(key)),
    async put(key, value) { values.set(key, JSON.parse(value)); },
  };
}

function upstream(url) {
  if (url.includes("query.sse.com.cn")) return Response.json(shData(url.includes("pageSize=5")));
  if (url.includes("SHOWTYPE=xlsx")) return new Response(szBook, {
    headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  });
  if (url.includes("scsj_fund_jjgm")) return new Response(szPage);
  if (url.includes("1105")) return new Response(null, { status: 502 });
  return Response.json({ initialized: true, repo: "https://github.com/li2396803/ebbflow",
    lastTradeDate: "2026-12-16", range: { to: "2026-12-16" },
    files: { "market.json": "a".repeat(64) }, updatedAt: at });
}

test("定时器送达独立核验服务，原始附件只留在观测库，次晨重新采集", async t => {
  let now = start;
  t.mock.method(Date, "now", () => now);
  const observations = kv(), PREVIEW = kv();
  const calls = [];
  const service = { fetch(url, init) {
    calls.push(url);
    return verifier.fetch(new Request(url, init), { PREVIEW });
  } };
  const tick = () => run(now, observations, upstream, () => now, service);
  const row = await tick();
  assert.equal(row.shCapture.preview, "verified");
  assert.equal(row.attachment.preview, "verified");
  assert.equal(row.sse, undefined);
  assert.equal(row.gh.state, "absent");
  assert.equal(observations.values.get(row.attachment.key).base64, szBook.toString("base64"));
  assert.deepEqual([...PREVIEW.values.keys()].sort(), ["latest/sse", "latest/szse"]);
  for (const [source, count] of [["sse", 948], ["szse", 784]]) {
    const report = PREVIEW.values.get("latest/" + source);
    assert.equal(report.rows.length, count);
    assert.equal(report.count, count);
    assert.equal(report.target, target);
    assert.equal(report.unit, "万份");
    assert.equal(report.base64, undefined);
  }
  assert.equal(await tick(), undefined);
  now += 30 * 60000;
  await tick();
  assert.equal(calls.length, 2);
  now = Date.parse("2026-12-18T09:00:00+08:00");
  await tick();
  assert.equal(calls.length, 4);
  for (const report of PREVIEW.values.values()) assert.equal(Date.parse(report.at), now);
});

test("过期、未来、错日、计数不符和首页数值冲突均无法覆盖已核验快报", async () => {
  const env = { PREVIEW: kv() };
  const valid = bytes(shData(false));
  const publish = (data, header = shHeader, now = start) => publishPreview(env, "sse", data, header, now);
  assert.equal(await publish(valid), true);
  assert.equal(await publish(valid), false);
  await assert.rejects(publish(valid, shHeader, start + 120001));
  await assert.rejects(publish(valid, shHeader, start - 1));
  await assert.rejects(publish(valid, { ...shHeader, count: 949 }));
  await assert.rejects(publish(valid, { ...shHeader, target: "2026-12-16" }));
  const mismatch = structuredClone(shHeader);
  mismatch.pairs[0][1] += 1;
  await assert.rejects(publish(valid, mismatch));
  const bad = shData(false);
  bad.result[bad.result.length - 1] = bad.result[0];
  await assert.rejects(publish(bytes(bad)));
  assert.equal((await verifier.fetch(new Request("https://preview.internal/sse"), env)).status, 404);
  assert.equal((await verifier.fetch(new Request("https://preview.internal/szse", { method: "POST" }), env)).status, 422);
  assert.equal(env.PREVIEW.values.get("latest/sse").count, rows.length);
});

test("核验暂不可用或整表拒绝仍完成双站观测，遵守冷却和重试间隔", async () => {
  const observations = kv();
  let calls = 0;
  const request = url => {
    if (!url.includes("pageSize=2000")) return upstream(url);
    calls++;
    return new Response(null, { status: 429 });
  };
  const service = { async fetch() { throw Error("service unavailable"); } };
  const first = await run(start, observations, request, () => start, service);
  assert.equal(first.shCapture.status, 429);
  assert.equal(first.attachment.preview, "unavailable");
  assert.ok(observations.values.has(first.attachment.key));
  assert.equal(first.cf.state, "absent");
  const tick = minutes => {
    const now = start + minutes * 60000;
    return run(now, observations, request, () => now, { fetch: async () => new Response(null, {status:422}) });
  };
  assert.equal((await tick(5)).attachment, undefined);
  const retry = await tick(10);
  assert.equal(retry.attachment.preview, "rejected");
  assert.equal(retry.ssePage.state, "cooldown");
  assert.equal(calls, 1);
  assert.equal(observations.values.get("control").partial, true);
});

test("Pages 仅暴露规范行，跳过损坏的单市记录，隔离缓存与错误", async t => {
  t.mock.method(Date, "now", () => start);
  const env = { PREVIEW: kv() };
  await publishPreview(env, "sse", bytes(shData(false)), shHeader, start);
  const valid = env.PREVIEW.values.get("latest/sse");
  env.PREVIEW.values.set("latest/sse", { ...valid, base64: "private" });
  env.PREVIEW.values.set("latest/szse", { ...valid, source: "szse" });
  const before = globalThis.caches;
  t.after(() => { if (before) globalThis.caches = before; else delete globalThis.caches; });
  const cache = new Map();
  globalThis.caches = { default: {
    async match(key) { return cache.get(key)?.clone(); },
    async put(key, response) { cache.set(key, response); },
  } };
  const url = "https://ebbflow.pages.dev/data/preview.json";
  const get = async (method = "GET", query = "") => {
    const tasks = [];
    const response = await pages.fetch(new Request(url + query, {method}), env, {waitUntil: p => tasks.push(p)});
    await Promise.all(tasks);
    return response;
  };
  assert.equal((await get("GET", "?key=control")).status, 404);
  const response = await get();
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://li2396803.github.io");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.deepEqual(await response.json(), { reports: [valid] });
  assert.equal(cache.size, 1);
  env.PREVIEW.get = async () => { throw Error("KV unavailable"); };
  assert.equal((await get("HEAD")).body, null);
  assert.deepEqual(await (await get()).json(), { reports: [valid] });
  cache.clear();
  const unavailable = await get();
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("Cache-Control"), "no-store");
});
