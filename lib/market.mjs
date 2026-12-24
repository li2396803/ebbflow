// 仅约束对外展示的规模。份额、交易日轴和库内原始汇总保留。
// 99% 是项目展示策略，不是交易所标准。只数和历史可用规模权重分别检查，
// 以免只缺少一只大型 ETF 或只在某一市场集中缺失时，合计仍显示异常跌幅。
import { LIQUIDATIONS, REVIEWED_THROUGH } from "./liquidation.mjs";
import { roster } from "./roster.mjs";
import { metaGet } from "./db.mjs";

const MIN_NAV_COVERAGE = 0.99;
const r1 = (v) => Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
function publishable(row) {
  if (!Number.isFinite(row?.scale) || !(row.etfs > 0)) return false;
  if (row.nav_etfs == null) return true; // 旧库没有覆盖信息，保持原有历史口径
  return row.nav_etfs / row.etfs >= MIN_NAV_COVERAGE &&
    (row.nav_weight == null || row.nav_weight >= MIN_NAV_COVERAGE);
}

export function readMarketDays(db) {
  const days = new Map();
  for (const row of db.prepare("SELECT date, scope, shares, scale, etfs, nav_etfs, nav_weight FROM market").all()) {
    if (!days.has(row.date)) days.set(row.date, {});
    days.get(row.date)[row.scope] = row;
  }
  for (const day of days.values()) {
    for (const scope of ["SH", "SZ", "ALL"]) {
      const row = day[scope];
      if (row && !publishable(row)) row.scale = null;
    }
    if (day.ALL && (day.SH?.scale == null || day.SZ?.scale == null)) day.ALL.scale = null;
  }
  return days;
}

function coverage(row) {
  return row?.nav_etfs == null ? null : { hit: row.nav_etfs, total: row.etfs, weighted: row.nav_weight };
}

export function buildMarket(db, store) {
  const days = readMarketDays(db);
  const all = [...days.values()];
  if (all.filter((v) => v.ALL).length < 1000 || all.filter((v) => v.SZ?.shares > 0).length < 500) return null;
  const dates = store.dates;
  const asOf = dates.at(-1);
  if (!asOf) return null;
  const last = days.get(asOf);
  const groups = metaGet(db, "pricing:latest");
  const pricing = groups?.date === asOf && groups.money &&
    groups.qdii.total + groups.money.total + groups.other.total === last?.ALL?.etfs &&
    groups.qdii.hit + groups.money.hit + groups.other.hit === last?.ALL?.nav_etfs ? groups : null;
  // 按交易日对齐，不能将某天缺失的值用下一行顶替。
  const series = (scope) => ({
    shares: dates.map((date) => r1(days.get(date)?.[scope]?.shares)),
    scale: dates.map((date) => r1(days.get(date)?.[scope]?.scale)),
    etfs: last?.[scope]?.etfs ?? 0,
  });
  const total = series("ALL");
  // The preview follows the exchanges' raw universe. Keep only confirmed
  // exchange rows as the baseline, including disclosed pre-listing units.
  const officialRows = db.prepare("SELECT code, wan, src FROM share WHERE date=? AND src IN ('sse','szse') ORDER BY code")
    .all(asOf);
  const official = {};
  for (const src of ["sse", "szse"]) {
    const rows = officialRows.filter(r => r.src === src);
    if (rows.length >= 100) official[src] = rows.map(r => [r.code, r.wan]);
  }
  const scaleAsOf = dates.slice().reverse().find((date) => days.get(date)?.ALL?.scale != null) ?? null;
  const byType = last?.ALL?.scale == null ? [] : db
    .prepare("SELECT type, shares, scale, etfs FROM market_type WHERE date=? ORDER BY scale DESC")
    .all(asOf)
    .map((r) => ({ type: r.type, shares: r1(r.shares), scale: r1(r.scale), etfs: r.etfs }));
  return {
    dates, sh: series("SH"), sz: series("SZ"), total, byType, asOf, scaleAsOf, official, pricing,
    roster: roster.map(({code, name, listed, delisted, liquidation, url}) =>
      ({code, name, listed, delisted, liquidation, url})).sort((a,b) =>
      (b.listed || b.delisted || b.liquidation).localeCompare(a.listed || a.delisted || a.liquidation)),
    navCoverage: {
      date: asOf, minimum: MIN_NAV_COVERAGE,
      sh: coverage(last?.SH), sz: coverage(last?.SZ), total: coverage(last?.ALL),
    },
    unit: { shares: "亿份", scale: "亿元" },
    liquidation: {
      from: LIQUIDATIONS[0].from, through: REVIEWED_THROUGH,
      note: `截至 ${REVIEWED_THROUGH} 的历史统计中，${LIQUIDATIONS.length} 只已核实清算的 ETF 从各自公告的清算首日起退出汇总，交易所原始份额记录保留。`,
    },
    note: "按仍在运作的场内 ETF 份额与当日单位净值汇总。沪深任一市场的计价只数或历史规模权重覆盖不足 99% 时，合计规模留空。",
  };
}
