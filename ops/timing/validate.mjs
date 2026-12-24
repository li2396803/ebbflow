// Only the Shanghai response is a complete snapshot. Both Shenzhen responses
// cover one page: count is the exchange's total, checked is the verified subset.
import { previous, trading, validDate } from "../watchdog/calendar.mjs";

const sseId = "COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L";
const listHeading = /^当前规模\((万份|份)\)(?:该字段T日晚间更新的T日规模仅供参考[，,]以T\+1日早间更新的T日规模为准)?\((\d{4}-\d\d-\d\d)\)$/;
const historyHeading = /^基金规模\((万份|份)\)$/;
const decimal = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/;

function uint(value) {
  const n = typeof value === "string" && /^(?:0|[1-9]\d*)$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 0) throw Error("bad-count");
  return n;
}

function plain(value) {
  if (typeof value !== "string") throw Error("bad-text");
  return value.replace(/<[^>]*>/g, "").trim();
}

function label(value) {
  return plain(value).replace(/\s+/g, "").replace(/（/g, "(").replace(/）/g, ")");
}

function amount(value, sh) {
  if (typeof value === "string") {
    const text = sh ? value.trim() : plain(value);
    if (!decimal.test(text)) throw Error("bad-amount");
    value = Number(text.replace(/,/g, ""));
  }
  if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) throw Error("bad-amount");
  return value;
}

function pairsFor(rows, kind, date, unit) {
  const sh = kind === "sse", list = kind === "list";
  const pattern = sh ? /^5\d{5}$/ : /^1\d{5}$/;
  const codeKey = sh ? "SEC_CODE" : list ? "sys_key" : "fund_code";
  const amountKey = sh ? "TOT_VOL" : list ? "dqgm" : "current_size";
  const divisor = unit === "份" ? 10000 : 1;
  const seen = new Set(), pairs = [];
  for (const row of rows) {
    if (sh) {
      const t = row?.STAT_DATE;
      if (t !== date && !(typeof t === "string" && t.startsWith(date) &&
        /^[ T]00:00:00(?:\.000)?Z?$/.test(t.slice(10)))) throw Error("bad-row-date");
    } else if (!list && row?.size_date !== date) throw Error("bad-row-date");
    const raw = row?.[codeKey];
    const code = Number.isSafeInteger(raw) ? String(raw) :
      sh && typeof raw === "string" ? raw.trim() : plain(raw);
    if (!pattern.test(code) || seen.has(code)) throw Error("bad-code");
    seen.add(code);
    pairs.push([code, amount(row[amountKey], sh) / divisor]);
  }
  return pairs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

function shanghai(data, target, firstPage) {
  const rows = data?.result, page = data?.pageHelp;
  const count = uint(page?.total);
  if (data.error || data.success === false || data.actionErrors?.length ||
      (data.fieldErrors && Object.keys(data.fieldErrors).length)) throw Error("upstream-error");
  const expected = firstPage ? Math.min(5, count) : count;
  if (firstPage && (uint(page.pageSize) !== 5 || uint(page.pageNo) !== 1 ||
      (count && uint(page.pageCount) !== Math.ceil(count / 5)))) throw Error("bad-page");
  if (!Array.isArray(rows) || rows.length !== expected || count > 2000 || (count && count < 100) ||
      (page.pageNo !== undefined && uint(page.pageNo) !== 1) ||
      (page.pageSize !== undefined && uint(page.pageSize) < Math.max(1, expected))) throw Error("bad-page");
  if ((data.sqlId !== undefined && data.sqlId !== sseId) ||
      (data.STAT_DATE !== undefined && data.STAT_DATE !== target) ||
      (data.params?.STAT_DATE !== undefined && data.params.STAT_DATE !== target)) throw Error("bad-echo");
  return { state: count ? "seen" : "absent", count, checked: rows.length,
    date: count ? target : null, pairs: pairsFor(rows, "sse", target, "万份") };
}

function historyUnit(meta, target) {
  const cols = meta.cols;
  const match = historyHeading.exec(label(cols?.current_size));
  if (!match || label(cols.size_date) !== "日期" || label(cols.fund_code) !== "基金代码" ||
      label(cols.security_short_name) !== "基金简称") throw Error("bad-columns");
  // Empty reports lack row dates. Verify all filters even if the count is zero.
  if (!Array.isArray(meta.conditions)) throw Error("bad-echo");
  const expected = new Map([["txtStart", target], ["txtEnd", target], ["jjlb", "ETF"]]);
  const checked = new Set();
  for (const field of meta.conditions) {
    const key = field?.name;
    if (key === "txtDm" && field.defaultValue !== "") throw Error("bad-echo");
    if (!expected.has(key)) continue;
    if (checked.has(key) || field.defaultValue !== expected.get(key)) throw Error("bad-echo");
    checked.add(key);
  }
  if (checked.size !== expected.size) throw Error("bad-echo");
  return match[1];
}

export function validate(kind, data, target) {
  if (!trading(target)) throw Error("closed-target");
  if (kind === "sse" || kind === "ssePage") return shanghai(data, target, kind === "ssePage");
  const list = kind === "list";
  if (!list && kind !== "szse") throw Error("bad-kind");
  const meta = data?.[0]?.metadata, rows = data?.[0]?.data;
  const catalog = meta?.catalogid;
  if (!Array.isArray(data) || (list ? catalog !== "1105" && catalog !== 1105 : catalog !== "scsj_fund_jjgm") ||
      meta.tabkey !== "tab1" || !Array.isArray(rows)) throw Error("bad-report");
  if (data[0].error || data[0].success === false || meta.error) throw Error("upstream-error");
  const count = uint(meta.recordcount), size = uint(meta.pagesize), pages = uint(meta.pagecount);
  if (uint(meta.pageno) !== 1 || !size || size > 10000 || pages > 300 ||
      (count ? count < 100 || pages !== Math.ceil(count / size) : list || pages > 1) ||
      rows.length !== Math.min(size, count)) throw Error("bad-page");

  let date = count ? target : null, reportDate, unit;
  if (list) {
    // subname may advance before the size column. Only the dated notice can
    // prove that the list still shows the previous trading day's values.
    const match = listHeading.exec(label(meta.cols?.dqgm));
    if (!match) throw Error("bad-list-heading");
    [, unit, date] = match;
    reportDate = plain(meta.subname);
    if (!validDate(reportDate) || reportDate < date ||
        (date !== target && date !== previous(target))) throw Error("bad-list-date");
  } else unit = historyUnit(meta, target);
  return { state: date === target ? "seen" : "absent", count, checked: rows.length, date,
    ...(list ? { reportDate } : {}), pairs: pairsFor(rows, kind, date, unit) };
}
