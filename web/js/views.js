// @ts-check
/* ==========================================================================
   views：总览 / 大类 / 自选 三个主视图的渲染
   --------------------------------------------------------------------------
   所有数字都来自「当前区间」派生（state.range + stats），
   因此图表缩放/框选、预设区间、表格筛选看到的是同一份口径。
   ========================================================================== */

import { big, cnum, dirCn, esc, fmtPct, fmtSigned, skeletonRows, sparkSVG, toneColor, isDark, COMPARE_COLORS } from "./util.js";
import { PRESETS, METRICS, rankOf, state, otherWatch } from "./state.js";
import { marketRangeStats } from "./state.js";
import { closureNote, pendingDates } from "./coverage.js";

/* ------------------------------ 共享小件 ------------------------------ */

export const catLabelOf = (app, key) => app?.catMap?.get(key)?.label || key || "";

const chipDir = (v, text, cls = "") =>
  `<span class="chip ${v > 0 ? "chip--up" : v < 0 ? "chip--down" : "chip--flat"} ${cls}">${esc(text)}</span>`;

const catColorOf = (app, key) => app?.catMap?.get(key)?.color || "#6B7280";

/** 债券类：份额是「面值 100 元」口径，不能和股票 ETF（1 元）直接比较 → 展示规模优先 */
const isBondCat = (key = "", label = "") => /bond|债券/i.test(`${key} ${label}`);

/** 用已加载的 charts 现算某个大类的「规模」区间序列（债券卡片/要点用） */
export function catScaleStats(app, key) {
  const payload = app?.getChart ? app.getChart(key) : null;
  const dates = payload?.dates;
  if (!dates?.length) return null;
  const names = new Set(app.subsByCat?.get(key) || []);
  const subs = (payload.series || []).filter((s) => names.has(s.name) && (s.scale || []).some((v) => v != null));
  if (!subs.length) return null;
  const a = idxInDates(dates, state.rangeInfo.from);
  const b = idxInDates(dates, state.rangeInfo.to);
  const n = Math.max(0, b - a + 1);
  if (!n) return null;
  const series = new Array(n).fill(null);
  for (const s of subs) {
    for (let i = 0; i < n; i++) {
      const v = s.scale[a + i];
      if (v == null) continue;
      series[i] = (series[i] || 0) + v;
    }
  }
  const first = series.find((v) => v != null);
  let last = null;
  for (let i = series.length - 1; i >= 0; i--) {
    if (series[i] != null) {
      last = series[i];
      break;
    }
  }
  if (first == null || last == null) return null;
  const delta = last - first;
  return { first, last, delta, pct: first ? (delta / Math.abs(first)) * 100 : null, series };
}

function idxInDates(dates, d) {
  const i = dates.indexOf(d);
  if (i >= 0) return i;
  let lo = 0;
  for (let k = 0; k < dates.length; k++) if (dates[k] <= d) lo = k;
  return lo;
}

function kpiDelta(v, pct, unitText = "") {
  const sign = v > 0 ? "+" : "";
  return `${chipDir(v, `${sign}${cnum(v, 1)}${unitText}`)}<span class="delta ${v > 0 ? "delta--up" : v < 0 ? "delta--down" : "delta--flat"}">${fmtPct(
    pct,
    2
  )}</span>`;
}

/* ============================ 左侧导航 ============================ */

export function renderCatNav(app) {
  const host = document.getElementById("catNav");
  if (!host) return;
  const cats = app.cats || [];
  const stats = app.stats;
  if (!cats.length) return;
  // 大类色以 meta.categories 为准（app.cats 可能来自旧索引/图表，颜色可能是 null 或首位小类色）
  const metaColor = new Map((app.meta?.categories || []).map((c) => [c.key, c.color]));
  const colorOf = (c) => metaColor.get(c.key) || c.color || "#8b949e"; // meta 优先：大类色以元数据为准
  const activeCat = state.view === "cat" ? state.cat : null;
  const activeSub = state.sub;

  host.innerHTML = cats
    .map((c) => {
      const s = stats?.byCat?.get(c.key);
      const pct = s?.pct;
      const isActive = activeCat === c.key;
      const open = isActive ? "1" : "0";
      const subs = (app.subsByCat?.get(c.key) || []).slice();
      return `<div class="cat-nav ${isActive ? "is-active" : ""}" data-open="${open}" data-catgroup="${esc(c.key)}">
        <button class="cat-btn" type="button" data-cat-toggle="${esc(c.key)}" aria-expanded="${open === "1"}" aria-controls="cat-sub-${esc(c.key)}">
          <span class="cat-dot" style="--cat-color:${esc(colorOf(c))}"></span>
          <span class="cat-name">${esc(c.label)}</span>
          <span class="cat-pct ${pct > 0 ? "up" : pct < 0 ? "down" : "flat"}">${pct == null ? "—" : fmtPct(pct, 1)}</span>
          <span class="cat-caret" aria-hidden="true"><svg><use href="#i-chevron-right"/></svg></span>
        </button>
        <div class="cat-subs" id="cat-sub-${esc(c.key)}">
          <div>
            <div class="cat-sublist">
              ${subs
                .map(
                  (name) => `<button class="sub-link ${name === activeSub ? "is-active" : ""}" type="button" data-navsub="${esc(
                    name
                  )}" data-sub="${esc(name)}" data-cat="${esc(c.key)}">
                    <span class="sl-name">${esc(name)}</span>
                    <span class="sl-val">${esc(fmtPct(stats?.byName?.get(name)?.pct, 1))}</span>
                  </button>`
                )
                .join("")}
            </div>
          </div>
        </div>
      </div>`;
    })
    .join("");
}

export function syncNavActive(app) {
  document.querySelectorAll("[data-nav]").forEach((n) => {
    const v = /** @type {HTMLElement} */ (n).dataset.nav;
    const active = v === state.view;
    n.classList.toggle("is-active", active);
    if (n.classList.contains("nav-item")) {
      if (active) n.setAttribute("aria-current", "page");
      else n.removeAttribute("aria-current");
    }
  });
  document.querySelectorAll(".tabbar-item[data-nav]").forEach((n) => {
    if (/** @type {HTMLElement} */ (n).dataset.nav === state.view) n.setAttribute("aria-current", "page");
    else n.removeAttribute("aria-current");
  });
  document.querySelectorAll(".cat-nav").forEach((n) => {
    n.classList.toggle("is-active", /** @type {HTMLElement} */ (n).dataset.catgroup === state.cat && state.view === "cat");
  });
  document.querySelectorAll(".sub-link").forEach((n) => {
    const active = !!state.sub && /** @type {HTMLElement} */ (n).dataset.navsub === state.sub;
    n.classList.toggle("is-active", active);
    if (active) n.setAttribute("aria-current", "true");
    else n.removeAttribute("aria-current");
  });
  // 当前聚焦的小类所在大类保持展开
  if (state.sub) {
    const group = /** @type {HTMLElement[]} */ ([...document.querySelectorAll(".cat-nav")]).find((g) => g.dataset.catgroup === state.cat);
    if (group) {
      group.dataset.open = "1";
      group.querySelector(".cat-btn")?.setAttribute("aria-expanded", "true");
    }
  }
  const wc = document.getElementById("watchCount");
  const tb = document.getElementById("tabWatchBadge");
  if (wc) {
    wc.textContent = String(state.watch.length);
    wc.hidden = state.watch.length === 0;
  }
  if (tb) {
    tb.textContent = String(state.watch.length);
    tb.hidden = state.watch.length === 0;
  }
}

/* ============================ 区间控件 ============================ */

export function renderRangeSegs() {
  const html = PRESETS.map(
    (p) =>
      `<button class="seg-btn" type="button" data-preset="${p.id}" data-preset-label="${p.label}" aria-pressed="${
        !state.custom && state.preset === p.id
      }"><span class="lbl-long">${p.label}</span><span class="lbl-short">${p.short || p.label}</span></button>`
  ).join("");
  for (const id of ["ovRanges", "chartRanges", "watchRanges"]) {
    const host = document.getElementById(id);
    if (host) host.innerHTML = html;
  }
  renderMetricSegs();
}

export function renderMetricSegs(focusMode = false) {
  const host = document.getElementById("chartMetrics");
  if (!host) return;
  host.innerHTML = METRICS.map((m) => {
    const selected = focusMode ? state.metricSel.includes(m.id) : state.metric === m.id;
    const cls = ["seg-btn", selected ? (focusMode ? "is-selected" : "is-primary") : ""].filter(Boolean).join(" ");
    const pctTip =
      m.id === "pct"
        ? "变化率＝区间规模变化率（期末/期初）；与净申购并列时两者不相等是正常的：规模变化率 ≈ 净申购/期初规模 + 净值涨跌"
        : m.id === "flow"
          ? "净申购＝Σ(Δ份额 × 当日净值)，只反映一级市场申赎，不等于二级成交额"
          : "规模＝Σ(份额 × 单位净值)，可跨 ETF、跨大类相加";
    const title = focusMode ? `${selected ? `取消「${m.label}」（至少保留 1 个指标）` : `加入「${m.label}」`} · ${pctTip}` : pctTip;
    return `<button class="${cls}" type="button" data-metric="${m.id}" aria-pressed="${selected}" title="${esc(
      title
    )}"><span class="seg-mark" aria-hidden="true"></span>${m.label}</button>`;
  }).join("");
}

/* ============================ 区间摘要 ============================ */

export function rangeText(app) {
  const r = state.rangeInfo || { from: "—", to: "—", days: 0 };
  return `${r.from} → ${r.to} · ${r.days} 个交易日`;
}

/* ============================ 总览 ============================ */

export function renderOverview(app) {
  const r = state.rangeInfo;
  const stats = app.stats;
  const meta = app.meta || {};
  const coverage = meta.sourceCoverage;
  const daily = coverage?.date === meta.lastTradeDate ? coverage?.shares : null;
  const exchanges = [["sse", "上交所"], ["szse", "深交所"]]
    .filter(([key]) => Number.isSafeInteger(daily?.[key]) && daily[key] > 0)
    .map(([key, label]) => label + " " + daily[key] + " 只");
  const host = document.getElementById("ovSub");
  if (host) {
    host.innerHTML = [
      `<span class="vh-optional">${esc(meta.title || "ETF 细分行业资金流向")}</span>`,
      `<span class="chip chip--line">${daily ? "份额" : "数据"}截至 ${esc(meta.lastTradeDate || "—")}</span>`,
      exchanges.length && !(app.market?.asOf === r?.to && app.market?.total?.scale?.at(-1) == null) ? `<span class="chip chip--line" title="最新交易日入库的官方份额记录，含未纳入行业分类的 ETF">官方份额 · ${esc(exchanges.join(" / "))}</span>` : "",
      coverage?.qdiiNav > 0 ? `<span class="chip chip--line" title="按历史单位净值逐日核对。主源更新后会自动复核。">天天基金 · ${esc(coverage.qdiiNav)} 只 QDII 净值</span>` : "",
      coverage?.missingQdii?.length ? `<span class="chip chip--warn" title="${esc(coverage.date)} · ${esc(coverage.missingQdii.join("、"))}">跨境净值尚缺 ${esc(coverage.missingQdii.length)} 只 · 自动复查</span>`
        : meta.pendingNav?.length ? `<span class="chip chip--warn" title="${esc(meta.pendingNav.join("、"))}">净值待补 · ${esc(meta.pendingNav.length)} 个小类</span>` : "",
      `<span class="chip chip--line">${esc(rangeText(app))}</span>`,
      meta.counts ? `<span class="chip chip--line vh-optional">${meta.counts.subs} 小类 / ${meta.counts.etfs} 只 ETF</span>` : "",
    ]
      .filter(Boolean)
      .join("");
  }

  renderOverviewKpis(app);
  renderMarketBlock(app);
  renderCatGrid(app);
  renderTopTables(app);
  renderOverviewWatch(app);
}

// 汇总不能把净值迟报的成分记作零。净申购不包含期初，规模只检查相应端点。
export function pendingInRange(app, names, r = state.rangeInfo) {
  let first = false, last = false;
  const flowDates = new Set();
  const closures = new Set();
  for (const name of names) {
    const entry = app.subs?.[name];
    for (const d of entry?.navClosures ?? []) if (d >= r.from && d <= r.to) closures.add(d);
    for (const d of entry?.pendingNav ?? []) {
      if (d === r.from) first = true;
      if (d === r.to) last = true;
    }
    for (const d of pendingDates(entry, "flow")) {
      if (d > r.from && d <= r.to) flowDates.add(d);
    }
  }
  const missing = [...flowDates].sort();
  return { first, last, closures, flowDate: missing[0] ?? null, flowDates: missing };
}

// 区间合计不完整时明确显示区间终点。单独列出最早缺口容易被看作最后更新日。
function flowGapNote(days, to, closures) {
  const missing = [...new Set(days)].sort();
  if (!missing.length) return "";
  const title = "净值覆盖不足，区间合计暂缺。涉及 " +
    (missing.length > 8 ? "最近 8 天 " : "") + missing.slice(-8).join("、");
  const label = missing.some(d => closures.has(d)) ? "净申购缺失" : "净值待补";
  return `<span class="dim" title="${esc(title)}">区间至 ${esc(to)} · ${missing.length} 天${label}</span>`;
}

/** 区间净申购（不含期初当天，Σ[i0+1..i1]）：优先 subs.flowSeries；旧数据退回 stats.flow */
function flowSumRange(app, name) {
  const entry = app?.subs?.[name];
  const arr = Array.isArray(entry?.flowSeries) ? entry.flowSeries : null;
  const r = state.rangeInfo;
  if (pendingDates(entry, "flow").some(d => d > r.from && d <= r.to)) return null;
  if (arr && r.fromIdx >= 0) {
    let sum = 0;
    let any = false;
    for (let i = Math.min(r.fromIdx + 1, r.toIdx); i <= Math.min(r.toIdx, arr.length - 1); i += 1) {
      const v = arr[i];
      if (v != null && Number.isFinite(+v)) {
        sum += +v;
        any = true;
      }
    }
    if (any) return +sum.toFixed(2);
  }
  const st = app?.stats?.byName?.get(name);
  return st && st.flow != null && Number.isFinite(+st.flow) ? +st.flow : null;
}

function marketPricing(mkt, date) {
  const cov = mkt?.navCoverage;
  const priced = cov?.date === date ? cov?.total : null;
  return priced?.total ? ` · 已计价 ${priced.hit}/${priced.total} 只` : "";
}

function renderOverviewKpis(app) {
  const host = document.getElementById("ovKpis");
  if (!host) return;
  const ready = !!app.subsReady;
  const r = state.rangeInfo;
  const ms = marketRangeStats(app.market, r);
  const sc = ms?.scale ?? { series: [], last: null, first: null, delta: null, pct: null };
  const pricing = marketPricing(app.market, r.to);
  const valuation = !ms ? "全市场数据暂缺" : r.to + (sc.last == null ? " 净值待补齐" : "") + pricing;
  const missingDate = sc.last == null ? r.to : sc.first == null ? r.from : null;
  const allNames = Object.keys(app.subs || {}).filter((n) => n !== "__dates");
  const gaps = pendingInRange(app, allNames, r);
  const missingFlow = flowGapNote([
    ...(ms?.dates.filter((d, i) => i > 0 && sc.series[i] == null) || []),
    ...gaps.flowDates,
  ], r.to, gaps.closures);
  const flowEst = allNames.reduce((acc, n) => acc + (flowSumRange(app, n) || 0), 0);
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
  const up = getComputedStyle(document.documentElement).getPropertyValue("--up").trim();
  const down = getComputedStyle(document.documentElement).getPropertyValue("--down").trim();

  const pending = `<span class="dim">数据加载中…</span>`;
  const card = (label, num, unit, foot, spark, color, info) => `<div class="kpi">
      <div class="kpi-top"><span class="kpi-label"><span class="kpi-dot" style="background:${color}"></span>${esc(label)}${
        info ? `<span class="th-info" tabindex="0" role="note" title="${esc(info)}" aria-label="${esc(info)}">i</span>` : ""
      }</span></div>
      <div class="kpi-val num">${esc(num)}<span class="unit">${esc(unit)}</span></div>
      <div class="kpi-foot">${foot}</div>
      ${spark ? `<div class="kpi-spark">${spark}</div>` : ""}
    </div>`;

  const fmtBig = (v, unit) => {
    if (v == null) return { num: "—", unit: "" };
    return big(v, unit);
  };
  // 净值迟报时以明确标注日期的上一笔可用规模作参考，不代入当前区间收益。
  const raw = app.meta?.sourceCoverage;
  const nav = app.market?.navCoverage;
  if (sc.last == null && ms && nav?.date === r.to && nav.total?.total > 0 && raw?.date === r.to &&
      raw.shares?.sse > 0 && raw.shares?.szse > 0) {
    let last = sc.series.length - 1;
    while (last >= 0 && !Number.isFinite(sc.series[last])) last--;
    const ref = fmtBig(last < 0 ? null : sc.series[last], "亿元");
    const refLabel = last < 0 ? "区间内规模暂缺" : "截至 " + ms.dates[last];
    const date = esc(r.to);
    const hint = "份额和单位净值分开更新。两市各自的计价只数、规模权重覆盖均达 99% 后显示当日总规模。最近可用规模只作参考。";
    host.innerHTML = [
      card("最近可用规模", ref.num, ref.unit, esc(refLabel),
        last < 0 ? "" : sparkSVG(sc.series.slice(0, last + 1), { w: 160, h: 44, color: accent, area: true }),
        "var(--accent)", hint),
      card("净值计价进度", nav.total.hit + "/" + nav.total.total, "只", date + " 净值待补齐", "", "var(--ink-3)", hint),
      card("上交所份额披露", String(raw.shares.sse), "只", date + " · 官方份额", "", "var(--accent)"),
      card("深交所份额披露", String(raw.shares.szse), "只", date + (raw.szseVerifiedAt ? " · 已核验官方报表" : " · 官方份额"), "", "var(--accent)"),
    ].join("");
    return;
  }
  const b1 = fmtBig(sc.last, "亿元");
  const catFlows = (app.cats || []).map((c) => ({
    key: c.key,
    flow: (app.subsByCat?.get(c.key) || []).reduce((acc, n) => acc + (flowSumRange(app, n) || 0), 0),
  }));
  const catIn = catFlows.filter((c) => c.flow > 0).length;
  const catFlowSum = catFlows.reduce((acc, c) => acc + c.flow, 0);
  const cumulativeScale = [];
  if (sc.delta != null) {
    for (const v of sc.series) cumulativeScale.push(v == null ? null : v - sc.first);
  }

  host.innerHTML = [
    card(
      "全市场规模",
      b1.num,
      b1.unit,
      `<span class="dim">${esc(valuation)}</span>`,
      sc.series.length ? sparkSVG(sc.series, { w: 160, h: 44, color: accent, area: true }) : "",
      "var(--accent)"
    ),
    card(
      "区间规模变化",
      sc.delta != null ? fmtSigned(Math.abs(sc.delta) >= 10000 ? sc.delta / 10000 : sc.delta, Math.abs(sc.delta) >= 10000 ? 2 : 1) : "—",
      sc.delta == null ? "" : Math.abs(sc.delta) >= 10000 ? "万亿元" : "亿元",
      ms && missingDate
        ? `<span class="dim">${esc(missingDate)} 规模待补齐</span>`
        : sc.pct != null
          ? `<span class="delta ${sc.delta > 0 ? "delta--up" : sc.delta < 0 ? "delta--down" : "delta--flat"}">${fmtPct(sc.pct, 2)}</span><span class="dim">相对区间起点 · ${r.days} 个交易日</span>`
          : `<span class="dim">暂无区间数据</span>`,
      cumulativeScale.length ? sparkSVG(cumulativeScale, { w: 160, h: 44, color: sc.delta >= 0 ? up : down, area: true }) : "",
      sc.delta >= 0 ? "var(--up)" : "var(--down)"
    ),
    card(
      "区间净申购",
      ready && !missingFlow ? fmtSigned(flowEst, 1) : "—",
      missingFlow ? "" : "亿元",
      missingFlow || (!ready
        ? pending
        : app.flowComplete
          ? `<span class="dim">逐日净申购累加（不含期初）</span><span class="chip chip--line chip--sm" title="口径：每日净申购（Δ份额 × 当日净值，拆分/合并已还原）逐日累加；不含期初当天（期初当天属于上一区间）">口径</span>`
          : `<span class="dim">按区间规模变化近似</span><span class="chip chip--line chip--sm" title="口径：未加载逐日数据时按规模变化近似；全量图表加载完成后会自动切换为每日净申购求和">估算</span>`),
      "",
      "var(--ink-3)",
      "净申购＝Σ(Δ份额 × 当日净值)，只反映一级市场申赎；ETF 在二级市场买卖不改变份额，因此不等于二级成交额。"
    ),
    card(
      "大类分化",
      ready && !missingFlow && app.cats.length ? `${catIn}/${app.cats.length}` : "—",
      missingFlow ? "" : "类净申购",
      missingFlow || (ready
        ? `<span class="dim">净申购合计</span><span class="delta ${catFlowSum > 0 ? "delta--up" : catFlowSum < 0 ? "delta--down" : "delta--flat"}">${esc(fmtSigned(catFlowSum, 1))} 亿元</span>`
        : pending),
      "",
      "var(--ink-3)"
    ),
  ].join("");
}

/** 区间净申购：v4 由 computeStats 直接给出（flowSeries 区间求和） */
export function flowEstimate(subStat) {
  if (!subStat) return 0;
  // v4：computeStats 已按区间对 flowSeries 求和；旧数据只有快照 flow
  return subStat.flow != null && Number.isFinite(+subStat.flow) ? +subStat.flow : 0;
}

function renderMarketBlock(app) {
  const loading = document.getElementById("mktLoading");
  const mkt = app.market;
  const legend = document.getElementById("mktLegend");
  if (!mkt) {
    if (loading) loading.hidden = true;
    const host = document.getElementById("mktWrap");
    if (host && !host.querySelector(".chart-empty")) {
      // 用覆盖层而不是替换 innerHTML：保留 canvas，切回有数据的口径时可直接复用实例
      const div = document.createElement("div");
      div.className = "chart-empty";
      div.innerHTML = `<div class="state"><div class="state-ico" aria-hidden="true"><svg width="18" height="18"><use href="#i-chart"/></svg></div>
        <p class="state-title">市场总览数据未提供</p>
        <p class="state-desc">当前数据包没有 market.json（全市场沪深拆分）。其余功能不受影响，可与数据管线确认后再试。</p></div>`;
      host.append(div);
    }
    if (legend) legend.hidden = true;
    document.getElementById("typeBars")?.replaceChildren();
    const te = document.getElementById("typeEmpty");
    if (te) te.hidden = false;
    return;
  }
  document.getElementById("mktWrap")?.querySelector(".chart-empty")?.remove();
  if (legend) legend.hidden = false;
  const ms = marketRangeStats(mkt, state.rangeInfo);
  if (!ms) return;
  const picks = ms.scale;
  const unit = mkt.unit?.scale || "亿元";
  app.onMarketRender?.({
    dates: ms.dates,
    sh: ms.sh.scale,
    sz: ms.sz.scale,
    total: picks.series,
    unit,
  });
  const end = state.rangeInfo.to;
  const sub = document.getElementById("mktSub");
  if (sub) {
    const last = ms.dates.slice().reverse().find((_, i) => picks.series[picks.series.length - 1 - i] != null);
    const asOf = last ? `规模截至 ${last}` : "区间内规模暂缺";
    const disclosed = app.meta?.sourceCoverage?.date;
    sub.textContent = (disclosed && end === disclosed ? `份额截至 ${disclosed} · ` : "") + asOf + marketPricing(mkt, end);
    if (picks.last == null) sub.textContent += ` · ${end} 净值覆盖不足`;
  }
  const note = document.getElementById("mktNote");
  if (note) {
    const gaps = ms.dates.filter((_, i) => picks.series[i] == null);
    const recent = gaps.length ? `区间内 ${gaps.length} 天规模暂缺${gaps.length > 3 ? "，最近 3 天" : ""}（${gaps.slice(-3).join("、")}）。` : "";
    const retired = mkt.liquidation;
    const history = retired && end >= retired.from && ms.dates[0] <= retired.through ? retired.note : "";
    note.textContent = [recent, closureNote(Object.values(app.subs ?? {}), state.rangeInfo), mkt.note, history].filter(Boolean).join(" ");
  }
  renderTypeBars(app, mkt);
}

function renderTypeBars(app, mkt) {
  const host = document.getElementById("typeBars");
  const empty = document.getElementById("typeEmpty");
  if (!host) return;
  const latest = mkt.total?.scale;
  const waiting = Array.isArray(latest) && latest[latest.length - 1] == null;
  const list = !waiting && Array.isArray(mkt.byType) ? mkt.byType.filter((r) => Number.isFinite(r.scale)) : [];
  const message = empty?.querySelector(".state-desc");
  if (message) message.textContent = waiting ? `${mkt.asOf || "最新交易日"} 净值待补齐，暂不计算占比。` : "暂无按类型分布数据。";
  if (!list.length) {
    host.innerHTML = "";
    if (empty) empty.hidden = false;
    return;
  }
  if (empty) empty.hidden = true;
  const key = "scale";
  const total = list.reduce((s, x) => s + (x[key] || 0), 0) || 1;
  const sorted = list.sort((a, b) => (b[key] || 0) - (a[key] || 0));
  host.innerHTML = sorted
    .map((x, i) => {
      const v = x[key] || 0;
      const pct = (v / total) * 100;
      return `<div class="typebar-row" title="${esc(x.type)}：${cnum(v, 1)}（${pct.toFixed(1)}%），${x.etfs || "—"} 只 ETF">
        <span class="typebar-name">${esc(x.type)}</span>
        <span class="typebar-track"><span class="typebar-fill" style="width:${Math.max(2, pct).toFixed(1)}%;opacity:${(0.92 - i * 0.1).toFixed(2)}"></span></span>
        <span class="typebar-val">${pct.toFixed(1)}%</span>
      </div>`;
    })
    .join("");
}

function renderCatGrid(app) {
  const host = document.getElementById("catGrid");
  if (!host) return;
  const stats = app.stats;
  // 大类色以 meta.categories 为准（app.cats 的颜色可能来自旧索引或首位小类色）
  const metaColor = new Map((app.meta?.categories || []).map((c) => [c.key, c.color]));
  const colorOf = (c) => metaColor.get(c.key) || c.color || "#8b949e";
  if (!app.subsReady) {
    host.innerHTML = (app.cats || [])
      .map(
        (c) => `<div class="catcard" aria-hidden="true" style="--cat-color:${esc(colorOf(c))}">
          <span class="catcard-top">
            <span class="cat-dot" style="background:${esc(colorOf(c))}"></span>
            <span class="catcard-name">${esc(c.label)}</span>
            <span class="catcard-count">${c.subs ?? "—"} 小类</span>
          </span>
          <span class="catcard-mid"><span class="sk" style="width:72px;height:20px"></span><span class="sk" style="width:64px;height:18px"></span></span>
          <span class="sk" style="height:26px;margin-top:2px"></span>
          <span class="catcard-foot"><span class="sk sk-line" style="width:60px"></span><span class="sk sk-line" style="width:28px"></span></span>
        </div>`
      )
      .join("");
    return;
  }
  host.innerHTML = (app.cats || [])
    .map((c) => {
      const bond = isBondCat(c.key, c.label);
      let s = stats?.byCat?.get(c.key);
      const scaleSum = (app.subsByCat?.get(c.key) || []).reduce((acc, name) => acc + (stats?.byName?.get(name)?.scale || 0), 0);
      let bondScale = null;
      if (bond && !s?.pendingNav) {
        bondScale = catScaleStats(app, c.key);
        if (bondScale) s = { ...s, pct: bondScale.pct, delta: bondScale.delta, series: bondScale.series, count: s?.count ?? 0 };
      }
      const pct = s?.pct;
      const unit = "亿元";
      const color = toneColor(c.color, isDark());
      return `<button class="catcard" type="button" data-cat="${esc(c.key)}" style="--cat-color:${esc(colorOf(c))}" aria-label="${esc(
        c.label
      )}：区间变化 ${fmtPct(pct, 2)}">
        <span class="catcard-top">
          <span class="cat-dot" style="background:${esc(color)}"></span>
          <span class="catcard-name">${esc(c.label)}</span>
          <span class="catcard-count" ${c.subs && s?.count != null && s.count !== c.subs ? `title="口径 ${c.subs} 个小类，当前有区间数据 ${s.count} 个"` : ""}>${
            c.subs && s?.count != null && s.count !== c.subs ? `${s.count}/${c.subs}` : (s?.count ?? c.subs ?? "—")
          } 小类</span>
        </span>
        <span class="catcard-mid">
          <span class="catcard-val">${s?.pendingNav ? "无净值" : fmtPct(pct, 2)}</span>
          <span class="chip ${(s?.delta || 0) > 0 ? "chip--up" : (s?.delta || 0) < 0 ? "chip--down" : "chip--flat"}">${esc(
        fmtSigned(s?.delta, 1)
      )} ${unit}</span>
        </span>
        <span class="catcard-spark" aria-hidden="true">${
          s && s.series ? sparkSVG(s.series, { w: 220, h: 26, color, area: true, stroke: 1.4 }) : ""
        }</span>
        <span class="catcard-foot">
          ${
            s?.pendingNav ? "<span>暂不计算区间变化</span>" : bond
              ? `<span>规模口径 ${bondScale ? cnum(bondScale.last, 0) + " 亿" : scaleSum ? cnum(scaleSum, 0) + " 亿" : "—"}</span><span class="chip chip--line chip--sm" title="债券 ETF 份额为面值 100 元口径，跨资产相加无意义，本卡按规模展示">面值口径</span>`
              : `<span>规模 ${scaleSum ? cnum(scaleSum, 0) + " 亿" : "—"}</span><span>${esc(dirCn(s?.delta))}</span>`
          }
        </span>
      </button>`;
    })
    .join("");
}

function topRows(app, dir, n = 8) {
  // 净申购来自 subs.flowSeries（无需 charts），规模/变化率来自已加载 charts 的 stats
  const names = Object.keys(app.subs || {}).filter((x) => x !== "__dates");
  const subs = names
    .map((name) => {
      const st = app.stats?.byName?.get(name) || {};
      const entry = app.subs[name] || {};
      return {
        name,
        cat: entry.cat,
        color: entry.color,
        series: st.series || null,
        pct: Number.isFinite(st.pct) ? st.pct : null,
        delta: Number.isFinite(st.delta) ? st.delta : null,
        flow: flowSumRange(app, name),
      };
    })
    .filter((s) => Number.isFinite(s.flow));
  // in：净申购降序；out：净申购升序
  const sorted = subs.slice().sort((a, b) => (dir === "in" ? b.flow - a.flow : a.flow - b.flow));
  const base = sorted.slice(0, n);
  const sort = state.topSort[dir] || { key: "flow", dir: dir === "in" ? -1 : 1 };
  const list = base.slice().sort((a, b) => {
    if (sort.key === "name") return sort.dir * String(a.name).localeCompare(String(b.name), "zh-CN");
    const av = a[sort.key];
    const bv = b[sort.key];
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    return sort.dir * ((a[sort.key] ?? -Infinity) - (b[sort.key] ?? -Infinity));
  });
  return list;
}

export function renderTopTables(app) {
  for (const [id, dir] of [["tblTopIn", "in"], ["tblTopOut", "out"]]) {
    const tbl = document.getElementById(id);
    if (!tbl) continue;
    const tbody = tbl.querySelector("tbody");
    if (!app.subsReady) {
      tbody.innerHTML = skeletonRows(5, 8);
      continue;
    }
    const rows = topRows(app, dir, 8);
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="5"><div class="state state--sm"><p class="state-desc">当前区间没有可比较的数据</p></div></td></tr>`;
      continue;
    }
    const sort = state.topSort[dir] || { key: "flow", dir: dir === "in" ? -1 : 1 };
    tbl.querySelectorAll("thead th[data-sort-key]").forEach((th) => {
      if (/** @type {HTMLElement} */ (th).dataset.sortKey === sort.key) th.setAttribute("aria-sort", sort.dir > 0 ? "ascending" : "descending");
      else th.removeAttribute("aria-sort");
    });
    tbody.innerHTML = rows
      .map((s, i) => {
        const c = toneColor(app.subsByCat ? catColorOf(app, s.cat) : "#888", isDark());
        return `<tr data-sub="${esc(s.name)}" data-cat="${esc(s.cat)}" tabindex="0">
        <td>${i + 1}</td>
        <td><span class="cell-name"><span class="cat-dot" style="background:${esc(c)}"></span>${esc(s.name)}</span></td>
        <td class="num ${s.flow > 0 ? "up" : s.flow < 0 ? "down" : "flat"}">${esc(fmtSigned(s.flow, 1))}</td>
        <td class="num ${s.pct > 0 ? "up" : s.pct < 0 ? "down" : "flat"}">${esc(fmtPct(s.pct, 2))}</td>
        <td class="num" aria-hidden="true">${s.series ? sparkSVG(s.series, { w: 104, h: 32, color: s.flow >= 0 ? "var(--up)" : "var(--down)", stroke: 1.3, fill: true }) : ""}</td>
      </tr>`;
      })
      .join("");
  }
  const sub = document.getElementById("topInSub");
  if (sub) sub.textContent = `${rangeText(app)} · 按区间净申购排序`;
  const sub2 = document.getElementById("topOutSub");
  if (sub2) sub2.textContent = `负值为净赎回（亿元）· ${rangeText(app)}`;
}

export function renderOverviewWatch(app) {
  const card = document.getElementById("ovWatchCard");
  const grid = document.getElementById("ovWatchGrid");
  if (!card || !grid) return;
  const names = state.watch.filter((n) => !app.subs || app.subs[n]);
  if (!names.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  if (!app.subsReady) {
    grid.innerHTML = state.watch
      .slice(0, 3)
      .map(
        () => `<div class="watchcard" aria-hidden="true">
        <div class="watchcard-head"><div class="watchcard-title"><span class="sk sk-line" style="width:80px"></span></div></div>
        <div class="sk" style="height:22px;width:110px"></div>
        <div class="sk" style="height:40px"></div>
      </div>`
      )
      .join("");
    return;
  }
  grid.innerHTML = names.slice(0, 3).map((n) => watchCardHTML(app, n)).join("");
}

/* ============================ 自选 ============================ */

export function watchCardHTML(app, name) {
  const s = app.stats?.byName?.get(name);
  const cat = esc(catLabelOf(app, s?.cat || app.subs?.[name]?.cat));
  const color = toneColor(s?.color || app.subs?.[name]?.color || "#888", isDark());
  const pct = s?.pct;
  return `<article class="watchcard" data-sub="${esc(name)}" data-cat="${esc(s?.cat || app.subs?.[name]?.cat || "")}">
    <div class="watchcard-head">
      <div class="watchcard-title">
        <b>${esc(name)}</b>
        <span>${cat}</span>
      </div>
      <div class="watchcard-actions">
        <button class="star-btn" type="button" data-unwatch="${esc(name)}" aria-pressed="true" aria-label="取消自选 ${esc(name)}" title="取消自选">
          <svg aria-hidden="true"><use href="#i-star"/></svg>
        </button>
      </div>
    </div>
    <div class="watchcard-val">
      <span><b>${esc(cnum(s?.last, 1))}</b><span class="unit dim t-2xs"> 亿元</span></span>
      <span class="delta ${pct > 0 ? "delta--up" : pct < 0 ? "delta--down" : "delta--flat"}">${fmtPct(pct, 2)}</span>
    </div>
    <div class="watchcard-spark" aria-hidden="true">${s && s.series ? sparkSVG(s.series, { w: 260, h: 40, color, area: true }) : ""}</div>
    <div class="watchcard-foot">
      <span>净申购 ${s?.flow != null ? fmtSigned(s.flow, 1) + " 亿" : "—"}</span>
      <button class="linkbtn" type="button" data-sub="${esc(name)}" data-cat="${esc(s?.cat || "")}">明细 ›</button>
    </div>
  </article>`;
}

export function renderWatch(app) {
  state.watchOther = otherWatch().length;
  const body = document.getElementById("watchBody");
  const kpis = document.getElementById("watchKpis");
  const sub = document.getElementById("watchSub");
  if (!body) return;
  const watchNames = state.watch.filter((n) => !app.subs || app.subs[n]);
  const missing = state.watch.length - watchNames.length;
  if (sub) {
    const otherCount = state.watchOther || 0;
    sub.textContent = `${watchNames.length} 个小类 · ${rangeText(app)} · 保存在本地浏览器${
      missing > 0 ? ` · 另有 ${missing} 个暂无数据` : ""
    }${otherCount > 0 ? ` · 另有 ${otherCount} 个在另一套口径中` : ""}`;
  }
  if (watchNames.length && !app.subsReady) {
    if (kpis) kpis.innerHTML = Array.from({ length: 4 }).map(() => `<div class="kpi" aria-hidden="true"><div class="sk sk-line" style="width:70px"></div><div class="sk" style="height:26px;width:110px;margin:8px 0"></div><div class="sk sk-line" style="width:120px"></div></div>`).join("");
    body.innerHTML = `<div class="watchgrid">${state.watch
      .map(
        () => `<div class="watchcard" aria-hidden="true"><div class="watchcard-head"><div class="watchcard-title"><span class="sk sk-line" style="width:90px"></span></div></div><div class="sk" style="height:22px;width:110px"></div><div class="sk" style="height:40px"></div><div class="sk sk-line" style="width:70%"></div></div>`
      )
      .join("")}</div>`;
    return;
  }
  if (!watchNames.length) {
    if (kpis) kpis.innerHTML = "";
    body.innerHTML = `<div class="card"><div class="card-body">
      <div class="state" style="padding:var(--sp-9) var(--sp-5)">
        <div class="state-ico" aria-hidden="true"><svg width="20" height="20"><use href="#i-star-line"/></svg></div>
        <p class="state-title">还没有自选</p>
        <p class="state-desc">在任意小类（左侧导航、表格行、搜索面板或详情抽屉）点击 ☆ 就能把它加入自选。自选只保存在本机浏览器，不上传任何数据。</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:4px">
          <button class="btn btn--primary btn--sm" type="button" data-nav="overview">去总览挑几个</button>
          <button class="btn btn--sm" type="button" id="watchEmptySearch">搜索小类</button>
        </div>
      </div>
    </div></div>`;
    return;
  }
  const stats = watchNames.map((n) => app.stats?.byName?.get(n)).filter(Boolean);
  const gaps = pendingInRange(app, watchNames);
  const sumScale = gaps.last ? null : stats.reduce((s, x) => s + (x.last || 0), 0);
  const flow = gaps.flowDate ? null : watchNames.reduce((s, n) => s + (flowSumRange(app, n) || 0), 0);
  const avgPct = !gaps.first && !gaps.last && stats.length ? stats.reduce((s, x) => s + (x.pct || 0), 0) / stats.length : null;
  if (kpis) {
    kpis.innerHTML = [
      kpiCard("自选数量", String(state.watch.length), "个", `<span class="dim">已覆盖 ${new Set(stats.map((s) => s.cat)).size} 个大类</span>`),
      kpiCard("合计规模", sumScale ? cnum(sumScale, 0) : "—", "亿元", `<span class="dim">${rangeText(app)}</span>`),
      kpiCard("区间净申购", fmtSigned(flow, 1), flow == null ? "" : "亿元", gaps.flowDate ? flowGapNote(gaps.flowDates, state.rangeInfo.to, gaps.closures) : `<span class="dim">${app.flowComplete ? "逐日累加（一级申赎）" : "规模变化近似"}</span>`),
      kpiCard(
        "平均区间变化",
        fmtPct(avgPct, 2),
        "",
        gaps.first || gaps.last ? "区间端点无净值" : gaps.flowDate ? flowGapNote(gaps.flowDates, state.rangeInfo.to, gaps.closures) : `<span class="delta ${flow > 0 ? "delta--up" : flow < 0 ? "delta--down" : "delta--flat"}">${esc(fmtSigned(flow, 1))} 亿元</span><span class="dim">${
          app.flowComplete ? "区间净申购" : "净申购估算"
        }</span>`,
        avgPct != null ? (avgPct >= 0 ? "var(--up)" : "var(--down)") : undefined
      ),
    ].join("");
  }
  body.innerHTML = `<div class="watchgrid">${watchNames.map((n) => watchCardHTML(app, n)).join("")}</div>
    ${
      missing > 0
        ? `<p class="notice" style="margin-top:var(--sp-4)"><svg aria-hidden="true"><use href="#i-info"/></svg><span>有 ${missing} 个自选小类不在当前「${state.taxonomy === "legacy" ? "原看板口径" : "新版分类"}」下，已自动隐藏；切回另一套口径可以看到它们。</span></p>`
        : ""
    }
    <p class="notice" style="margin-top:var(--sp-4)">
      <svg aria-hidden="true"><use href="#i-info"/></svg>
      <span>${
        app.flowComplete
          ? "「区间净申购」为区间内交易日逐日净申购（Δ份额 × 当日单位净值）之和，不含期初当天（期初当天属于上一区间）；已退市或缺少净值的成分不计入，不等同于交易所口径的申赎金额。"
          : "「区间净申购」在逐日数据未加载时按规模变化近似；全量图表加载后会自动切换为每日净申购求和。"
      }</span>
    </p>`;
}

function kpiCard(label, num, unit, foot, dot) {
  return `<div class="kpi">
    <div class="kpi-top"><span class="kpi-label"><span class="kpi-dot" style="background:${dot || "var(--accent)"}"></span>${esc(
    label
  )}</span></div>
    <div class="kpi-val num">${esc(num)}<span class="unit">${esc(unit)}</span></div>
    <div class="kpi-foot">${foot}</div>
  </div>`;
}

/* ============================ 大类视图 ============================ */

/** 大类/小类标题与面包屑：聚焦小类时大标题变成小类名 */
export function syncCatHeading(app) {
  const key = state.cat;
  const c = app?.catMap?.get(key);
  if (!c) return;
  const title = document.getElementById("catTitle");
  const sub = document.getElementById("catSub");
  const summary = app.stats?.byCat?.get(key);
  const focused = !!(state.sub && (app.subsByCat?.get(key) || []).includes(state.sub));
  if (title) title.textContent = focused ? state.sub : c.label;
  if (!sub) return;
  const names = app.subsByCat?.get(key) || [];
  const closure = closureNote(names.map(n => app.subs?.[n]), state.rangeInfo);
  const flow = pendingInRange(app, names).flowDate ? null : app.catFlowOf
    ? app.catFlowOf(key)
    : (app.subsByCat?.get(key) || []).reduce((s, n) => s + flowEstimate(app.stats?.byName?.get(n)), 0);
  sub.innerHTML = [
    focused ? `<span class="chip chip--line" title="所属大类">${esc(c.label)}</span>` : "",
    focused ? `<span class="chip chip--accent">单系列</span>` : "",
    `<span class="chip chip--line">${esc(rangeText(app))}</span>`,
    `<span>${app.subsReady ? (summary?.count ?? "—") : (c.subs ?? "—")} 个细分行业</span>`,
    `<span class="delta ${summary?.pct > 0 ? "delta--up" : summary?.pct < 0 ? "delta--down" : "delta--flat"}">${fmtPct(
      summary?.pct,
      2
    )}</span>`,
    `<span class="dim">区间净申购 ${flow == null ? "暂缺" : esc(fmtSigned(flow, 1)) + " 亿元"}</span>`,
    closure ? `<span class="dim">${esc(closure)}</span>` : "",
    state.compare.length
      ? `<span class="cmp-chips"><span class="dim">对比 ${state.compare.length} 个</span>${state.compare
          .map(
            (n) =>
              `<span class="chip chip--accent cmp-chip" style="--lc:${toneColor(
                COMPARE_COLORS[state.compare.indexOf(n) % COMPARE_COLORS.length],
                isDark()
              )}"><span class="lc-dot"></span>${esc(n)}<button class="rc-x" type="button" data-uncompare="${esc(
                n
              )}" aria-label="移出对比 ${esc(n)}" title="移出对比"><svg width="9" height="9"><use href="#i-close"/></svg></button></span>`
          )
          .join("")}<button class="linkbtn" type="button" data-clear-compare="1">清空</button></span>`
      : "",
  ].join("");
}

export function renderCategory(app, opts = {}) {
  const cat = state.cat;
  const key = cat || app.cats?.[0]?.key;
  const c = app.catMap?.get(key);
  if (!c) return;
  syncCatHeading(app);
  const sub2 = document.getElementById("catTableSub");
  if (sub2) sub2.textContent = `${rangeText(app)} · 点击表头排序 · 点击行看明细`;
  const note = document.getElementById("chartNoteRange");
  if (note) note.textContent = `当前区间 ${rangeText(app)}`;

  renderCatTable(app, key);
  renderCatSide(app, key);
  if (!app.subsReady) {
    const t = document.getElementById("tblCat")?.querySelector("tbody");
    if (t) t.innerHTML = skeletonRows(6, 8);
    const k = document.getElementById("catKpis");
    if (k)
      k.innerHTML = Array.from({ length: 4 })
        .map(() => `<div><dt><span class="sk sk-line" style="width:64px"></span></dt><dd><span class="sk" style="display:block;height:22px;width:80px;margin-top:4px"></span></dd></div>`)
        .join("");
    document.getElementById("catTopIn").innerHTML = "";
    document.getElementById("catTopOut").innerHTML = "";
  }
  if (opts.chart !== false) app.onCategoryRender?.(key);
}

/** 端点回退说明（期初/期末实际生效日期） */
function coverageTip(s) {
  if (!s) return "";
  const dates = state.calendar || [];
  const bits = [];
  if (s.pendingStart) bits.push(s.navClosures?.includes(dates[s.firstIdx]) ? "期初纽约休市，无同日净值" : "期初净值待补");
  if (s.pendingEnd) bits.push(s.navClosures?.includes(dates[s.lastIdx]) ? "期末纽约休市，无同日净值" : "期末净值待补");
  if (s.lowStart) bits.push(`期初调整至 ${dates[s.firstIdx] || "—"}`);
  if (s.lowEnd) bits.push(`期末回退至 ${dates[s.lastIdx] || "—"}`);
  if (!bits.length && s.lowCoverage) bits.push("端点计价覆盖低于 60%，保留原日期");
  return bits.join("，");
}

function coverageBadge(s) {
  const tip = coverageTip(s);
  const label = s.pendingStart || s.pendingEnd ? "无净值" : s.lowStart || s.lowEnd ? "日期调整" : "低覆盖";
  return tip ? `<span class="cov-badge" title="${esc(tip)}" tabindex="0" role="note">${label}</span>` : "";
}

function renderCatTable(app, key) {
  const tbl = document.getElementById("tblCat");
  if (!tbl) return;
  const tbody = tbl.querySelector("tbody");
  const names = app.subsByCat?.get(key) || [];
  const rows = names
    .map((n) => app.stats?.byName?.get(n))
    .filter((s) => s && (s.pendingEnd || Number.isFinite(s.last)) && Array.isArray(s.series))
    .map((s) => ({ ...s, name: s.name }));
  const { key: sortKey, dir } = state.catSort;
  rows.sort((a, b) => {
    if (sortKey === "name") return dir * String(a.name).localeCompare(String(b.name), "zh-CN");
    const av = a[sortKey], bv = b[sortKey];
    if (av == null || bv == null) return av == null ? (bv == null ? 0 : 1) : -1;
    return dir * (av - bv);
  });
  // 默认折叠前 12 行，可展开全部（行多时避免把页面拉太长）
  const COLLAPSE_AT = 12;
  const expanded = !!state.catTableExpanded;
  const shown = expanded ? rows : rows.slice(0, COLLAPSE_AT);
  tbody.innerHTML = shown
    .map((s) => {
      const color = toneColor(s.color, isDark());
      return `<tr data-sub="${esc(s.name)}" data-cat="${esc(s.cat)}" tabindex="0">
      <td><span class="cell-name"><span class="cat-dot" style="background:${esc(color)}"></span>${esc(s.name)}</span></td>
      <td class="num"${s.lowEnd ? ` title="${esc(coverageTip(s))}"` : ""}>${esc(cnum(s.last, 1))}</td>
      <td class="num ${s.flow > 0 ? "up" : s.flow < 0 ? "down" : "flat"}">${esc(fmtSigned(s.flow, 1))}</td>
      <td class="num ${s.pct > 0 ? "up" : s.pct < 0 ? "down" : "flat"}">${esc(fmtPct(s.pct, 2))}${coverageBadge(s)}</td>
      <td class="num cat-spark">${sparkSVG(s.series, { w: 104, h: 32, color, stroke: 1.3, fill: true })}</td>
    </tr>`;
    })
    .join("");
  const covNote = document.getElementById("catCovNote");
  if (covNote) {
    const fb = rows.filter((x) => x.lowStart || x.lowEnd);
    if (fb.length) {
      const dates = state.calendar || [];
      const starts = rows.filter((x) => x.lowStart);
      const ends = rows.filter((x) => x.lowEnd);
      const parts = [];
      if (starts.length) {
        parts.push(
          `期初调整 ${starts.slice(0, 4).map((x) => `${x.name}→${dates[x.firstIdx] || "—"}`).join("、")}${
            starts.length > 4 ? ` 等 ${starts.length} 个` : ""
          }`
        );
      }
      if (ends.length) {
        parts.push(
          `期末回退 ${ends.slice(0, 4).map((x) => `${x.name}→${dates[x.lastIdx] || "—"}`).join("、")}${
            ends.length > 4 ? ` 等 ${ends.length} 个` : ""
          }`
        );
      }
      covNote.hidden = false;
      covNote.textContent = `低覆盖端点已调整（${parts.join("，")}）。变化率按实际计价日期计算。`;
    } else {
      covNote.hidden = true;
      covNote.textContent = "";
    }
  }
  const more = document.getElementById("catTableMore");
  if (more) {
    more.hidden = rows.length <= COLLAPSE_AT;
    more.textContent = expanded ? "收起" : `展开全部 ${rows.length} 行`;
    more.setAttribute("aria-expanded", String(expanded));
  }
  tbl.querySelectorAll("thead th[data-sort-key]").forEach((th) => {
    const k = /** @type {HTMLElement} */ (th).dataset.sortKey;
    if (k === sortKey) th.setAttribute("aria-sort", dir > 0 ? "ascending" : "descending");
    else th.removeAttribute("aria-sort");
  });
}

function renderCatSide(app, key) {
  const kpis = document.getElementById("catKpis");
  const names = app.subsByCat?.get(key) || [];
  const stats = names.map((n) => app.stats?.byName?.get(n)).filter(Boolean);
  const known = stats.filter((x) => Number.isFinite(x.first) && Number.isFinite(x.last));
  const gaps = pendingInRange(app, names);
  const first = gaps.first ? null : (gaps.last ? stats : known).reduce((s, x) => s + (x.first || 0), 0);
  const last = gaps.last ? null : (gaps.first ? stats : known).reduce((s, x) => s + (x.last || 0), 0);
  const flow = gaps.flowDate ? null : names.reduce((s, n) => s + (flowSumRange(app, n) || 0), 0);
  const pct = first && last != null ? ((last - first) / Math.abs(first)) * 100 : null;
  const startFb = stats.filter((x) => x.lowStart);
  const endFb = stats.filter((x) => x.lowEnd);
  const fbTip = (list, which) => {
    const dates = state.calendar || [];
    const shown = list
      .slice(0, 4)
      .map((x) => `${x.name}→${dates[which === "start" ? x.firstIdx : x.lastIdx] || "—"}`)
      .join("、");
    return `${which === "start" ? "期初" : "期末"}调整至 ${shown}${list.length > 4 ? ` 等 ${list.length} 个` : ""}`;
  };
  const startBadge = gaps.first ? (gaps.closures.has(state.rangeInfo.from) ? "休市无净值" : "净值待补") : startFb.length ? `<span class="cov-badge" title="${esc(fbTip(startFb, "start"))}" tabindex="0" role="note">日期调整</span>` : "";
  const endBadge = gaps.last ? (gaps.closures.has(state.rangeInfo.to) ? "休市无净值" : "净值待补") : endFb.length ? `<span class="cov-badge" title="${esc(fbTip(endFb, "end"))}" tabindex="0" role="note">日期调整</span>` : "";
  const pctBadge = gaps.first || gaps.last ? "" : startFb.length || endFb.length ? `<span class="cov-badge" title="${esc([startFb.length ? fbTip(startFb, "start") : "", endFb.length ? fbTip(endFb, "end") : ""].filter(Boolean).join("；"))}" tabindex="0" role="note">日期调整</span>` : "";
  if (kpis) {
    kpis.innerHTML = `<div><dt>区间起点规模</dt><dd class="num">${esc(cnum(first, 1))}<span class="unit">亿元</span>${startBadge}</dd></div>
      <div><dt>区间终点规模</dt><dd class="num">${esc(cnum(last, 1))}<span class="unit">亿元</span>${endBadge}</dd></div>
      <div><dt>区间变化率</dt><dd class="num ${pct > 0 ? "up" : pct < 0 ? "down" : "flat"}">${esc(fmtPct(pct, 2))}${pctBadge}</dd></div>
      <div><dt>区间净申购</dt><dd class="num ${flow > 0 ? "up" : flow < 0 ? "down" : "flat"}">${esc(fmtSigned(flow, 1))}<span class="unit">亿元</span></dd></div>`;
  }
  const renderRank = (hostId, dir) => {
    const host = document.getElementById(hostId);
    if (!host) return;
    const sorted = stats.slice().sort((a, b) => (dir === "in" ? b.flow - a.flow : a.flow - b.flow));
    const list = dir === "in" ? sorted.filter((s) => s.flow > 0).slice(0, 3) : sorted.filter((s) => s.flow < 0).slice(0, 3);
    if (!list.length) {
      host.innerHTML = `<p class="t-2xs dim" style="padding:6px 12px">该区间无${dir === "in" ? "净申购" : "净流出"}的小类</p>`;
      return;
    }
    host.innerHTML = list
      .map(
        (s, i) => `<button class="rankrow" type="button" data-sub="${esc(s.name)}" data-cat="${esc(s.cat)}">
        <span class="rankrow-idx">${i + 1}</span>
        <span class="cat-dot" style="background:${esc(toneColor(s.color, isDark()))}"></span>
        <span class="rankrow-name">${esc(s.name)}</span>
        <span class="rankrow-val ${s.flow > 0 ? "up" : "down"}">${esc(fmtSigned(s.flow, 1))}</span>
      </button>`
      )
      .join("");
  };
  renderRank("catTopIn", "in");
  renderRank("catTopOut", "out");
}

/* ============================ 图表图例 ============================ */

/** 聚焦态图例：主指标只展示；叠加项可点击单独开关（带单位） */
export function renderFocusLegend(items, onToggle) {
  const host = document.getElementById("chartLegend");
  if (!host) return;
  host.innerHTML = (items || [])
    .map((it) => {
      const dot = it.kind === "bar" ? "lc-dot lc-dot--flow" : "lc-dot";
      const val = it.value == null ? "" : `<span class="lc-val">${esc(cnum(it.value, 1))}</span>`;
      return `<button class="legend-chip legend-chip--ov" type="button" data-metric-toggle="${esc(it.id)}" aria-pressed="true"
        title="点击取消「${esc(it.label)}」">
        <span class="${dot}"${it.kind === "bar" ? "" : ` style="--lc:${toneColor(it.color, isDark())}"`}></span>
        <span class="lc-name">${esc(it.label)}</span><span class="lc-unit">${esc(it.unit)}</span>${val}
      </button>`;
    })
    .join("");
  host.onclick = (e) => {
    const b = /** @type {HTMLElement} */ (e.target).closest("[data-metric-toggle]");
    if (b) onToggle(/** @type {HTMLElement} */ (b).dataset.metricToggle);
  };
}

export function renderLegend(series, focused, onFocus, { compare = false } = {}) {
  const host = document.getElementById("chartLegend");
  if (!host) return;
  if (!series.length) {
    host.innerHTML = "";
    return;
  }
  host.innerHTML =
    (compare
      ? ""
      : `<button class="legend-chip legend-chip--all" type="button" data-focus="" aria-pressed="${!focused}">全部</button>`) +
    series
      .map(
        (s) => `<button class="legend-chip${s.hidden ? " is-off" : ""}" type="button" data-focus="${esc(s.name)}" aria-pressed="${
          s.hidden ? "false" : focused === s.name
        }" style="--lc:${esc(toneColor(s.color, isDark()))}" title="${esc(s.name)}：点击${focused === null && s.hidden !== undefined ? "开关该系列" : "聚焦，双击只看该系列"}">
          <span class="lc-dot"></span><span class="lc-name">${esc(s.name)}</span>
          <span class="lc-val">${esc(s.endValue == null ? "" : cnum(s.endValue, 1))}</span>
        </button>`
      )
      .join("");
  // 点击由全局委托处理（document 上的 [data-focus] 分支），避免同一次点击触发两次
}
