import { assert, assertEq, assertMatch, test } from "../framework.mjs";
import { clearCache, isStale, load, peek, setTaxonomy } from "../../web/js/api.js";

function panelFixture() {
  const panel = Object.assign(new EventTarget(), {
    dataset: {}, hidden: true, querySelector: () => null, focus: () => {},
  });
  const mask = { dataset: {}, hidden: true, querySelector: () => panel };
  const body = { innerHTML: "" };
  const foot = { textContent: "" };
  return { panel, mask, body, foot };
}

async function withDrawer(run) {
  const fixture = panelFixture();
  const { mask, body, foot, panel } = fixture;
  const oldDocument = globalThis.document;
  const oldWindow = globalThis.window;
  try {
    globalThis.document = Object.assign(new EventTarget(), {
      getElementById: (id) => ({ qMask: mask, qBody: body, qFoot: foot })[id] ?? null,
      querySelector: () => null,
      querySelectorAll: () => [],
      body: { style: {} },
      documentElement: { clientWidth: 900 },
      activeElement: null,
    });
    globalThis.window = { innerWidth: 900 };
    const { openQuality } = await import("../../web/js/detail.js");
    const { closeOverlay } = await import("../../web/js/ui.js");
    try {
      await run(fixture, openQuality, closeOverlay);
    } finally {
      closeOverlay(panel);
    }
  } finally {
    globalThis.document = oldDocument;
    globalThis.window = oldWindow;
  }
}

test("质量面板：一致率只涵盖共同记录，预期单源与实际来源覆盖单列", async () => {
  await withDrawer(async ({ body }, openQuality) => {
    const source = { sse: { codes: 746 }, szse: { codes: 0 }, ts: { codes: 1506 } };
    const q = {
      summary: { checked: 3730, agree: 3730, ok: true, onlyTs: 0, onlyTsExpected: 3801 },
      days: [{ date: "2026-12-10", count: 0 }, { date: "2026-12-11", count: 0 }],
      detail: { days: [{ perSource: source }, { perSource: source }] },
    };
    await openQuality({ quality: q });
    assertMatch(body.innerHTML, /3,730 \/ 3,730 条完全一致/);
    assertMatch(body.innerHTML, /仅 Tushare（预期单源） 3,801/);
    assertMatch(body.innerHTML, /仅 Tushare（非预期） 0/);
    assertMatch(body.innerHTML, /深交所有记录 0\/2 天/);
    assertMatch(body.innerHTML, /上交所有记录 2\/2 天/);
    assert(!body.innerHTML.includes("深市双源完整"), "旧报告不可推测完整校验天数");
    q.detail.summary = { szse: { completeDays: 0, both: 0 } };
    assert(!body.innerHTML.includes("三源校验通过"), "未参与的来源不能视为通过");
    q.detail.days[1].perSource = { ...source, szse: { codes: 200 } };
    await openQuality({ quality: q });
    assertMatch(body.innerHTML, /深交所有记录 1\/2 天/);
    assertMatch(body.innerHTML, /深市双源完整 0\/2 天 · 共同记录 0 条/);
  });
});

test("质量面板：无交集不显示通过率，旧快照缺失来源时不显示零覆盖", async () => {
  await withDrawer(async ({ body, foot }, openQuality) => {
    await openQuality({
      quality: { summary: { checked: 0, agree: 0, ok: true, rates: { identical: null } }, days: [] },
    });
    assertMatch(body.innerHTML, /无可比对记录/);
    assertMatch(foot.textContent, /数值差异 —/);
    assert(!body.innerHTML.includes('class="unit">%</span>'));
    assert(!body.innerHTML.includes("存在分歧"));
    assert(!body.innerHTML.includes("有记录 0/"));
  });
});

test("浮层：关闭动画结束前重开，不会被上一次关闭的计时器隐藏", async () => {
  await withDrawer(async ({ panel, mask }, openQuality, closeOverlay) => {
    const app = { quality: { summary: {}, days: [] } };
    await openQuality(app);
    closeOverlay(panel);
    await openQuality(app);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assertEq(panel.hidden, false);
    assertEq(mask.hidden, false);
    assertEq(panel.dataset.open, "1");
  });
});

test("数据缓存：失效前的慢请求不能覆盖已加载的新响应", async () => {
  const previousFetch = globalThis.fetch;
  const json = (snapshot) => new Response(JSON.stringify({ snapshot }), { headers: { "content-type": "application/json" } });
  let finishOld;
  try {
    setTaxonomy("v2");
    clearCache();
    globalThis.fetch = () => new Promise((resolve) => { finishOld = resolve; });
    const old = load("market").catch((e) => e);
    clearCache();
    globalThis.fetch = async () => json("new");
    assertEq((await load("market")).snapshot, "new");
    finishOld(json("old"));
    assert(isStale(await old));
    assertEq(peek("market").snapshot, "new");
  } finally {
    globalThis.fetch = previousFetch;
    clearCache();
  }
});

test("质量面板：逐日列出单源代码，独立于共同记录的一致率", async () => {
  await withDrawer(async ({ body }, openQuality) => {
    await openQuality({ quality: {
      summary: { checked: 7534, agree: 7534, ok: true, onlyExchange: 3 },
      detail: { days: [
        { date: "2026-12-15", coverage: { onlyExchange: ["158060"] } },
        { date: "2026-12-16", coverage: { onlyExchange: ["158091", "158110", "<img onerror=x>"] } },
      ] },
    } });
    assertMatch(body.innerHTML, /2026-12-16\s+仅交易所 158091、158110/);
    assertMatch(body.innerHTML, /2026-12-15\s+仅交易所 158060/);
    assertMatch(body.innerHTML, /7,534 \/ 7,534 条完全一致/);
    assert(!body.innerHTML.includes("onerror"));
  });
});

test("大类图与卡片不将缺净值的小类当作零", async () => {
  const { computeStats, state } = await import("../../web/js/state.js");
  const before = state.calendar;
  const dates = ["2026-12-15", "2026-12-16", "2026-12-17"];
  try {
    state.calendar = dates;
    const sub = { 海外: { cat: "A", pendingNav: [dates[2]], coverage: [1, 1, 0.05] }, 正常: { cat: "A" } };
    const chart = { dates, series: [{ name: "海外", scale: [100, 100, null] }, { name: "正常", scale: [5, 6, 7] }] };
    const result = computeStats(sub, { fromIdx: 0, toIdx: 2, days: 3 }, () => chart);
    assertEq(result.byCat.get("A").series.at(-1), null);
    assertEq(result.byCat.get("A").pct, null);
    assertEq(result.byCat.get("A").pendingNav, true);
    assertEq(result.byName.get("正常").last, 7);
  } finally { state.calendar = before; }
});

test("汇总区分端点和区间内净值缺口，净申购不包含期初，也不受其他自选干扰", async () => {
  const { pendingInRange } = await import("../../web/js/views.js");
  const r = { from: "2026-12-15", to: "2026-12-17" };
  const app = { subs: { 甲: { pendingNav: [r.from] }, 乙: { pendingNav: [r.to] },
    丙: { pendingNav: ["2026-12-16"] }, 丁: {} } };
  assertEq(pendingInRange(app, ["甲"], r).first, true);
  assertEq(pendingInRange(app, ["甲", "丁"], r).flowDate, null);
  assertEq(pendingInRange(app, ["乙"], r).last, true);
  assertEq(pendingInRange(app, ["乙", "丙"], r).flowDate, "2026-12-16");
  assertEq(pendingInRange(app, ["丙"], r).last, false);
  assertEq(pendingInRange(app, ["丁"], r).last, false);
});

test("数据包：跳过旧 SW 的 12 月 4 日旧键，校验同日修订，拒绝混入旧版日历", async () => {
  const { createHash } = await import("node:crypto");
  const { hasNewPublication } = await import("../../web/js/api.js");
  const previous = globalThis.fetch;
  const dates = ["2026-12-04", "2026-12-17"];
  const market = { dates, total: { scale: [100, 200] } };
  const sha = createHash("sha256").update(JSON.stringify(market)).digest("hex");
  let meta = { lastTradeDate: dates[1], taxonomy: "v2", updatedAt: "2026-12-18T02:00:00Z",
    files: { "market.json": sha, "charts-broad.json": sha } };
  const calls = [];
  try {
    clearCache(); setTaxonomy("v2");
    globalThis.fetch = async (url, options) => {
      calls.push([url, options.cache]);
      if (url.startsWith("data/meta.json?fresh=")) return Response.json(meta);
      if (url === "data/market.json?v=" + sha) return Response.json({ dates, total: { scale: [100, 5] } });
      if (url.startsWith("data/market.json?v=" + sha + "&fresh=")) return Response.json(market);
      return Response.json({ dates: dates.slice(0, 1) });
    };
    assertEq((await load("meta")).lastTradeDate, dates[1]);
    assertEq((await load("market")).total.scale[1], 200);
    assertEq(calls.length, 3);
    assert(calls.every(([, policy]) => policy === "no-store"));
    assertEq(await hasNewPublication(), false);
    meta = { ...meta, updatedAt: "2026-12-18T03:00:00Z", files: { "market.json": "a".repeat(64) } };
    assertEq(await hasNewPublication(), true);
    meta = { ...meta, lastTradeDate: dates[0] };
    assertEq(await hasNewPublication(), false);
    const error = await load("charts:broad").catch(e => e);
    assert(error.detail?.mismatch);
    assertEq(peek("charts:broad"), undefined);
    assert(!calls.some(([url]) => url.startsWith("api/")));
    clearCache(); setTaxonomy("legacy");
    globalThis.fetch = async url => url.startsWith("data/legacy/meta.json?")
      ? Response.json({ lastTradeDate: dates[1] }) : Response.json({ __dates: dates.slice(0, 1) });
    await load("meta");
    assert((await load("subs").catch(e => e)).detail?.mismatch);
  } finally {
    globalThis.fetch = previous; clearCache(); setTaxonomy("v2");
  }
});

test("离线：清单先联网，断网只回落同口径和同版本，错误响应不能覆盖缓存", async () => {
  const { createHash } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const origin = "https://example.test";
  const entries = new Map(), handlers = {};
  const cache = {
    async match(key) { return entries.get(key)?.clone(); },
    async put(key, res) { entries.set(key, res); },
    async keys(key) { return [...entries.keys()].filter(k => k.split("?")[0] === key.split("?")[0]); },
    async delete(key) { return entries.delete(key); },
  };
  let reply;
  runInNewContext(readFileSync(new URL("../../web/public/sw.js", import.meta.url), "utf8"), {
    URL, Response, Headers, crypto: globalThis.crypto, __PRECACHE_ARRAY__: [],
    self: { location: { origin }, addEventListener(event, fn) { handlers[event] = fn; } },
    caches: { open: async () => cache },
    fetch: async () => { if (!reply) throw Error("offline"); return reply.clone(); },
  });
  const request = async key => {
    let response;
    handlers.fetch({ request: new Request(origin + "/ebbflow/data/" + key), respondWith(p) { response = p; } });
    return response;
  };
  reply = Response.json({ lastTradeDate: "2026-12-04" });
  await request("meta.json?fresh=1");
  reply = Response.json({ lastTradeDate: "2026-12-17" });
  assertEq((await (await request("meta.json?fresh=2")).json()).lastTradeDate, "2026-12-17");
  assertEq(entries.size, 1);
  const real = { dates: ["2026-12-17"] };
  const sha = createHash("sha256").update(JSON.stringify(real)).digest("hex");
  reply = Response.json(real);
  await request("market.json?v=" + sha);
  reply = Response.json({ dates: ["2026-12-04"] });
  await request("market.json?v=" + sha + "&fresh=3");
  reply = new Response("unavailable", { status: 503 });
  assertEq((await request("meta.json?fresh=4")).status, 503);
  reply = null;
  const offline = await request("meta.json?fresh=5");
  assertEq(offline.headers.get("X-Ebbflow-Cache"), "offline");
  assertEq((await offline.json()).lastTradeDate, "2026-12-17");
  assertEq((await (await request("market.json?v=" + sha)).json()).dates[0], "2026-12-17");
  assertEq((await request("market.json?v=" + "1".repeat(64))).ok, false);
  assertEq((await request("legacy/meta.json?fresh=6")).ok, false);
  assertEq(await request("meta.json?check=1"), undefined);
});

test("日快照：同日修订优先联网，断网使用最新缓存，在线 404 清理缓存", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const origin = "https://example.test";
  const handlers = {}, stores = new Map(), policies = [];
  const urlOf = key => typeof key === "string" ? key : key.url;
  let reply, cacheUnavailable = false;
  runInNewContext(readFileSync(new URL("../../web/public/sw.js", import.meta.url), "utf8"), {
    URL, Response, Headers, __PRECACHE_ARRAY__: [],
    self: { location: { origin }, addEventListener(event, fn) { handlers[event] = fn; } },
    caches: { async open(name) {
      if (cacheUnavailable) throw Error("cache unavailable");
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name);
      return {
        async match(key) { return entries.get(urlOf(key))?.clone(); },
        async put(key, res) { entries.set(urlOf(key), res); },
        async delete(key) { return entries.delete(urlOf(key)); },
      };
    } },
    fetch: async (_, opts) => {
      policies.push(opts?.cache);
      if (!reply) throw Error("offline");
      return reply.clone();
    },
  });
  const request = path => {
    let response;
    handlers.fetch({ request: new Request(origin + "/ebbflow/" + path), respondWith(p) { response = p; } });
    return response;
  };
  const date = "2026-12-25";
  for (const prefix of ["data/archive/", "data/legacy/archive/"]) {
    const path = prefix + date + ".json";
    reply = Response.json({ date, scale: null });
    assertEq((await (await request(path)).json()).scale, null);
    reply = Response.json({ date, scale: 120 });
    assertEq((await (await request(path)).json()).scale, 120);
    reply = new Response("<html>", { headers: { "content-type": "text/html" } });
    await request(path);
    reply = new Response("unavailable", { status: 503 });
    assertEq((await request(path)).status, 503);
    reply = null;
    const fallback = await request(path);
    assertEq(fallback.headers.get("X-Ebbflow-Cache"), "offline");
    assertEq((await fallback.json()).scale, 120);
    reply = new Response(null, { status: 404 });
    assertEq((await request(path)).status, 404);
    reply = null;
    assertEq((await request(path)).type, "error");
    assertEq(policies.slice(-7).every(policy => policy === "no-cache"), true);
    cacheUnavailable = true;
    reply = Response.json({ date, scale: 130 });
    assertEq((await (await request(path)).json()).scale, 130);
    cacheUnavailable = false;
  }
  reply = new Response("original");
  assertEq(await (await request("assets/index-hash.js")).text(), "original");
  reply = new Response("changed");
  assertEq(await (await request("assets/index-hash.js")).text(), "original");
});

test("纽约休市只留空缺净值的规模，分类、图例、成分区间保留已核实的净申购", async () => {
  const { computeStats, state } = await import("../../web/js/state.js");
  const { sumAlignedSeries } = await import("../../web/js/timeline.js");
  const { rangeContext } = await import("../../web/js/etf-range.js");
  const { pendingInRange } = await import("../../web/js/views.js");
  const dates = ["2026-11-25", "2026-11-26", "2026-11-27"];
  const r = { from: dates[0], to: dates[1], fromIdx: 0, toIdx: 1, days: 2 };
  const saved = { calendar: state.calendar, rangeInfo: state.rangeInfo };
  const entry = { cat: "A", pendingNav: [r.to], navClosures: [r.to], pendingFlow: [], flowSeries: [10, 2, 4] };
  const chart = { dates, series: [{ name: "海外", scale: [80, null, 88], flow: entry.flowSeries },
    { name: "其他", scale: [20, 25, 28], flow: [1, 3, 5] }] };
  const app = { subs: { 海外: entry }, chartData: new Map([["A", chart]]), etfRanges: new Map([["A", {}]]) };
  try {
    Object.assign(state, { calendar: dates, rangeInfo: r });
    const stats = computeStats(app.subs, r, () => chart);
    assertEq(stats.byName.get("海外").flow, 2);
    assertEq(stats.byName.get("海外").last, null);
    assertEq(stats.byCat.get("A").pct, null);
    assertEq(pendingInRange(app, ["海外"]).flowDate, null);
    assertEq(pendingInRange(app, ["海外"]).last, true);
    assertEq(sumAlignedSeries(dates, chart.series, "scale", app.subs).values[1], null);
    assertEq(sumAlignedSeries(dates, chart.series, "flow", app.subs).values[1], 5);
    const ctx = await rangeContext(app, "海外", []);
    assertEq(ctx.flowSum, 2);
    assertEq(ctx.scaleEnd, null);
    assertEq(ctx.scalePct, null);
    entry.pendingFlow = [r.to];
    assertEq(computeStats(app.subs, r, () => chart).byName.get("海外").flow, null);
    assertEq((await rangeContext(app, "海外", [])).flowSum, null);
    assertEq(sumAlignedSeries(dates, chart.series, "flow", app.subs).values[1], null);
    assertEq(pendingInRange(app, ["海外"], { from: r.to, to: dates[2] }).flowDate, null);
  } finally { Object.assign(state, saved); }
});

test("总览按公告解释休市，净申购不可核实时不提示份额未变，也不当作迟报", async () => {
  const { state } = await import("../../web/js/state.js");
  const { renderOverview } = await import("../../web/js/views.js");
  const saved = { document: globalThis.document, style: globalThis.getComputedStyle, range: state.rangeInfo };
  const hosts = { ovKpis: {}, mktNote: {} };
  const dates = ["2026-11-25", "2026-11-26", "2026-11-27"];
  const entry = { pendingNav: [dates[1]], navClosures: [dates[1]], pendingFlow: [], flowSeries: [100, 2, 3] };
  const app = { market: { dates, total: { scale: [100, 112, 120] } },
    cats: [], subsReady: true, flowComplete: true, subs: { 海外: entry }, stats: {} };
  try {
    globalThis.document = { getElementById: id => hosts[id] ?? null, documentElement: {} };
    globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
    state.rangeInfo = { fromIdx: 0, toIdx: 2, from: dates[0], to: dates[2], days: 3 };
    renderOverview(app);
    assertMatch(hosts.ovKpis.innerHTML, /区间净申购[\s\S]*?\+5\.0/);
    assertMatch(hosts.mktNote.textContent, /2026-11-26 纽约休市，159822 暂停申赎，无同日净值/);
    assertMatch(hosts.mktNote.textContent, /官方份额未变/);
    app.market.total.scale[1] = null;
    renderOverview(app);
    assertMatch(hosts.ovKpis.innerHTML, /1 天净申购缺失/);
    app.market.total.scale[1] = 112;
    entry.pendingFlow = [dates[1]];
    renderOverview(app);
    assertMatch(hosts.ovKpis.innerHTML, /1 天净申购缺失/);
    assertMatch(hosts.mktNote.textContent, /纽约休市.*当日净申购无法核实/);
    assert(!hosts.mktNote.textContent.includes("官方份额未变"));
  } finally {
    state.rangeInfo = saved.range;
    globalThis.document = saved.document;
    globalThis.getComputedStyle = saved.style;
  }
});
