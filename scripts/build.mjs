// 只用本地数据重建站点（不联网）
// 冷启动：若本地还没 SQLite 缓存，用仓库自带的 data/series.json 引导出一个可展示的站点
import fs from "node:fs";
import path from "node:path";
import { openDb, dbStats, putSeries, metaSet } from "../lib/db.mjs";
import { projectRoot, readJsonFile, runLocalBin } from "../lib/cli.mjs";
import { buildSite } from "../lib/build/site.mjs";
import { rebuild } from "../lib/pipeline.mjs";

const ROOT = projectRoot(import.meta.url);
// 前端构建：把 web/ 打成带哈希的产物（SKIP_VITE=1 可跳过，只重建数据）
if (process.env.SKIP_VITE !== "1") {
  try {
    runLocalBin(ROOT, "vite", ["build", "--logLevel", "warn"]);
  } catch (e) {
    // 默认失败即中止：静默回退会让线上发布「未打包版」，很难被发现
    console.error("前端构建失败：", e?.message || e);
    if (process.env.ALLOW_NO_VITE !== "1") process.exit(1);
    console.error("ALLOW_NO_VITE=1：回退到 web/ 源码目录继续构站");
  }
}

const db = openDb();
let s = dbStats(db);

if (!s.series && fs.existsSync(path.join(ROOT, "data", "series.json"))) {
  const legacy = readJsonFile(path.join(ROOT, "data", "series.json"));
  const rows = [];
  for (const [sub, vals] of Object.entries(legacy.subs)) {
    for (let i = 0; i < legacy.dates.length; i++) if (vals[i] != null) rows.push([sub, legacy.dates[i], vals[i]]);
  }
  putSeries(db, rows);
  for (const d of legacy.dates) db.prepare("INSERT OR IGNORE INTO dayinfo(date, has_sse) VALUES(?, 1)").run(d);
  metaSet(db, "bootstrappedFrom", "data/series.json");
  console.log(`冷启动：已用 data/series.json 引导 ${rows.length} 条序列（${legacy.dates.length} 个交易日）`);
  s = dbStats(db);
}

if (!s.days && !s.series) {
  console.error("没有可用数据：请先运行 npm run update（联网抓取）或 npm run backfill（全量回补）");
  process.exit(1);
}
// Rebuild the derived tables in the local cache copy on standalone releases.
// A restored database can predate changes to the ETF roster and trading dates.
if (process.env.GITHUB_ACTIONS === "true" && process.env.SKIP_VITE !== "1" && s.marketDays >= 1000 && s.rows && s.navRows) {
  const stats = rebuild(db);
  if (!stats.v2 || stats.v2.error || stats.v2.skipped) throw Error("双口径名录重算失败");
}
const info = buildSite(db);
console.log("站点已重建：", info);
