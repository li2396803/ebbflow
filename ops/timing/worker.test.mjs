import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { plan, run, site } from "./worker.mjs";
import { verifyBook } from "./verify-book.mjs";

const time = s => Date.parse("2026-12-" + s.replace(" ", "T") + ":00+08:00");
const sample = time("17 22:00");
const target = "2026-12-17";
const fixture = name => readFileSync(new URL("../../tests/fixtures/" + name, import.meta.url));
const manifest = { initialized: true, repo: "https://github.com/li2396803/ebbflow", lastTradeDate: target,
  range: { to: target }, files: { "market.json": "f".repeat(64) }, updatedAt: new Date(sample).toISOString(),
  sourceCoverage: { date: target, shares: { sse: 945, szse: 0, ts: 780 } } };
function store() {
  const values = new Map();
  return {
    values, get: async k => values.get(k),
    async put(k, v, opts) { assert.equal(opts.expirationTtl, 30 * 86400); values.set(k, JSON.parse(v)); },
  };
}
function upstream(url, init) {
  assert.equal(init.redirect, "manual");
  assert.equal(init.headers.Authorization, undefined);
  if (url.includes("sse.com.cn")) return Response.json({
    pageHelp: { total: 0, pageSize: 5, pageNo: 1, pageCount: 0 }, result: [],
  });
  if (url.includes("SHOWTYPE=xlsx")) return new Response(fixture("szse-history-2026-12-17.xlsx"), {
    headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } });
  if (url.includes("scsj_fund_jjgm")) return new Response(fixture("szse-history-2026-12-17.metadata.json"));
  if (url.includes("1105")) return new Response("upstream failure", { status: 502 });
  return Response.json(manifest);
}

test("follow Friday into weekend and next session, never query Sunday or holidays", () => {
  for (const v of ["18 15:00","18 20:05","18 23:55","19 00:05","19 04:15","19 09:05",
    "19 20:00","20 07:00","20 18:00","21 06:05","21 10:05","21 14:00"]) {
    assert.equal(plan(time(v)).target, "2026-12-18", v);
  }
  assert.equal(plan(time("21 15:00")).target, "2026-12-21");
  assert.equal(plan(time("22 22:05")).target, "2026-12-22");
  for (const v of ["19 04:05","20 22:05","21 13:30","21 15:05"]) assert.equal(plan(time(v)), null);
  assert.equal(plan(Date.parse("2026-10-06T19:00+08:00")).target, "2026-09-30");
  assert.throws(() => plan(Date.parse("2100-01-01T08:00+08:00")), /calendar-unknown/);
});

test("KV retains a validated headline separately from the workbook, with idempotent slots", async () => {
  const kv = store();
  const row = await run(sample, kv, upstream, () => sample + 300);
  assert.equal(row.ssePage.state, "absent");
  assert.equal(row.szse.count, 784);
  assert.equal(row.szse.checked, 20);
  assert.equal(row.list.code, "http");
  assert.equal(row.attachment.state, "captured");
  assert.ok(!row.book && !row.szse.pairs && !row.attachment.base64);
  assert.equal((await verifyBook(kv.values.get(row.attachment.key))).book.checked, 784);
  for (const site of [row.gh, row.cf]) {
    assert.equal(site.state, "seen");
    assert.equal(site.szse, 0);
    assert.equal(site.ts, 780);
  }
  assert.equal(kv.values.size, 3);
  assert.equal(await run(sample, kv, upstream, () => sample + 5000), undefined);
  assert.equal(await run(sample + 300000, kv, upstream, () => sample + 500000), undefined);
  assert.equal((await run(sample + 300000, kv, upstream, () => sample + 301000)).szse, undefined);
  assert.equal((await worker.fetch()).status, 404);
});

test("refusal blocks both Shenzhen endpoints, not Shanghai or publication checks", async () => {
  const kv = store();
  let calls = 0;
  const denied = (url, options) => {
    if (!url.includes("szse.cn")) return upstream(url, options);
    calls++;
    return new Response(null, { status: 429, headers: { "Retry-After": "7200" } });
  };
  for (const delta of [0,5,60,90]) {
    const t = sample + delta * 60000;
    const r = await run(t, kv, denied, () => t);
    assert.equal(r.szse.state, delta ? "cooldown" : "error");
    assert.ok(!r.attachment);
    assert.equal(r.ssePage.state, "absent");
    assert.equal(r.gh.state, "seen");
  }
  assert.equal(calls, 1);
});

test("bad responses never imply absence or a site's official coverage", async () => {
  const row = await run(sample, store(), () => new Response("<html>blocked"), () => sample);
  for (const k of ["ssePage","szse","list","cf","gh"]) assert.equal(row[k].state, "error");
  assert.throws(() => site({ ...manifest, lastTradeDate: "2026-12-18" }, target, sample));
  const stale = { ...manifest, sourceCoverage: { ...manifest.sourceCoverage, date: "2026-12-16" } };
  assert.equal(site(stale, target, sample).sse, undefined);
});

test("Cloudflare times the Shanghai first page and never downloads the full report", async () => {
  const kv = store();
  let full = 0;
  const page = (url, options) => {
    if (url.includes("pageSize=2000")) full++;
    if (url.includes("pageSize=5")) return Response.json({
      result: Array.from({ length: 5 }, (_, i) => ({ SEC_CODE: 510001 + i,
        STAT_DATE: target, TOT_VOL: "123.45" })),
      pageHelp: { total: 946, pageSize: 5, pageNo: 1, pageCount: 190 },
    });
    return upstream(url,options);
  };
  const first = await run(sample, kv, page, () => sample);
  assert.equal(first.ssePage.checked, 5);
  assert.equal(first.ssePage.count, 946);
  assert.equal(first.sse, undefined);
  assert.equal(full, 0);
});

test("cap exchange requests, preserve site samples, and shorten the interval after a tiny ZIP", async () => {
  const kv = store();
  const tiny = (url, options) => {
    if (url.includes("SHOWTYPE=xlsx")) return new Response(fixture("szse-report-shares.xlsx"), {
      headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } });
    return upstream(url,options);
  };
  const first = await run(sample, kv, tiny, () => sample);
  assert.equal(first.attachment.state, "captured");
  const next = await run(sample + 600000, kv, tiny, () => sample + 600000);
  assert.equal(next.attachment.state, "captured");
  const control = kv.values.get("control");
  control.recent = Array(30).fill(sample);
  const last = await run(sample + 900000, kv, tiny, () => sample + 900000);
  assert.equal(last.ssePage.code, "budget");
  assert.equal(last.cf.state, "seen");
});

test("complete Shenzhen workbooks are retained once plus three morning checkpoints", async () => {
  const kv = store();
  const first = await run(sample, kv, upstream, () => sample);
  assert.equal(first.attachment.state, "captured");
  const ordinary = await run(sample + 30 * 60000, kv, upstream, () => sample + 30 * 60000);
  assert.equal(ordinary.attachment, undefined);
  const six = time("18 06:00");
  const morning = await run(six, kv, upstream, () => six);
  assert.equal(morning.attachment.state, "captured");
});
