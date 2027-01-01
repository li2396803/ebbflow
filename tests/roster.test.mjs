import assert from "node:assert/strict";
import test from "node:test";
import { metaGet } from "../lib/db.mjs";
import { loadShares, loadSeries, numericChecks, officialCountsFromShares } from "../lib/invariants.mjs";
import { createMetricContext, dailyFlow, etfRangeMetrics, subCoverage } from "../lib/metrics.mjs";
import { recomputeAll } from "../lib/pipeline.mjs";
import { buildSubs } from "../lib/payloads.mjs";
import { listingDates, outsideListing, roster, withdrawn } from "../lib/roster.mjs";
import { loadUniverse } from "../lib/universe.mjs";
import { mkUniverse, readSeries, seedFunds, seedNavRows, seedShareRows, tmpDb } from "./helpers.mjs";

test("公告补齐两只缺项，同一代码只归类一次，主动管理与冻结口径保持原规则", () => {
  const v2 = loadUniverse({ taxonomy: "v2" });
  const legacy = loadUniverse();
  assert.equal(new Set(roster.map(r => r.code)).size, roster.length);
  const entries = Object.entries(v2.SUB);
  for (const { code, name, market, sub, listed, liquidation, delisted, url } of roster) {
    assert.match(code, /^\d{6}$/);
    assert.match(name, /ETF/);
    assert.equal(market, code.startsWith("5") ? "SH" : "SZ");
    assert.match(url, /^https:\/\/(www\.sse\.com\.cn|www\.szse\.cn|wap\.fullgoal\.com\.cn)\//);
    for (const d of [listed, liquidation, delisted].filter(Boolean)) {
      assert.equal(new Date(d).toISOString().slice(0, 10), d);
    }
    if (delisted) assert.ok(liquidation <= delisted);
    const matches = entries.flatMap(([key, s]) => s.etfs.filter(e => e.code === code).map(() => key));
    assert.deepEqual(matches, sub ? [sub] : [], code);
  }
  assert.ok(v2.SUB["半导体芯片"].etfs.some(e => e.code === "589910"));
  assert.ok(v2.SUB["成长策略"].etfs.some(e => e.code === "158109"));
  assert.ok(!legacy.ALL_CODES.includes("589910"));
  assert.equal(outsideListing("158077", "2026-12-25"), true);
  assert.equal(outsideListing("158077", "2026-12-28"), false);
  assert.equal(outsideListing("512360", "2026-12-24"), false);
});

test("上市前的交易所募集存量保留，上市才进小类，首日无净申购，次日按真实差额计", () => {
  const { db, cleanup } = tmpDb("roster-entry");
  try {
    const dates = ["2026-12-23", "2026-12-24", "2026-12-25"];
    const codes = ["158015", "158016", "158109"];
    const universe = mkUniverse({ 新发: { codes } });
    // 一只新基金还没出现在周更名录，三只均无名录上市日。
    seedFunds(db, codes.slice(0, 2));
    for (const [i, date] of dates.entries()) {
      seedShareRows(db, date, codes.map(code => [code, (i + 1) * 10000, "szse"]));
      seedNavRows(db, date, codes.map(code => [code, 1]));
    }
    recomputeAll(db, { dates, universe, legacy: false });
    const raw = loadShares(db, dates);
    const market = db.prepare("SELECT shares, etfs FROM market WHERE scope='SZ' ORDER BY date").all();
    assert.deepEqual(market.map(r => [r.shares, r.etfs]), [[3, 3], [6, 3], [9, 3]]);
    assert.deepEqual(officialCountsFromShares(raw).get(dates[0]), { sh: 0, sz: 3 });
    const series = readSeries(db, "series_v2");
    const sample = dates.map(date => series.get("新发|" + date));
    assert.deepEqual(sample.map(r => r.scale), [null, 6, 9]);
    assert.deepEqual(sample.map(r => r.flow), [null, null, 3]);
    assert.deepEqual(numericChecks({ universe, dates, sharesByDate: raw, stored: loadSeries(db, "series_v2") }).mismatches, []);
    const ctx = createMetricContext(db, dates);
    assert.equal(ctx.listDate.get("158109"), dates[1]);
    assert.deepEqual([...dailyFlow(ctx, "158109")], [NaN, NaN, 1]);
    assert.equal(etfRangeMetrics(ctx, "158109", { i0: 0, i1: 2 }).scaleStart, null);
  } finally {
    cleanup();
  }
});

test("清算日起退出市场和小类，保留最后运作日及交易所原始记录", () => {
  assert.equal(withdrawn("159528", "2026-11-19"), false);
  assert.equal(withdrawn("159528", "2026-11-20"), true);
  assert.equal(withdrawn("512970", "2026-12-03"), false);
  assert.equal(withdrawn("512970", "2026-12-07"), true);
  const { db, cleanup } = tmpDb("roster-exit");
  try {
    const dates = ["2026-12-18", "2026-12-21", "2026-12-22"];
    const codes = ["159895", "159915"];
    const universe = mkUniverse({ 组合: { codes } });
    seedFunds(db, codes);
    for (const [i, date] of dates.entries()) {
      seedShareRows(db, date, [["159895", (i + 1) * 10000, i === 1 ? "ts" : "szse"], ["159915", 10000, "szse"]]);
      seedNavRows(db, date, [["159895", i === 2 ? null : 1], ["159915", 1]]);
    }
    const missing = [];
    recomputeAll(db, { dates, universe, onMissingNav: r => missing.push(r.code) });
    assert.deepEqual(missing, []);
    const raw = loadShares(db, dates);
    assert.equal(raw.get(dates[1]).get("159895").src, "ts");
    assert.deepEqual(officialCountsFromShares(raw).get(dates[2]), { sh: 0, sz: 2 });
    const series = readSeries(db);
    assert.deepEqual(dates.map(d => series.get("组合|" + d).scale), [2, 3, 1]);
    assert.equal(series.get("组合|" + dates[2]).coverage, 1);
    assert.equal(series.get("组合|" + dates[2]).flow, 0);
    const market = db.prepare("SELECT shares, etfs FROM market WHERE scope='SZ' ORDER BY date").all();
    assert.deepEqual(market.map(r => [r.shares, r.etfs]), [[2, 2], [3, 2], [1, 1]]);
    assert.deepEqual([...createMetricContext(db, dates).shares.get("159895")], [10000, 20000, NaN]);
  } finally {
    cleanup();
  }
});

test("512360 停牌不等于清算：12/31 起保留官方份额，不再虚报净值缺口", () => {
  const { db, cleanup } = tmpDb("year-end-liquidation");
  try {
    const dates = ["2026-12-29", "2026-12-30", "2026-12-31"];
    const codes = ["512360", "510300", "510050"];
    const universe = mkUniverse({ 组合: { codes } });
    seedFunds(db, codes);
    for (const date of dates) {
      seedShareRows(db, date, codes.map(code => [code, 10000, "sse"]));
      seedNavRows(db, date, (date === dates[2] ? ["510300"] : codes).map(code => [code, 1]));
    }
    for (const legacy of [false, true]) {
      const missing = [];
      recomputeAll(db, { dates, universe, legacy, onMissingNav: r => missing.push(r.code) });
      assert.deepEqual(missing, ["510050"]);
      assert.deepEqual(metaGet(db, "pricing:latest").other.missing, missing);
      const series = readSeries(db, legacy ? "series" : "series_v2");
      assert.deepEqual(dates.map(d => series.get("组合|" + d).coverage), [1, 1, 0.5]);
    }
    const rows = db.prepare("SELECT etfs, nav_etfs, nav_weight FROM market WHERE scope='SH' ORDER BY date").all();
    assert.deepEqual(rows.map(r => [r.etfs, r.nav_etfs, r.nav_weight]), [[3, 3, null], [3, 3, 1], [2, 1, 0.5]]);
    assert.equal(loadShares(db, dates).get(dates[2]).get("512360").src, "sse");
    assert.deepEqual([...createMetricContext(db, dates).shares.get("512360")], [10000, 10000, NaN]);
    assert.equal(roster.find(r => r.code === "512360").liquidation, dates[2]);
  } finally { cleanup(); }
});

test("跨年上市：12/30 的募集份额保留在全市场，12/31 才进小类且首日不计申购", () => {
  const { db, cleanup } = tmpDb("year-end-listing");
  try {
    const dates = ["2026-12-30", "2026-12-31", "2027-01-04"];
    const codes = ["158092", "158102"];
    const universe = mkUniverse({ 新发: { codes } });
    seedFunds(db, codes);
    for (const [i, date] of dates.entries()) {
      seedShareRows(db, date, codes.map(code => [code, (i + 1) * 10000, "szse"]));
      seedNavRows(db, date, codes.map(code => [code, 1]));
    }
    for (const legacy of [false, true]) {
      recomputeAll(db, { dates, universe, legacy });
      const series = readSeries(db, legacy ? "series" : "series_v2");
      const rows = dates.map(date => series.get("新发|" + date));
      assert.deepEqual(rows.map(r => r.scale), [null, 4, 6]);
      assert.deepEqual(rows.map(r => r.flow), [null, null, 2]);
      const store = { dates: dates.slice(0, 1), subs: { 新发: { shares: [null], scale: [null], flow: [null], coverage: [null] } } };
      const detail = buildSubs(db, store, universe).新发;
      assert.equal(detail.etfs.length, 2);
      for (const e of detail.etfs) {
        assert.equal(e.listDate, dates[1]);
        assert.equal(e.scale, null);
        assert.equal(e.nav, null);
      }
    }
    const market = db.prepare("SELECT shares, etfs FROM market WHERE scope='SZ' ORDER BY date").all();
    assert.deepEqual(market.map(r => [r.shares, r.etfs]), [[2, 2], [4, 2], [6, 2]]);
    for (const code of codes) assert.deepEqual([...dailyFlow(createMetricContext(db, dates), code)], [NaN, NaN, 1]);
  } finally { cleanup(); }
});

test("530080 按 12/31 摘牌公告展示，统计仍从 11/16 清算日退出", () => {
  const entry = roster.find(r => r.code === "530080");
  assert.equal(entry.delisted, "2026-12-31");
  assert.match(entry.url, /20261230_10842834/);
  assert.match(entry.liquidationUrl, /530080_20261217/);
  assert.equal(withdrawn(entry.code, "2026-11-13"), false);
  assert.equal(withdrawn(entry.code, "2026-11-16"), true);
});

test("名录已有上市日的非公告成分：两版均保留原表和市场存量，不提前计价或计申购", () => {
  const { db, cleanup } = tmpDb("catalog-listing");
  try {
    const dates = ["2023-09-14", "2023-09-15", "2023-09-18"];
    const code = "588030", other = "510300";
    const universe = mkUniverse({ 组合: { codes: [code, other] } });
    seedFunds(db, [code, other]);
    db.prepare("UPDATE fund SET list_date=? WHERE code=?").run(dates[1], code);
    for (const [i, date] of dates.entries()) {
      seedShareRows(db, date, [[code, (i + 1) * 10000, "sse"], [other, 10000, "sse"]]);
      seedNavRows(db, date, [[code, 1], [other, 1]]);
    }
    for (const legacy of [true, false]) {
      recomputeAll(db, { dates, universe, legacy });
      const table = legacy ? "series" : "series_v2";
      const series = readSeries(db, table);
      const rows = dates.map(d => series.get("组合|" + d));
      assert.deepEqual(rows.map(r => r.scale), [1, 3, 4]);
      assert.deepEqual(rows.map(r => r.flow), [null, 0, 1]);
      const sharesByDate = loadShares(db, dates);
      const checks = { dates, universe, sharesByDate, stored: loadSeries(db, table), listDate: listingDates(db) };
      assert.deepEqual(numericChecks(checks).mismatches, []);
      checks.stored.set("组合|" + dates[0], 2);
      assert.equal(numericChecks(checks).mismatches.length, 1);
      assert.equal(sharesByDate.get(dates[0]).get(code).wan, 10000);
      const navsByDate = new Map(dates.map(d => [d, new Map([[other, 1]])]));
      const coverage = subCoverage({ ...checks, navsByDate });
      assert.deepEqual(coverage.get("组合").slice(0, 2), [1, 0.5]);
      assert.equal(db.prepare("SELECT shares FROM market WHERE date=? AND scope='ALL'").get(dates[0]).shares, 2);
      const store = { dates: [dates[0]], subs: { 组合: { shares: [1], scale: [1], flow: [null], coverage: [1] } } };
      const sub = buildSubs(db, store, universe).组合;
      const e = sub.etfs.find(row => row.code === code);
      assert.deepEqual([e.listDate, e.scale, e.nav], [dates[1], null, null]);
      assert.deepEqual(sub.navCoverage, { hit: 1, total: 1 });
    }
    const ctx = createMetricContext(db, dates);
    assert.deepEqual([...dailyFlow(ctx, code)], [NaN, NaN, 1]);
    assert.equal(etfRangeMetrics(ctx, code, { i0: 0, i1: 2 }).scaleStart, null);
  } finally { cleanup(); }
});

test("上市边界：公告优先；缺失、无效或与此前成交冲突的名录日期不能抹掉历史", () => {
  const { db, cleanup } = tmpDb("catalog-conflict");
  try {
    const date = "2026-12-30";
    const codes = ["158092", "158102", "510300", "510050", "159915"];
    seedFunds(db, codes);
    const set = db.prepare("UPDATE fund SET list_date=? WHERE code=?");
    set.run("2026-12-01", "158092");
    set.run("2027-01-04", "158102");
    set.run("2027-02-30", "510300");
    set.run("2027-01-05", "159915");
    db.prepare("INSERT INTO quote(code,date,close) VALUES(?,?,?)").run("159915", "2026-12-29", 1);
    seedShareRows(db, date, codes.map(code => [code, 10000, code.startsWith("5") ? "sse" : "szse"]));
    seedNavRows(db, date, codes.map(code => [code, 1]));
    const ctx = createMetricContext(db, [date]);
    for (const code of codes.slice(0, 2)) assert.equal(ctx.listDate.get(code), "2026-12-31");
    for (const code of codes.slice(2)) {
      assert.equal(ctx.listDate.has(code), false);
      assert.equal(etfRangeMetrics(ctx, code, { i0: 0, i1: 0 }).scaleEnd, 1);
    }
  } finally { cleanup(); }
});
