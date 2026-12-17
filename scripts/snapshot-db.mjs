// 使用 SQLite 一致读快照，而不是压缩一个可能正在写入的数据库文件。
import { DatabaseSync } from "node:sqlite";
import { isMain } from "../lib/cli.mjs";

export function checkDbIntegrity(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const result = db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check;
    if (result !== "ok") throw new Error(`SQLite 完整性检查失败：${result ?? "无返回"}`);
  } finally {
    db.close();
  }
}

export function snapshotDb(source, destination) {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.prepare("VACUUM INTO ?").run(destination);
  } finally {
    db.close();
  }
  checkDbIntegrity(destination);
}

if (isMain(import.meta.url)) {
  const [first, second, ...extra] = process.argv.slice(2);
  try {
    if (!first || !second || extra.length) throw new Error("用法：snapshot-db.mjs <源库> <快照路径> 或 snapshot-db.mjs --check <数据库>");
    if (first === "--check") checkDbIntegrity(second);
    else snapshotDb(first, second);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
