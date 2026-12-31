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
  console.log("SQLite 完整性检查通过");
  // PR 临时诊断。仅读恢复副本的分组计数，不输出基金清单、份额或净值。
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    const rows = db.prepare(`
      SELECT substr(s.code,1,3) AS prefix, s.src,
        CASE WHEN f.name LIKE '%ETF%' OR f.type LIKE '%ETF%' THEN 'ETF'
             WHEN f.name LIKE '%REIT%' OR f.type LIKE '%REIT%' THEN 'REIT'
             WHEN f.name LIKE '%LOF%' OR f.type LIKE '%LOF%' THEN 'LOF'
             WHEN f.code IS NULL THEN 'unknown' ELSE 'other' END AS category,
        count(*) AS n, count(distinct f.code) AS named,
        sum(CASE WHEN f.market='SZ' THEN 1 ELSE 0 END) AS sz
      FROM share s LEFT JOIN fund f ON f.code=s.code
      WHERE s.date=? AND s.code GLOB '1[0-9][0-9][0-9][0-9][0-9]'
      GROUP BY prefix, s.src, category ORDER BY prefix, s.src, category
    `).all("2026-12-30");
    console.log("SZSE universe audit", JSON.stringify(rows));
  }
} finally {
  db.close();
}
