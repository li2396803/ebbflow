// 只读回放。仅报告实际未发布规模的交易日，使用重算时已经过来源与连续性筛选的成分。
import { readMarketDays } from "../lib/market.mjs";

export function reportGaps(db, missing, log = console.log) {
  const market = readMarketDays(db);
  const dates = [...market.keys()].sort();
  const recent = new Set(dates.slice(-20));
  const details = new Map(db.prepare("SELECT code,name,list_date FROM fund").all().map(r => [r.code,r]));
  const top = new Map();
  const last = new Map();
  for (const { date, code, market: scope, previous, src } of missing) {
    if (market.get(date)?.[scope]?.scale != null) continue;
    const fund = details.get(code);
    if (recent.has(date)) {
      if (!last.has(date)) last.set(date, []);
      last.get(date).push({ code, previous });
      continue;
    }
    const row = top.get(code) ?? { code, name: fund?.name, n: 0, from: date, preListing: 0, peak: 0, src };
    row.n++;
    row.to = date;
    if (fund?.list_date && date < fund.list_date) row.preListing++;
    row.peak = Math.max(row.peak, Math.round(previous));
    top.set(code, row);
  }
  const gaps = dates.filter(d => market.get(d).ALL?.scale == null);
  log("NAV GAPS", JSON.stringify({ count: gaps.length, first: gaps[0], last: gaps.at(-1), historicalCodes: top.size }));
  for (const d of new Set([gaps[0], gaps[Math.floor(gaps.length / 2)], ...last.keys()])) {
    if (!d) continue;
    const codes = (last.get(d) ?? []).sort((a,b) => b.previous - a.previous).map(r => r.code);
    log("NAV DAY", d, JSON.stringify(["SH","SZ"].map(k => {
      const r = market.get(d)[k];
      return [k,r?.nav_etfs,r?.etfs,r?.nav_weight];
    })), codes.length, codes.slice(0, 60).join(","));
  }
  for (const row of [...top.values()].sort((a,b) => b.n-a.n || b.peak-a.peak).slice(0, 25)) {
    log("NAV HISTORY", JSON.stringify(row));
  }
}
