// 下载/导入深交所官方 ETF 历史规模 XLSX，保留原文件供离线验真。
// node scripts/szse-publish.mjs YYYY-MM-DD [--file report.xlsx] [--metadata page1.json]
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fetchSzseHistoryMetadata, sourceDiagnostic } from "../lib/sources.mjs";
import { fetchSzseReport, parseSzseReport, szseReportUrl } from "../lib/szse-report.mjs";
import { projectRoot, isMain } from "../lib/cli.mjs";

const ROOT = projectRoot(import.meta.url);
const DIR = path.join(ROOT, "data", "szse");

export function validDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const d = new Date(date + "T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === date;
}
function failure(code, message, details = {}) {
  return Object.assign(new Error(message), { code, details });
}
function atomicWrite(file, bytes) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, bytes, { flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

// 旧快照不能只加 source 标签就变成已验证文件。
export function validFeed(j, date) {
  if (!j || !validDate(date) || j.date !== date || j.schemaVersion !== 2) return false;
  if (j.source !== "szse" || j.endpoint !== "history-xlsx" || j.unit !== "wan_shares") return false;
  if (!["shares", "wan_shares"].includes(j.sourceUnit)) return false;
  if (!j.shares || typeof j.shares !== "object" || Array.isArray(j.shares)) return false;
  if (!/^[a-f0-9]{64}$/.test(j.rawSha256 ?? "")) return false;
  if (j.rawFile !== "raw/" + date + ".xlsx") return false;
  if (!Number.isFinite(Date.parse(j.fetchedAt ?? ""))) return false;
  const rows = Object.entries(j.shares);
  return rows.length >= 100 && rows.length === j.count && j.recordCount === j.count &&
    rows.every(([c, w]) => /^1\d{5}$/.test(c) && typeof w === "number" && Number.isFinite(w) && w >= 0);
}

/**
 * 指定交易日，不通过上一条数据库记录推算快照数据日期。
 * 网络模式先读官方首页声明的总数，再下载整份 XLSX；两次请求共用一个预算。
 * 文件模式需附官方第一页元数据或显式 expectedCount，可使用正常浏览器导出的原文件。
 */
export async function publishSzse(date, {
  dir = DIR, file = null, metadataFile = null, expectedCount = null,
  budgetMs = Number(process.env.SZSE_BUDGET_MS || 30000), fetchedAt = null,
  fetchMetadata = fetchSzseHistoryMetadata, fetchReport = fetchSzseReport,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!validDate(date)) throw failure("INVALID_DATE", "请明确指定 YYYY-MM-DD 交易日，不能推测快照日期");
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw failure("INVALID_BUDGET", "预算必须是正数");
  const deadline = Date.now() + budgetMs;
  let countEvidence = "caller";
  if (metadataFile) {
    const metaBody = fs.readFileSync(metadataFile, "utf8");
    const meta = await fetchSzseHistoryMetadata(date, {
      fetchImpl: async () => new Response(metaBody, { headers: { "content-type": "application/json" } }),
    });
    if (expectedCount != null && expectedCount !== meta.recordCount) throw failure("COUNT_MISMATCH", "指定条数与官方元数据不一致");
    expectedCount = meta.recordCount;
    countEvidence = "official-json";
  } else if (!file) {
    const meta = await fetchMetadata(date, { budgetMs: Math.min(8000, Math.max(1, deadline - Date.now())), fetchImpl });
    expectedCount = meta.recordCount;
    countEvidence = "official-json";
  }
  if (!Number.isInteger(expectedCount) || expectedCount < 100) {
    throw failure("NO_COVERAGE_BASELINE", "需要完整报表的官方总条数（--metadata 或 --expected-count）");
  }
  fs.mkdirSync(path.join(dir, "raw"), { recursive: true });
  let result;
  if (file) {
    const raw = fs.readFileSync(file);
    result = await parseSzseReport(raw, { date, expectedCount });
    result.fetchedAt = fetchedAt || fs.statSync(file).mtime.toISOString();
    result.endpointUrl = szseReportUrl(date);
    result.inputBytes = raw.length;
    atomicWrite(path.join(dir, "raw", date + ".xlsx"), raw);
  } else {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw failure("BUDGET_EXCEEDED", "官方报表获取总预算耗尽");
    result = await fetchReport(date, {
      budgetMs: remaining, expectedCount, rawDir: path.join(dir, "raw"), fetchImpl,
    });
  }
  const out = {
    ...result, schemaVersion: 2, source: "szse", endpoint: "history-xlsx",
    unit: "wan_shares", recordCount: expectedCount, countEvidence, rawFile: "raw/" + date + ".xlsx",
  };
  if (!validFeed(out, date)) throw failure("INVALID_FEED", "官方报表凭证、日期或数据结构不合格");
  const output = path.join(dir, date + ".json");
  atomicWrite(output, JSON.stringify(out) + "\n");
  return { file: output, date, count: out.count, rawSha256: out.rawSha256 };
}

/** 本地文件与原始 XLSX 按哈希、逐代码数值、日期、单位和总数核验。 */
export async function loadVerifiedSzseFeeds(keep = 10, {
  dir = DIR, from = null, to = null,
  onDiagnostic = (entry) => console.warn("深交所文件", entry.file, entry.error),
} = {}) {
  const out = new Map();
  if (!Number.isInteger(keep) || keep < 0) throw new Error("keep 必须为非负整数");
  if (!fs.existsSync(dir) || keep === 0) return out;
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .filter((f) => (!from || f.slice(0, 10) >= from) && (!to || f.slice(0, 10) <= to)).sort().slice(-keep);
  for (const file of files) {
    try {
      const date = file.slice(0, 10);
      const j = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      if (!validFeed(j, date)) throw failure("INVALID_FEED", "缺少已核验的历史报表凭证，或文件日期/条数不匹配");
      const raw = fs.readFileSync(path.join(dir, "raw", date + ".xlsx"));
      const parsed = await parseSzseReport(raw, { date, expectedCount: j.recordCount });
      if (parsed.rawSha256 !== j.rawSha256 || parsed.sourceUnit !== j.sourceUnit || !isDeepStrictEqual(parsed.shares, j.shares)) {
        throw failure("CONTENT_MISMATCH", "官方原始文件与发布数据不一致");
      }
      out.set(date, { ...j, names: parsed.names });
    } catch (error) {
      onDiagnostic({ file, status: "rejected", error: sourceDiagnostic(error) });
    }
  }
  return out;
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = (name) => {
    const i = args.indexOf(name);
    if (i < 0) return null;
    if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(name + " 缺少值");
    return args[i + 1];
  };
  try {
    const r = await publishSzse(args[0], {
      file: option("--file"), metadataFile: option("--metadata"),
      expectedCount: option("--expected-count") == null ? null : Number(option("--expected-count")),
      fetchedAt: option("--fetched-at"),
    });
    console.log("已发布深交所官方历史报表：" + r.date + "，" + r.count + " 只 → " + path.relative(ROOT, r.file));
  } catch (error) {
    console.error(JSON.stringify({ status: "error", error: sourceDiagnostic(error) }));
    process.exitCode = 1;
  }
}
