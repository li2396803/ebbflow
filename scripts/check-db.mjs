// 快速检查即将恢复或发布的 SQLite 文件。只读，不创建或更改数据库。
import { DatabaseSync } from "node:sqlite";

const file = process.argv[2];
if (!file) throw new Error("用法：node scripts/check-db.mjs <数据库文件>");
const db = new DatabaseSync(file, { readOnly: true });
try {
  const row = db.prepare("PRAGMA quick_check(1)").get();
  if (row?.quick_check !== "ok") throw new Error(`SQLite 完整性检查失败：${row?.quick_check || "无结果"}`);
  const sources = db.prepare("SELECT 1 FROM share LIMIT 1").get();
  if (!sources) throw new Error("SQLite 缺少份额数据");
  // PR-only impact check on the restored read-only copy. Only aggregate counts, no balances or raw data.
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    const { loadUniverse } = await import("../lib/universe.mjs");
    const { roster } = await import("../lib/roster.mjs");
    const verified = new Set(roster.map(r => r.code));
    const all = new Set([...loadUniverse().ALL_CODES,...loadUniverse({taxonomy:"v2"}).ALL_CODES]);
    const rows = db.prepare(`
      SELECT s.code, s.date, s.src, f.list_date, n.nav>0 priced, q.close>0 traded
      FROM fund f JOIN share s ON s.code=f.code AND s.date<f.list_date
      JOIN market m ON m.date=s.date AND m.scope='ALL'
      LEFT JOIN nav n ON n.code=s.code AND n.date=s.date
      LEFT JOIN quote q ON q.code=s.code AND q.date=s.date
      WHERE f.list_date IS NOT NULL AND s.wan>0 AND s.src IN ('sse','szse','ts')
        AND (f.name LIKE '%ETF%' OR f.type LIKE '%ETF%') ORDER BY s.date DESC
    `).all().filter(r => all.has(r.code) && !verified.has(r.code) &&
      /^\d{4}-\d\d-\d\d$/.test(r.list_date) && Number.isFinite(Date.parse(r.list_date)));
    const group = subset => ({codes:new Set(subset.map(r=>r.code)).size, rows:subset.length,
      priced:subset.filter(r=>r.priced).length, traded:subset.filter(r=>r.traded).length,
      gapOver7d:subset.filter(r=>Date.parse(r.list_date)-Date.parse(r.date)>7*86400000).length,
      recent:subset.filter(r=>r.date>="2026-11-01").length});
    console.log("LISTING IMPACT", JSON.stringify(Object.fromEntries(["sse","szse","ts"].map(src =>
      [src,group(rows.filter(r=>r.src===src))]))));
    const { tradingDates } = await import("../lib/db.mjs");
    const { loadShares,filterIsolated,officialCountsFromShares,resolveMarketModes,matchesShareMode } = await import("../lib/invariants.mjs");
    const dates = tradingDates(db);
    const filtered = filterIsolated(loadShares(db, dates), dates);
    const modes = resolveMarketModes({ dates, official:officialCountsFromShares(filtered), db });
    const eligible = rows.filter(r => matchesShareMode(r.code,filtered.get(r.date)?.get(r.code),modes.get(r.date)));
    const priced = eligible.filter(r=>r.priced);
    const conflict = db.prepare("SELECT COUNT(DISTINCT f.code) n FROM fund f WHERE f.list_date IS NOT NULL AND f.name LIKE '%ETF%' AND EXISTS(SELECT 1 FROM quote q WHERE q.code=f.code AND q.date<f.list_date AND q.close>0)").get().n;
    console.log("LISTING APPLIED",JSON.stringify({effective:group(eligible), priced:group(priced), conflict, last:eligible[0]?.date}));
    const samples=[...new Map(priced.map(r=>[r.code,r])).values()].slice(0,8);
    console.log("LISTING NOTICE CHECK",JSON.stringify(samples.map(r=>[r.code,r.date,r.list_date])));
  }
  console.log("SQLite 完整性检查通过");
} finally {
  db.close();
}
