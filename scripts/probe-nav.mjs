// 仅由生产回放工作流在临时数据库中运行，不保存缓存。无需任何上游凭据。
import { openDb } from "../lib/db.mjs";
import { recoverQdii } from "../lib/qdii-nav.mjs";
import { verifyClosure } from "./verify-closure.mjs";
const db = openDb();
try {
  await verifyClosure(db);
  const result = await recoverQdii(db, { includeBacklog: true });
  console.log("QDII REPLAY", JSON.stringify(result));
} finally { db.close(); }
