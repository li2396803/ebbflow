// Private, read-only release monitor. No GitHub token or production DB access.
import { previous, trading, validDate } from "../watchdog/calendar.mjs";
import { validate } from "./validate.mjs";

const minute = 60000, ttl = { expirationTtl: 30 * 86400 };
const iso = t => new Date(t).toISOString();
const china = t => iso(t + 480 * minute);
const domain = "https://www.szse.cn/api/report/ShowReport";
const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { fatal: true });
const sha = async pairs => Array.from(new Uint8Array(
  await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(pairs)))),
b => b.toString(16).padStart(2, "0")).join("");

export function plan(time) {
  const local = china(time), today = local.slice(0, 10);
  const m = Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16));
  const open = trading(today), evening = open && m >= 15 * 60;
  const target = evening ? today : previous(today);
  const next = Date.parse(today) - Date.parse(target) === 86400000;
  // Follow Friday overnight, through the weekend, and again on Monday morning.
  const freq = evening ? (m < 19 * 60 ? 15 : 5) :
    open || next ? (m < 60 || (m >= 360 && m < 690) ? 5 : m < 360 ? 15 : 60) : 60;
  if (m % freq) return null;
  return { target, m, freq, morning: !evening && m >= 360 && m < 690 && (open || next) };
}

function urlFor(kind, d) {
  const filter = "&TABKEY=tab1&jjlb=ETF&txtStart=" + d + "&txtEnd=" + d;
  switch (kind) {
    case "ssePage": return urlFor("sse", d).replace("pageSize=2000", "pageSize=5");
    case "sse": return "https://query.sse.com.cn/commonQuery.do?isPagination=true&pageHelp.pageSize=2000" +
      "&pageHelp.pageNo=1&pageHelp.beginPage=1&pageHelp.cacheSize=1&pageHelp.endPage=1" +
      "&sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE=" + d;
    case "list": return domain + "/data?SHOWTYPE=JSON&CATALOGID=1105&TABKEY=tab1&PAGENO=1";
    case "szse": return domain + "/data?CATALOGID=scsj_fund_jjgm&SHOWTYPE=JSON" + filter + "&PAGENO=1";
    case "book": return domain + "?SHOWTYPE=xlsx&CATALOGID=scsj_fund_jjgm" + filter;
    case "gh": return "https://li2396803.github.io/ebbflow/data/meta.json";
    case "cf": return "https://ebbflow.pages.dev/data/meta.json";
    default: throw Error("source");
  }
}

async function readBody(r, max) {
  if (!r.body || Number(r.headers.get("Content-Length")) > max) throw Error("bad-length");
  const reader = r.body.getReader(), chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > max) { await reader.cancel(); throw Error("bad-length"); }
    chunks.push(value);
  }
  if (!length) throw Error("empty");
  if (chunks.length === 1) return chunks[0];
  const result = new Uint8Array(length);
  let cursor = 0;
  for (const chunk of chunks) { result.set(chunk, cursor); cursor += chunk.length; }
  return result;
}

export function site(v, target, time) {
  const date = v?.lastTradeDate, digest = v?.files?.["market.json"];
  if (!v?.initialized || v.repo !== "https://github.com/li2396803/ebbflow" ||
      !validDate(date) || date !== v.range?.to || date > target || !trading(date) ||
      !/^[a-f0-9]{64}$/.test(digest) || !Number.isFinite(Date.parse(v.updatedAt)) ||
      Date.parse(v.updatedAt) > time + 5 * minute) throw Error("bad-manifest");
  const out = { state: date === target ? "seen" : "absent", date, digest, updatedAt: v.updatedAt };
  const c = v.sourceCoverage;
  if (c?.date === date) {
    for (const k of ["sse","szse","ts"]) {
      if (Number.isSafeInteger(c.shares?.[k]) && c.shares[k] >= 0) out[k] = c.shares[k];
    }
    if (Number.isFinite(Date.parse(c.szseVerifiedAt))) out.szseVerifiedAt = c.szseVerifiedAt;
  }
  return out;
}

function base64(bytes) {
  let raw = "";
  for (let i = 0; i < bytes.length; i += 4096) raw += String.fromCharCode(...bytes.subarray(i, i + 4096));
  return btoa(raw);
}

async function sendPreview(service, source, bytes, header) {
  try {
    const res = await service.fetch("https://preview.internal/" + source, {
      method: "POST", headers: { "X-Capture": JSON.stringify(header) }, body: bytes,
    });
    await res.body?.cancel();
    return res.status === 204 ? "verified" : "rejected";
  } catch { return "unavailable"; }
}

export async function sample(kind, target, io, page) {
  const { request, clock } = io;
  const start = iso(clock()), url = urlFor(kind, target);
  const isSite = kind === "gh" || kind === "cf", book = kind === "book";
  const headers = { Accept: book ? mime : "application/json",
    "User-Agent": "Ebbflow-exchange-monitor/1.0 (+https://github.com/li2396803/ebbflow)" };
  if (!isSite) headers.Referer = kind.startsWith("sse") ? "https://www.sse.com.cn/market/funddata/volumn/etfvolumn/" :
    kind === "list" ? "https://www.szse.cn/" : "https://www.szse.cn/market/fund/volume/etf/index.html";
  const meta = { start };
  try {
    const r = await request(url, { headers, redirect: "manual", cache: "no-store",
      signal: AbortSignal.timeout(kind === "sse" ? 35000 : 15000) });
    meta.status = r.status;
    if (r.status !== 200 || r.redirected || (r.url && r.url !== url) ||
        r.headers.get("X-Ebbflow-Cache") === "offline") {
      const retry = r.headers.get("Retry-After");
      if (retry) meta.retryAt = /^\d+$/.test(retry) ? clock() + 1000 * Number(retry) : Date.parse(retry);
      await r.body?.cancel();
      throw Error("http");
    }
    const bytes = await readBody(r, kind === "sse" ? 4194304 : book ? 524288 : 262144);
    meta.at = iso(clock());
    const age = r.headers.get("Age");
    meta.age = age && /^\d+$/.test(age) ? Number(age) : null;
    if (page && io.service && kind === "sse") {
      const preview = await sendPreview(io.service, kind, bytes, { target, at: meta.at, ...page });
      return { ...meta, state: "captured", preview };
    }
    if (book) {
      if (r.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== mime ||
          bytes.length < 1024 || bytes[0] !== 80 || bytes[1] !== 75 || bytes[2] !== 3 || bytes[3] !== 4) {
        throw Error("bad-xlsx");
      }
      // This only proves transport. Run the full XLSX validator offline before counting a hit.
      if (page && io.service) meta.preview = await sendPreview(io.service, "szse", bytes,
        { target, at: meta.at, ...page });
      return { ...meta, state: "captured", size: bytes.length, base64: base64(bytes) };
    }
    const data = JSON.parse(decoder.decode(bytes));
    if (isSite) return { ...meta, ...site(data, target, clock()) };
    const { pairs, ...result } = validate(kind, data, target);
    return { ...meta, ...result, ...(pairs.length ? { digest: await sha(pairs) } : {}),
      ...(kind === "szse" || kind === "ssePage" && io.service ? { pairs } : {}) };
  } catch (e) {
    const code = e.name === "TimeoutError" ? "timeout" : e instanceof SyntaxError ? "json" :
      /^(?:bad-[a-z-]+|http|empty|closed-target)$/.test(e.message) ? e.message : "network";
    return { ...meta, at: meta.at || iso(clock()), state: "error", code };
  }
}

export async function run(scheduledTime, kv, request = fetch, clock = Date.now, service = null) {
  const now = clock();
  if (!Number.isSafeInteger(scheduledTime) || now < scheduledTime || now - scheduledTime > 2 * minute) return;
  let slot;
  try { slot = plan(scheduledTime); }
  catch (e) {
    if (e.message !== "calendar-unknown") throw e;
    if (scheduledTime % 86400000 === 0) console.error("timing: calendar-unknown");
    return;
  }
  if (!slot) return;
  const { m, target, morning } = slot;
  const io = { request, clock, service };
  const state = await kv.get("control", "json") || {};
  if (state.last >= scheduledTime) return;
  if (state.target !== target) {
    state.target = target;
    state.seen = {};
    state.lastBook = 0;
    state.partial = false;
    state.previewSh = null;
    state.previewSz = null;
    state.shRetry = false;
  }
  const row = { target, scheduled: iso(scheduledTime), at: iso(now) };
  state.recent = (state.recent || []).filter(t => t > scheduledTime - 60 * minute);
  const checks = async (kind, page) => {
    const market = kind.startsWith("sse") ? "sh" : "sz";
    if (state[market] > clock()) return { state: "cooldown", at: iso(clock()) };
    if (state.recent.length >= 30) return { state: "cooldown", code: "budget", at: iso(clock()) };
    state.recent.push(scheduledTime);
    const p = await sample(kind, target, io, page);
    if (p.state === "seen") state.seen[kind] = true;
    if ([401,403,429].includes(p.status) || p.retryAt > clock()) {
      state[market] = Math.max(clock() + 60 * minute, p.retryAt || 0);
    }
    return p;
  };
  // Cap total outbound exchange calls across all formats at 30 per rolling hour.
  // Once visible, slow down the source but keep checking for morning revisions.
  const due = kind => !state.seen[kind] || m % (morning ? 15 : 30) === 0;
  const checkpoint = morning && [360, 540, 660].includes(m);
  await Promise.all([
    (async () => {
      if (!due("ssePage") && !(service && state.shRetry)) return;
      const { pairs, ...page } = await checks("ssePage");
      row.ssePage = page;
      if (!service || page.state !== "seen") return;
      const version = page.count + "/" + page.digest;
      if (state.previewSh === version && !checkpoint && !state.shRetry) return;
      // Keep CF captures distinct from the production runner's independent sse observations.
      row.shCapture = await checks("sse", {count: page.count, pairs});
      state.shRetry = row.shCapture.preview !== "verified";
      if (!state.shRetry) state.previewSh = version;
    })(),
    (async () => {
      // Retain the first Shenzhen workbook plus three morning checkpoints.
      // A tiny ZIP often contains just a header, so retry it after ten minutes.
      // Size only affects the next sample interval, never its classification.
      const retryBook = state.partial && scheduledTime - state.lastBook >= 10 * minute;
      if (due("szse") || retryBook) {
        const { pairs, ...page } = await checks("szse");
        row.szse = page;
        const version = page.count + "/" + page.digest;
        const changed = service && state.previewSz !== version && scheduledTime - state.lastBook >= 10 * minute;
        if (page.state === "seen" && (retryBook || !state.lastBook || changed || checkpoint)) {
          state.lastBook = scheduledTime;
          const { base64: payload, ...info } = await checks("book", {count: page.count, pairs});
          row.attachment = info;
          state.partial = !payload || info.size < 10000 || Boolean(service && info.preview !== "verified");
          if (info.preview === "verified") state.previewSz = version;
          if (payload) {
            info.key = "book/" + target + "/" + row.scheduled;
            await kv.put(info.key, JSON.stringify({ target, start: info.start, at: info.at,
              age: info.age, count: page.count, pairs, base64: payload }), ttl);
          }
        }
      }
      if (m % 15 === 0 && due("list")) row.list = await checks("list");
    })(),
    ...["cf","gh"].map(async k => { row[k] = await sample(k, target, io); }),
  ]);
  state.last = scheduledTime;
  await Promise.all([
    kv.put("obs/" + target + "/" + row.scheduled, JSON.stringify(row), ttl),
    kv.put("control", JSON.stringify(state), ttl),
  ]);
  return row;
}

export default {
  async scheduled(event, env) {
    event.noRetry();
    const row = await run(event.scheduledTime, env.OBSERVATIONS, fetch, Date.now, env.VERIFIER);
    if (row?.shCapture || row?.attachment) console.log("preview", row.target,
      row.shCapture?.preview ?? "-", row.attachment?.preview ?? "-");
    if (row) console.log("timing", row.target, ...["sse","ssePage","szse","attachment","list","gh","cf"]
      .map(k => k + "=" + (row[k]?.code || row[k]?.state || "-")));
  },
  fetch() { return new Response(null, { status: 404 }); },
};
