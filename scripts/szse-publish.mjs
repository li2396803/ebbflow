// 在国内网络下抓深交所快照，落成小文件供云端使用（云端 runner 在境外，被 szse.cn 拦截）。
// 用法：node scripts/szse-publish.mjs [YYYY-MM-DD]   （省略则抓最新报告日；给日期则走历史接口）
import fs from "node:fs";
import path from "node:path";
import { fetchSzseSnapshot, fetchSzseHistory, sourceDiagnostic } from "../lib/sources.mjs";
import { projectRoot, isMain } from "../lib/cli.mjs";
import { openDb, prevTradingDate } from "../lib/db.mjs";

const ROOT = projectRoot(import.meta.url);
const DIR = path.join(ROOT, "data", "szse");

/** 抓某日（或不传则最新）的深市份额，写入 data/szse/<date>.json */
export async function publishSzse(date) {
  const budgetMs = Number(process.env.SZSE_BUDGET_MS || 120000);
  let dataDate = date || null;
  let result;
  let endpoint = "history";
  if (date) {
    if (!validDate(date)) throw new Error("无效交易日");
    result = await fetchSzseHistory(date, { budgetMs });
  } else {
    endpoint = "snapshot";
    result = await fetchSzseSnapshot({ budgetMs });
    const db = openDb();
    try { dataDate = prevTradingDate(db, result.reportDate || result.date); }
    finally { db.close(); }
  }
  const shares = result?.shares;
  const out = { date: dataDate, count: Object.keys(shares ?? {}).length, shares,
    source: "szse", endpoint, reportDate: result?.reportDate ?? null,
    fetchedAt: new Date().toISOString(), unit: "wan_shares" };
  if (!validFeed(out, dataDate)) throw new Error("深交所数据日期或覆盖不合格");
  fs.mkdirSync(DIR, { recursive: true });
  const file = path.join(DIR, `${out.date}.json`);
  const tmp = file + "." + process.pid + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(out) + "\n", { flag: "wx" });
    fs.renameSync(tmp, file);
  } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  return { file, date: out.date, count: out.count };
}

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) return false;
  const d = new Date(date + "T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === date;
}
export function validFeed(j, date) {
  if (!j || !validDate(date) || j.date !== date || !j.shares || Array.isArray(j.shares)) return false;
  if (j.source != null && j.source !== "szse") return false;
  if (j.unit != null && j.unit !== "wan_shares") return false;
  const rows = Object.entries(j.shares);
  return rows.length >= 100 && rows.length === j.count &&
    rows.every(([c, w]) => /^\d{6}$/.test(c) && Number.isFinite(w) && w >= 0);
}
/** 读取最近 N 个文件；不删除历史审计资料。 */
export function loadSzseFeeds(keep = 10) {
  const map = new Map();
  if (!fs.existsSync(DIR)) return map;
  const files = fs.readdirSync(DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  for (const f of files.slice(-Math.max(1, keep))) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"));
      if (!validFeed(j, f.slice(0, -5))) throw new Error("文件日期或覆盖不合格");
      map.set(j.date, j.shares);
    } catch (e) { console.warn("深交所文件", f, sourceDiagnostic(e)); }
  }
  return map;
}

if (isMain(import.meta.url)) {
  const arg = process.argv[2];
  const r = await publishSzse(arg);
  console.log(`已发布深交所快照：${r.date}，${r.count} 只 → ${path.relative(ROOT, r.file)}`);
}
