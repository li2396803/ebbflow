// The job owns the only writer. Nothing after this step may write to etf.db before cache/save.
import { copyFileSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

function verifyCopy(file, date) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") {
      throw Error("SQLite 主文件结构异常");
    }
    for (const table of ["share", "nav", "quote", "dayinfo", "fund"]) {
      if (!db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) throw Error(`缺少 ${table} 数据`);
    }
    // Rebuild replaces all three tables. Raw data may be newer than the accepted trading axis.
    for (const table of ["market", "series", "series_v2"]) {
      const filter = table === "market" ? " WHERE scope='ALL'" : "";
      if (db.prepare(`SELECT MAX(date) AS last FROM ${table}${filter}`).get()?.last !== date) {
        throw Error(`${table} 交易日与发布清单不一致`);
      }
    }
  } finally {
    db.close();
  }
}

export function checkpointCache(file, date) {
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date) throw Error("无效的发布日期");
  const source = lstatSync(file);
  if (!source.isFile() || !source.size) throw Error("SQLite 主文件无效");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 1500");
    const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (row?.busy !== 0 || row.log > 0 || row.checkpointed > 0) throw Error("WAL 未完整合并");
  } finally {
    db.close();
  }

  // A check on the live connection alone could read a WAL that actions/cache does not save.
  const dir = mkdtempSync(join(tmpdir(), "ebbflow-restore-"));
  try {
    const copy = join(dir, "etf.db");
    copyFileSync(file, copy);
    verifyCopy(copy, date);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { lastTradeDate } = JSON.parse(readFileSync("site/data/meta.json", "utf8"));
  checkpointCache("data/etf.db", lastTradeDate);
  console.log("SQLite 主文件独立恢复检查通过", lastTradeDate);
}
