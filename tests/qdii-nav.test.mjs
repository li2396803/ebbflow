import test from "node:test";
import assert from "node:assert/strict";
import { openDb, putNav, navMap, putQuotes, putShares, metaGet, metaSet } from "../lib/db.mjs";
import { recoverQdii, validatedUnit } from "../lib/qdii-nav.mjs";

// 合成的场内 QDII 样本。所有请求均注入模拟响应，不访问外部服务。
const date = "2026-12-17", code = "513100", other = "159915";
const now = Date.parse("2026-12-18T02:00:00Z");
const prior = new Map([["2026-12-16", 1.2], ["2026-12-15", 1.18], ["2026-12-14", 1.17]]);
const key = "nav:qdii:" + date;
function sample() {
  return { ErrCode: 0, Data: { LSJZList: [[date, 1.212], ...prior].map(([FSRQ, value]) => ({
    FSRQ, NAVTYPE: "1", DWJZ: value.toFixed(4), LJJZ: "9.8765", JZZZL: "1.00",
  })) } };
}
function setup(t) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  return db;
}
function seed(db, id = code, { name = "示例ETF（QDII）", src = id.startsWith("5") ? "sse" : "szse",
  wan = 100, close = 3.4 } = {}) {
  db.prepare("INSERT INTO fund(code,name) VALUES(?,?)").run(id, name);
  putShares(db, date, { [id]: { wan, src } });
  if (close != null) putQuotes(db, [{ date, code: id, close }]);
  putNav(db, Array.from(prior, ([day, unit]) => [id, day, unit]));
}
const recover = (db, opts = {}) => recoverQdii(db, { now, dates: [date], pause: async () => {},
  request: async () => Response.json(sample()), ...opts });

test("仅接收同日单位净值，历史核验无需假定响应一定带有基金代码", () => {
  const d = sample();
  assert.equal(validatedUnit(d, code, date, prior), 1.212);
  d.Data.FundCode = code;
  d.Data.LSJZList[0].FCODE = code;
  assert.equal(validatedUnit(d, code, date, prior), 1.212);
  assert.equal(validatedUnit(d, code, "2026-12-18", prior), null);
  assert.equal(validatedUnit(d, code, "2026-02-29", prior), null);
  assert.equal(validatedUnit(d, "000001", date, prior), null);
  assert.equal(validatedUnit(d, code, date, new Map([...prior].slice(0, 2))), null);
});

test("拒绝日期错序、报告错配、非单位净值、历史不符以及不可复算的增幅", () => {
  for (const patch of [
    { FSRQ: "2026-12-16" }, { NAVTYPE: "2" }, { NAVTYPE: undefined }, { DWJZ: undefined },
    { DWJZ: "1.212元" }, { DWJZ: 0 }, { DWJZ: "-1.212" }, { DWJZ: "1.212000001" },
    { DWJZ: [1.212] }, { JZZZL: true }, { JZZZL: [1] }, { JZZZL: "1e0" },
    { JZZZL: "" }, { JZZZL: null }, { JZZZL: "4.5" }, { JZZZL: "1%" },
    { DWJZ: "1.68", JZZZL: "40" }, { FCODE: other }, { FundCode: other },
  ]) {
    const d = sample();
    Object.assign(d.Data.LSJZList[0], patch);
    assert.equal(validatedUnit(d, code, date, prior), null, JSON.stringify(patch));
  }
  for (const mutate of [
    d => { d.FundCode = other; }, d => { d.Data.FundCode = other; }, d => { d.ErrCode = 1; },
    d => { d.Data.LSJZList[2].DWJZ = "1.1801"; },
    d => { d.Data.LSJZList[2].FSRQ = "2026-12-16"; },
    d => { d.Data.LSJZList[1].FSRQ = "2026-12-18"; },
    d => { d.Data.LSJZList[3].NAVTYPE = "2"; },
    d => { d.Data.LSJZList[3].FCODE = other; },
    d => { d.Data.LSJZList.pop(); },
  ]) {
    const d = sample();
    mutate(d);
    assert.equal(validatedUnit(d, code, date, prior), null);
  }
  const flat = sample();
  flat.Data.LSJZList[3].DWJZ = "1.1800";
  assert.equal(validatedUnit(flat, code, date, new Map([...prior, ["2026-12-14", 1.18]])), null);
});

test("补入准确单位净值并保存标记，已有主源和补充数据均不重复请求或覆盖", async t => {
  const db = setup(t);
  seed(db); seed(db, other);
  putNav(db, [[other, date, 7.89]]);
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url: new URL(url), init });
    return Response.json(sample());
  };
  const r = await recover(db, { request });
  assert.deepEqual([r.checked, r.inserted, r.stopped], [1, 1, false]);
  const { url, init } = calls[0];
  assert.equal(url.origin, "https://api.fund.eastmoney.com");
  assert.equal(url.searchParams.get("fundCode"), code);
  assert.equal(url.searchParams.get("endDate"), date);
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(navMap(db, date).get(code), 1.212);
  assert.equal(navMap(db, date).get(other), 7.89);
  assert.deepEqual(metaGet(db, key), { [code]: { unit: 1.212, at: new Date(now).toISOString() } });
  assert.equal((await recover(db, { request })).checked, 0);
  assert.equal(calls.length, 1);
});

test("非场内 QDII、非交易所份额、无行情、缺乏独立核验历史及盘中当日均不请求", async t => {
  const db = setup(t);
  seed(db, "513101", { name: "示例境内ETF" });
  seed(db, "513102", { name: "示例QDII联接" });
  seed(db, "513103", { src: "ts" });
  seed(db, "513104", { close: null });
  seed(db, "513105", { close: 0 });
  seed(db, "513106", { wan: 0 });
  seed(db, "513107");
  metaSet(db, "nav:qdii:2026-12-16", { "513107": { unit: 1.2 } });
  let calls = 0;
  const request = async () => { calls++; return Response.json(sample()); };
  assert.equal((await recover(db, { request })).checked, 0);
  seed(db);
  for (const iso of ["2026-12-17T15:59:59Z", "2026-12-26T00:00:00Z"]) {
    assert.equal((await recover(db, { request, now: Date.parse(iso) })).checked, 0);
  }
  assert.equal(calls, 0);
  assert.equal(navMap(db, date).size, 0);
});

test("响应未到目标日只记待补，仍可核查下一只，且请求之间有间隔", async t => {
  const db = setup(t);
  seed(db, code, { wan: 200 }); seed(db, other);
  let pauses = 0;
  const result = await recover(db, { pause: async () => { pauses++; }, request: async url => {
    const d = sample();
    if (url.searchParams.get("fundCode") === code) d.Data.LSJZList.shift();
    return Response.json(d);
  } });
  assert.deepEqual(result.pending, [code]);
  assert.equal(pauses, 1);
  assert.equal(navMap(db, date).has(code), false);
  assert.equal(navMap(db, date).get(other), 1.212);
  assert.deepEqual(Object.keys(metaGet(db, key)), [other]);
});

test("限流、拒绝、异常响应或网络超时立即停止整批，不写入任何数据", async t => {
  const db = setup(t);
  seed(db); seed(db, other);
  for (const reply of [
    ...[401, 403, 429, 503].map(status => () => new Response(null, { status })),
    () => Response.json({ ErrCode: 1 }), () => new Response("<html>error</html>"),
    () => new Response("{}", { headers: { "content-type": "text/plain" } }),
    () => new Response(" ".repeat(65537) + JSON.stringify(sample()), { headers: { "content-type": "application/json" } }),
    () => { throw new DOMException("timeout", "TimeoutError"); },
  ]) {
    let calls = 0;
    const r = await recover(db, { request: async () => { calls++; return reply(); } });
    assert.deepEqual([calls, r.checked, r.inserted, r.stopped], [1, 1, 0, true]);
    assert.equal(navMap(db, date).size, 0);
    assert.deepEqual(metaGet(db, key, {}), {});
  }
  assert.equal((await recover(db, { limit: 1 })).checked, 1);
  assert.equal(navMap(db, date).size, 1);
});

test("请求期间主源已写入时，补充结果不得覆盖或冒领来源", async t => {
  const db = setup(t);
  seed(db);
  const r = await recover(db, { request: async () => {
    putNav(db, [[code, date, 1.215]]);
    return Response.json(sample());
  } });
  assert.equal(r.inserted, 0);
  assert.equal(navMap(db, date).get(code), 1.215);
  assert.deepEqual(metaGet(db, key, {}), {});
});

test("主源恢复后替换补充值，仅清除对应代码与日期的来源标记", async t => {
  const db = setup(t);
  seed(db); seed(db, other);
  assert.equal((await recover(db)).inserted, 2);
  putNav(db, [[code, date, 1.213]]);
  assert.equal(navMap(db, date).get(code), 1.213);
  assert.equal(navMap(db, date).get(other), 1.212);
  assert.deepEqual(Object.keys(metaGet(db, key, {})), [other]);
  putNav(db, [[other, date, 1.212]]);
  assert.deepEqual(metaGet(db, key, {}), {});
});

test("即使跨境分类已计价九成，遗漏的交易中 QDII 也不能造成虚假跌幅", async t => {
  const { loadStore } = await import("../lib/payloads.mjs");
  const { markDaySource } = await import("../lib/db.mjs");
  const db = setup(t);
  seed(db);
  seed(db, "513050");
  markDaySource(db, date, "sse");
  putNav(db, [["513050", date, 1]]);
  db.prepare("INSERT INTO series(sub,date,val,scale,flow,coverage) VALUES('海外',?,1,1,0,0.93)").run(date);
  const opts = { universe: { SUB: { 海外: { etfs: [{code},{code:"513050"}] } } } };
  const partial = loadStore(db,opts).subs.海外;
  assert.deepEqual(partial.pendingNav, [date]);
  assert.equal(partial.scale.at(-1), null);
  putNav(db, [[code,date,1.212]]);
  assert.equal(loadStore(db,opts).subs.海外.pendingNav, undefined);
});

test("全市场已过覆盖线时也能核对三日以外的小类，旧日未披露记录冷却一天", async t => {
  const db = setup(t);
  seed(db);
  const dates = [date,"2026-12-18","2026-12-21","2026-12-22"];
  const later = now + 14*86400000;
  const request = async () => Response.json({ ErrCode: 0, Data: { LSJZList: [] } });
  const opts = { now:later, dates, includeBacklog:true };
  assert.equal((await recover(db, { ...opts, request })).checked,1);
  assert.equal((await recover(db, opts)).checked,0);
  assert.equal((await recover(db, { ...opts, now:later+86400000 })).inserted,1);
  assert.equal(navMap(db,date).get(code),1.212);
});

import { markDaySource } from "../lib/db.mjs";
import { buildSubs, buildTables, loadStore } from "../lib/payloads.mjs";
import { mkUniverse } from "./helpers.mjs";

const closed = "2026-11-26";
function holidayFixture(t) {
  const db = setup(t);
  const codes = ["159822", "510300", "510500", "510050"];
  const universe = mkUniverse({ 海外: { codes } });
  for (const id of codes) db.prepare("INSERT INTO fund(code,name) VALUES(?,?)")
    .run(id, id === "159822" ? "海外ETF(QDII)" : "其他ETF");
  for (const [i, day] of ["2026-11-25", closed, "2026-11-27"].entries()) {
    markDaySource(db, day, "sse");
    markDaySource(db, day, "szse");
    putShares(db, day, Object.fromEntries(codes.map(id => [id, {
      wan: id === "159822" ? 10000 : 10000 * (i + 1), src: id === "159822" ? "szse" : "sse",
    }])));
    putNav(db, codes.filter(id => id !== "159822" || day !== closed).map(id => [id, day, 1]));
    putQuotes(db, [{ date: day, code: "159822", close: 2 }]);
    db.prepare("INSERT INTO series(sub,date,val,scale,flow,coverage) VALUES('海外',?,?,?,?,?)")
      .run(day, 4 + 3*i, day === closed ? 6 : 4 + 3*i, i ? 3 : null, day === closed ? 0.75 : 1);
  }
  return { db, universe, store: to => loadStore(db, { universe, to }) };
}

test("纽约休市只保留能精确计算的净申购，不填净值或规模，不把缺失规模计入涨跌榜", t => {
  const { db, universe, store } = holidayFixture(t);
  for (const [to, expected] of [[closed, 3], ["2026-11-27", 6]]) {
    const data = store(to);
    const sub = buildSubs(db, data, universe).海外;
    assert.deepEqual(sub.navClosures, [closed]);
    assert.deepEqual(sub.pendingNav, [closed]);
    assert.deepEqual(sub.pendingFlow, []);
    assert.equal(sub.flowSeries[1], 3);
    assert.equal(data.subs.海外.scale[1], null);
    assert.equal(sub.flow, expected);
    const table = buildTables(data, universe);
    assert.equal(table.cats[0].flow, expected);
    assert.equal(table.all[0].flow, expected);
    assert.equal(table.top.length, to === closed ? 0 : 1);
    assert.equal(table.all[0].pct, to === closed ? null : 150);
    delete data.subs.海外.pendingFlow;
    assert.equal(buildTables(data, universe).cats[0].flow, null);
  }
  assert.equal(navMap(db, closed).has("159822"), false);
});

test("休市日份额变化、非官方份额、折算、上市、其他缺口或无原始净申购均不可放行", t => {
  for (const sql of [
    "UPDATE share SET wan=wan+0.00001 WHERE code='159822' AND date='2026-11-26'",
    "UPDATE share SET src='ts' WHERE code='159822' AND date='2026-11-25'",
    "UPDATE share SET src='sse' WHERE code='159822'",
    "INSERT INTO event VALUES('159822','2026-11-26','split',2)",
    "UPDATE fund SET list_date='2026-11-26' WHERE code='159822'",
    "DELETE FROM nav WHERE code='510300' AND date='2026-11-26'",
    "UPDATE series SET flow=NULL WHERE date='2026-11-26'",
  ]) {
    const { db, universe, store } = holidayFixture(t);
    db.exec(sql);
    const data = store();
    const sub = buildSubs(db, data, universe).海外;
    assert.deepEqual(sub.navClosures, [closed], sql);
    assert.deepEqual(sub.pendingFlow, [closed], sql);
    assert.equal(sub.flowSeries[1], null);
    assert.equal(sub.flow, null);
    assert.equal(buildTables(data, universe).all[0].flow, null);
  }
});

test("其他日期没有休市特例，若单位净值补齐则使用原序列", t => {
  const { db, store } = holidayFixture(t);
  putNav(db, [["159822", closed, 1]]);
  db.exec("DELETE FROM nav WHERE code='159822' AND date='2026-11-27'");
  const sub = store().subs.海外;
  assert.deepEqual(sub.pendingFlow, ["2026-11-27"]);
  assert.equal(sub.navClosures, undefined);
  assert.equal(sub.flow[2], null);
});

test("同为两位万份的旧记录不能盖过 XLSX 里的一份差异", t => {
  const {db, store} = holidayFixture(t);
  const key = "szse:holiday:159822:2026-11-26";
  const pair = [
    { date:"2026-11-25", shares:100000015, hash:"b".repeat(64) },
    { date:closed, shares:100000016, hash:"c".repeat(64) },
  ];
  metaSet(db,key,pair);
  assert.equal(store().subs.海外.flow[1],null);
  pair[1].shares = pair[0].shares;
  metaSet(db,key,pair);
  assert.equal(store().subs.海外.flow[1],3);
  db.exec("UPDATE share SET wan=10000.0015 WHERE date='2026-11-26' AND code='159822'");
  assert.equal(store().subs.海外.flow[1],3);
  db.exec("UPDATE share SET wan=10000.0016 WHERE date='2026-11-26' AND code='159822'");
  assert.equal(store().subs.海外.flow[1],null);
});
