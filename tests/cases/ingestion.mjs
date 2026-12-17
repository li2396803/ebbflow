import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test, assertEq } from "../framework.mjs";
import { openDb, putShares, putNav, markDaySource } from "../../lib/db.mjs";
import { backfillTushare } from "../../scripts/backfill.mjs";
import { backfillNav } from "../../scripts/backfill-nav.mjs";
import { checkDbIntegrity, snapshotDb } from "../../scripts/snapshot-db.mjs";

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
