import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test, assertEq, assertDeepEq } from "../framework.mjs";
import { openDb, putShares, putNav, putQuotes, markDaySource, axisDiagnostics, navMap } from "../../lib/db.mjs";
import { rejects } from "node:assert/strict";
import { putMarket } from "../../lib/db.mjs";
import { navOnDate } from "../../lib/tushare.mjs";
import { healRecentNav, snapshotDates } from "../../scripts/update.mjs";
import { backfillTushare } from "../../scripts/backfill.mjs";
import { backfillNav } from "../../scripts/backfill-nav.mjs";
import { checkDbIntegrity, snapshotDb } from "../../scripts/snapshot-db.mjs";

test("Tushare 快照：春节复市日可回查节前，日历未覆盖时保留十天工作日窗口", () => {
  assertDeepEq(snapshotDates("2027-02-15"), ["2027-02-15", "2027-02-04", "2027-02-03", "2027-02-02", "2027-02-01"]);
  assertDeepEq(snapshotDates("2026-02-24").slice(0, 2), ["2026-02-24", "2026-02-13"]);
  assertDeepEq(snapshotDates("2027-02-16").slice(0, 3), ["2027-02-16", "2027-02-15", "2027-02-04"]);
  const jan = snapshotDates("2027-01-04");
  assertDeepEq(jan.slice(0, 2), ["2027-01-04", "2026-12-31"]);
  assertEq(jan.length, 6, "回溯休市日不能增加请求上限");
  assertDeepEq(snapshotDates("2025-01-06"), [
    "2025-01-06", "2025-01-03", "2025-01-02", "2025-01-01", "2024-12-31", "2024-12-30",
  ]);
});

test("回补：单日未入库的基金不会被判为已完成", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ebbflow-backfill-"));
  const db = openDb(path.join(dir, "test.db"));
  const date = "2026-11-19";
  try {
    db.prepare("INSERT INTO fund(code, name) VALUES (?, ?)").run("159919", "深市ETF");
    putShares(db, date, { "510300": { wan: 100, src: "sse" } });
    const plan = await backfillTushare(db, { from: date, to: date, dryRun: true, quiet: true });
    assertEq(plan.todo, 1, "区间一天时覆盖门槛仍至少为一天");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runMock(env, source) {
  const url = new URL("../../lib/tushare.mjs", import.meta.url).href;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { DatabaseSync } from "node:sqlite";
    const { bindBudget, call, callStats } = await import(${JSON.stringify(url)});
    ${source}
  `], { env: { ...process.env, TUSHARE_TOKEN: "offline-fixture", TUSHARE_RPM: "60000", ...env }, encoding: "utf8", timeout: 5000 });
  assertEq(run.status, 0, run.stderr || String(run.error || run.signal || ""));
}

test("Tushare：并发排队不会超出进程或每日预算", () => {
  const source = `
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT)");
    bindBudget(db);
    let fetches = 0;
    globalThis.fetch = async () => {
      fetches++;
      return new Response(JSON.stringify({ code: 0, data: { fields: [], items: [] } }));
    };
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => call("fixture")));
    assert.equal(fetches, 2);
    assert.equal(callStats().callsThisRun, 2);
    assert.equal(callStats().dailyUsed, 2);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 2);
    db.close();
  `;
  runMock({ TUSHARE_MAX_CALLS_PER_RUN: "2", TUSHARE_DAILY_BUDGET: "100" }, source);
  runMock({ TUSHARE_MAX_CALLS_PER_RUN: "100", TUSHARE_DAILY_BUDGET: "2" }, source);
});

test("Tushare：超时覆盖 JSON 响应体读取", () => {
  runMock({ TUSHARE_MAX_CALLS_PER_RUN: "100", TUSHARE_DAILY_BUDGET: "100" }, `
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = () => timeout(5);
    let jsonStarted = false;
    globalThis.fetch = async (_url, { signal }) => ({
      json: () => new Promise((resolve, reject) => {
        jsonStarted = true;
        const guard = setTimeout(() => resolve({ code: 0 }), 30);
        signal.addEventListener("abort", () => {
          clearTimeout(guard);
          reject(signal.reason);
        }, { once: true });
      }),
    });
    await assert.rejects(call("fixture", {}, "", { tries: 1 }), { name: "TimeoutError" });
    assert.equal(jsonStarted, true);
  `);
});

test("净值回补：只扫描该日实际披露份额的 ETF，跳过未上市基金", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ebbflow-nav-"));
  const dbFile = path.join(dir, "test.db");
  const d1 = "2026-11-19", d2 = "2026-11-20";
  try {
    const db = openDb(dbFile);
    try {
      db.exec("INSERT INTO fund(code, name) VALUES ('510300','沪市ETF'),('159919','深市ETF'),('160000','其他基金')");
      putShares(db, d1, { "510300": 100, "160000": 100 });
      putShares(db, d2, { "510300": 100, "159919": 100 });
      for (const d of [d1, d2]) markDaySource(db, d, "sse");
      putNav(db, [["510300", d1, 1], ["510300", d2, 1]]);
    } finally {
      db.close();
    }
    const called = [];
    const repair = () => backfillNav({ maxDays: 1, dbFile, log: () => {}, fetchNav: async (d) => {
      called.push(d);
      return new Map([["159919", 1]]);
    } });
    const first = await repair();
    assertEq(called.join(), d2, "先处理真实缺失，而不是被未上市基金排在前面");
    assertEq(first.filled, 1);
    assertEq((await repair()).todo, 0, "已修复后重跑不会重新请求");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("净值自愈：净值零行日即使未被份额快照选中也能修复，空响应和未出齐数据仍不进轴", async () => {
  const db = openDb(":memory:");
  const date = "2026-12-17", now = Date.parse("2026-12-18T05:00:00Z");
  try {
    putNav(db, [["510300", "2026-12-16", 1]]);
    putShares(db, date, { "510300": 100, "510500": 200, "159919": 300, "159915": 400 });
    markDaySource(db, date, "sse");
    const calls = [];
    const run = (entries) => healRecentNav(db, {
      days: [date, "2026-12-18"], now, maxDays: 1,
      fetchNav: async d => { calls.push(d); return new Map(entries); },
    });
    assertEq(axisDiagnostics(db).excluded[0].reason, "nav_thin");
    assertDeepEq((await run([])).written, []);
    assertEq(navMap(db, date).size, 0);
    await run([["510300", 1]]);
    assertEq(axisDiagnostics(db).excluded[0].reason, "nav_thin");
    await run([["159919", 2]]);
    assertDeepEq(axisDiagnostics(db).dates, [date]);
    assertEq(navMap(db, date).get("510300"), 1);
    await run([["510500", 1], ["159915", 2]]);
    assertEq(navMap(db, date).size, 4);
    await run([]);
    assertDeepEq(calls, [date, date, date, date], "不请求未发布交易日，补齐后不重复请求");
  } finally { db.close(); }
});

test("净值自愈：近期倒序、历史仍按原顺序，重复日期与失败请求共用预算", async () => {
  const db = openDb(":memory:");
  const now = Date.parse("2026-12-18T05:00:00Z");
  const codes = ["510300", "510500", "159919", "159915"];
  const days = ["2026-12-16", "2026-12-17", "2026-12-16"];
  try {
    const full = ["01", "02", "03", "04", "05", "08", "09", "10", "11", "12", "15"].map(d => "2026-06-" + d);
    for (const date of [...days, ...full, "2026-01-04", "2026-01-05", "2026-01-06"]) {
      putShares(db, date, Object.fromEntries(codes.map(c => [c, 100])));
      markDaySource(db, date, "sse");
    }
    // 最近一天净值零行，前一天有部分净值。十一个完整历史日决定中位数。
    for (const d of full) putNav(db, codes.map(c => [c, d, 1]));
    // 只有净值的旧日、带错误来源标记的周日都不能耗掉第三个名额。
    putNav(db, ["2026-01-02", "2026-01-04", "2026-01-05", "2026-01-06", days[0]].map(d => [codes[0], d, 1]));
    const calls = [];
    const fetchNav = async d => {
      calls.push(d);
      if (d === days[1]) throw Error("offline");
      return new Map(codes.map(c => [c, 1]));
    };
    await healRecentNav(db, { days, now, maxDays: 0, fetchNav });
    assertEq(calls.length, 0);
    const r = await healRecentNav(db, { days, now, maxDays: 3, fetchNav });
    assertDeepEq(calls, [days[1], days[0], "2026-01-05"]);
    assertDeepEq(r.failed, [days[1]]);
    assertDeepEq(r.written, [days[0], "2026-01-05"]);
    assertEq(navMap(db, "2026-01-06").size, 1);
    assertEq(axisDiagnostics(db).excluded.find(x => x.date === days[1]).reason, "nav_thin");
  } finally { db.close(); }
});

test("净值自愈：总行数达标仍复核最近三日的延迟净值，跳过本轮已查的快照日", async () => {
  const db = openDb(":memory:");
  const now = Date.parse("2026-12-18T05:00:00Z");
  const days = ["2026-12-11", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"];
  try {
    for (const d of days) {
      putShares(db, d, { "510300": 100, "513050": 200 });
      markDaySource(db, d, "sse");
      putNav(db, [["510300", d, 1], ["160000", d, 2]]);
    }
    assertDeepEq(axisDiagnostics(db).dates, days);
    const calls = [];
    const run = () => healRecentNav(db, {
      days, now, fetchedDate: days.at(-1), maxDays: 1,
      fetchNav: async d => { calls.push(d); return new Map([["513050", 1.25]]); },
    });
    await run();
    await run();
    await run();
    assertDeepEq(calls, ["2026-12-16", "2026-12-15"]);
    assertEq(navMap(db, "2026-12-16").get("513050"), 1.25);
    assertEq(navMap(db, "2026-12-14").has("513050"), false);
  } finally { db.close(); }
});

test("净值自愈：单源日必须有足量份额和同日行情，未来日期不回补", async () => {
  const db = openDb(":memory:");
  const now = Date.parse("2026-12-18T05:00:00Z");
  const days = ["2026-12-15", "2026-12-16", "2026-12-17", "2026-12-21"];
  const entries = Object.fromEntries(Array.from({ length: 800 }, (_, i) => [String(510000 + i), 1]));
  try {
    for (const d of days) {
      putShares(db, d, d === days[0] ? { "510000": 1 } : entries);
      markDaySource(db, d, "ts");
      if (d !== days[1]) putQuotes(db, [{ code: "510000", date: d, close: 1 }]);
    }
    const calls = [];
    await healRecentNav(db, { days, now, fetchNav: async d => { calls.push(d); return new Map(); } });
    assertDeepEq(calls, ["2026-12-17"]);
  } finally { db.close(); }
});

test("数据库种子：独立快照含已提交的 WAL 数据，不含未提交写入", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ebbflow-seed-"));
  const dbFile = path.join(dir, "live.db"), snapshot = path.join(dir, "seed.db");
  const writer = new DatabaseSync(dbFile);
  try {
    writer.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      CREATE TABLE sample (v INTEGER NOT NULL);
      INSERT INTO sample VALUES (1);
      BEGIN IMMEDIATE;
      INSERT INTO sample VALUES (2);
    `);
    snapshotDb(dbFile, snapshot);
    writer.exec("ROLLBACK");
    const reader = new DatabaseSync(snapshot, { readOnly: true });
    try {
      assertEq(reader.prepare("SELECT group_concat(v) AS v FROM sample").get().v, "1");
    } finally {
      reader.close();
    }
    checkDbIntegrity(snapshot);
    const broken = path.join(dir, "broken.db");
    fs.writeFileSync(broken, "not a sqlite database");
    let rejected = false;
    try { checkDbIntegrity(broken); } catch { rejected = true; }
    assertEq(rejected, true, "无效文件不得用作种子");
  } finally {
    writer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("净值回补：覆盖不足的 12/04、11/27 和更早的屏蔽日优先于旧库全市场行数，已补齐不再请求", async () => {
  const db = openDb(":memory:");
  const now = Date.parse("2026-12-18T10:00:00Z");
  const days = ["2026-12-04", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"];
  const old = ["2022-12-02", "2022-12-05", "2026-11-27"];
  const calls = [];
  const fetchNav = async d => {
    calls.push(d);
    return d.startsWith("2022") ? new Map() : new Map([["513050", 1.25]]);
  };
  try {
    for (const d of [...days, ...old]) {
      const pending = old.includes(d) || d === "2026-12-04" || d === "2026-12-17";
      putShares(db, d, { "510300": 100, "513050": 200, "159919": 50 });
      markDaySource(db, d, "sse");
      putNav(db, [["510300", d, 1], ["159919", d, 2], [pending ? "160000" : "513050", d, 1.2]]);
      putMarket(db, [
        [d, "SH", 300, 100, 2, pending ? 1 : 2, pending ? 0.4 : 1],
        [d, "SZ", 50, 100, 1, 1, 1],
        [d, "ALL", 350, 200, 3, pending ? 2 : 3, pending ? 0.7 : 1],
      ]);
    }
    const opts = { days, now, maxDays: 3, fetchedDate: "2026-12-17", fetchNav };
    await healRecentNav(db, opts);
    assertDeepEq(calls, ["2026-12-04", "2026-11-27", "2022-12-05"]);
    assertEq(navMap(db, "2026-12-04").get("513050"), 1.25);
    await healRecentNav(db, opts);
    assertDeepEq(calls.slice(3), ["2022-12-02"]);
    await healRecentNav(db, { ...opts, now: now + 7 * 3600000 });
    assertEq(calls.length, 4);
    await healRecentNav(db, { ...opts, now: now + 31 * 86400000 });
    assertDeepEq(calls.slice(4), ["2022-12-05", "2022-12-02"]);
  } finally { db.close(); }
});

test("净值日期校验：按返回字段取值，拒绝跨日净值和缺列，场外基金不能补同名场内代码", async () => {
  const fields = ["nav_date", "ts_code", "unit_nav"];
  const fetch = async (api, params) => {
    assertEq(api, "fund_nav");
    assertEq(params.nav_date, "20261217");
    return { fields, items: [["20261217", "513050.SH", 1.25], ["20261217", "513050.OF", 3],
      ["20261217", "159919.SZ", "1.4321"], ["20261217", "159918.SZ", null]] };
  };
  assertDeepEq([...(await navOnDate("2026-12-17", fetch))], [["513050", 1.25], ["159919", 1.4321]]);
  const items = [["20261216", "513050.SH", 1.25]];
  await rejects(navOnDate("2026-12-17", async () => ({ fields, items })), /净值日与请求日不符/);
  await rejects(navOnDate("2026-12-17", async () => ({ fields: fields.slice(1), items })), /净值列不完整/);
  await rejects(navOnDate("2026-02-29", fetch), /请求日期无效/);
});

test("交易日闸门只计算同代码同日正净值，其他基金的披露不能提前放行", () => {
  const db = openDb(":memory:"), d = "2026-12-18";
  try {
    putShares(db, d, { "510300": 1, "510500": 1, "159919": 1, "159915": 1 });
    markDaySource(db, d, "sse");
    putNav(db, [["160000", d, 1], ["160001", d, 1], ["510300", d, 0], ["510500", "2026-12-17", 1]]);
    assertEq(axisDiagnostics(db).excluded[0].nav, 0);
    putNav(db, [["510300", d, 1]]);
    assertEq(axisDiagnostics(db).excluded[0].nav, 1);
    putNav(db, [["159919", d, 1]]);
    assertDeepEq(axisDiagnostics(db).dates, [d]);
  } finally { db.close(); }
});
