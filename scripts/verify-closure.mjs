// 取两天经首页与完整 XLSX 核对的原始份数。只记录该标的核验证据，
// 不替换原始份额，不把某只基金的证据当作整日交易所覆盖证明。
import { fetchVerifiedSzseReport } from "../lib/szse-recovery.mjs";
import { metaSet } from "../lib/db.mjs";
export async function verifyClosure(db, { budgetMs = 24000, fetchReport = fetchVerifiedSzseReport, log = console.log } = {}) {
  const from = "2026-11-25", to = "2026-11-26";
  const rows = db.prepare(`
    SELECT s.date,s.wan,s.src,n.nav FROM share s LEFT JOIN nav n USING (code,date)
    WHERE s.code='159822' AND s.date BETWEEN ? AND ? ORDER BY s.date
  `).all(from,to);
  if (rows.length !== 2 || rows[1].nav != null || !(budgetMs > 0)) return;
  log("CLOSURE SHARES", JSON.stringify(rows));
  const deadline = Date.now() + Math.min(24000,budgetMs);
  const pair = [];
  for (const date of [from,to]) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    let report;
    try { report = await fetchReport(date, { budgetMs: Math.min(12000,remaining), minCount: 100 }); }
    catch(e) {
      log("CLOSURE SZSE",date,e.code ?? "ERROR");
      return;
    }
    const raw = report?.shares?.["159822"] * 10000;
    const shares = Math.round(raw);
    if (report?.date !== date || report.source !== "szse" || report.endpoint !== "history-xlsx" ||
        report.sourceUnit !== "shares" || report.unit !== "wan_shares" || report.count !== report.expectedCount ||
        !(report.count >= 100) || !/^[a-f0-9]{64}$/.test(report.rawSha256) ||
        !Number.isSafeInteger(shares) || shares <= 0 || Math.abs(raw-shares) > 1e-5) return;
    pair.push({ date, shares, hash: report.rawSha256 });
  }
  metaSet(db,"szse:holiday:159822:2026-11-26",pair);
  log("CLOSURE SZSE EXACT",JSON.stringify(pair));
}
