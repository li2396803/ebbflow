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
