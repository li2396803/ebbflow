// 公网仅暴露经鉴权的深交所两个固定表示。上交所只用于内部定时探测。
import { trading, validDate } from "./calendar.mjs";

const minute = 60000;
const szse = "https://www.szse.cn/api/report/ShowReport";
const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const ua = "Ebbflow-exchange-monitor/1.0 (+https://github.com/li2396803/ebbflow)";
const empty = status => new Response(null, { status, headers: { "Cache-Control": "no-store" } });

function allowed(date, now, internal = false) {
  if (!validDate(date)) return false;
  const age = now - Date.parse(date);
  // 公开中转仍只接受数据日后一天北京时间 09:00 起的正式补齐。
  // 内部就绪探针可从交易日 15:00 起检查当日官方文件，但不会转发沪市原文，
  // 且每个来源仍受 Durable Object 的缓存、预算与拒绝冷却保护。
  const earliest = internal ? 7 * 60 * minute : 25 * 60 * minute;
  if (age < earliest || age + 8 * 60 * minute >= 15 * 24 * 60 * minute) return false;
  try { return trading(date); } catch { return false; }
}

function parsePath(path, now, internal = false) {
  const match = /^\/v1\/szse\/(\d{4}-\d\d-\d\d)\/(metadata\.json|report\.xlsx)$/.exec(path);
  if (match && allowed(match[1], now, internal)) return { date: match[1], kind: match[2] };
  const probe = internal && /^\/sse\/(\d{4}-\d\d-\d\d)$/.exec(path);
  if (probe && allowed(probe[1], now, true)) return { date: probe[1], kind: "sse" };
  return null;
}

async function authorized(header, secret) {
  if (typeof secret !== "string" || !/^[a-f0-9]{64}$/.test(secret) ||
      !/^Bearer [a-f0-9]{64}$/.test(header)) return false;
  const hash = value => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const [a, b] = await Promise.all([hash(header), hash("Bearer " + secret)]);
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(a, b);
  const left = new Uint8Array(a), right = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

export async function serve(request, env, now = Date.now()) {
  const u = new URL(request.url);
  if (request.method !== "GET" || u.protocol !== "https:" || u.search || u.hash ||
      !parsePath(u.pathname, now) || !await authorized(request.headers.get("Authorization"), env.EBBFLOW_RELAY_TOKEN)) {
    return empty(404);
  }
  if (!env.SLOTS) return empty(503);
  try {
    // 不搬运外部请求的 URL、凭据、Cookie、查询参数或其他头。
    return await env.SLOTS.get(env.SLOTS.idFromName("ebbflow")).fetch("https://slots.internal" + u.pathname);
  } catch { return empty(503); }
}

function endpoint(kind, date) {
  if (kind === "sse") return "https://query.sse.com.cn/commonQuery.do?isPagination=true&pageHelp.pageSize=2000" +
    "&pageHelp.pageNo=1&pageHelp.beginPage=1&pageHelp.cacheSize=1&pageHelp.endPage=1" +
    "&sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE=" + date;
  const filter = "&TABKEY=tab1&jjlb=ETF&txtStart=" + date + "&txtEnd=" + date;
  return kind === "metadata.json" ? szse + "/data?CATALOGID=scsj_fund_jjgm&SHOWTYPE=JSON" + filter + "&PAGENO=1" :
    szse + "?SHOWTYPE=xlsx&CATALOGID=scsj_fund_jjgm" + filter;
}

async function bounded(response, max) {
  if (!response.body || Number(response.headers.get("content-length")) > max) throw Error("invalid-size");
  const output = new Uint8Array(max);
  let length = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return output.slice(0, length);
      length += value.length;
      if (length > max) {
        await reader.cancel();
        throw Error("too-large");
      }
      output.set(value, length - value.length);
    }
  } finally { reader.releaseLock(); }
}

function validPage(raw, kind, date) {
  if (kind === "report.xlsx") return raw.length >= 1024 && raw[0] === 80 && raw[1] === 75 && raw[2] === 3 && raw[3] === 4;
  const data = JSON.parse(new TextDecoder().decode(raw));
  const amount = v => /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(String(v ?? "").trim());
  const codes = new Set();
  if (kind === "sse") {
    const rows = data?.result;
    return Array.isArray(rows) && rows.length >= 100 && Number(data?.pageHelp?.total) === rows.length && rows.every(r => {
      const code = String(r?.SEC_CODE ?? "").trim();
      return /^5\d{5}$/.test(code) && !codes.has(code) && codes.add(code) &&
        String(r.STAT_DATE).slice(0, 10) === date && amount(r.TOT_VOL);
    });
  }
  const meta = data?.[0]?.metadata, rows = data?.[0]?.data;
  const count = Number(meta?.recordcount), size = Number(meta?.pagesize);
  const text = x => String(x ?? "").replace(/<[^>]+>|\s+/g, "");
  if (meta?.catalogid !== "scsj_fund_jjgm" || meta.tabkey !== "tab1" ||
      !/^基金规模[(（](万份|份)[)）]$/.test(text(meta.cols?.current_size)) ||
      !Number.isSafeInteger(count) || count < 100 || !Number.isSafeInteger(size) || size < 1 ||
      Number(meta.pageno) !== 1 || Number(meta.pagecount) !== Math.ceil(count / size) ||
      !Array.isArray(rows) || rows.length !== Math.min(size, count)) return false;
  return rows.every(r => {
    const code = text(r?.fund_code);
    return /^1\d{5}$/.test(code) && !codes.has(code) && codes.add(code) &&
      r.size_date === date && amount(text(r.current_size));
  });
}

function result(kind, at, body) {
  return new Response(body, { headers: {
    "Content-Type": kind === "report.xlsx" ? xlsx : "application/json",
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "X-Ebbflow-Captured-At": new Date(at).toISOString(),
  } });
}

export function setup(sql) {
  sql.exec("CREATE TABLE IF NOT EXISTS source_cache(path TEXT PRIMARY KEY, at INTEGER, body BLOB)");
  sql.exec("CREATE TABLE IF NOT EXISTS source_requests(at INTEGER)");
  sql.exec("CREATE TABLE IF NOT EXISTS cooldown(exchange TEXT PRIMARY KEY, until_ms INTEGER)");
}

// 同一个 Durable Object 先同步登记再访问。重入、网络异常或进程重启均不会连打上游。
export async function exchange(storage, path, now = Date.now(), request = fetch) {
  const item = parsePath(path, now, true);
  if (!item) return empty(404);
  const { date, kind } = item;
  const market = kind === "sse" ? "sse" : "szse";
  const sql = storage.sql;
  const [blocked] = sql.exec("SELECT 1 FROM cooldown WHERE exchange=? AND until_ms>?", market, now).toArray();
  if (blocked) return empty(429);
  sql.exec("DELETE FROM source_cache WHERE at<=?", now - 5 * minute);
  const [cached] = sql.exec("SELECT at,body FROM source_cache WHERE path=?", path).toArray();
  if (cached) return cached.body ? result(kind, cached.at, cached.body) : empty(429);
  sql.exec("DELETE FROM source_requests WHERE at<=?", now - 60 * minute);
  if (sql.exec("SELECT COUNT(*) AS n FROM source_requests").toArray()[0].n >= 30) return empty(429);
  sql.exec("INSERT INTO source_requests VALUES (?)", now);
  sql.exec("INSERT INTO source_cache VALUES (?,?,NULL)", path, now);
  await storage.sync();
  const { status, body } = await download(kind, date, request);
  if ([401, 403, 429].includes(status)) {
    sql.exec("INSERT OR REPLACE INTO cooldown VALUES (?,?)", market, now + 60 * minute);
  }
  if (status !== 200) return empty(status);
  sql.exec("UPDATE source_cache SET body=? WHERE path=? AND at=?", body, path, now);
  return result(kind, now, body);
}

// GitHub 早班只在热缓存与预算已验证后执行，任一端点未就绪即停止。
export async function exchangesReady(date, now, request = fetch, report = () => {}) {
  // 仅供受限的内部/Actions 就绪检查；公开中转仍由 serve() 保持 T+1 09:00 边界。
  if (!allowed(date, now, true)) return false;
  for (const kind of ["sse", "metadata.json", "report.xlsx"]) {
    const { status } = await download(kind, date, request, kind === "metadata.json");
    report(kind, status);
    if (status !== 200) return false;
  }
  return true;
}

async function download(kind, date, request, retryReset = false) {
  const market = kind === "sse" ? "sse" : "szse";
  const url = endpoint(kind, date);
  const binary = kind === "report.xlsx";
  const controller = new AbortController();
  const deadline = Date.now() + 5000;
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const options = {
      method: "GET", redirect: "manual", signal: controller.signal, cache: "no-store",
      headers: { Accept: binary ? xlsx : "application/json", "User-Agent": ua,
        Referer: market === "sse" ? "https://www.sse.com.cn/market/funddata/volumn/etfvolumn/" :
          "https://www.szse.cn/market/fund/volume/etf/index.html" },
    };
    let response;
    try {
      response = await request(url, options);
    } catch (error) {
      // 只重试原生早班深市首页尚未获得 HTTP 响应的连接重置。共享同一个五秒截止时间。
      if (!retryReset || error?.response || error?.status || error?.cause?.status ||
          (error?.cause?.code ?? error?.code) !== "ECONNRESET" ||
          controller.signal.aborted || Date.now() + 200 >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 200));
      if (controller.signal.aborted || Date.now() >= deadline) throw error;
      response = await request(url, options);
    }
    if ([401, 403, 429].includes(response.status)) return { status: response.status };
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url)) return { status: 502 };
    if (binary && response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== xlsx) return { status: 502 };
    const bytes = await bounded(response, market === "sse" ? 4 * 1024 * 1024 : binary ? 512 * 1024 : 256 * 1024);
    if (!validPage(bytes, kind, date)) return { status: 422 };
    // 上交所只返回通过日期验证的标记，不转发原文。
    const body = market === "sse" ? new TextEncoder().encode('{"ready":true}').buffer : bytes.buffer;
    return { status: 200, body };
  } catch { return { status: 502 }; }
  finally { clearTimeout(timer); controller.abort(); }
}
