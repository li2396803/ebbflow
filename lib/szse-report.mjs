// 深交所官方 ETF 历史规模：单次 XLSX 下载，逐行核验日期，按表头转换为万份。
import { readSheet } from "read-excel-file/node";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { networkDiagnostic } from "./sources.mjs";

const ORIGIN = "https://www.szse.cn";
const MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const MAX_BYTES = 10 * 1024 * 1024;

function failure(code, message, details = {}) {
  return Object.assign(new Error(message), { code, details });
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function dateCell(value) {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null;
    const iso = value.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : null;
  }
  const text = typeof value === "string" ? value.trim() : "";
  return validDate(text) ? text : null;
}

function numberCell(value) {
  if (!["string", "number"].includes(typeof value)) return null;
  const text = String(value).trim();
  // 不接受 parseFloat("123abc")、空串、任意位置逗号、负数或非有限值。
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(text)) return null;
  const number = Number(text.replace(/,/g, ""));
  return Number.isFinite(number) && number >= 0 && number <= Number.MAX_SAFE_INTEGER ? number : null;
}

function validateOptions(date, expectedCount, minCount) {
  if (!validDate(date)) throw failure("INVALID_DATE", "无效数据日期");
  if (!Number.isInteger(minCount) || minCount < 1) throw failure("INVALID_COVERAGE", "无效最小覆盖数");
  if (expectedCount != null && (!Number.isInteger(expectedCount) || expectedCount < 1)) {
    throw failure("INVALID_COVERAGE", "无效官方记录数");
  }
}

export function szseReportUrl(date) {
  if (!validDate(date)) throw failure("INVALID_DATE", "无效数据日期");
  const url = new URL("/api/report/ShowReport", ORIGIN);
  url.search = new URLSearchParams({ SHOWTYPE: "xlsx", CATALOGID: "scsj_fund_jjgm", TABKEY: "tab1", jjlb: "ETF", txtStart: date, txtEnd: date }).toString();
  return url.href;
}

/** 解析官方报表；expectedCount 可传同日 JSON metadata.recordcount 交叉核对。 */
export async function parseSzseReport(buffer, { date, expectedCount = null, minCount = 100 } = {}) {
  validateOptions(date, expectedCount, minCount);
  if (!Buffer.isBuffer(buffer)) throw failure("INVALID_XLSX", "报表必须为 Buffer");
  if (!buffer.length) throw failure("EMPTY_BODY", "官方报表为空");
  if (buffer.length > MAX_BYTES) throw failure("BODY_TOO_LARGE", "官方报表超过大小限制", { maxBytes: MAX_BYTES });
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw failure("INVALID_XLSX", "响应不是 XLSX 报表");
  }
  let rows;
  try {
    // 先保留原数值字面，再严格解析，避免代码/份额被宽松转换。
    rows = await readSheet(buffer, { parseNumber: (value) => value, trim: false });
  } catch (error) {
    throw failure("INVALID_XLSX", "无法解析官方 XLSX 报表", { causeCode: error?.code ?? error?.name ?? "UNKNOWN" });
  }
  if (!Array.isArray(rows) || !rows.length) throw failure("EMPTY_REPORT", "官方报表没有表头或数据");
  const header = rows[0].map((cell) => String(cell ?? "").replace(/\s/g, "").replace(/（/g, "(").replace(/）/g, ")"));
  const common = ["日期", "基金代码", "基金简称"];
  if (header.length !== 4 || common.some((name) => header.filter((cell) => cell === name).length !== 1)) {
    throw failure("SCHEMA_CHANGED", "官方报表列名或列数发生变化");
  }
  const unitHeader = header.find((cell) => !common.includes(cell));
  const sourceUnit = unitHeader === "基金规模(份)" ? "shares" : unitHeader === "基金规模(万份)" ? "wan_shares" : null;
  if (!sourceUnit) throw failure("UNIT_MISMATCH", "官方报表份额单位未识别");
  const indexes = ["日期", "基金代码", "基金简称", unitHeader].map((name) => header.indexOf(name));
  const shares = {}, names = {};
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row)) throw failure("INVALID_ROW", "官方报表行结构异常", { row: i + 1 });
    if (row.every((value) => value == null || value === "")) continue;
    const actualDate = dateCell(row[indexes[0]]);
    if (actualDate !== date) throw failure("DATE_MISMATCH", "官方报表行日期与目标交易日不符", { row: i + 1, expectedDate: date, actualDate });
    const code = String(row[indexes[1]] ?? "").trim();
    if (!/^1\d{5}$/.test(code)) throw failure("INVALID_ROW", "官方报表含无效深市基金代码", { row: i + 1 });
    if (Object.hasOwn(shares, code)) throw failure("DUPLICATE_CODE", "官方报表基金代码重复", { row: i + 1, code });
    const value = numberCell(row[indexes[3]]);
    if (value == null) throw failure("INVALID_ROW", "官方报表份额不是有效非负数", { row: i + 1, code });
    shares[code] = sourceUnit === "shares" ? value / 10000 : value;
    const name = typeof row[indexes[2]] === "string" ? row[indexes[2]].trim() : "";
    if (name) names[code] = name;
  }
  const count = Object.keys(shares).length;
  if (count < minCount) throw failure("LOW_COVERAGE", "官方报表覆盖不足", { count, minCount });
  if (expectedCount != null && count !== expectedCount) {
    throw failure("COUNT_MISMATCH", "官方报表行数与官方记录数不一致", { count, expectedCount });
  }
  return {
    schemaVersion: 2, date, shares, names, listDates: {}, count, recordCount: count, expectedCount, unit: "wan_shares", sourceUnit,
    source: "szse", endpoint: "history-xlsx", rawSha256: createHash("sha256").update(buffer).digest("hex"),
  };
}

async function readBody(response) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BYTES) throw failure("BODY_TOO_LARGE", "官方报表超过大小限制", { maxBytes: MAX_BYTES });
  if (!response.body) throw failure("EMPTY_BODY", "官方报表响应体为空");
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BYTES) {
        await reader.cancel();
        throw failure("BODY_TOO_LARGE", "官方报表超过大小限制", { maxBytes: MAX_BYTES });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

async function saveRaw(rawDir, date, buffer) {
  await fs.mkdir(rawDir, { recursive: true });
  const file = path.resolve(rawDir, `${date}.xlsx`);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, buffer, { flag: "wx" });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return file;
}

/** 一次请求下载完整报表；不额外配置代理、不增加重试或跨站重定向。 */
export async function fetchSzseReport(date, {
  budgetMs = 12000, fetchImpl = globalThis.fetch, expectedCount = null, minCount = 100, rawDir = null,
} = {}) {
  validateOptions(date, expectedCount, minCount);
  if (!Number.isFinite(budgetMs) || budgetMs <= 0 || budgetMs > 2147483647) throw failure("INVALID_BUDGET", "无效请求预算");
  const endpointUrl = szseReportUrl(date);
  const controller = new AbortController();
  const started = Date.now();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  let result, buffer;
  try {
    const response = await fetchImpl(endpointUrl, {
      signal: controller.signal, redirect: "manual",
      headers: { Accept: MIME, "User-Agent": "Ebbflow-source-diagnostic/1.0", Referer: ORIGIN + "/market/fund/volume/etf/index.html" },
    });
    if (response.status >= 300 && response.status < 400) throw failure("REDIRECT_REJECTED", "官方报表返回重定向", { status: response.status });
    if (!response.ok) throw failure("HTTP_ERROR", `HTTP ${response.status}`, { status: response.status });
    if (response.url && new URL(response.url).origin !== ORIGIN) throw failure("REDIRECT_REJECTED", "官方报表响应来源异常");
    const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== MIME) throw failure("CONTENT_TYPE_MISMATCH", "官方报表响应类型异常", { contentType: contentType.slice(0, 120) });
    buffer = await readBody(response);
    if (controller.signal.aborted) throw failure("BUDGET_EXCEEDED", "官方报表请求预算耗尽");
  } catch (error) {
    const classified = controller.signal.aborted
      ? failure("BUDGET_EXCEEDED", "官方报表请求预算耗尽")
      : error?.code && error?.details ? error : failure("NETWORK_ERROR", "官方报表网络请求失败", networkDiagnostic(error));
    classified.details = { ...classified.details, endpoint: "history-xlsx", date, elapsedMs: Date.now() - started };
    throw classified;
  } finally {
    clearTimeout(timer);
    controller.abort(); // 释放拒绝响应及尚未读取完的请求体。
  }
  result = await parseSzseReport(buffer, { date, expectedCount, minCount });
  const metadata = { fetchedAt: new Date().toISOString(), endpointUrl, inputBytes: buffer.length, elapsedMs: Date.now() - started };
  if (rawDir != null) metadata.rawFile = await saveRaw(rawDir, date, buffer);
  return { ...result, ...metadata };
}

/** 对比经过校验的 JSON 首页和 XLSX，避免完整行数恰好相同的错配。 */
export function checkSzseMetadata(meta, report) {
  if (!meta || meta.date !== report.date) throw failure("DATE_MISMATCH", "官方首页和报表日期不符");
  if (meta.recordCount !== report.count || !Array.isArray(meta.rows) || !meta.rows.length) {
    throw failure("COUNT_MISMATCH", "官方首页缺失或总数与报表不符");
  }
  if (!["shares", "wan_shares"].includes(meta.unit)) throw failure("UNIT_MISMATCH", "官方首页单位异常");
  const clean = (v) => String(v ?? "").replace(/<[^>]+>/g, "").trim();
  for (const row of meta.rows) {
    const code = clean(row.fund_code);
    const value = numberCell(clean(row.current_size));
    const wan = report.shares[code];
    // JSON 的万份字段会截断至两位小数。换算为份后比较，避免边界浮点误差。
    const delta = Math.abs(Math.round(wan * 10000) - Math.round(value * (meta.unit === "shares" ? 1 : 10000)));
    if (row.size_date !== report.date || value == null || !Number.isFinite(wan) ||
        delta >= (meta.unit === "shares" ? 1 : 100)) {
      throw failure("METADATA_MISMATCH", "官方首页与报表的代码或份额不符", { code });
    }
  }
}
