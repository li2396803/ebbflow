import assert from "node:assert/strict";
import test from "node:test";
import { checkPublication } from "../scripts/check-publication.mjs";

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
