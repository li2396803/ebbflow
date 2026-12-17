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
} finally {
  db.close();
}
