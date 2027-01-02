import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previous, trading } from "../ops/watchdog/calendar.mjs";
import { slotFor, nativeReady } from "../ops/watchdog/policy.mjs";
import { check, checkCache, confirmEarly } from "../ops/watchdog/preflight.mjs";
import { Slots, tick } from "../ops/watchdog/worker.mjs";
import { serve, exchange, exchangesReady } from "../ops/watchdog/exchange.mjs";
import { createSzseRelay } from "../lib/szse-relay.mjs";
import { fetchVerifiedSzseReport } from "../lib/szse-recovery.mjs";

const morning = Date.parse("2026-12-18T02:47:00Z"), evening = Date.parse("2026-12-18T15:47:00Z");
const base = { id: 50139980942, head_branch: "master", run_attempt: 1, event: "schedule",
  status: "completed", conclusion: "success", created_at: "2026-12-17T19:35:00Z", updated_at: "2026-12-17T19:41:00Z" };
const token = "mock", enabled = { DISPATCH_ENABLED: "true", GITHUB_TOKEN: token };
const instance = { id: 100, head_branch: "master", event: "workflow_dispatch", run_attempt: 1,
  status: "in_progress", conclusion: null, created_at: "2026-12-18T02:47:00Z", updated_at: "2026-12-18T02:47:00Z" };
const env = { ENABLED: "true", GITHUB_REPOSITORY: "li2396803/ebbflow", GITHUB_REF: "refs/heads/master",
  GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: "100",
  WATCHDOG_SLOT: "2026-12-18:am", LOOKBACK: "15", GH_TOKEN: token };
const native = { ...env, GITHUB_EVENT_NAME: "schedule", SCHEDULE: "17 2 * * 1-6", WATCHDOG_SLOT: "" };

// 元数据沿用 #78 站点产物格式，所有网络请求由本地函数接管。
function fixture(options = {}) {
  const date = options.date ?? "2026-12-16";
  const runs = options.runs ?? [base];
  const cache = { key: "etf-db-v3-50139980942", ref: "refs/heads/master", size_in_bytes: 100, ...options.cache };
  const sent = [];
  const request = async (url, init) => {
    const u = new URL(url);
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal instanceof AbortSignal);
    if (u.host === "li2396803.github.io") {
      assert.equal(init.headers.Authorization, undefined);
      if (["/ebbflow/data/market.json", "/ebbflow/data/legacy/market.json"].includes(u.pathname)) {
        const market = u.pathname.includes("/legacy/") ? options.legacyMarket : options.market;
        if (market === null) return new Response(null, { status: 503 });
        return Response.json({ dates: [date], scaleAsOf: date, sh: { scale: [1] },
          sz: { scale: [2] }, total: { scale: [3] }, ...market });
      }
      if (u.pathname === "/ebbflow/data/quality.json" && options.quality) return Response.json(options.quality);
      if (u.pathname === "/ebbflow/data/meta.json") return Response.json({ initialized: true,
        repo: "https://github.com/li2396803/ebbflow", lastTradeDate: date,
        range: { to: date, days: 1230 }, updatedAt: "2026-12-17T19:38:05.451Z", ...options.meta });
      if (u.pathname === "/ebbflow/data/lastrun.json") return Response.json({ lastTradeDate: date,
        at: "2026-12-17T19:39:39.963Z", ...options.last });
    }
    assert.equal(u.host, "api.github.com");
    if (u.pathname.endsWith("/dispatches")) {
      assert.equal(init.method, "POST");
      assert.equal(init.headers.Authorization, "Bearer mock");
      sent.push(JSON.parse(init.body));
      if (options.timeout) throw Error("timeout");
      return new Response(null, { status: options.status ?? 204 });
    }
    assert.equal(init.method, undefined);
    if (u.pathname.endsWith("/update.yml/runs")) {
      if (u.searchParams.has("status")) {
        const matches = [...runs, ...(options.older ?? [])].filter(r => r.status === u.searchParams.get("status"));
        return Response.json({ total_count: matches.length, workflow_runs: matches.slice(0, 2) });
      }
      assert.equal(u.searchParams.get("per_page"), "100");
      assert.match(u.searchParams.get("created"), /^>=/);
      return Response.json({ workflow_runs: runs, total_count: options.total ?? runs.length });
    }
    if (u.pathname.endsWith("/jobs")) return Response.json({ jobs: [{ name: "抓数 → 重算 → 构站 → 提交",
      conclusion: options.skipped && u.pathname.endsWith("/99/jobs") ? "skipped" : "success" }] });
    if (u.pathname.endsWith("/caches")) return Response.json({ total_count: 1, actions_caches: [cache] });
    throw Error("unexpected-request");
  };
  return { request, sent };
}

// 通过真实 SQLite 验证唯一键，模拟不同请求落到同一个 Durable Object。
function registry(t, upstream, clock = () => earlyTime) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const storage = { sql: { exec: (sql, ...args) => {
    // Cloudflare 的 SQL BLOB 是 ArrayBuffer，Node 22 的 SQLite 绑定则要求 TypedArray。
    const rows = db.prepare(sql).all(...args.map(v => v instanceof ArrayBuffer ? new Uint8Array(v) : v));
    for (const row of rows) if (row.body instanceof Uint8Array) row.body = row.body.slice().buffer;
    return { toArray: () => rows };
  } }, async sync() {} };
  return { idFromName: name => name, get: name => {
    assert.equal(name, "ebbflow");
    const slots = new Slots({ storage });
    return { fetch: (url, opts) => upstream && !opts?.method
      ? exchange(storage, new URL(url).pathname, clock(), upstream) : slots.fetch(new Request(url, opts)) };
  } };
}

test("交易日历覆盖节假日、周末、周六早补与过期拒绝", () => {
  assert.equal(previous("2026-10-08"), "2026-09-30");
  assert.equal(previous("2026-02-24"), "2026-02-13");
  assert.equal(trading("2026-10-10"), false);
  assert.equal(slotFor(Date.parse("2026-12-19T02:47Z"), "am").target, "2026-12-18");
  assert.equal(slotFor(Date.parse("2026-12-21T02:47Z"), "am").target, "2026-12-18");
  assert.throws(() => slotFor(Date.parse("2026-12-20T02:47Z"), "am"), /outside/);
  assert.throws(() => slotFor(Date.parse("2026-10-06T15:47Z"), "pm"), /outside/);
  for (const date of ["2028-01-06", "2026-02-30", "2025-12-31"]) assert.throws(() => trading(date), /calendar/);
  assert.throws(() => trading("2026-01-05", { from: "2026-01-01", through: "2026-01-31", closed: [] }));
});

test("2027 境内休市及跨年补跑按官方交易日计算", () => {
  for (const date of ["2027-01-01", "2027-02-05", "2027-06-09", "2027-09-15", "2027-10-09"]) {
    assert.equal(trading(date), false, date);
  }
  for (const date of ["2027-01-04", "2027-03-26", "2027-09-16", "2027-10-08"]) {
    assert.equal(trading(date), true, date);
  }
  for (const date of ["2027-01-01", "2027-01-04"]) {
    assert.equal(slotFor(Date.parse(date + "T01:07Z"), "early").target, "2026-12-31");
    assert.equal(slotFor(Date.parse(date + "T02:47Z"), "am").target, "2026-12-31");
  }
  assert.throws(() => slotFor(Date.parse("2027-01-01T15:47Z"), "pm"), /outside-slot/);
  assert.throws(() => slotFor(Date.parse("2028-01-03T01:07Z"), "early"), /calendar-unknown/);
  assert.equal(previous("2027-02-15"), "2027-02-04");
  assert.equal(previous("2027-09-16"), "2027-09-14");
  assert.equal(previous("2027-10-08"), "2027-09-30");
});


test("春节复市：72 小时内无运行记录时不派补偿，早晚常规更新照跑", async () => {
  const f = fixture({ runs: [] });
  const am = Date.parse("2027-02-15T02:47Z"), pm = Date.parse("2027-02-15T15:47Z");
  assert.equal(slotFor(am, "am").target, "2027-02-04");
  assert.equal(slotFor(pm, "pm").target, "2027-02-15");
  assert.equal(slotFor(Date.parse("2027-02-16T02:47Z"), "am").target, "2027-02-15");
  for (const [time, schedule] of [[am, "17 2 * * 1-6"], [pm, "17 15 * * 1-5"]]) {
    await assert.rejects(tick(time, enabled, time, f.request), /incomplete-runs/);
    const result = await check({ ...native, SCHEDULE: schedule }, time - 30 * 60000, f.request);
    assert.deepEqual(result, { run: true, reason: "native-fallback" });
  }
  assert.deepEqual(f.sent, []);
});

test("默认只读、时间漂移、节后漏抓及晚间预取", async () => {
  const f = fixture();
  for (const value of [undefined, "false", true, "1"]) {
    assert.equal(await tick(morning, { DISPATCH_ENABLED: value }, morning, f.request), "would-dispatch");
  }
  assert.equal(await tick(morning, enabled, morning + 16 * 60000, f.request), "outside-check");
  assert.equal(await tick(evening, {}, evening, fixture({ date: "2026-12-17" }).request), "would-dispatch");
  assert.equal(await tick(evening, enabled, evening, f.request), "backfill-required");
  assert.deepEqual(f.sent, []);
});

for (const [label, options, reason] of [
  ["目标已发布", { date: "2026-12-17" }, "target-published"],
  ["较早发起的审批仍挂起", { older: [{ id: 301, status: "waiting" }] }, "active-run"],
  ["已有任务", { runs: [base, instance] }, "active-run"],
  ["其他分支已排队", { runs: [base, { ...instance, status: "queued", head_branch: "feature" }] }, "active-run"],
  ["失败后预算未知", { runs: [{ ...base, conclusion: "failure" }] }, "no-successful-baseline"],
  ["本时段已执行", { runs: [{ ...base, updated_at: "2026-12-18T02:22:00Z" }] }, "ran-recently"],
  ["缓存不匹配", { cache: { key: "old" } }, "missing-cache"],
  ["运行页截断", { total: 102 }, /incomplete/],
  ["运行状态缺失", { runs: [{ ...base, conclusion: null }] }, /invalid-run/],
  ["站点时间不对应", { meta: { updatedAt: "2026-12-16T18:30:00Z" } }, /untrusted/],
  ["站点日期不一致", { last: { lastTradeDate: "2026-12-17" } }, /untrusted/],
  ["缺少来源", { meta: { initialized: false } }, /untrusted/],
]) test(label + "时不触发", async () => {
  const f = fixture(options);
  const action = tick(morning, enabled, morning, f.request);
  if (typeof reason === "string") assert.equal(await action, reason);
  else await assert.rejects(action, reason);
  assert.equal(f.sent.length, 0);
});

test("并发检查、重启与重复触发只允许一次真实占位", async t => {
  const f = fixture(), settings = { ...enabled, SLOTS: registry(t) };
  const fire = () => tick(morning, settings, morning, f.request);
  assert.deepEqual((await Promise.all([fire(), fire()])).sort(), ["already-reserved", "dispatched"]);
  assert.equal(await fire(), "already-reserved");
  assert.deepEqual(f.sent, [{ ref: "master", inputs: { lookback: "15", watchdog_slot: env.WATCHDOG_SLOT } }]);
});

test("超时、服务端错误都保留占位，状态不明时不重发", async t => {
  for (const options of [{ timeout: true }, { status: 307 }, { status: 500 }]) {
    const f = fixture(options), settings = { ...enabled, SLOTS: registry(t) };
    await assert.rejects(tick(morning, settings, morning, f.request));
    assert.equal(await tick(morning, settings, morning, f.request), "already-reserved");
    assert.equal(f.sent.length, 1);
  }
});

test("读取失败、凭据或持久化绑定缺失时停止", async () => {
  const f = fixture();
  await assert.rejects(tick(morning, enabled, morning, async () => new Response(null, { status: 403 })), /read-failed/);
  await assert.rejects(tick(morning, enabled, morning, async () => { throw Error("network"); }), /network/);
  await assert.rejects(tick(morning, enabled, morning, f.request), /missing-binding/);
  assert.equal(f.sent.length, 0);
});

test("进入串行队列后复查状态和开关，手动补数不受影响", async () => {
  const f = fixture({ runs: [base, instance] });
  assert.equal((await check(env, morning, f.request)).run, true);
  await assert.rejects(check(env, morning, fixture().request), /current-run/);
  const waiting = { ...instance, id: 200, status: "pending", event: "schedule" };
  assert.equal((await check(env, morning, fixture({ runs: [base, instance, waiting] }).request)).run, false);
  for (const override of [{ ENABLED: "" }, { GITHUB_REF: "refs/heads/else" }, { GITHUB_RUN_ATTEMPT: "2" }, { LOOKBACK: "30" }]) {
    await assert.rejects(check({ ...env, ...override }, morning, f.request), /unauthorized/);
  }
  await assert.rejects(check(env, morning + 61 * 60000, f.request), /expired/);
  assert.equal((await check({ ...env, WATCHDOG_SLOT: "", LOOKBACK: "30" }, morning, f.request)).run, true);
  assert.equal((await check(native, morning, async () => { throw Error("network"); })).run, true);
});

test("凌晨迟到的晚间 cron 仅在同轮预取已成功时跳过，不要求 T 日完整", async () => {
  const now = Date.parse("2026-12-17T20:00Z");
  const run = { ...base, event: "workflow_dispatch", display_title: "Data update · watchdog 2026-12-17:pm",
    created_at: "2026-12-17T15:47:04Z", updated_at: "2026-12-17T15:52:00Z" };
  const args = { ...native, SCHEDULE: "17 15 * * 1-5" };
  const options = { runs: [run], meta: { updatedAt: "2026-12-17T15:49:30Z" }, last: { at: "2026-12-17T15:50:00Z" } };
  assert.equal((await check(args, now, fixture(options).request)).run, false);
  assert.equal((await check(args, now, fixture({ ...options, runs: [{ ...run, conclusion: "failure" }] }).request)).run, true);
  assert.equal((await check(args, now, fixture().request)).run, true);
});

test("上午补偿成功但数据未达标时仍允许原生 cron", async () => {
  const run = { ...base, event: "workflow_dispatch", display_title: "Data update · watchdog 2026-12-18:am",
    created_at: "2026-12-18T02:47:04Z", updated_at: "2026-12-18T02:52:00Z" };
  const options = { runs: [run], meta: { updatedAt: "2026-12-18T02:49:30Z" }, last: { at: "2026-12-18T02:50:00Z" } };
  const now = morning + 5 * 3600000;
  assert.equal((await check(native, now, fixture(options).request)).run, true);
  assert.equal((await check(native, now, fixture({ ...options, date: "2026-12-17" }).request)).run, false);
});

test("上一时段迟到且跳过的 cron 不冒充最新有效构建", async () => {
  const skipped = { ...base, id: 99, created_at: "2026-12-17T20:00:00Z", updated_at: "2026-12-17T20:01:00Z" };
  const f = fixture({ runs: [skipped, base], skipped: true });
  assert.equal(await tick(morning, {}, morning, f.request), "would-dispatch");
});

test("真实 SQLite 检查热缓存、日期、预算边界与缺失计数", t => {
  const dir = mkdtempSync(join(tmpdir(), "ebbflow-watchdog-"));
  const file = join(dir, "test.db"), db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  db.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)");
  const put = (key, value) => db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(key, JSON.stringify(value));
  const context = { ...env, RUNS_TODAY: "1", MATCHED_CACHE: "etf-db-v3-42", EXPECTED_CACHE: "etf-db-v3-42",
    EXPECTED_UPDATED: "2026-12-18T00:30:00Z" };
  const read = overrides => checkCache({ ...context, ...overrides }, morning, file);
  assert.throws(() => read(), /cold/);
  put("updatedAt", context.EXPECTED_UPDATED);
  put("historyComplete", "2026-12-12T18:00:00Z");
  assert.throws(() => read(), /budget/);
  for (const used of [201, -1, "1", 5000]) {
    put("ts:calls:2026-12-18", used);
    assert.throws(() => read(), /budget/);
  }
  put("ts:calls:2026-12-18", 200);
  assert.doesNotThrow(() => read());
  const early = { ...context, WATCHDOG_SLOT: "2026-12-18:early" };
  assert.doesNotThrow(() => checkCache(early, earlyTime, file));
  assert.throws(() => checkCache(early, earlyTime + 61 * 60000, file), /expired/);
  assert.throws(() => read({ MATCHED_CACHE: "old" }), /missing/);
  assert.throws(() => read({ RUNS_TODAY: "" }), /budget/);
  assert.throws(() => read({ EXPECTED_UPDATED: "2026-12-17T00:30:00Z" }), /cold/);
});

test("工作流保留手动入口、串行锁和原有限额，补偿检查位于抓取之前", () => {
  const workflow = readFileSync(new URL("../.github/workflows/update.yml", import.meta.url), "utf8");
  const cfg = readFileSync(new URL("../ops/watchdog/wrangler.toml", import.meta.url), "utf8");
  for (const key of ["17 2 * * 1-6", "17 15 * * 1-5", "group: daily-data-update", "cancel-in-progress: false",
    'TUSHARE_MAX_CALLS_PER_RUN: "4200"', 'TUSHARE_DAILY_BUDGET: "6000"', 'TUSHARE_RPM: "150"',
    "cache-matched-key", "workflow_dispatch:", "needs.update.result == 'success'"]) assert.ok(workflow.includes(key));
  assert.ok(workflow.indexOf("preflight.mjs cache") > 0 && workflow.indexOf("preflight.mjs cache") < workflow.indexOf("await update("));
  for (const key of ['DISPATCH_ENABLED = "false"', 'EARLY_ENABLED = "true"',
    "47 2 * * MON-SAT", "47 15 * * MON-FRI"]) assert.ok(cfg.includes(key));
});

const earlyTime = Date.parse("2026-12-18T01:07:00Z");
const date = "2026-12-17";
const path = "/v1/szse/" + date + "/";
const relaySettings = {
  EBBFLOW_RELAY_ORIGIN: "https://ebbflow-watchdog.test.workers.dev",
  EBBFLOW_RELAY_TOKEN: "a1".repeat(32),
};
const readArchive = ext => readFileSync(new URL("../data/szse/raw/" + date + "." + ext, import.meta.url));
const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const metadata = readArchive("metadata.json"), report = readArchive("xlsx");
const rows = Array.from({ length: 100 }, (_, i) => ({ STAT_DATE: date, SEC_CODE: "51" + (1000 + i), TOT_VOL: "1,240.50" }));

function upstreamFixture(modify = () => {}) {
  const calls = [];
  const upstream = async (url, opts) => {
    calls.push({ url, opts });
    const sse = new URL(url).host === "query.sse.com.cn";
    const binary = new URL(url).searchParams.get("SHOWTYPE") === "xlsx";
    const reply = modify({ sse, binary, url, opts });
    if (reply) return reply;
    if (sse) return Response.json({ result: rows, pageHelp: { total: rows.length } });
    return binary ? new Response(report, { headers: { "Content-Type": mime + ";charset=GBK" } }) : new Response(metadata);
  };
  return { calls, upstream };
}

function eveningUpstreamFixture(modify = () => {}) {
  const target = "2026-12-18";
  const calls = [];
  const eveningRows = rows.map(row => ({ ...row, STAT_DATE: target }));
  const eveningMetadata = metadata.toString().replaceAll(date, target);
  const upstream = async (url, opts) => {
    calls.push({ url, opts });
    const sse = new URL(url).host === "query.sse.com.cn";
    const binary = new URL(url).searchParams.get("SHOWTYPE") === "xlsx";
    const reply = modify({ sse, binary, url, opts });
    if (reply) return reply;
    if (sse) return Response.json({ result: eveningRows, pageHelp: { total: eveningRows.length } });
    return binary ? new Response(report, { headers: { "Content-Type": mime } }) : new Response(eveningMetadata);
  };
  return { calls, upstream };
}

test("23:47 仅在沪深当日官方来源均就绪后触发快更", async t => {
  const f = fixture({ date: "2026-12-17" }), ready = eveningUpstreamFixture();
  const settings = { ...enabled, SLOTS: registry(t, ready.upstream, () => evening) };
  assert.equal(await tick(evening, settings, evening, f.request), "dispatched");
  assert.deepEqual(f.sent, [{ ref: "master", inputs: { lookback: "15", watchdog_slot: "2026-12-18:pm" } }]);
  assert.equal(ready.calls.length, 3);

  const blocked = fixture({ date: "2026-12-17" });
  const denied = eveningUpstreamFixture(({ sse }) => sse && new Response(null, { status: 403 }));
  const deniedSettings = { ...enabled, SLOTS: registry(t, denied.upstream, () => evening) };
  assert.equal(await tick(evening, deniedSettings, evening, blocked.request), "exchange-pending");
  assert.equal(blocked.sent.length, 0);
});

test("允许同库 Pages 重建，仍拒绝更新时间不属于实际运行及未来构站", async () => {
  const last = { at: "2026-12-18T00:35:00Z" };
  assert.equal(await tick(morning, {}, morning, fixture({ last }).request), "would-dispatch");
  for (const bad of [
    { last, meta: { updatedAt: "2026-12-17T19:42:00Z" } },
    { last: { at: "2026-12-18T02:49:00Z" } },
    { last: { at: "2026-12-17T19:37:00Z" } },
  ]) await assert.rejects(tick(morning, {}, morning, fixture(bad).request), /untrusted-publication/);
});

test("提前检查默认关闭，站点已达标、任务在跑或预算未知时不访问交易所", async t => {
  const upstream = upstreamFixture(), setup = { ...enabled, SLOTS: registry(t, upstream.upstream) };
  for (const time of [earlyTime, earlyTime + 1200000, earlyTime + 2400000]) {
    assert.equal(await tick(time, setup, time, fixture().request), "outside-check");
    assert.equal(await tick(time, { ...setup, EARLY_ENABLED: "true" }, time, fixture({ date }).request), "target-published");
    assert.equal(await tick(time, { ...setup, EARLY_ENABLED: "true" }, time,
      fixture({ runs: [{ ...base, status: "queued" }] }).request), "active-run");
  }
  assert.equal(upstream.calls.length, 0);
});

test("09:07 沪深均已发布才派发，三次提前检查与 10:47 共用一个持久占位", async t => {
  const f = fixture(), { upstream, calls } = upstreamFixture();
  const settings = { ...enabled, EARLY_ENABLED: "true", SLOTS: registry(t, upstream) };
  assert.equal(await tick(earlyTime, { ...settings, DISPATCH_ENABLED: "false" }, earlyTime, f.request), "would-dispatch");
  assert.equal(f.sent.length, 0);
  for (const time of [earlyTime, earlyTime + 1200000, earlyTime + 2400000, morning]) {
    assert.equal(await tick(time, settings, time, f.request), time === earlyTime ? "dispatched" : "already-reserved");
  }
  assert.deepEqual(f.sent, [{ ref: "master", inputs: { lookback: "15", watchdog_slot: "2026-12-18:early" } }]);
  assert.equal(calls.length, 3);
  for (const { url, opts } of calls) {
    const source = new URL(url);
    assert.ok(["https://query.sse.com.cn", "https://www.szse.cn"].includes(source.origin));
    assert.equal(source.searchParams.get("STAT_DATE") || source.searchParams.get("txtStart"), date);
    assert.equal(opts.redirect, "manual");
    assert.equal(opts.headers.Authorization, undefined);
    assert.equal(opts.headers.Cookie, undefined);
  }
});

test("沪深任一源缺失、日期错配、页面截断、非报表或跳转均保留后续补偿", async t => {
  for (const invalid of [
    ({ sse }) => sse && Response.json({ result: rows.slice(0, 99), pageHelp: { total: 99 } }),
    ({ sse }) => sse && Response.json({ result: rows, pageHelp: { total: rows.length + 1 } }),
    ({ sse }) => sse && Response.json({ pageHelp: { total: rows.length }, result: rows.map(row => ({ ...row, STAT_DATE: "2026-12-16" })) }),
    ({ sse }) => !sse && new Response(metadata.toString().replaceAll(date, "2026-12-16")),
    ({ sse }) => !sse && new Response(null, { status: 302 }),
    ({ binary }) => binary && new Response("<html>", { headers: { "Content-Type": mime } }),
    ({ binary }) => binary && new Response(report, { headers: { "Content-Type": "text/html" } }),
    ({ binary }) => binary && new Response(new Uint8Array(530000), { headers: { "Content-Type": mime } }),
  ]) {
    const f = fixture(), { upstream } = upstreamFixture(invalid);
    const settings = { ...enabled, EARLY_ENABLED: "true", SLOTS: registry(t, upstream) };
    assert.equal(await tick(earlyTime, settings, earlyTime, f.request), "exchange-pending");
    assert.equal(await tick(morning, settings, morning, f.request), "dispatched");
    assert.equal(f.sent[0].inputs.watchdog_slot, "2026-12-18:am");
  }
});

test("提前调度经 Actions 锁复核后只可在 09:07–10:07 抓取", async () => {
  const now = "2026-12-18T01:07:00Z";
  const current = { ...instance, created_at: now, updated_at: now };
  const f = fixture({ runs: [current, base] });
  const params = { ...env, WATCHDOG_SLOT: "2026-12-18:early" };
  assert.equal((await check(params, earlyTime, f.request)).run, true);
  await assert.rejects(check(params, earlyTime + 61 * 60000, f.request), /expired/);
  await assert.rejects(check(params, earlyTime - 60000, f.request));
  await assert.rejects(check({ ...params, ENABLED: "" }, earlyTime, f.request), /unauthorized/);
});

test("目标日达到且沪深官方和质量已确认时跳过原生早间，否则照常补齐", async () => {
  const run = { ...base, event: "workflow_dispatch", display_title: "Data update · watchdog 2026-12-18:early",
    created_at: "2026-12-18T01:07:03Z", updated_at: "2026-12-18T01:14:00Z" };
  const options = { runs: [run], date, meta: { updatedAt: "2026-12-18T01:09:00Z" }, last: { at: "2026-12-18T01:13:00Z" } };
  const quality = { generatedAt: "2026-12-18T01:12:00Z", summary: { ok: true }, detail: {
    days: [{ date, perSource: { sse: { codes: 746 }, szse: { codes: 784, validation: { status: "ok" } } } }],
  } };
  const shouldRun = async patch => (await check(native, morning, fixture({ ...options, quality, ...patch }).request)).run;
  assert.equal(await shouldRun({}), false);
  assert.equal(await shouldRun({ date: "2026-12-16" }), true);
  assert.equal(await shouldRun({ legacyMarket: { scaleAsOf: "2026-12-16" } }), true);
  assert.equal(await shouldRun({ quality: null }), true);
  assert.equal(await shouldRun({ quality: { ...quality, generatedAt: "2026-12-17T19:38:00Z" } }), true);
  quality.detail.days[0].perSource.szse.validation.status = "incomplete";
  assert.equal(await shouldRun({}), true);
});

test("非授权、中转关闭、非法 URL、日期和方法不接触上游", async t => {
  const { calls, upstream } = upstreamFixture();
  const settings = { ...relaySettings, SLOTS: registry(t, upstream) };
  const get = (route = path + "metadata.json", opts = {}, secret = settings.EBBFLOW_RELAY_TOKEN) =>
    new Request(settings.EBBFLOW_RELAY_ORIGIN + route, { headers: { Authorization: "Bearer " + secret }, ...opts });
  for (const request of [
    get(undefined, { method: "POST" }), get(undefined, { headers: {} }), get(undefined, {}, "a".repeat(64)),
    get("/sse/2026-12-17"), get(path + "metadata.json?url=https://example.org"), get(path + "index"),
    ...["2026-12-18", "2026-12-19", "2026-12-13", "2026-02-30", "2026-12-03", "2025-12-17"].map(
      d => get("/v1/szse/" + d + "/report.xlsx")),
  ]) assert.equal((await serve(request, settings, earlyTime)).status, 404);
  assert.equal((await serve(get(), {}, earlyTime)).status, 404);
  assert.equal((await serve(get(), settings, earlyTime - 480000)).status, 404);
  assert.equal(calls.length, 0);
});

test("实际深市首页与 XLSX 经中转完整重放，缓存原始时刻且不泄露密钥", async t => {
  const { calls, upstream } = upstreamFixture();
  const settings = { ...relaySettings, SLOTS: registry(t, upstream) };
  const client = async (url, opts) => serve(new Request(url, opts), settings, earlyTime);
  const relay = createSzseRelay(relaySettings, client, () => earlyTime + 2 * 60000);
  for (let i = 0; i < 2; i++) {
    const verified = await fetchVerifiedSzseReport(date, { relay });
    assert.equal(verified.count, 784);
    assert.equal(verified.rawSha256, JSON.parse(readArchive("receipt.json")).sha256);
    assert.equal(verified.transport, "cloudflare");
    assert.equal(Date.parse(verified.fetchedAt), earlyTime);
  }
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ url }) => new URL(url).origin === "https://www.szse.cn"));
  assert.ok(!JSON.stringify(calls).includes(relaySettings.EBBFLOW_RELAY_TOKEN));
});

test("中转凭据只发给专用 HTTPS Worker，拒绝跳转、超期缓存、空密钥及非 XLSX", async () => {
  assert.equal(createSzseRelay({}), null);
  for (const origin of ["", "https://abc.test.workers.dev", "http://ebbflow-watchdog.test.workers.dev",
    relaySettings.EBBFLOW_RELAY_ORIGIN + ".example.org", relaySettings.EBBFLOW_RELAY_ORIGIN + "/"]) {
    assert.throws(() => createSzseRelay({ ...relaySettings, EBBFLOW_RELAY_ORIGIN: origin }), { code: "RELAY_CONFIG" });
  }
  assert.throws(() => createSzseRelay({ ...relaySettings, EBBFLOW_RELAY_TOKEN: "" }), { code: "RELAY_CONFIG" });
  for (const status of [302, 403, 429, 500, 200]) {
    let calls = 0;
    const relay = createSzseRelay(relaySettings, async (url, opts) => {
      calls++;
      assert.equal(url, relaySettings.EBBFLOW_RELAY_ORIGIN + path + "metadata.json");
      assert.equal(opts.redirect, "manual");
      return new Response(metadata, { status, headers: { "Content-Type": "application/json",
        "X-Ebbflow-Captured-At": new Date(earlyTime - 600000).toISOString() } });
    }, () => earlyTime);
    await assert.rejects(fetchVerifiedSzseReport(date, { relay }), { code: status === 200 ? "RELAY_INVALID_TIME" : "RELAY_HTTP" });
    assert.equal(calls, 1);
  }
});

test("交易所拒绝或限流会暂停一小时，不能换文件或日期重试", async t => {
  for (const status of [401, 403, 429]) {
    const { calls, upstream } = upstreamFixture(() => new Response(null, { status }));
    const stub = registry(t, upstream).get("ebbflow");
    assert.equal((await stub.fetch("https://slots.internal" + path + "metadata.json")).status, status);
    for (const next of [path + "report.xlsx", path.replace(date, "2026-12-16") + "metadata.json"]) {
      assert.equal((await stub.fetch("https://slots.internal" + next)).status, 429);
    }
    assert.equal(calls.length, 1);
  }
});

const earlyEnv = { ...native, SCHEDULE: "7 1 * * 1-6", ENABLED: "", LOOKBACK: "" };
const earlyRun = { ...instance, event: "schedule", display_title: "Data update · " + earlyEnv.SCHEDULE,
  created_at: "2026-12-18T01:07:00Z", updated_at: "2026-12-18T01:07:00Z" };
const earlyComplete = { ...earlyRun, id: 99, status: "completed", conclusion: "success", updated_at: "2026-12-18T01:12:00Z" };

test("原生 09:07 仅返回热缓存候选，外部开关、错误时段及当前身份异常均不抓", async () => {
  const current = fixture({ runs: [earlyRun, base] });
  const result = await check(earlyEnv, earlyTime, current.request);
  assert.equal(result.run, false);
  assert.equal(result.early_slot, "2026-12-18:early");
  assert.equal(result.runsToday, 0);
  assert.equal(result.key, "etf-db-v3-50139980942");
  for (const overrides of [{ ENABLED: "true" }, { GITHUB_RUN_ATTEMPT: "2" }, { GITHUB_RUN_ID: "101" },
    { GITHUB_REPOSITORY: "fork/ebbflow" }, { GITHUB_REF: "refs/heads/test" }, { GH_TOKEN: "" }]) {
    const skipped = await check({ ...earlyEnv, ...overrides }, earlyTime, current.request);
    assert.equal(skipped.early_slot, undefined);
    assert.equal(skipped.run, false);
  }
  for (const now of [earlyTime - 1, earlyTime + 3600001, Date.parse("2028-01-04T01:07Z")]) {
    const skipped = await check(earlyEnv, now, current.request);
    assert.equal(skipped.early_slot, undefined);
    assert.equal(skipped.run, false);
  }
  for (const options of [
    { date }, { date: "2026-12-15" }, { cache: { key: "old" } },
    { runs: [earlyRun, earlyComplete, base] }, { runs: [earlyRun, { ...base, status: "waiting" }] },
    { runs: [{ ...earlyRun, display_title: "Data update · 17 2 * * 1-6" }, base] },
    { runs: [{ ...earlyRun, event: "workflow_dispatch" }, base] },
    { runs: [{ ...earlyRun, created_at: "2026-12-18T00:00:00Z" }, base] },
  ]) {
    const f = fixture({ runs: [earlyRun, base], ...options });
    const state = await check(earlyEnv, earlyTime + 1200000, f.request);
    assert.equal(state.early_slot, undefined);
    assert.equal(state.run, false);
    assert.equal(f.sent.length, 0);
  }
  assert.equal((await check(earlyEnv, earlyTime, async () => { throw Error("network"); })).run, false);
});

test("原生早班先验缓存和预算，再向沪深发只读请求，拒绝和超时不重试", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ebbflow-native-early-"));
  const file = join(dir, "db"), db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  db.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)");
  const put = (key, value) => db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(key, JSON.stringify(value));
  const ctx = { ...earlyEnv, WATCHDOG_SLOT: "2026-12-18:early", RUNS_TODAY: "0",
    EXPECTED_UPDATED: "2026-12-17T19:38:05.451Z", EXPECTED_CACHE: "etf-db-v3-42", MATCHED_CACHE: "etf-db-v3-42" };
  const { upstream, calls } = upstreamFixture();
  const confirm = overrides => confirmEarly({ ...ctx, ...overrides }, () => earlyTime, upstream, file);
  assert.equal((await confirm()).run, false);
  put("historyComplete", "2026-12-12T18:00:00Z");
  put("updatedAt", ctx.EXPECTED_UPDATED);
  for (const patch of [{ ENABLED: "true" }, { MATCHED_CACHE: "old" }, { EXPECTED_UPDATED: "" },
    { RUNS_TODAY: "1" }, { WATCHDOG_SLOT: "2026-12-18:am" }]) assert.equal((await confirm(patch)).run, false);
  put("ts:calls:2026-12-18", 1001);
  assert.equal((await confirm()).run, false);
  assert.equal(calls.length, 0);
  put("ts:calls:2026-12-18", 1000);
  assert.equal((await confirm()).run, true);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.opts.method === "GET" && !c.opts.headers.Authorization));
  const blocked = upstreamFixture(({ sse }) => !sse && new Response(null, { status: 403 }));
  assert.equal((await confirmEarly(ctx, () => earlyTime, blocked.upstream, file)).run, false);
  assert.equal(blocked.calls.length, 2);
  let time = earlyTime;
  assert.equal((await confirmEarly(ctx, () => time, async (url, opts) => {
    time = earlyTime + 3600001;
    return upstream(url, opts);
  }, file)).run, false);
});

test("10:17 对成功原生早班也核对日期、两地覆盖与校验，失败和缺证据照常更新", async () => {
  const quality = { generatedAt: "2026-12-18T01:11:00Z", summary: { ok: true }, detail: {
    days: [{ date, perSource: { sse: { codes: 746 }, szse: { codes: 784, validation: { status: "ok" } } } }],
  } };
  const options = { quality, runs: [earlyComplete], date, meta: { updatedAt: "2026-12-18T01:09:00Z" },
    last: { at: "2026-12-18T01:11:30Z" } };
  const shouldRun = async patch => (await check({ ...native, ENABLED: "" }, morning, fixture({ ...options, ...patch }).request)).run;
  assert.equal(await shouldRun({}), false);
  const staleScale = { dates: ["2026-12-16", date], scaleAsOf: "2026-12-16",
    sh: { scale: [1, null] }, sz: { scale: [2, null] }, total: { scale: [3, null] } };
  assert.equal(await shouldRun({ market: staleScale, legacyMarket: staleScale }), true);
  assert.equal(await shouldRun({ legacyMarket: { scaleAsOf: "2026-12-16" } }), true);
  assert.equal(await shouldRun({ legacyMarket: { dates: ["2026-12-16"] } }), true);
  assert.equal(await shouldRun({ market: { sh: { scale: [null] } } }), true);
  assert.equal(await shouldRun({ legacyMarket: { total: { scale: [0] } } }), true);
  assert.equal(await shouldRun({ legacyMarket: null }), true);
  assert.equal(await shouldRun({ quality: null }), true);
  assert.equal(await shouldRun({ date: "2026-12-16" }), true);
  assert.equal(await shouldRun({ runs: [{ ...earlyComplete, conclusion: "failure" }] }), true);
  assert.equal(await shouldRun({ runs: [{ ...earlyComplete, run_attempt: 2 }] }), true);
  quality.detail.days[0].perSource.szse.codes = 0;
  assert.equal(await shouldRun({}), true);
  assert.equal((await check({ ...native, ENABLED: "" }, morning, async () => { throw Error("network"); })).run, true);
});

test("原生预检空跑不会阻止 09:27 外部补偿，也不会挤掉 23:47 的执行额度", async t => {
  const { upstream } = upstreamFixture(), now = earlyTime + 1200000;
  const f = fixture({ skipped: true, runs: [earlyComplete, base] });
  const cfg = { ...enabled, EARLY_ENABLED: "true", SLOTS: registry(t, upstream) };
  assert.equal(await tick(now, cfg, now, f.request), "dispatched");
  const latest = { ...base, created_at: "2026-12-18T02:17:00Z", updated_at: "2026-12-18T02:23:00Z" };
  const options = { skipped: true, date, runs: [latest, earlyComplete], meta: { updatedAt: "2026-12-18T02:19:00Z" },
    last: { at: "2026-12-18T02:21:00Z" } };
  assert.equal(await tick(evening, {}, evening, fixture(options).request), "would-dispatch");
  assert.equal(await tick(evening, {}, evening, fixture({ ...options, skipped: false }).request), "insufficient-budget");
});

test("09:07 与 23:47 的就绪预检失败不得回落到完整抓取，10:17 和 23:17 仍保留", () => {
  const workflow = readFileSync(new URL("../.github/workflows/update.yml", import.meta.url), "utf8");
  const guard = workflow.slice(workflow.indexOf("\n  update:\n"), workflow.indexOf("    name: 抓数"));
  assert.ok(guard.includes("github.event.schedule != '7 1 * * 1-6'"));
  assert.ok(guard.includes("github.event.schedule != '47 15 * * 1-5'"));
  assert.ok(guard.includes("needs.preflight.result == 'failure'"));
  assert.ok(workflow.includes('cron: "7 1 * * 1-6"'));
  assert.ok(workflow.includes('cron: "47 15 * * 1-5"'));
  assert.ok(workflow.includes("steps.native_early.outputs.run || steps.guard.outputs.run"));
  assert.ok(workflow.includes("inputs.watchdog_slot || needs.preflight.outputs.early_slot"));
  assert.ok(workflow.indexOf("ops/watchdog/preflight.mjs early") < workflow.indexOf("\n  update:\n"));
});

test("23:47 原生就绪任务复核当前身份、热缓存、预算和两市官方整表", async t => {
  const current = { ...instance, event: "schedule", display_title: "Data update · " + nativeReady,
    created_at: "2026-12-18T15:47:00Z", updated_at: "2026-12-18T15:47:00Z" };
  const readyEnv = { ...native, ENABLED: "", SCHEDULE: nativeReady, GITHUB_RUN_ID: "100" };
  const f = fixture({ date: "2026-12-17", runs: [current, base] });
  const state = await check(readyEnv, evening, f.request);
  assert.equal(state.run, false);
  assert.equal(state.early_slot, "2026-12-18:pm");
  assert.equal(state.reason, "verify-early-cache");

  const dir = mkdtempSync(join(tmpdir(), "ebbflow-ready-")), file = join(dir, "test.db");
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  db.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)");
  const put = (k, v) => db.prepare("INSERT INTO meta VALUES (?,?)").run(k, JSON.stringify(v));
  put("updatedAt", state.updatedAt);
  put("historyComplete", "2026-12-12T18:00:00Z");
  put("ts:calls:2026-12-18", 0);
  const ctx = { ...readyEnv, WATCHDOG_SLOT: state.early_slot, MATCHED_CACHE: state.key,
    EXPECTED_CACHE: state.key, EXPECTED_UPDATED: state.updatedAt, RUNS_TODAY: String(state.runsToday) };
  const ready = eveningUpstreamFixture();
  assert.deepEqual(await confirmEarly(ctx, () => evening, ready.upstream, file),
    { run: true, reason: "native-evening-ready" });
  assert.equal(ready.calls.length, 3);
  const denied = eveningUpstreamFixture(({ binary }) => binary && new Response(null, { status: 403 }));
  assert.equal((await confirmEarly(ctx, () => evening, denied.upstream, file)).run, false);
});

test("原生早班只在深市 JSON 连接重置且无响应时共享原预算重试一次", async () => {
  for (const persistent of [false, true]) {
    let attempts = 0;
    const { calls, upstream } = upstreamFixture(({ sse, binary }) => {
      if (!sse && !binary && (++attempts === 1 || persistent)) {
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
      }
    });
    assert.equal(await exchangesReady(date, earlyTime, upstream), !persistent);
    assert.equal(attempts, 2);
    assert.equal(calls.length, persistent ? 3 : 4);
    assert.equal(calls[1].url, calls[2].url);
    assert.equal(calls[1].opts.signal, calls[2].opts.signal);
  }
});

test("重定向、HTTP 错误、正文不完整、超时及其他端点重置均禁止重试，CF 也不重试", async t => {
  const reset = () => Object.assign(new Error("reset"), { code: "ECONNRESET" });
  for (const response of [
    ...[301, 401, 403, 429, 500].map(status => () => new Response(null, { status })),
    () => new Response("{}"),
    () => new Response(new ReadableStream({ start(c) { c.error(reset()); } })),
    () => { throw Object.assign(reset(), { status: 429 }); },
    () => { throw Object.assign(new Error("timeout"), { cause: { code: "ETIMEDOUT" } }); },
  ]) {
    const { calls, upstream } = upstreamFixture(({ sse, binary }) => !sse && !binary && response());
    assert.equal(await exchangesReady(date, earlyTime, upstream), false);
    assert.equal(calls.length, 2);
  }
  for (const field of ["sse", "binary"]) {
    const { calls, upstream } = upstreamFixture(args => { if (args[field]) throw reset(); });
    assert.equal(await exchangesReady(date, earlyTime, upstream), false);
    assert.equal(calls.length, field === "sse" ? 1 : 3);
  }
  const { calls, upstream } = upstreamFixture(() => { throw reset(); });
  const stub = registry(t, upstream).get("ebbflow");
  assert.equal((await stub.fetch("https://slots.internal" + path + "metadata.json")).status, 502);
  assert.equal(calls.length, 1);
});
