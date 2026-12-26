import { download, esc, toCSV } from "./util.js";

const labels = { sse: "上交所", szse: "深交所" };
const beijing = t => new Date(t + 8 * 3600000).toISOString();
const feed = "https://ebbflow.pages.dev/data/preview.json";

// Each market has its own date. Never fill a missing exchange with TS or
// splice a provisional amount into a chart, a flow calculation or an ETF quote.
export function exchangeReports(market, coverage, reports, now = Date.now()) {
  if (!market?.asOf || market.asOf !== coverage?.date) return [];
  const result = [];
  for (const source of Object.keys(labels)) {
    const baseline = market.official?.[source];
    const verified = source === "sse" ? coverage.shares?.sse > 0 : Boolean(coverage.szseVerifiedAt);
    const item = reports.find(x => x?.source === source);
    const pattern = source === "sse" ? /^5\d{5}$/ : /^1\d{5}$/;
    const at = Date.parse(item?.at);
    if (item && (item.target > market.asOf || item.target === market.asOf && !verified) &&
        /^\d{4}-\d\d-\d\d$/.test(item.target) && item.target <= beijing(now).slice(0, 10) &&
        at >= Date.parse(item.target + "T15:00:00+08:00") && at <= now + 60000 &&
        item.unit === "万份" && Array.isArray(item.rows) && item.rows.length === item.count &&
        item.count >= 100 && item.count <= 2000 &&
        item.rows.every((r, i, a) => Array.isArray(r) && r.length === 2 && pattern.test(r[0]) &&
          (!i || r[0] > a[i - 1][0]) && Number.isFinite(r[1]) && r[1] >= 0)) {
      const status = source === "sse" ? "整表快报" :
        at < Date.parse(item.target + "T09:00:00+08:00") + 86400000 ? "晚间参考 · 待次晨复核" : "参考 · 待正式入库";
      result.push({ ...item, status, time: beijing(at).slice(5, 16).replace("T", " "), preview:true });
    } else if (verified && baseline?.length && baseline.length === coverage.shares?.[source]) {
      result.push({ source, target:market.asOf, count:baseline.length, rows:baseline, status:"正式份额" });
    }
  }
  return result;
}

export function exchangeCsvFilename(items) {
  const days = [...new Set(items.map(item => item.target))].sort();
  const sources = new Set(items.map(item => item.source));
  const scope = sources.size > 1 ? "沪深" : sources.has("sse") ? "沪市" : "深市";
  const date = days.length === 1 ? days[0] : `混合日期-${days[0]}至${days.at(-1)}`;
  return `${scope}ETF份额-${date}.csv`;
}

let reports = [], checking = false;
export async function refreshExchange(app) {
  if (checking || document.hidden || !navigator.onLine ||
      !["ebbflow.pages.dev","li2396803.github.io"].includes(location.hostname)) return;
  checking = true;
  try {
    const r = await fetch(feed, { cache:"no-store", credentials:"omit", referrerPolicy:"no-referrer",
      redirect:"error", signal:AbortSignal.timeout(7000) });
    if (!r.ok || r.headers.get("X-Ebbflow-Cache") === "offline") return;
    const next = (await r.json()).reports;
    if (!Array.isArray(next) || next.length > 2) return;
    reports = next;
    renderExchange(app);
  } catch { /* Keep the verified local report when the feed is unavailable. */ }
  finally { checking = false; }
}

export function renderExchange(app) {
  const host = document.getElementById("exchangeStrip");
  if (!host) return;
  const coverage = app.meta?.sourceCoverage;
  const items = exchangeReports(app.market, coverage, reports);
  const roster = app.market?.roster || [];
  const pending = coverage?.missingQdii || [];
  const pricing = app.market?.pricing;
  const progress = g => g.total ? `${g.hit}/${g.total} 只${g.scale != null ? " · " + g.scale.toLocaleString("zh-CN", {maximumFractionDigits:1}) + " 亿元" : " · 规模待补"}` : "暂无";
  const segments = pricing ? [["其他 ETF", pricing.other], ["QDII", pricing.qdii], ["货币 ETF", pricing.money]] : [];
  const id = JSON.stringify([app.meta?.updatedAt, app.meta?.taxonomy, items.map(x => [x.at,x.target,x.source])]);
  if (host.dataset.version === id) return;
  host.dataset.version = id;
  host.hidden = !items.length && !roster.length && !pending.length && !pricing;
  const rows = items.flatMap(item => item.rows.map(([code, wan]) =>
    [item.target, labels[item.source], code, wan, item.status, item.time || ""]));
  const labelsHTML = items.map(x => `<span><b>${labels[x.source]} · ${x.count} 只</b>
    <span class="tnum">${esc(x.target.slice(5))}</span>
    <span class="${x.preview ? "exchange-live" : "dim"}">${esc(x.status)}</span>
    ${x.time ? `<small>采集于 ${esc(x.time)}</small>` : ""}</span>`).join("");
  const notices = roster.map(x => {
    const action = x.delisted ? "终止上市" : x.liquidation ? "清算退出（摘牌日待核）" :
      x.listed > beijing(Date.now()).slice(0, 10) ? "拟上市" : "上市";
    const date = x.delisted || x.liquidation || x.listed;
    const link = /^https:\/\/(www\.(sse\.com\.cn|szse\.cn)|wap\.fullgoal\.com\.cn)\//.test(x.url)
      ? ` <a href="${esc(x.url)}" target="_blank" rel="noreferrer">公告</a>` : "";
    return `<li><time>${esc(date)}</time> · ${action} · ${esc(x.code)} ${esc(x.name)}${link}</li>`;
  }).join("");
  host.innerHTML = `${rows.length ? `<details class="exchange-data">
    <summary>交易所份额 ${labelsHTML}</summary>
    <div class="exchange-body">
      <p>交易所原表口径，含已披露的上市前份额。快报独立展示，规模与净申购按正式数据计算。采集时间为北京时间，可能读到交易所缓存，不代表官方发布时间。</p>
      <div class="exchange-tools"><input type="search" aria-label="查询 ETF 份额" placeholder="输入 ETF 代码" maxlength="6" inputmode="numeric">
        <button type="button" class="btn btn--sm">下载全部份额 CSV</button></div>
      <div class="exchange-results"></div>
    </div></details>` : ""}
    ${pricing || pending.length ? `<details><summary>${esc(pricing?.date || coverage.date)} · 净值进度
      ${pricing ? segments.map(([label,g]) => `<span>${label} · ${esc(progress(g))}</span>`).join("") : `QDII 待补 ${pending.length} 只`}</summary>
      <div class="exchange-body">按基金名称和类型区分 QDII、货币 ETF 与其余 ETF。分组规模仅在本组净值齐全时显示。
      ${pricing ? segments.filter(([,g]) => g.missing.length).map(([label,g]) =>
        `<br>${label} 待补（${g.missing.length} 只） · ${esc(g.missing.join("、"))}`).join("") :
        pending.length ? `<br>有行情、净值待补的 QDII（${pending.length} 只） · ${esc(pending.join("、"))}` : ""}
      ${app.meta.pendingNav?.length ? `<br>净值待补小类 · ${esc(app.meta.pendingNav.join("、"))}` : ""}</div></details>` : ""}
    ${notices ? `<details><summary>近期上市与退出 · ${roster.length} 只</summary><ul class="exchange-body">${notices}</ul></details>` : ""}`;
  if (!rows.length) return;
  const input = host.querySelector("input");
  const results = host.querySelector(".exchange-results");
  const show = () => {
    const list = rows.filter(r => r[2].includes(input.value.trim()));
    results.innerHTML = list.slice(0, 12).map(([date, label, code, wan]) =>
      `<div><span>${esc(date)} · ${label} · <b>${esc(code)}</b></span><span class="tnum">${wan.toLocaleString("zh-CN", {maximumFractionDigits:4})} 万份</span></div>`
    ).join("") + (list.length > 12 ? `<small>显示前 12 条，共 ${list.length} 条</small>` : list.length ? "" : "未找到该代码");
  };
  input.addEventListener("input", show);
  host.querySelector("button").addEventListener("click", () => {
    download(exchangeCsvFilename(items),
      toCSV([["数据日期","交易所","代码","份额（万份）","状态","采集时间（北京）"], ...rows]));
  });
  show();
}
