import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { seedFunds, seedNavRows, mkUniverse, readSeries } from "./helpers.mjs";
import { openDb, putShares, markDaySource, shareRows, daySources, axisDiagnostics, metaGet } from "../lib/db.mjs";
import { recoverSzseOfficial, writeVerifiedSzseFeed, fetchVerifiedSzseReport } from "../lib/szse-recovery.mjs";

const dates = ["2026-12-10", "2026-12-11", "2026-12-14", "2026-12-15", "2026-12-16"];
const shares = (count = 105, value = 100) => Object.fromEntries(Array.from({ length: count }, (_, i) => [String(159000 + i), value]));
const feed = (date, values = shares()) => ({
  schemaVersion: 2, source: "szse", endpoint: "history-xlsx", date,
  fetchedAt: "2026-12-18T04:00:00Z",
  unit: "wan_shares", shares: values, count: Object.keys(values).length, recordCount: Object.keys(values).length,
});
const recover = (db, options) => recoverSzseOfficial(db, { todayDate: "2026-12-18", beforeMorning: false, ...options });
function seed(db, selectedDates = dates) {
  for (const date of selectedDates) {
    putShares(db, date, shares());
    putShares(db, date, { "510300": { wan: 200, src: "sse" } });
    markDaySource(db, date, "sse");
    markDaySource(db, date, "ts");
  }
}
function withDb(fn) {
  return async () => {
    const db = openDb(":memory:");
    try { await fn(db); } finally { db.close(); }
  };
}

test("official failures preserve all Tushare values and source flags", withDb(async (db) => {
  seed(db);
  const before = dates.map((date) => shareRows(db, date));
  const recovered = await recover(db, {
    fetchReport: async () => { throw Object.assign(new Error("offline fixture"), { code: "NETWORK_ERROR" }); },
  });
  assert.equal(recovered.attempts.filter((attempt) => attempt.status === "error").length, 5);
  assert.deepEqual(dates.map((date) => shareRows(db, date)), before);
  assert.equal(dates.some((date) => daySources(db, date).szse), false);
}));

test("complete Tushare days still recover official coverage and use actual trading dates", withDb(async (db) => {
  seed(db);
  const requested = [];
  const recovered = await recover(db, {
    from: dates[0], to: "2026-12-18",
    fetchReport: async (date) => { requested.push(date); return feed(date); },
  });
  assert.deepEqual(requested, [...dates].reverse());
  assert.deepEqual(recovered.info, { date: dates.at(-1), count: 105 });
  assert.equal(dates.every((date) => daySources(db, date).szse), true);
  assert.equal(shareRows(db, dates[0]).filter((row) => row.src === "szse").length, 105);
}));

test("SZSE disabled consumes verified local feeds without any online call", withDb(async (db) => {
  seed(db);
  let calls = 0;
  const recovered = await recover(db, {
    enabled: false, feeds: new Map([[dates[0], feed(dates[0])]]),
    fetchReport: async () => { calls++; throw new Error("must stay offline"); },
  });
  assert.equal(calls, 0);
  assert.deepEqual(recovered.applied, [dates[0]]);
  assert.equal(recovered.attempts.at(-1).code, "DISABLED");
  assert.equal(daySources(db, dates[1]).szse, false);
}));

test("100-row partial file is rejected before replacing any of 105 Tushare rows", withDb(async (db) => {
  seed(db, [dates[0]]);
  const before = shareRows(db, dates[0]);
  const verdict = writeVerifiedSzseFeed(db, dates[0], feed(dates[0], shares(100)));
  assert.equal(verdict.code, "LOW_COVERAGE");
  assert.equal(verdict.missingCount, 5);
  assert.deepEqual(shareRows(db, dates[0]), before);
  assert.equal(daySources(db, dates[0]).szse, false);
}));

test("equal record counts cannot hide missing known ETF codes", withDb(async (db) => {
  seed(db, [dates[0]]);
  const values = shares();
  delete values["159000"];
  values["159999"] = 100;
  const verdict = writeVerifiedSzseFeed(db, dates[0], feed(dates[0], values));
  assert.equal(verdict.code, "LOW_COVERAGE");
  assert.equal(verdict.missingCount, 1);
  assert.equal(shareRows(db, dates[0]).find((row) => row.code === "159000").src, "ts");
}));

test("snapshot, wrong date, unit and count mismatches never enter official shares", withDb(async (db) => {
  seed(db, [dates[0]]);
  const invalid = [
    [{ ...feed(dates[0]), endpoint: "snapshot", reportDate: dates[1] }, "UNVERIFIED_SOURCE"],
    [feed(dates[1]), "DATE_MISMATCH"],
    [{ ...feed(dates[0]), unit: "shares" }, "UNIT_MISMATCH"],
    [{ ...feed(dates[0]), recordCount: 106 }, "COUNT_MISMATCH"],
  ];
  for (const [result, code] of invalid) assert.equal(writeVerifiedSzseFeed(db, dates[0], result).code, code);
  assert.equal(shareRows(db, dates[0]).filter((row) => row.src === "ts").length, 105);
  assert.equal(daySources(db, dates[0]).szse, false);
}));

test("all online attempts share one budget with at most 12 seconds per request", withDb(async (db) => {
  seed(db);
  let elapsed = 0;
  const budgets = [];
  const recovered = await recover(db, {
    budgetMs: 18000, requestBudgetMs: 12000, now: () => elapsed,
    fetchReport: async (_, options) => {
      budgets.push(options.budgetMs);
      elapsed += options.budgetMs;
      throw Object.assign(new Error("fixture timeout"), { code: "REQUEST_TIMEOUT" });
    },
  });
  assert.deepEqual(budgets, [12000, 6000]);
  assert.equal(recovered.attempts.at(-1).code, "BUDGET_EXCEEDED");
  assert.equal(dates.some((date) => daySources(db, date).szse), false);
}));

test("HTTP 403 stops further report requests without claiming market data is empty", withDb(async (db) => {
  seed(db);
  let calls = 0;
  const recovered = await recover(db, {
    fetchReport: async () => {
      calls++;
      throw Object.assign(new Error("HTTP 403"), { code: "HTTP_ERROR", details: { status: 403 } });
    },
  });
  assert.equal(calls, 1);
  assert.equal(recovered.attempts[0].status, "error");
  assert.equal(recovered.attempts[0].error.status, 403);
  assert.equal(recovered.info, null);
}));

test("covered older dates skip redundant downloads while newest date is revalidated", withDb(async (db) => {
  seed(db, dates.slice(0, 2));
  const recovered = await recover(db, {
    feeds: new Map([[dates[0], feed(dates[0])]]),
    fetchReport: async (date) => { assert.equal(date, dates[1]); return feed(date); },
  });
  assert.equal(recovered.attempts.at(-1).code, "ALREADY_COVERED");
  assert.equal(recovered.attempts.some((attempt) => attempt.status === "error"), false);
}));

test("official metadata count is passed to XLSX with only the remaining shared budget", async () => {
  let elapsed = 0;
  const report = await fetchVerifiedSzseReport(dates[0], {
    budgetMs: 12000, now: () => elapsed,
    fetchMetadata: async (date, options) => {
      assert.equal(options.budgetMs, 12000);
      elapsed += 3000;
      return { date, recordCount: 105, unit: "wan_shares",
        rows: [{ size_date: date, fund_code: "159000", current_size: "100.00" }] };
    },
    fetchReport: async (date, options) => {
      assert.equal(options.budgetMs, 9000);
      assert.equal(options.expectedCount, 105);
      return feed(date);
    },
  });
  assert.equal(report.expectedCount, 105);
});

test("metadata exhausting the budget prevents starting XLSX download", async () => {
  let elapsed = 0;
  let downloads = 0;
  await assert.rejects(fetchVerifiedSzseReport(dates[0], {
    budgetMs: 12000, now: () => elapsed,
    fetchMetadata: async (date) => { elapsed = 12000; return { date, recordCount: 105 }; },
    fetchReport: async () => { downloads++; return feed(dates[0]); },
  }), { code: "BUDGET_EXCEEDED" });
  assert.equal(downloads, 0);
});

test("official metadata count mismatch rejects a self-consistent but truncated XLSX", async () => {
  await assert.rejects(fetchVerifiedSzseReport(dates[0], {
    fetchMetadata: async (date) => ({ date, recordCount: 105 }),
    fetchReport: async (date) => feed(date, shares(100)),
  }), { code: "COUNT_MISMATCH" });
});

test("current date and yesterday before the project morning grace remain unpublished", withDb(async (db) => {
  const selected = ["2026-12-17", "2026-12-18"];
  seed(db, selected);
  let calls = 0;
  const result = await recover(db, {
    todayDate: "2026-12-18", beforeMorning: true,
    feeds: new Map(selected.map((date) => [date, feed(date)])),
    fetchReport: async (date) => { calls++; return feed(date); },
  });
  assert.equal(calls, 0);
  assert.equal(result.attempts.every((attempt) => attempt.code === "PENDING_PUBLICATION"), true);
  assert.equal(selected.some((date) => daySources(db, date).szse), false);
}));

test("after the morning grace yesterday can be verified while current date remains pending", withDb(async (db) => {
  seed(db, ["2026-12-17", "2026-12-18"]);
  const requested = [];
  await recover(db, {
    todayDate: "2026-12-18", beforeMorning: false,
    fetchReport: async (date) => { requested.push(date); return feed(date); },
  });
  assert.deepEqual(requested, ["2026-12-17"]);
  assert.equal(daySources(db, "2026-12-17").szse, true);
  assert.equal(daySources(db, "2026-12-18").szse, false);
}));

test("a file captured before T+1 morning is not accepted later just because it is old", withDb(async (db) => {
  seed(db, [dates[0]]);
  const result = writeVerifiedSzseFeed(db, dates[0], { ...feed(dates[0]), fetchedAt: "2026-12-11T00:30:00Z" });
  assert.equal(result.code, "PENDING_PUBLICATION");
  assert.equal(daySources(db, dates[0]).szse, false);
}));

test("an older local file cannot overwrite a more recently verified online correction", withDb(async (db) => {
  seed(db, [dates[0]]);
  const newer = { ...feed(dates[0], shares(105, 200)), fetchedAt: "2026-12-18T04:05:00Z" };
  assert.equal(writeVerifiedSzseFeed(db, dates[0], newer).ok, true);
  const result = await recover(db, { enabled: false, feeds: new Map([[dates[0], feed(dates[0])]]) });
  assert.equal(result.attempts[0].code, "OLDER_FEED");
  assert.equal(shareRows(db, dates[0]).find((row) => row.code === "159000").wan, 200);
}));

test("an SSE-confirmed sz_low day can recover without weakening the trading axis", withDb(async db => {
  const missing = "2026-12-17";
  seed(db, [...dates, missing, "2026-12-18"]);
  db.prepare("DELETE FROM share WHERE date=? AND src='ts'").run(missing);
  assert.equal(axisDiagnostics(db).excluded.find(x => x.date === missing).reason, "sz_low");
  const result = await recover(db, { fetchReport: async d => feed(d) });
  assert.deepEqual(result.targetDates, [missing, ...dates.slice(1).reverse()]);
  assert.ok(axisDiagnostics(db).dates.includes(missing));
}));

test("an SSE-confirmed nav_thin date gets shares but never bypasses the NAV gate", withDb(async db => {
  seed(db, [dates[0]]);
  db.exec("INSERT INTO nav VALUES ('510300','2026-12-10', 1)");
  const result = await recover(db, { fetchReport: async d => feed(d) });
  assert.deepEqual(result.applied, [dates[0]]);
  assert.equal(axisDiagnostics(db).excluded[0].reason, "nav_thin");
  assert.equal(axisDiagnostics(db).dates.length, 0);
}));

for (const target of ["dayinfo", "meta"]) {
  test("failure writing " + target + " rolls back all shares, flags and metadata", withDb(async db => {
    const d = dates[0];
    seed(db, [d]);
    const before = shareRows(db, d);
    const trigger = target === "dayinfo" ? "UPDATE OF has_szse ON dayinfo" : "INSERT ON meta";
    db.exec("CREATE TRIGGER fail_import BEFORE " + trigger + " BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;");
    const result = await recover(db, { fetchReport: async () => feed(d, shares(105, 200)) });
    assert.equal(result.attempts[0].status, "error");
    assert.deepEqual(result.applied, []);
    assert.deepEqual(shareRows(db, d), before);
    assert.deepEqual(daySources(db, d), { sse: true, szse: false, ts: true });
    assert.equal(metaGet(db, "szse.verified:" + d, null), null);
    assert.equal(db.isTransaction, false);
  }));
}

test("future timestamps cannot pin an archive ahead of subsequent genuine updates", withDb(async db => {
  const date = dates[0];
  const options = { wallNow: () => Date.parse("2026-12-18T05:00:00Z") };
  const bogus = { ...feed(date), fetchedAt: "2099-01-01T00:00:00Z" };
  assert.equal(writeVerifiedSzseFeed(db, date, bogus, options).code, "FUTURE_TIMESTAMP");
  assert.equal(writeVerifiedSzseFeed(db, date, feed(date), options).ok, true);
}));

test("verified official names fill gaps without replacing existing names or inventing listing dates", withDb(async db => {
  const d = dates[0];
  db.exec("INSERT INTO fund(code, name) VALUES ('159000','Existing ETF')");
  const names = { "159000": "Ignored ETF", "159001": "New ETF", "159995": "Foreign ETF" };
  await recover(db, { enabled: false, feeds: new Map([[d, { ...feed(d), names }]]) });
  const rows = db.prepare("SELECT code,name,list_date FROM fund ORDER BY code").all();
  assert.deepEqual(rows.map(r => Object.values(r)), [["159000", "Existing ETF", null], ["159001", "New ETF", null]]);
}));

test("official first page is checked even when the XLSX count matches", async () => {
  const date = dates[0];
  await assert.rejects(fetchVerifiedSzseReport(date, {
    fetchMetadata: async () => ({ date, recordCount: 105, unit: "wan_shares",
      rows: [{ size_date: date, fund_code: "159000", current_size: "999.00" }] }),
    fetchReport: async () => feed(date),
  }), { code: "METADATA_MISMATCH" });
});

test("quality separates live SZSE overlap, one-sided coverage and availability from Shanghai", async t => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { reconcile } = await import("../scripts/reconcile.mjs");
  const dir = mkdtempSync(join(tmpdir(), "szse-quality-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbFile = join(dir, "test.db");
  const db = openDb(dbFile);
  try {
    for (const date of dates.slice(0, 3)) {
      putShares(db, date, { "510300": { wan: 100, src: "sse" } });
      markDaySource(db, date, "sse");
      if (date !== dates[0]) {
        putShares(db, date, { "159915": { wan: 101, src: "szse" }, "159919": { wan: 102, src: "szse" } });
        markDaySource(db, date, "szse");
      }
    }
  } finally { db.close(); }
  const { quality } = await reconcile({ days: 3, quiet: true, write: false }, {
    dbFile, fetchShares: async d => new Map([["510300", 100], ["159915", 101], ...(d === dates[2] ? [["159919", 102]] : [])]),
  });
  assert.deepEqual(quality.days.map(d => d.perSource.szse.validation.status), ["unavailable", "incomplete", "ok"]);
  assert.deepEqual(quality.summary.szse, {
    completeDays: 1, comparableDays: 2, both: 3, identical: 3, gt1: 0, onlyExchange: 1, onlyTs: 1,
  });
});

test("metadata reflects actual latest-day sources and never labels an empty cache as official", withDb(async db => {
  const { buildMeta } = await import("../lib/payloads.mjs");
  const date = dates[0];
  const meta = () => buildMeta(db, { dates: [date] });
  assert.deepEqual(meta().sources, []);
  assert.equal(meta().sourceCoverage, null);
  putShares(db, date, { "510300": { wan: 200, src: "sse" } });
  assert.deepEqual(meta().sources, ["上交所"]);
  writeVerifiedSzseFeed(db, date, feed(date), { wallNow: () => Date.parse("2026-12-18T05:00:00Z") });
  db.prepare("INSERT INTO nav(code,date,nav) VALUES (?,?,?)").run("510300", date, 1.5);
  assert.deepEqual(meta().sources, ["上交所", "深交所", "Tushare"]);
  assert.deepEqual(meta().sourceCoverage, {
    date, shares: { sse: 1, szse: 105, ts: 0 }, navRows: 1, szseVerifiedAt: feed(date).fetchedAt,
  });
  assert.deepEqual(buildMeta(db, { dates: [date, dates[1]] }).sources, []);
}));

// 仅复用 12/17 交易所名单，测试份额与净值均为合成值，不沿用历史数值。
const lastDay = "2026-12-21";
const lastCode = "159895";
const codes = Object.keys(JSON.parse(readFileSync(new URL("../data/szse/2026-12-17.json", import.meta.url))).shares);
const full = Object.fromEntries(codes.map(code => [code, 10000]));
const official = Object.fromEntries(Object.entries(full).filter(([code]) => code !== lastCode));
const clock = { wallNow: () => Date.parse("2026-12-22T04:00:00Z") };
const observed = (values = official) => ({
  ...feed(lastDay, values), fetchedAt: "2026-12-22T01:01:00Z", sourceUnit: "shares",
  rawSha256: "a".repeat(64), expectedCount: Object.keys(values).length, countEvidence: "official-json",
});

test("12/21 整表逐只核实后，双口径保留最后运作日 TS，官方修订优先", withDb(async db => {
  const { recomputeAll } = await import("../lib/pipeline.mjs");
  const { buildMeta } = await import("../lib/payloads.mjs");
  const { readMarketDays } = await import("../lib/market.mjs");
  const { matchesShareMode, resolveMarketModes } = await import("../lib/invariants.mjs");
  seedFunds(db, codes);
  seedNavRows(db, lastDay, codes.map(code => [code, 1]));
  putShares(db, lastDay, { ...full, [lastCode]: 20000 });
  putShares(db, lastDay, { "510300": { wan: 200, src: "sse" } });
  markDaySource(db, lastDay, "sse");
  markDaySource(db, lastDay, "ts");
  const ds = [lastDay];
  const mode = () => resolveMarketModes({ db, dates: ds, official: new Map([[lastDay, { sh: 1, sz: 783 }]]) }).get(lastDay);
  const ts = { src: "ts", wan: 20000 };
  assert.equal(matchesShareMode(lastCode, ts, mode()), false);
  let floor;
  const r = await recoverSzseOfficial(db, {
    todayDate: "2026-12-22", beforeMorning: false, ...clock,
    fetchReport: async (date, opts) => {
      floor = opts.minCount;
      return fetchVerifiedSzseReport(date, { ...opts, relay: null,
        fetchMetadata: async () => ({ date, recordCount: 783, unit: "wan_shares",
          rows: [{ size_date: date, fund_code: Object.keys(official)[0], current_size: "10000.00" }] }),
        fetchReport: async () => ({ ...observed(), countEvidence: undefined }),
      });
    },
  });
  assert.equal(floor, 783);
  assert.deepEqual(r.applied, ds);
  assert.equal(r.attempts[0].retainedTs, lastCode);
  const meta = () => buildMeta(db, { dates: ds }).sourceCoverage;
  assert.deepEqual(meta().shares, { sse: 1, szse: 783, ts: 1 });
  assert.deepEqual(meta().szseRetainedTs, [lastCode]);
  assert.equal(matchesShareMode(lastCode, ts, mode()), true);
  assert.equal(matchesShareMode("159999", ts, mode()), false);
  const universe = mkUniverse({ 测试: { codes: [lastCode, Object.keys(official)[0]] } });
  for (const legacy of [true, false]) {
    recomputeAll(db, { dates: ds, universe, legacy });
    const row = readSeries(db, legacy ? "series" : "series_v2").get("测试|" + lastDay);
    assert.equal(row.scale, 3);
    assert.equal(row.coverage, 1);
  }
  assert.equal(readMarketDays(db).get(lastDay).SZ.scale, 785);
  assert.equal(writeVerifiedSzseFeed(db, lastDay, observed(full), clock).written, 784);
  assert.equal(meta().szseRetainedTs, undefined);
  assert.equal(matchesShareMode(lastCode, ts, mode()), false);
  assert.equal(writeVerifiedSzseFeed(db, lastDay, observed(), clock).code, "LOW_COVERAGE");
}));

test("不放行名单错位、缺证、错日、额外缺行、早报或无效留存行", withDb(async db => {
  const write = (report, opts) => writeVerifiedSzseFeed(db, report.date, report, { ...clock, ...opts });
  const other = Object.keys(official)[0];
  const partial = { ...official };
  delete partial[other];
  putShares(db, lastDay, full);
  assert.equal(write(observed()).code, "LOW_COVERAGE");
  markDaySource(db, lastDay, "ts");
  const before = shareRows(db, lastDay);
  for (const report of [observed(partial), observed({ ...partial, [lastCode]: 10000 }),
    observed({ ...partial, "199999": 10000 }), observed({ ...official, "199999": 10000 }),
    { ...observed(), countEvidence: "caller" }, { ...observed(), expectedCount: 784 },
    { ...observed(), rawSha256: null }, { ...observed(), sourceUnit: "wan_shares" }]) {
    assert.equal(write(report).code, "LOW_COVERAGE");
  }
  assert.equal(write(observed(), { minCount: 784 }).code, "LOW_COVERAGE");
  assert.equal(write({ ...observed(), fetchedAt: "2026-12-22T00:59:00Z" }).code, "PENDING_PUBLICATION");
  assert.deepEqual(shareRows(db, lastDay), before);
  assert.equal(daySources(db, lastDay).szse, false);
  assert.equal(metaGet(db, "szse.verified:" + lastDay, null), null);
  putShares(db, "2026-12-18", full);
  markDaySource(db, "2026-12-18", "ts");
  assert.equal(write({ ...observed(), date: "2026-12-18" }).code, "LOW_COVERAGE");
  putShares(db, lastDay, { [lastCode]: 0 });
  assert.equal(write(observed()).code, "LOW_COVERAGE");
  putShares(db, lastDay, { [lastCode]: 20000 });
  db.prepare("UPDATE share SET code='199999' WHERE code=? AND date=?").run(other, lastDay);
  assert.equal(write(observed({ ...partial, "199999": 10000 })).code, "LOW_COVERAGE");
}));

const mixedDay = "2026-12-30";
const nextMorning = { wallNow: () => Date.parse("2026-12-31T03:00:00Z") };
const mixedFeed = values => ({
  ...feed(mixedDay, values), fetchedAt: "2026-12-31T01:10:00Z",
  sourceUnit: "shares", expectedCount: Object.keys(values).length, countEvidence: "official-json",
  rawSha256: "b".repeat(64),
});

test("ETF 报表按 ETF 范围验全：787 个已知代码加两只新基金，32 条 REIT 原始份额不变", withDb(async db => {
  const etfs = shares(787);
  const reits = [...Array.from({length:31}, (_,i) => String(180101 + i)), "181001"];
  const extra = Object.fromEntries(reits.map(c => [c, 50000]));
  seedFunds(db, Object.keys(etfs));
  const fund = db.prepare("INSERT INTO fund(code,market,name,type) VALUES(?,'SZ',?,?)");
  for (const c of reits) fund.run(c, c === "181001" ? "商业不动产" : "基建REIT", c === "181001" ? "REITs" : null);
  putShares(db, mixedDay, { ...etfs, ...extra });
  putShares(db, mixedDay, { "510300": { wan: 200, src: "sse" } });
  markDaySource(db, mixedDay, "sse");
  markDaySource(db, mixedDay, "ts");
  const before = shareRows(db, mixedDay).filter(r => reits.includes(r.code));
  const all = {...etfs, "158092": 200, "158102": 300};
  for (const override of [{countEvidence: "caller"}, {rawSha256: null}, {expectedCount: 788}]) {
    assert.equal(writeVerifiedSzseFeed(db, mixedDay, { ...mixedFeed(all), ...override }, nextMorning).code, "LOW_COVERAGE");
  }
  assert.equal(writeVerifiedSzseFeed(db, mixedDay,
    { ...mixedFeed(all), fetchedAt: "2026-12-31T00:59:59Z" }, nextMorning).code, "PENDING_PUBLICATION");
  assert.equal(daySources(db, mixedDay).szse, false);
  const options = { ...nextMorning, todayDate: "2026-12-31", beforeMorning: false };
  let floor;
  const result = await recoverSzseOfficial(db, { ...options, fetchReport: async (date, opts) => {
    floor = opts.minCount;
    return fetchVerifiedSzseReport(date, { ...opts, relay: null,
      fetchMetadata: async () => ({ date, recordCount: 789, unit: "wan_shares",
        rows: [{ size_date: date, fund_code: "159000", current_size: "100.00" }] }),
      fetchReport: async () => mixedFeed(all),
    });
  }});
  assert.equal(floor, 787);
  assert.deepEqual(result.applied, [mixedDay]);
  assert.equal(result.attempts[0].written, 789);
  assert.equal(shareRows(db, mixedDay).filter(r => r.src === "szse").length, 789);
  assert.equal(before.length, 32);
  assert.deepEqual(shareRows(db, mixedDay).filter(r => reits.includes(r.code)), before);
  assert.equal(daySources(db, mixedDay).szse, true);
  // 已入库的 ETF 不能被后续同条数、错代码的修订挤掉。
  const wrong = { ...all, "159999": 100 };
  delete wrong["158092"];
  assert.equal(writeVerifiedSzseFeed(db, mixedDay, mixedFeed(wrong), nextMorning).code, "LOW_COVERAGE");
  assert.equal(writeVerifiedSzseFeed(db, mixedDay, mixedFeed(all), { ...nextMorning, minCount: 790 }).code, "LOW_COVERAGE");
}));

test("仅排除名录、市场和专用代码段相符的 TS REIT，疑似 ETF 和未知行仍拦截", withDb(async db => {
  const etfs = shares();
  putShares(db, mixedDay, etfs);
  const insert = db.prepare("INSERT OR REPLACE INTO fund(code,name,market,type) VALUES(?,?,?,?)");
  const attempt = (values = etfs) => writeVerifiedSzseFeed(db, mixedDay, mixedFeed(values), nextMorning);
  for (const [code, name, market, type, src] of [
    ["180101", null, "SZ", null, "ts"], ["180101","未知基金","SZ",null,"ts"],
    ["180101","REIT ETF","SZ","REITs","ts"], ["180102","基金REIT","SZ","ETF","ts"],
    ["180103","基金REIT","SH",null,"ts"], ["180104","基金REIT","SZ",null,"szse"],
    ["180100","基金REIT","SZ",null,"ts"], ["181000","基金REIT","SZ",null,"ts"],
    ["182001","基金REIT","SZ",null,"ts"], ["159988","基金REIT","SZ",null,"ts"],
    ["180105",undefined,"SZ",null,"ts"],
  ]) {
    if (name !== undefined) insert.run(code, name, market, type);
    putShares(db, mixedDay, { [code]: { wan: 100, src } });
    assert.equal(attempt().code, "LOW_COVERAGE", code);
    db.prepare("DELETE FROM share WHERE code=?").run(code);
  }
  insert.run("180999", "REIT", "SZ", null);
  putShares(db, mixedDay, { "180999": 100 });
  assert.equal(attempt({...etfs, "180999": 5}).code, "INVALID_ROW");
  const partial = { ...etfs, "159999": 100 };
  delete partial["159000"];
  assert.equal(attempt(partial).code, "LOW_COVERAGE");
  assert.equal(daySources(db, mixedDay).szse, false);
  assert.equal(shareRows(db, mixedDay).some(r => r.src === "szse"), false);
}));
