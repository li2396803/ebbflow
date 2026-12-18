import assert from "node:assert/strict";
import test from "node:test";
import { inLiquidation, LIQUIDATIONS, REVIEWED_THROUGH } from "../lib/liquidation.mjs";
import { loadSeries, loadShares, numericChecks, officialCountsFromShares } from "../lib/invariants.mjs";
import { readMarketDays } from "../lib/market.mjs";
import { createMetricContext } from "../lib/metrics.mjs";
import { recomputeAll } from "../lib/pipeline.mjs";
import { tmpDb, seedShareRows, seedNavRows, seedFunds, mkUniverse, readSeries } from "./helpers.mjs";

test("清算公告逐只生效，限于已核实的历史区间，不延伸至复用代码", () => {
  assert.equal(new Set(LIQUIDATIONS.map(r => r.code)).size, 22);
  assert.equal(REVIEWED_THROUGH, "2023-03-24");
  for (const { code, from, url } of LIQUIDATIONS) {
    assert.match(url, /^https:\/\/(www\.sse\.com\.cn|static\.cninfo\.com\.cn|www\.cib-fund\.com\.cn)\/.+\.pdf(#page=\d+)?$/i);
    const prior = new Date(Date.parse(from) - 86400000).toISOString().slice(0, 10);
    assert.equal(inLiquidation(code, prior), false);
    assert.equal(inLiquidation(code, from), true);
    assert.equal(inLiquidation(code, REVIEWED_THROUGH), true);
    assert.equal(inLiquidation(code, "2023-03-25"), false);
    assert.equal(inLiquidation(code, "2026-12-17"), false);
  }
  assert.equal(inLiquidation("510300", "2023-02-02"), false);
});

test("清算份额仍计入官方原始行，退出市场、类型、分类和单只指标，存续基金缺净值仍拦截", () => {
  const { db, cleanup } = tmpDb("liquidation");
  try {
    const dates = ["2023-02-01", "2023-02-02", "2023-02-03", "2026-12-17"];
    const codes = ["515500", "510300", "159915"];
    const universe = mkUniverse({ 示例: { codes } });
    seedFunds(db, codes);
    for (const [i, date] of dates.entries()) {
      seedShareRows(db, date, [["515500", 1000000 + i * 10000, "sse"], ["510300", 10000, "sse"], ["159915", 10000, "szse"]]);
      seedNavRows(db, date, [["515500", i === 1 ? null : 1], ["510300", i === 2 ? null : 2], ["159915", 1]]);
    }
    const missing = [];
    recomputeAll(db, { dates, universe, onMissingNav: r => missing.push([r.date, r.code]) });
    recomputeAll(db, { dates, universe, legacy: false });
    assert.deepEqual(missing, [[dates[2], "510300"]]);
    const raw = loadShares(db, dates);
    assert.deepEqual(officialCountsFromShares(raw).get(dates[1]), { sh: 2, sz: 1 });
    assert.equal(raw.get(dates[1]).get("515500").wan, 1010000);
    const market = readMarketDays(db);
    assert.deepEqual(dates.map(d => market.get(d).ALL.scale), [103, 3, null, 106]);
    assert.deepEqual(dates.map(d => market.get(d).SH.etfs), [2, 1, 1, 2]);
    assert.equal(market.get(dates[1]).SH.nav_weight, 1);
    assert.equal(db.prepare("SELECT etfs FROM market_type WHERE date=?").get(dates[1]).etfs, 2);
    for (const table of ["series", "series_v2"]) {
      const series = readSeries(db, table);
      const row = series.get("示例|" + dates[1]);
      assert.equal(row.coverage, 1);
      assert.equal(row.scale, 3);
      assert.equal(row.flow, 0);
      assert.equal(series.get("示例|" + dates[2]).coverage, 0.3333);
      assert.deepEqual(numericChecks({ universe, dates, sharesByDate: raw, stored: loadSeries(db, table) }).mismatches, []);
    }
    const shares = createMetricContext(db, dates).shares.get("515500");
    assert.deepEqual([...shares], [1000000, NaN, NaN, 1030000]);
  } finally {
    cleanup();
  }
});
