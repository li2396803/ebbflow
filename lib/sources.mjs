// 交易所公开接口
//  · 上交所：ETF 规模（基金份额，万份）支持按 STAT_DATE 回溯任意历史交易日
//  · 深交所：按日 ETF 规模用于独立校验；基金列表快照仅保留诊断用途。
import { isIP } from "node:net";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36";

export function sourceDiagnostic(e) {
  return { code: e?.code ?? e?.cause?.code ?? "UNKNOWN",
    message: String(e?.message ?? e).slice(0, 300),
    ...(e?.details ?? {}) };
}

/** 有界连接诊断；不复制可能包含 URL、代理凭证的 message/stack/headers。 */
export function networkDiagnostic(error, {
  redactAddresses = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]
    .some(key => Boolean(process.env[key])),
} = {}) {
  const token = value => typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : null;
  const seen = new Set();
  let remaining = 8;
  const describe = (value, depth = 0) => {
    if (!value || typeof value !== "object" || seen.has(value)) return {};
    seen.add(value);
    const out = {};
    for (const key of ["name", "code", "syscall"]) {
      const safe = token(value[key]);
      if (safe) out[key] = safe;
    }
    if (typeof value.address === "string" && isIP(value.address)) {
      // 已配置代理时无法可靠区分最终目标与代理连接，统一遮蔽地址。
      out.address = redactAddresses ? "[redacted]" : value.address;
    }
    if (Number.isInteger(value.port) && value.port > 0 && value.port <= 65535) out.port = value.port;
    if (depth < 2) {
      if (Array.isArray(value.errors)) {
        out.errors = [];
        for (const entry of value.errors) {
          if (remaining <= 0) break;
          remaining--;
          out.errors.push(describe(entry, depth + 1));
        }
        if (value.errors.length > out.errors.length) out.errorsTruncated = value.errors.length - out.errors.length;
      }
      if (value.cause && value.cause !== value) out.cause = describe(value.cause, depth + 1);
    } else if (value.cause || value.errors?.length) out.truncated = true;
    return out;
  };
  return { causeCode: token(error?.cause?.code) ?? token(error?.code), cause: describe(error?.cause ?? error) };
}

function failure(code, message, details = {}) {
  return Object.assign(new Error(message), { code, details });
}
async function getJson(url, headers, tries = 4, { deadline = Infinity, fetchImpl = globalThis.fetch } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw failure("BUDGET_EXCEEDED", "请求总预算耗尽");
    const ctl = new AbortController();
    const timeoutCode = remaining <= 30000 ? "BUDGET_EXCEEDED" : "REQUEST_TIMEOUT";
    const t = setTimeout(() => ctl.abort(failure(timeoutCode,
      timeoutCode === "BUDGET_EXCEEDED" ? "请求总预算耗尽" : "请求超时")), Math.min(30000, remaining));
    try {
      const origin = new URL(url).origin;
      const res = await fetchImpl(url, { headers, signal: ctl.signal, redirect: "manual" });
      if ((res.status >= 300 && res.status < 400) ||
        (res.url && new URL(res.url).origin !== origin)) {
        await res.body?.cancel();
        throw failure("REDIRECT_REJECTED", "官方 JSON 返回重定向或来源不符", { status: res.status });
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw failure("HTTP_ERROR", `HTTP ${res.status}`, { status: res.status });
      }
      const body = await res.text();
      if (Date.now() >= deadline) throw failure("BUDGET_EXCEEDED", "读取响应体时总预算耗尽");
      if (!body.trim()) throw failure("EMPTY_BODY", "响应体为空");
      try { return JSON.parse(body); }
      catch { throw failure("INVALID_JSON", "响应不是 JSON"); }
    } catch (e) {
      lastErr = ctl.signal.aborted
        ? ctl.signal.reason
        : e?.details ? e : failure("NETWORK_ERROR", "官方接口网络请求失败", networkDiagnostic(e));
    } finally { clearTimeout(t); }
    if (["EMPTY_BODY", "INVALID_JSON", "BUDGET_EXCEEDED", "REDIRECT_REJECTED"].includes(lastErr.code) ||
        [400, 401, 403, 404, 429].includes(lastErr.details?.status)) throw lastErr;
    if (i + 1 < tries) await new Promise(r => setTimeout(r, Math.min(400 * (i + 1), Math.max(0, deadline - Date.now()))));
  }
  throw lastErr;
}

const strip = (s) => String(s ?? "").replace(/<[^>]+>/g, "").trim();
const label = (s) => strip(s).replace(/\s+/g, "").replace(/（/g, "(").replace(/）/g, ")");

function validDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const value = new Date(date + "T00:00:00Z");
  return Number.isFinite(value.getTime()) && value.toISOString().slice(0, 10) === date;
}

function checkDate(date) {
  if (!validDate(date)) throw failure("INVALID_DATE", "无效交易日", { date });
}

function integer(value) {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return NaN;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : NaN;
}

function shareValue(value, details) {
  // 不接受 parseFloat 的部分匹配（如 123abc），也不把空字符串/null 当作零。
  const raw = typeof value === "string" ? strip(value) : value;
  if (typeof raw !== "number" &&
      !(typeof raw === "string" && /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(raw))) {
    throw failure("INVALID_ROW", "基金规模不是合法数值", details);
  }
  const result = Number(typeof raw === "string" ? raw.replace(/,/g, "") : raw);
  if (!Number.isFinite(result) || result < 0) throw failure("INVALID_ROW", "基金规模必须为有限非负数", details);
  return result;
}

// 1105 基金列表会在规模列的提示文字中附带规模日。只识别已核实的原文，
// 不把报表日期当作规模日，也不放宽按日历史报表 current_size 的单位规则。
function snapshotHeading(meta) {
  const column = label(meta?.cols?.dqgm);
  const m = /^(当前规模\((?:万份|份)\))(?:该字段T日晚间更新的T日规模仅供参考[，,]以T\+1日早间更新的T日规模为准)?\((\d{4}-\d{2}-\d{2})\)$/.exec(column);
  if (m) checkDate(m[2]);
  return { name: m?.[1] ?? column, sizeDate: m?.[2] ?? null };
}

function sizeUnit(meta, field) {
  const name = field === "dqgm" ? snapshotHeading(meta).name : label(meta?.cols?.[field]);
  const pattern = field === "current_size" ? /^基金规模\((万份|份)\)$/ : /^当前规模\((万份|份)\)$/;
  const match = pattern.exec(name);
  if (!match) throw failure("UNIT_MISMATCH", "官方规模列单位缺失或不受支持", { field, column: name });
  return match[1] === "万份" ? "wan_shares" : "shares";
}

function pagination(meta, page) {
  const pageCount = integer(meta.pagecount), recordCount = integer(meta.recordcount);
  const pageSize = integer(meta.pagesize), pageNo = integer(meta.pageno);
  if (!Number.isInteger(pageCount) || pageCount < 0 || pageCount > 300 ||
      !Number.isInteger(recordCount) || recordCount < 0 ||
      !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 10000 ||
      !Number.isInteger(pageNo) || pageNo !== page ||
      (recordCount > 0 && pageCount !== Math.ceil(recordCount / pageSize)) ||
      (recordCount === 0 && (pageCount > 1 || page !== 1))) {
    throw failure("INVALID_PAGINATION", "官方分页元数据异常", { page, pageNo, pageCount, recordCount, pageSize });
  }
  return { pageCount, recordCount, pageSize };
}

function checkHistorySchema(meta, date) {
  if (label(meta?.cols?.size_date) !== "日期" || label(meta?.cols?.fund_code) !== "基金代码" ||
      label(meta?.cols?.security_short_name) !== "基金简称") {
    throw failure("SCHEMA_CHANGED", "历史规模列结构异常");
  }
  // 官方查询条件有回显时一并核验，防止服务端忽略筛选条件。
  if (Array.isArray(meta.conditions)) {
    for (const condition of meta.conditions) {
      const expected = condition.name === "jjlb" ? "ETF" :
        ["txtStart", "txtEnd"].includes(condition.name) ? date : undefined;
      if (expected !== undefined && condition.defaultValue !== expected) {
        throw failure("DATE_MISMATCH", "官方查询条件与请求不一致", { field: condition.name, expected, actual: condition.defaultValue });
      }
    }
  }
}

function checkSzseRows(rows, { date, snapshot, seen, page }) {
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw failure("INVALID_ROW", "官方数据行结构异常", { page, row: index + 1 });
    }
    const code = strip(snapshot ? row.sys_key : row.fund_code);
    const details = { page, row: index + 1, code };
    if (!/^1\d{5}$/.test(code)) throw failure("INVALID_ROW", "非深市基金代码", details);
    if (seen.has(code)) throw failure("DUPLICATE_CODE", "同日官方数据存在重复基金代码", details);
    seen.add(code);
    if (!snapshot && row.size_date !== date) {
      throw failure("DATE_MISMATCH", "官方数据日期与请求不一致", { ...details, expected: date, actual: row.size_date ?? null });
    }
    shareValue(snapshot ? row.dqgm : row.current_size, details);
  }
}

async function szsePages(base, headers, { budgetMs, fetchImpl, date, snapshot = false, firstPageOnly = false }) {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw failure("INVALID_BUDGET", "无效预算");
  const deadline = Date.now() + budgetMs;
  const seen = new Set();
  let meta, firstPaging, unit, rows = [];
  for (let p = 1; p <= Math.max(firstPaging?.pageCount ?? 1, 1); p++) {
    try {
      const j = await getJson(base + p, headers, 2, { deadline, fetchImpl });
      const report = j?.[0];
      if (!report?.metadata || !Array.isArray(report.data)) throw failure("SCHEMA_CHANGED", "响应结构异常");
      const current = report.metadata;
      if (String(current.catalogid) !== (snapshot ? "1105" : "scsj_fund_jjgm") || current.tabkey !== "tab1") {
        throw failure("SCHEMA_CHANGED", "官方返回了非目标报表", { catalogid: current.catalogid, tabkey: current.tabkey });
      }
      const paging = pagination(current, p);
      if (!snapshot) checkHistorySchema(current, date);
      const currentUnit = sizeUnit(current, snapshot ? "dqgm" : "current_size");
      if (p === 1) { meta = current; firstPaging = paging; unit = currentUnit; }
      else if (paging.pageCount !== firstPaging.pageCount || paging.recordCount !== firstPaging.recordCount ||
               paging.pageSize !== firstPaging.pageSize || current.subname !== meta.subname ||
               current.catalogid !== meta.catalogid || current.tabkey !== meta.tabkey ||
               (snapshot && snapshotHeading(current).sizeDate !== snapshotHeading(meta).sizeDate)) {
        throw failure("PARTIAL_RESPONSE", "分页元数据在抓取过程中变化");
      }
      if (unit !== currentUnit) throw failure("UNIT_MISMATCH", "分页规模单位发生变化");
      const expectedRows = Math.min(paging.pageSize, Math.max(0, paging.recordCount - (p - 1) * paging.pageSize));
      if (report.data.length !== expectedRows) {
        throw failure("PARTIAL_RESPONSE", "分页行数与官方记录总数不符", { expectedRows, receivedRows: report.data.length });
      }
      checkSzseRows(report.data, { date, snapshot, seen, page: p });
      rows.push(...report.data);
      if (firstPageOnly) break;
    } catch (e) {
      e.details = { ...e.details, page: p, pages: firstPaging?.pageCount ?? null };
      throw e;
    }
  }
  if (!firstPageOnly && rows.length !== firstPaging.recordCount) {
    throw failure("PARTIAL_RESPONSE", "总行数与官方记录总数不符", { recordCount: firstPaging.recordCount, receivedRows: rows.length });
  }
  return { meta, rows, unit, ...firstPaging };
}

/** 同一批回补、增量或探测遇到拒绝后，不再发起新请求（含其他日期和等待中的重试）。 */
export function createSseBatch(fetchImpl = globalThis.fetch) {
  let denial;
  const guarded = async (url, init) => {
    if (denial) throw denial;
    const res = await fetchImpl(url, init);
    if ([401, 403, 429].includes(res.status)) {
      denial = failure("HTTP_ERROR", "上交所已拒绝本批请求", { status: res.status });
    }
    return res;
  };
  return (date) => fetchSseDay(date, { fetchImpl: guarded });
}

/** 上交所某交易日的 ETF 份额快照（万份）。只有合法的空结果表示未发布或休市。 */
export async function fetchSseDay(date, { budgetMs = 12000, fetchImpl = globalThis.fetch } = {}) {
  checkDate(date);
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw failure("INVALID_BUDGET", "上交所请求预算无效");
  const url =
    "https://query.sse.com.cn/commonQuery.do?isPagination=true&pageHelp.pageSize=2000" +
    "&pageHelp.pageNo=1&pageHelp.beginPage=1&pageHelp.cacheSize=1&pageHelp.endPage=1" +
    "&sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE=" + date;
  const j = await getJson(url, {
    Referer: "https://www.sse.com.cn/market/funddata/volumn/etfvolumn/",
    "User-Agent": "Ebbflow-source-diagnostic/1.0",
  }, 2, { deadline: Date.now() + Math.min(12000, budgetMs), fetchImpl });
  const rows = j?.result;
  if (!Array.isArray(rows)) throw failure("SCHEMA_CHANGED", "上交所缺少份额列表", { date });
  const total = integer(j?.pageHelp?.total);
  if (total !== rows.length) {
    throw failure("PARTIAL_RESPONSE", "上交所记录数与官方总数不符", { date, total, count: rows.length });
  }
  if (!rows.length) return null;
  const out = {}, names = {};
  for (const r of rows) {
    const code = String(r?.SEC_CODE ?? "").trim();
    if (String(r?.STAT_DATE ?? "").slice(0, 10) !== date) throw failure("DATE_MISMATCH", "上交所份额日期不符", { date });
    if (!/^5\d{5}$/.test(code)) throw failure("INVALID_ROW", "上交所 ETF 代码异常", { date });
    if (Object.hasOwn(out, code)) throw failure("DUPLICATE_CODE", "上交所 ETF 代码重复", { date, code });
    out[code] = shareValue(r.TOT_VOL, { date, code });
    const nm = String(r.SEC_NAME ?? "").trim();
    if (nm) names[code] = nm;
  }
  return { date, shares: out, names };
}

function snapshotPages(budgetMs, fetchImpl, firstPageOnly) {
  const base =
    "https://www.szse.cn/api/report/ShowReport/data?SHOWTYPE=JSON&CATALOGID=1105&TABKEY=tab1&PAGENO=";
  const headers = { Referer: "https://www.szse.cn/", "User-Agent": UA };
  return szsePages(base, headers, { budgetMs, fetchImpl, snapshot: true, firstPageOnly });
}

// 仅供发布时间监测。校验首页并记录交易所声明的总数，不返回未完整采集的份额。
export async function fetchSzseSnapshotMetadata({ budgetMs = 8000, fetchImpl = globalThis.fetch } = {}) {
  const { meta, rows, recordCount, pageCount, unit } = await snapshotPages(budgetMs, fetchImpl, true);
  const reportDate = strip(meta.subname);
  const { sizeDate } = snapshotHeading(meta);
  if (!sizeDate && !validDate(reportDate)) throw failure("INVALID_DATE", "快照报告日期缺失或异常");
  return { sizeDate, reportDate: validDate(reportDate) ? reportDate : null, recordCount, pageCount,
    checkedRows: rows.length, unit };
}

/**
 * 深交所基金列表最新快照，仅用于连通性与结构诊断。
 * reportDate 是报告日，不作为经过逐行验证的数据日；生产优先消费历史报表。
 * @returns {Promise<{date: string, shares: Record<string, number>, count: number}>}
 */
export async function fetchSzseSnapshot({ budgetMs = 8000, fetchImpl = globalThis.fetch } = {}) {
  const { meta, rows, unit, recordCount, pageCount } = await snapshotPages(budgetMs, fetchImpl, false);
  const out = {};
  const names = {};
  const listDates = {};
  for (const r of rows) {
    const code = strip(r.sys_key);
    const value = shareValue(r.dqgm, { code });
    out[code] = unit === "shares" ? value / 10000 : value;
    const nm = strip(r.jjjcurl);
    if (nm) names[code] = nm;
    const ld = strip(r.ssrq);
    if (ld && !validDate(ld)) throw failure("INVALID_DATE", "快照上市日期异常", { code, date: ld });
    if (ld) listDates[code] = ld;
  }
  const reportDate = strip(meta.subname);
  if (!validDate(reportDate)) throw failure("INVALID_DATE", "快照报告日期缺失或异常", { reportDate });
  return { date: reportDate, reportDate, shares: out, names, listDates, count: rows.length,
    recordCount, pageCount, unit: "wan_shares", sourceUnit: unit };
}

const historyHeaders = { Referer: "https://www.szse.cn/market/fund/volume/etf/index.html", "User-Agent": UA };
function historyBase(date) {
  checkDate(date);
  return "https://www.szse.cn/api/report/ShowReport/data?CATALOGID=scsj_fund_jjgm&SHOWTYPE=JSON" +
    `&TABKEY=tab1&jjlb=ETF&txtStart=${date}&txtEnd=${date}&PAGENO=`;
}

/** 仅抓取历史报表首页，获取官方总行数及原始单位；不冒充完整份额快照。 */
export async function fetchSzseHistoryMetadata(date, { budgetMs = 8000, fetchImpl = globalThis.fetch } = {}) {
  const { meta, rows, unit, recordCount, pageCount } = await szsePages(historyBase(date), historyHeaders,
    { budgetMs, fetchImpl, date, firstPageOnly: true });
  return { date, recordCount, pageCount, unit, metadata: meta, rows };
}

/**
 * 深交所按日 ETF 历史规模：逐行验证数据日期，完整分页后统一返回万份。
 * 官方说明：T日晚间规模仅供参考，以T+1日早间更新为准。
 * @param {string} date YYYY-MM-DD
 * @returns {Promise<{date: string, shares: Record<string, number>, names: Record<string,string>, listDates: Record<string,string>}>}
 */
export async function fetchSzseHistory(date, { budgetMs = 12000, fetchImpl = globalThis.fetch } = {}) {
  const { rows, unit, recordCount, pageCount } = await szsePages(historyBase(date), historyHeaders, { budgetMs, fetchImpl, date });
  const shares = {}, names = {}, listDates = {};
  for (const r of rows) {
    const code = strip(r.fund_code);
    const value = shareValue(r.current_size, { code });
    shares[code] = unit === "shares" ? value / 10000 : value;
    const nm = strip(r.security_short_name);
    if (nm) names[code] = nm;
  }
  return { date, shares, names, listDates, count: rows.length, recordCount, pageCount,
    unit: "wan_shares", sourceUnit: unit };
}

/** 生成区间内的候选交易日（跳过周末；节假日由接口空结果自然过滤） */
export function candidateDates(from, to) {
  const out = [];
  const d = new Date(from + "T00:00:00Z");
  const end = new Date(to + "T00:00:00Z");
  while (d <= end) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** 限定并发地批量执行 */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        try {
          out[idx] = await fn(items[idx], idx);
        } catch (e) {
          out[idx] = { error: String(e?.message || e) };
        }
      }
    })
  );
  return out;
}
