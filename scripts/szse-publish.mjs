// 下载/导入深交所官方 ETF 历史规模 XLSX，保留原文件供离线验真。
// node scripts/szse-publish.mjs YYYY-MM-DD [--file report.xlsx] [--metadata page1.json]
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fetchSzseHistoryMetadata, sourceDiagnostic } from "../lib/sources.mjs";
import { checkSzseMetadata, fetchSzseReport, parseSzseReport, szseReportUrl } from "../lib/szse-report.mjs";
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
function readMetadata(date, file) {
  const body = fs.readFileSync(file, "utf8");
  return fetchSzseHistoryMetadata(date, { fetchImpl: async () => new Response(body) });
}

function checkReceipt(receipt, feed) {
  if (receipt?.date !== feed.date || receipt.url !== feed.endpointUrl || receipt.bytes !== feed.inputBytes ||
      receipt.sha256 !== feed.rawSha256 || receipt.fetchedAt !== feed.fetchedAt ||
      (receipt.status != null && receipt.status !== 200)) {
    throw failure("RECEIPT_MISMATCH", "下载收据与原始文件或发布凭证不符");
  }
}

// 同日互斥。先在同一文件系统暂存并验证，最后替换清单。普通写入失败恢复全部已替换项。
function commitArchive(dir, stage, date) {
  const lock = path.join(dir, date + ".publish.tmp");
  fs.mkdirSync(lock);
  const changed = [];
  try {
    for (const suffix of [".xlsx", ".metadata.json", ".receipt.json", ".json"]) {
      const file = date + suffix;
      const target = path.join(dir, suffix === ".json" ? "" : "raw", file);
      const next = path.join(stage, file);
      const backup = path.join(lock, file);
      const exists = fs.existsSync(target);
      if (exists) fs.copyFileSync(target, backup);
      if (fs.existsSync(next)) fs.renameSync(next, target);
      else if (exists) fs.unlinkSync(target); // 新一轮未生成的旧收据或元数据不得混用。
      changed.push({ target, backup, exists });
    }
  } catch (error) {
    for (const { target, backup, exists } of changed.reverse()) {
      if (exists) fs.renameSync(backup, target);
      else fs.rmSync(target, { force: true });
    }
    fs.rmSync(lock, { recursive: true });
    throw error;
  }
  fs.rmSync(lock, { recursive: true });
}

// 旧快照不能只加 source 标签就变成已验证文件。
export function validFeed(j, date) {
  if (!j || !validDate(date) || j.date !== date || j.schemaVersion !== 2) return false;
  if (j.source !== "szse" || j.endpoint !== "history-xlsx" || j.unit !== "wan_shares") return false;
  if (!["shares", "wan_shares"].includes(j.sourceUnit)) return false;
  if (!j.shares || typeof j.shares !== "object" || Array.isArray(j.shares)) return false;
  if (!/^[a-f0-9]{64}$/.test(j.rawSha256 ?? "")) return false;
  if (j.rawFile !== "raw/" + date + ".xlsx") return false;
  if (typeof j.fetchedAt !== "string" || !Number.isFinite(Date.parse(j.fetchedAt))) return false;
  if (j.endpointUrl !== szseReportUrl(date) || j.expectedCount !== j.count ||
      !Number.isSafeInteger(j.inputBytes) || j.inputBytes < 1 ||
      !["official-json", "caller"].includes(j.countEvidence)) return false;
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
  let meta = null;
  if (metadataFile) meta = await readMetadata(date, metadataFile);
  else if (!file) meta = await fetchMetadata(date, { budgetMs: Math.min(8000, Math.max(1, deadline - Date.now())), fetchImpl });
  if (meta) {
    if (expectedCount != null && expectedCount !== meta.recordCount) throw failure("COUNT_MISMATCH", "指定条数与官方元数据不一致");
    expectedCount = meta.recordCount;
  }
  if (!Number.isInteger(expectedCount) || expectedCount < 100) {
    throw failure("NO_COVERAGE_BASELINE", "需要完整报表的官方总条数（--metadata 或 --expected-count）");
  }
  fs.mkdirSync(path.join(dir, "raw"), { recursive: true });
  const stage = fs.mkdtempSync(path.join(dir, ".szse-"));
  const save = (suffix, value) => fs.writeFileSync(path.join(stage, date + suffix), JSON.stringify(value) + "\n");
  try {
    let result;
    if (file) {
      const raw = fs.readFileSync(file);
      result = await parseSzseReport(raw, { date, expectedCount });
      result.fetchedAt = fetchedAt || fs.statSync(file).mtime.toISOString();
      result.endpointUrl = szseReportUrl(date);
      result.inputBytes = raw.length;
      fs.writeFileSync(path.join(stage, date + ".xlsx"), raw);
    } else {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw failure("BUDGET_EXCEEDED", "官方报表获取总预算耗尽");
      result = await fetchReport(date, { budgetMs: remaining, expectedCount, rawDir: stage, fetchImpl });
      save(".receipt.json", {
        date, url: result.endpointUrl, bytes: result.inputBytes, sha256: result.rawSha256,
        fetchedAt: result.fetchedAt, ms: result.elapsedMs,
      });
    }
    if (meta) {
      checkSzseMetadata(meta, result);
      save(".metadata.json", [{ metadata: meta.metadata, data: meta.rows }]);
    }
    const out = {
      ...result, schemaVersion: 2, source: "szse", endpoint: "history-xlsx",
      unit: "wan_shares", recordCount: expectedCount, countEvidence: meta ? "official-json" : "caller",
      rawFile: "raw/" + date + ".xlsx",
    };
    if (!validFeed(out, date) || fs.statSync(path.join(stage, date + ".xlsx")).size !== out.inputBytes) {
      throw failure("INVALID_FEED", "官方报表凭证、日期或数据结构不合格");
    }
    save(".json", out);
    commitArchive(dir, stage, date);
    return { file: path.join(dir, date + ".json"), date, count: out.count, rawSha256: out.rawSha256 };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** 本地文件与原始 XLSX 按哈希、逐代码数值、日期、单位和总数核验。 */
export async function loadVerifiedSzseFeeds(keep = 10, {
  dir = DIR, from = null, to = null, requireOfficialMetadata = false,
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
      if (requireOfficialMetadata && j.countEvidence !== "official-json") {
        throw failure("OFFICIAL_METADATA_REQUIRED", "人工基准仅供复核，自动入库需要官方首页");
      }
      const base = path.join(dir, "raw", date);
      const raw = fs.readFileSync(base + ".xlsx");
      const parsed = await parseSzseReport(raw, { date, expectedCount: j.recordCount });
      if (raw.length !== j.inputBytes || parsed.rawSha256 !== j.rawSha256 || parsed.sourceUnit !== j.sourceUnit || !isDeepStrictEqual(parsed.shares, j.shares)) {
        throw failure("CONTENT_MISMATCH", "官方原始文件与发布数据不一致");
      }
      if (j.countEvidence === "official-json") {
        checkSzseMetadata(await readMetadata(date, base + ".metadata.json"), parsed);
      }
      if (fs.existsSync(base + ".receipt.json")) {
        checkReceipt(JSON.parse(fs.readFileSync(base + ".receipt.json", "utf8")), j);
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
