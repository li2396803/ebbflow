import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validate } from "./validate.mjs";

const target = "2026-12-17";
const history = () => JSON.parse(readFileSync(
  new URL("../../tests/fixtures/szse-history-2026-12-17.metadata.json", import.meta.url), "utf8"));
const empty = { state: "absent", count: 0, checked: 0, date: null, pairs: [] };

function shanghai(count = 945) {
  return { pageHelp: { total: String(count), pageNo: 1, pageSize: 2000 },
    result: Array.from({ length: count }, (_, i) => ({
      SEC_CODE: String(510000 + i), STAT_DATE: target, TOT_VOL: "1,234.5678",
    })).reverse() };
}

// Reproduce the 12/18 21:36 Beijing time observation from publish-log.json.
// The dated heading and counts are from the probe. Individual rows are synthetic.
function list(date = target, reportDate = "2026-12-18") {
  return [{ metadata: { catalogid: "1105", tabkey: "tab1", subname: reportDate,
    recordcount: 1100, pageno: 1, pagesize: 20, pagecount: 55,
    cols: { dqgm: "当前规模<br>（万份）该字段T日晚间更新的T日规模仅供参考，以T+1日早间更新的T日规模为准（" + date + "）" } },
    data: Array.from({ length: 20 }, (_, i) => ({ sys_key: String(159901 + i), dqgm: "1,234.50" })) }];
}

test("short 1105 heading uses the size date independently of the report date", () => {
  const data = list();
  data[0].metadata.cols.dqgm = "当前规模(万份)(2026-12-17)";
  const r = validate("list", data, "2026-12-18");
  assert.equal(r.state, "absent");
  assert.equal(r.date, "2026-12-17");
  assert.equal(r.reportDate, "2026-12-18");
});

test("archived SZSE page retains official total, first-page precision and verified date", () => {
  const data = history();
  data[0].data.reverse();
  const result = validate("szse", data, target);
  assert.equal(result.state, "seen");
  assert.equal(result.date, target);
  assert.equal(result.count, 784);
  assert.equal(result.checked, 20);
  assert.equal(result.pairs.length, 20);
  assert.deepEqual(result.pairs[0], ["158000", 2192.58]);
  assert.deepEqual(result.pairs, [...result.pairs].sort());
});

test("only explicit, consistent empty history responses mean absent", () => {
  const [page] = history();
  page.data = [];
  Object.assign(page.metadata, { recordcount: "0", pagecount: 0 });
  assert.deepEqual(validate("szse", [page], target), empty);
  page.metadata.pagecount = 1;
  assert.deepEqual(validate("szse", [page], target), empty);
  assert.throws(() => validate("szse", [{ ...page, success: false }], target));
  for (const field of ["txtStart", "txtEnd", "jjlb", "txtDm"]) {
    const copy = structuredClone(page);
    copy.metadata.conditions.find(c => c.name === field).defaultValue = "wrong";
    assert.throws(() => validate("szse", [copy], target));
  }
  for (const conditions of [[], undefined, page.metadata.conditions.slice(0,-1),
    [...page.metadata.conditions, page.metadata.conditions.at(-1)]]) {
    assert.throws(() => validate("szse", [{...page, metadata:{...page.metadata, conditions}}], target));
  }
  for (const patch of [{recordcount:null}, {pagecount:2}, {pagesize:0}, {pageno:0}, {catalogid:"1105"}]) {
    assert.throws(() => validate("szse", [{...page, metadata:{...page.metadata, ...patch}}], target));
  }
});

test("reject wrong dates, malformed rows, duplicates, changed units and incomplete pages", () => {
  for (const change of [
    p => p.data.pop(),
    p => p.metadata.pagecount--,
    p => p.metadata.tabkey = "tab2",
    p => p.metadata.cols.current_size = "基金规模(万元)",
    p => p.data[1].fund_code = p.data[0].fund_code,
    p => p.data[0].fund_code = "510300",
    p => p.data[0].size_date = "2026-12-16",
    p => p.data[0].current_size = "12,34",
    p => p.data[0].current_size = null,
  ]) {
    const data = history();
    change(data[0]);
    assert.throws(() => validate("szse", data, target));
  }
  const [page] = history();
  page.metadata.cols.current_size = "基金规模（份）";
  page.data[0].current_size = "21,925,835";
  assert.deepEqual(validate("szse", [page], target).pairs[0], ["158000", 2192.5835]);
});

test("1105 uses the dated note, including across weekends and exchange holidays", () => {
  const result = validate("list", list(), "2026-12-18");
  assert.deepEqual({ ...result, pairs: result.pairs.slice(0,1) }, {
    state: "absent", count: 1100, checked: 20, date: target, reportDate: "2026-12-18",
    pairs: [["159901", 1234.5]],
  });
  assert.equal(validate("list", list(), target).state, "seen");
  const numeric = list();
  numeric[0].metadata.catalogid = 1105;
  assert.equal(validate("list", numeric, target).state, "seen");
  assert.equal(validate("list", list("2026-12-18", "2026-12-21"), "2026-12-21").state, "absent");
  assert.equal(validate("list", list("2026-09-30", "2026-10-08"), "2026-10-08").state, "absent");
  const [page] = list();
  page.metadata.cols.dqgm = page.metadata.cols.dqgm.replace("万份", "份");
  assert.equal(validate("list", [page], target).pairs[0][1], 0.12345);
});

test("a stale, future, undated or malformed list never creates a timing boundary", () => {
  for (const date of ["2026-12-16", "2026-12-19", "2026-02-29", ""]) {
    assert.throws(() => validate("list", list(date, "2026-12-21"), "2026-12-18"));
  }
  for (const change of [
    p => p.metadata.subname = "2026-02-29",
    p => p.metadata.cols.dqgm = "当前规模(万份)",
    p => p.metadata.cols.dqgm += "元",
    p => p.data[0].sys_key = "510001",
    p => p.data[0].dqgm = "123abc",
    p => { p.data = []; p.metadata.recordcount = 0; p.metadata.pagecount = 0; },
  ]) {
    const data = list();
    change(data[0]);
    assert.throws(() => validate("list", data, "2026-12-18"));
  }
});

test("Shanghai requires strict zero total on an empty page", () => {
  assert.deepEqual(validate("sse", shanghai(0), target), empty);
  for (const total of [false, null, undefined, [], "", " ", "0.0", 1, -1]) {
    assert.throws(() => validate("sse", { result: [], pageHelp: { total } }, target));
  }
  assert.throws(() => validate("sse", { pageHelp: { total: 0 } }, target));
  assert.throws(() => validate("sse", { ...shanghai(0), actionErrors: ["upstream error"] }, target));
  assert.throws(() => validate("sse", { ...shanghai(0), STAT_DATE: "2026-12-16" }, target));
});

test("Shanghai validates every code, date and amount before accepting the complete result", () => {
  const data = shanghai();
  const result = validate("sse", data, target);
  assert.equal(result.state, "seen");
  assert.equal(result.count, 945);
  assert.equal(result.checked, 945);
  assert.equal(result.date, target);
  assert.deepEqual(result.pairs[0], ["510000", 1234.5678]);
  assert.equal(data.result[0].SEC_CODE, "510944");
  for (const change of [
    p => p.result.pop(),
    p => p.result[99].SEC_CODE = p.result[0].SEC_CODE,
    p => p.result[99].SEC_CODE = "159915",
    p => p.result[99].STAT_DATE = target + "garbage",
    p => p.result[99].STAT_DATE = "2026-12-18",
    p => p.pageHelp.pageNo = 2,
  ]) {
    const page = shanghai(100);
    change(page);
    assert.throws(() => validate("sse", page, target));
  }
  for (const bad of [null, "", [], true, "-1", -1, "1,23", "123foo", "1e4", Infinity]) {
    data.result[0].TOT_VOL = bad;
    assert.throws(() => validate("sse", data, target));
  }
  assert.throws(() => validate("sse", shanghai(99), target));
});

test("unknown or closed target dates cannot be classified as absent", () => {
  for (const date of ["2026-12-19", "2026-12-20", "2026-10-01", "2026-02-29", "invalid"]) {
    assert.throws(() => validate("sse", shanghai(0), date));
  }
  assert.throws(() => validate("other", history(), target));
});
