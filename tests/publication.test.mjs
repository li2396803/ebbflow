import assert from "node:assert/strict";
import test from "node:test";
import { checkPublication, checkEvening } from "../scripts/check-publication.mjs";

const day = "2026-12-17";
function fixture() {
  const data = { initialized: true, lastTradeDate: day, range: { days: 1231, to: day } };
  return {
    now: Date.parse("2026-12-17T16:01:00Z"), baseline: { dates: ["2026-12-16"] },
    series: { dates: ["2026-12-16", day] }, meta: { ...data, taxonomy: "v2" },
    legacy: { ...data, taxonomy: "legacy" }, build: { lastTradeDate: day },
  };
}
test("以提交中的数据为基准，允许同日重建和新交易日发布", () => {
  const f = fixture();
  assert.equal(checkPublication({ ...f, target: day }).last, day);
  assert.equal(checkPublication({ ...f, baseline: f.series }).last, day);
});
test("拒绝回退、未达到指定日期、未来日期与无效日期", () => {
  const f = fixture();
  for (const patch of [{ baseline: { dates: ["2026-12-18"] } }, { target: "2026-12-18" },
    { now: Date.parse("2026-12-16") }, { target: null }, { target: "2026-02-29" },
    { series: { dates: [day, day] } }, { series: { dates: ["2026-12-18", day] } }])
    assert.throws(() => checkPublication({ ...f, ...patch }));
});
test("新旧口径和构建时间轴必须同步，冷启动残缺站禁止发布", () => {
  const f = fixture();
  for (const patch of [{ meta: f.legacy }, { legacy: undefined }, { build: {} },
    { legacy: { ...f.legacy, lastTradeDate: "2026-12-16" } }, { meta: { ...f.meta, initialized: false } },
    { meta: { ...f.meta, range: { to: day, days: 990 } } }])
    assert.throws(() => checkPublication({ ...f, ...patch }));
});

test("站点必须逐文件匹配，旧缓存或错误响应不能通过验收", async () => {
  const { digest, verify } = await import("../scripts/verify-publication.mjs");
  const encoded = Buffer.from('{"lastTradeDate":"2026-12-17"}');
  const expected = digest(Array(7).fill(encoded));
  const request = (url, opts) => {
    assert.ok(url.startsWith("https://li2396803.github.io/ebbflow/"));
    assert.equal(opts.redirect, "error");
    assert.equal(opts.headers, undefined);
    return new Response(encoded);
  };
  await verify(expected, request);
  await assert.rejects(verify(expected, (url, opts) =>
    url.includes("legacy/") ? new Response("old") : request(url, opts)), /不一致/);
  await assert.rejects(verify(expected, () => new Response(null, { status: 503 })), /503/);
  await assert.rejects(verify("", request), /摘要/);
});

test("逐文件验收清单和交易日，旧分片、等长错位、缺图均拒绝，个别净值迟报可保留", async () => {
  const { createHash } = await import("node:crypto");
  const { verifySlices } = await import("../scripts/verify-publication.mjs");
  const dates = ["2026-12-16", day];
  const bodies = { "subs.json": { __dates: dates }, "market.json": { dates }, "tables.json": {},
    "index.json": {}, "quality.json": {}, "charts-1_行业.json": { dates, series: [{ scale: [1, null] }] } };
  const manifest = () => ({ categories: [{ key: "1_行业" }], taxonomy: "legacy", range: { days: 2 }, lastTradeDate: day,
    files: Object.fromEntries(Object.entries(bodies).map(([k,v]) => [k, createHash("sha256").update(JSON.stringify(v)).digest("hex")])) });
  const request = async url => {
    const u = new URL(url);
    assert.match(u.search, /^\?v=[a-f0-9]{64}$/);
    return Response.json(bodies[decodeURIComponent(u.pathname.slice(1))]);
  };
  const check = m => verifySlices("https://example.org/", m, request);
  const old = manifest();
  assert.equal((await check(old)).valid, 0);
  bodies["charts-1_行业.json"].dates = ["2026-12-04", day];
  await assert.rejects(check(old), /与清单不符/);
  await assert.rejects(check(manifest()), /交易日期不一致/);
  delete old.files["charts-1_行业.json"];
  await assert.rejects(check(old), /缺失图表/);
});

test("晚间提前更新先验证两市规模、净值覆盖与沪市官方份额", () => {
  const meta = { lastTradeDate: day, sourceCoverage: { date: day, shares: { sse: 945, szse: 0, ts: 784 } } };
  const part = etfs => ({ etfs, scale: [1], shares: [1] });
  const nav = total => ({ total, hit: total - 1, weighted: 0.9999 });
  const market = { asOf: day, scaleAsOf: day, dates: [day], sh: part(945), sz: part(784), total: part(1729),
    navCoverage: { date: day, sh: nav(945), sz: nav(784), total: nav(1729) } };
  checkEvening(meta, market, day);
  assert.throws(() => checkEvening({ ...meta, sourceCoverage: null }, market, day));
  assert.throws(() => checkEvening(meta, market, "2026-12-18"));
  for (const patch of [m => m.scaleAsOf = "2026-12-16", m => m.sh.shares = [], m => m.sz.scale[0] = null,
    m => m.navCoverage.sh.hit = 930, m => m.navCoverage.sz.weighted = 0.98, m => m.total.etfs++,
    m => m.navCoverage.total = null, m => m.dates = []]) {
    const bad = structuredClone(market);
    patch(bad);
    assert.throws(() => checkEvening(meta, bad, day));
  }
});
