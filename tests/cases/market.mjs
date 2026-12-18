import { test, assert, assertEq, assertMatch, assertDeepEq } from "../framework.mjs";
import { tmpDb, weekdays, mkUniverse, seedFunds, seedShareRows, seedNavRows } from "../helpers.mjs";
import { putMarket, putMarketType } from "../../lib/db.mjs";
import { buildMarket } from "../../lib/payloads.mjs";
import { recomputeAll } from "../../lib/pipeline.mjs";
import { marketRangeStats, state } from "../../web/js/state.js";
import { renderOverview } from "../../web/js/views.js";

// 旧库的历史没有计价列，保留原始序列；新数据始终与真实交易日对齐。
function withHistory(run) {
  const { db, cleanup } = tmpDb("market-nav");
  try {
    const history = weekdays("2020-01-01", 1000);
    putMarket(db, history.flatMap((d) => [[d, "SH", 4, 8, 2], [d, "SZ", 3, 6, 1], [d, "ALL", 7, 14, 3]]));
    run(db, history);
  } finally { cleanup(); }
}

test("全市场：两市独立核验计价只数，缺净值时只留份额与日期，补齐后恢复规模和分布", () => {
  withHistory((db, history) => {
    const date = "2026-12-17";
    const dates = [history[999], "2026-12-16", date];
    const seed = (sz) => putMarket(db, [
      [date, "SH", 23814.5, 35812.8, 945, 945, 1],
      [date, "SZ", 12490.8, 14885.1, 784, sz, 1],
      [date, "ALL", 36305.3, 50697.9, 1729, 945 + sz, 1],
    ]);
    putMarketType(db, [[date, "股票型", 36305.3, 50697.9, 1729]]);
    seed(775); // 合计只数达标，深市未达标
    const data = buildMarket(db, { dates });
    assertDeepEq(data.total.scale, [14, null, null]);
    assertDeepEq(data.total.shares, [7, null, 36305.3]);
    assertEq(data.sh.scale.at(-1), 35812.8);
    assertEq(data.sz.scale.at(-1), null);
    assertEq(data.asOf, date);
    assertEq(data.scaleAsOf, history[999]);
    assertEq(data.navCoverage.total.hit, 1720);
    assertEq(data.navCoverage.total.total, 1729);
    assertDeepEq(data.byType, []);
    seed(784);
    const restored = buildMarket(db, { dates });
    assertEq(restored.total.scale.at(-1), 50697.9);
    assertEq(restored.scaleAsOf, date);
    assertEq(restored.byType[0].scale, 50697.9);
  });
});

test("全市场：一只高权重 ETF 连续缺净值也会拦截，仅用历史规模判断覆盖，不回填价格", () => {
  withHistory((db) => {
    const dates = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"];
    const codes = Array.from({ length: 101 }, (_, i) => String(510000 + i)).concat("159915");
    seedFunds(db, codes);
    for (const [i, d] of dates.entries()) {
      seedShareRows(db, d, codes.map((code, j) => [code, j ? 10000 : 1000000, "ts"]));
      seedNavRows(db, d, codes.map((code, j) => [code, j ? 1 : i === 3 ? 0.8 : i === 0 ? 1 : null]));
    }
    recomputeAll(db, { dates, universe: mkUniverse({ 示例: { codes } }) });
    const data = buildMarket(db, { dates });
    assertDeepEq(data.total.scale, [201, null, null, 181]);
    assertDeepEq(data.sh.scale, [200, null, null, 180]);
    assertDeepEq(data.sz.scale, [1, 1, 1, 1]);
    const row = db.prepare("SELECT scale, nav_etfs, nav_weight FROM market WHERE date=? AND scope='SH'").get(dates[2]);
    assertEq(row.scale, 100);
    assertEq(row.nav_etfs, 100);
    assertEq(row.nav_weight, 0.5);
    assertEq(data.navCoverage.total.hit, 102);
    assertEq(data.byType[0].scale, 181);
  });
});

test("全市场：区间严格采用选中端点，缺失不能用相邻日替代或算成零变化", () => {
  const m = { dates: ["a", "b", "c", "d"], total: { scale: [null, 10, 11, null] } };
  const pick = (i, j) => marketRangeStats(m, { fromIdx: i, toIdx: j }).scale;
  assertEq(pick(0, 2).first, null);
  assertEq(pick(0, 2).delta, null);
  assertEq(pick(1, 3).last, null);
  assertEq(pick(1, 3).pct, null);
  assertEq(pick(1, 2).delta, 1);
  assertEq(pick(1, 2).pct, 10);
});

test("全市场：总览标注实际计价日和净值缺口，不把分类池当定价分母或展示过期比例", () => {
  const previous = { document: globalThis.document, style: globalThis.getComputedStyle, range: state.rangeInfo };
  const desc = {};
  const hosts = { ovKpis: {}, mktSub: {}, mktNote: {}, typeBars: {}, typeEmpty: { querySelector: () => desc } };
  const dates = ["2026-12-16", "2026-12-17"];
  try {
    globalThis.document = { getElementById: (id) => hosts[id] ?? null, documentElement: {} };
    globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
    state.rangeInfo = { ...state.rangeInfo, fromIdx: 0, toIdx: 1, from: dates[0], to: dates[1], days: 2 };
    renderOverview({
      market: {
        dates, asOf: dates[1], total: { scale: [51851.5, null] },
        navCoverage: { date: dates[1], total: { hit: 1689, total: 1729 } },
        byType: [{ type: "旧值", scale: 49479.8 }],
      },
      meta: { counts: { etfs: 1879 }, sourceCoverage: { date: dates[1], shares: { sse: 945, szse: 784 } } }, cats: [], subsReady: true, subs: {}, stats: {},
    });
    assertMatch(hosts.ovKpis.innerHTML, /2026-12-17 净值待补齐/);
    assertMatch(hosts.ovKpis.innerHTML, /1689\/1729/);
    assertMatch(hosts.ovKpis.innerHTML, /最近可用规模/);
    assertMatch(hosts.ovKpis.innerHTML, /截至 2026-12-16/);
    assertMatch(hosts.ovKpis.innerHTML, /上交所份额披露/);
    assertMatch(hosts.ovKpis.innerHTML, /深交所份额披露/);
    assert(!hosts.ovKpis.innerHTML.includes("1879"));
    assert(!hosts.ovKpis.innerHTML.includes("0.00%"));
    assertMatch(hosts.mktSub.textContent, /规模截至 2026-12-16/);
    assertMatch(desc.textContent, /2026-12-17 净值待补齐/);
    assertEq(hosts.typeBars.innerHTML, "");
  } finally {
    state.rangeInfo = previous.range;
    globalThis.document = previous.document;
    globalThis.getComputedStyle = previous.style;
  }
});
