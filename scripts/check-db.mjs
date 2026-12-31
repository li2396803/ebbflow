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
  // PR 只读回放：对比已知代码和独立验真的 12/30 ETF 名单，仅输出汇总。
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    const { knownSzseRows } = await import("../lib/szse-coverage.mjs");
    const { createHash } = await import("node:crypto");
    const codes = knownSzseRows(db,"2026-12-30").map(r=>r.code);
    const sorted = [...new Set([...codes, "158092", "158102"])].sort();
    const matches = createHash("sha256").update(sorted.join(",")).digest("hex") ===
      "53c5a560e51fc70eff153fdfb3609407fb4264b9c6a25b95c43894b09ced1f12";
    console.log("SZSE replay", JSON.stringify({known:codes.length, total:sorted.length, matches}));
  }
} finally {
  db.close();
}
