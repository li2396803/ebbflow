import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { formatReport, summarize } from "./report.mjs";

const target = "2026-12-18"; // 周五
const sample = (time, state, props = {}) => {
  const at = "2026-" + time + "+08:00";
  return { at, state, start: new Date(Date.parse(at) - 350).toISOString(), ...props };
};
const miss = sample("12-18T22:00:00", "absent", { age: null });
const hit = sample("12-18T22:03:00", "seen", { count: 946, checked: 946, digest: "A" });

test("按真实响应排时，忽略缓存负样本、失败、冷却、首见后的未见和不可信时间", () => {
  const rows = [
    hit, { ...miss, at: "2026-12-18T14:04:00Z" }, miss,
    sample("12-18T22:01:00", "absent", { age: 12 }),
    sample("12-18T22:02:00", "error"), { state: "cooldown" },
    { ...miss, at: "2026-12-18T22:02:50" }, { ...miss, start: hit.at },
  ].map(sse => ({ target, sse, scheduled: "2026-12-18T00:00:00Z" }));
  const [{ sse }] = summarize(rows);
  assert.equal(sse.last.at, Date.parse(miss.at));
  assert.equal(sse.first.at, Date.parse(hit.at));
  assert.equal(sse.gap, 180000);
  assert.equal(sse.width, 180350);
  assert.deepEqual([sse.cachedMisses, sse.cooldowns, sse.errors, sse.invalid], [1, 1, 1, 2]);
  assert.match(formatReport(rows), /22:00:00 未见 → 12-18 22:03:00 首见.*实查 946/);
});

test("周六与周一分开复核，缓存命中不算新修订，午间不作晨检", () => {
  const saturday = sample("12-19T07:30:00", "seen", { digest: "A" });
  const monday = sample("12-21T09:10:00", "seen", { digest: "B" });
  const rows = [
    monday, hit, saturday, sample("12-19T08:00:00", "seen", { age: 180, digest: "C" }),
    sample("12-21T12:00:00", "absent"),
  ].map(sse => ({ target, sse }));
  const [day] = summarize(rows);
  assert.equal(day.nextDay, "2026-12-19");
  assert.equal(day.nextTrade, "2026-12-21");
  assert.equal(day.sse.nextDay, "末次摘要相同");
  assert.equal(day.sse.nextTrade, "末次摘要变化");
  assert.deepEqual(day.sse.revisions, [Date.parse(monday.at)]);
});

test("下一交易日跳过休市区间，日历范围外保持未知", () => {
  const days = summarize([{ target: "2099-12-31" }, { target: "2026-09-30" }]);
  assert.deepEqual(days.map(d => d.nextTrade), ["2026-10-08", null]);
  assert.equal(days[1].sse.nextTrade, null);
});

test("1105 报表日不等于规模日，首页与实核整表分别计时，站点分市场比较", () => {
  const page = { ...hit, count: 1100, checked: 20 };
  const rows = [
    { target, sse: hit, szse: page, list: { ...miss, reportDate: target, date: "2026-12-17" } },
    { target, gh: sample("12-18T22:04:00", "seen", { date: target, sse: 946, szse: 0 }) },
    { target, book: sample("12-18T22:05:00", "seen", { count: 1100, checked: 1100 }) },
    { target, gh: sample("12-18T22:06:00", "seen", { date: target, sse: 946, szse: 1100 }) },
  ];
  const [d] = summarize(rows);
  assert.equal(d.list.first, null);
  assert.equal(d.szse.first.checked, 20);
  assert.equal(d.gh.sse.delta, 60000);
  assert.equal(d.gh.szse.delta, 60000);
  assert.equal(d.gh.szse.gap, 120000);
  assert.equal(d.gh.szse.ordered, false);
  assert.equal(d.gh.benchmark, "book");
  assert.match(formatReport(rows), /对照整表.*覆盖 1100.*上线先后未定/);
  const withoutBook = rows.filter(r => !r.book);
  assert.equal(summarize(withoutBook)[0].gh.szse.delta, 180000);
  assert.match(formatReport(withoutBook), /对照首页.*首见差 180秒/);
});

test("站点先见不报告负耗时，缺覆盖或非目标日不能当作已发布", () => {
  const rows = [
    { target, cf: sample("12-18T22:00:00", "seen", { sse: 900 }) },
    { target, sse: hit, gh: { ...hit, date: "2026-12-17", szse: 1099 } },
    { target, book: sample("12-18T22:05:00", "error") },
  ];
  const [d] = summarize(rows);
  assert.equal(d.cf.szse.first, null);
  assert.equal(d.gh.szse.first, null);
  assert.equal(d.cf.benchmark, "szse");
  assert.match(formatReport(rows), /站点先见/);
  assert.doesNotMatch(formatReport(rows), /首见差 -/);
});

test("仅有缓存未见时不给下界，缓存首见可证明可读，缺时间禁止使用轮次兜底", () => {
  const rows = [
    { target, sse: { ...miss, age: 1 } },
    { target, sse: { ...hit, age: 3 }, at: hit.at, szse: { state: "seen" } },
  ];
  const [d] = summarize(rows);
  assert.equal(d.sse.width, null);
  assert.equal(d.sse.last, null);
  assert.equal(d.szse.first, null);
  assert.match(formatReport(rows), /无有效下界.*有缓存/);
});

test("CLI 接收带 BOM 的 JSON 数组，拒绝错误结构", () => {
  const script = fileURLToPath(new URL("./report.mjs", import.meta.url));
  const run = input => spawnSync(process.execPath, [script], { input, encoding: "utf8" });
  const valid = run("\ufeff" + JSON.stringify([{ target, sse: hit }]));
  assert.equal(valid.status, 0);
  assert.match(valid.stdout, /北京时间.*\n[\s\S]*12-18 22:03:00/);
  assert.equal(run("{}").status, 1);
  assert.equal(run("[").status, 1);
  assert.throws(() => summarize([{ target: "2026-02-30" }]), /目标交易日/);
  assert.equal(formatReport([]), "无探测样本");
});
