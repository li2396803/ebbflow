import test from "node:test";
import assert from "node:assert/strict";
import { openDb, putShares, markDaySource, shareRows, daySources } from "../lib/db.mjs";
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
      return { date, recordCount: 105 };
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
  const newer = { ...feed(dates[0], shares(105, 200)), fetchedAt: "2026-12-18T05:00:00Z" };
  assert.equal(writeVerifiedSzseFeed(db, dates[0], newer).ok, true);
  const result = await recover(db, { enabled: false, feeds: new Map([[dates[0], feed(dates[0])]]) });
  assert.equal(result.attempts[0].code, "OLDER_FEED");
  assert.equal(shareRows(db, dates[0]).find((row) => row.code === "159000").wan, 200);
}));
