// 用深交所历史规模复核暂停申赎日与上一个交易日。仅复核有公告的两个交易日，
// 已有官方行时不再联网。整表须通过既有完整性、日期、单位及覆盖检查才会写入。
import { recoverSzseOfficial } from "../lib/szse-recovery.mjs";
export async function verifyClosure(db, { budgetMs = 24000, recover = recoverSzseOfficial, log = console.log } = {}) {
  const from = "2026-11-25", to = "2026-11-26";
  const read = () => db.prepare(`
    SELECT s.date,s.wan,s.src,n.nav FROM share s LEFT JOIN nav n USING (code,date)
    WHERE s.code='159822' AND s.date BETWEEN ? AND ? ORDER BY s.date
  `).all(from,to);
  const rows = read();
  if (rows.length === 2 && rows[1].nav == null && rows.some(r => r.src !== "szse") && budgetMs > 0) {
    const result = await recover(db, { from, to, budgetMs: Math.min(24000,budgetMs) });
    log("CLOSURE SZSE", JSON.stringify(result.attempts.map(a => [a.date,a.status,a.code || a.error?.code])));
  }
  log("CLOSURE SHARES", JSON.stringify(read()));
}
