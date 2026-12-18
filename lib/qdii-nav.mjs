// 仅用天天基金已经发布的场内 QDII 历史单位净值。永不使用盘中估算、累计净值和价格。
// 每个请求只对应一个基金，响应本身可能没有代码，另用至少三天原始净值核验身份。
import { metaGet, metaSet, tradingDates } from "./db.mjs";
const validDate = d => typeof d === "string" && /^\d{4}-\d\d-\d\d$/.test(d) &&
  Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10) === d;
export function validatedUnit(data, code, date, previous) {
  if (!/^[15]\d{5}$/.test(code) || !validDate(date) || data?.ErrCode !== 0) return null;
  const rows = data?.Data?.LSJZList;
  if (!Array.isArray(rows) || rows.length < 4 || rows.length > 10 || rows[0]?.FSRQ !== date) return null;
  let prev = null;
  const match = new Set();
  for (const r of rows) {
    if (!validDate(r?.FSRQ) || (prev && prev <= r.FSRQ) || r.NAVTYPE !== "1" ||
        [r.FCODE,r.FundCode,data.Data.FundCode,data.FundCode].some(c => c != null && c !== code) ||
        !["number","string"].includes(typeof r.DWJZ) ||
        !/^\d+(?:\.\d{1,8})?$/.test(String(r.DWJZ)) || !Number.isFinite(+r.DWJZ) || +r.DWJZ <= 0) return null;
    prev = r.FSRQ;
    if (r.FSRQ === date || !previous.has(r.FSRQ)) continue;
    if (Math.abs(previous.get(r.FSRQ) - +r.DWJZ) > 1e-8) return null;
    match.add(+r.DWJZ);
  }
  if (match.size < 3) return null;
  // 只在增幅可以由相邻净值复算时接纳，分红、拆分等复杂情形交回主源。
  const pct = rows[0].JZZZL;
  if (!["number","string"].includes(typeof pct) || !/^[+-]?\d+(?:\.\d+)?$/.test(String(pct)) || !Number.isFinite(+pct) ||
      Math.abs((+rows[0].DWJZ / +rows[1].DWJZ - 1) * 100 - +pct) > 0.02 ||
      Math.abs(+pct) > 30) return null;
  return +rows[0].DWJZ;
}

async function query(code, date, request, timeout) {
  const url = new URL("https://api.fund.eastmoney.com/f10/lsjz");
  url.search = new URLSearchParams({ fundCode: code, pageIndex: "1", pageSize: "10", endDate: date });
  const res = await request(url, { redirect: "error", signal: AbortSignal.timeout(timeout),
    headers: { Accept: "application/json", Referer: "https://fundf10.eastmoney.com/jjjz_" + code + ".html" } });
  if (!res.ok || res.redirected || (res.url && res.url !== url.href) ||
      !/^application\/json\b/i.test(res.headers.get("content-type") || "")) {
    await res.body?.cancel();
    throw Error("历史净值不可用");
  }
  let bytes = 0, body = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of res.body) {
    if ((bytes += chunk.byteLength) > 65536) throw Error("历史净值响应过大");
    body += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(body + decoder.decode());
}

export async function recoverQdii(db, { request = fetch, now = Date.now(), dates = tradingDates(db), includeBacklog = false,
    pause = () => new Promise(resolve => setTimeout(resolve, 850)), limit = 48 } = {}) {
  const today = new Date(now + 28800000).toISOString().slice(0,10);
  const cutoff = new Date(now + 28800000 - (includeBacklog ? 45 : 8) * 86400000).toISOString().slice(0,10);
  const days = dates.slice(includeBacklog ? -45 : -3).filter(d => validDate(d) && d < today && d >= cutoff).reverse();
  const out = { checked: 0, inserted: 0, pending: [], stopped: false };
  const select = db.prepare(`SELECT s.code FROM share s JOIN fund f ON f.code=s.code
    JOIN quote q ON q.date=s.date AND q.code=s.code LEFT JOIN nav n ON n.date=s.date AND n.code=s.code
    WHERE s.date=? AND s.wan>0 AND s.src IN ('sse','szse') AND q.close>0
      AND f.name LIKE '%ETF%' AND f.name LIKE '%QDII%' AND n.nav IS NULL
    ORDER BY s.wan DESC, s.code`);
  const histories = db.prepare("SELECT date,nav FROM nav WHERE code=? AND date<? AND nav>0 ORDER BY date DESC LIMIT 10");
  const insert = db.prepare("INSERT OR IGNORE INTO nav(code,date,nav) VALUES(?,?,?)");
  const deadline = Date.now() + 90000;
  for (const date of days) {
    const key = "nav:qdii:" + date;
    const history = date < dates.at(-3);
    const attempted = history ? metaGet(db, "nav:checked:" + date, {}) : {};
    for (const { code } of select.all(date)) {
      if (!/^[15]\d{5}$/.test(code)) continue;
      if (history && now - attempted[code] < 86400000) continue;
      const prior = new Map(histories.all(code, date)
        .filter(r => !metaGet(db, "nav:qdii:" + r.date, {})[code]).map(r => [r.date,r.nav]));
      if (prior.size < 3) continue;
      if (out.checked >= Math.min(48,limit)) return out;
      if (out.checked) await pause();
      const timeout = Math.min(7000, deadline - Date.now());
      if (timeout <= 0) return { ...out, stopped:true };
      out.checked++;
      let data;
      try { data = await query(code, date, request, timeout); }
      catch { return { ...out, stopped: true }; }
      if (data?.ErrCode !== 0) return { ...out, stopped:true };
      if (history) {
        attempted[code] = now;
        metaSet(db, "nav:checked:" + date, attempted);
      }
      const unit = validatedUnit(data,code,date,prior);
      if (unit == null) { out.pending.push(code); continue; }
      db.exec("BEGIN");
      try {
        if (insert.run(code,date,unit).changes) {
          const details = metaGet(db,key,{});
          details[code] = { unit, at: new Date(now).toISOString() };
          metaSet(db,key,details);
          out.inserted++;
        }
        db.exec("COMMIT");
      } catch(e) { db.exec("ROLLBACK"); throw e; }
    }
  }
  return out;
}
