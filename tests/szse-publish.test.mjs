import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publishSzse, loadVerifiedSzseFeeds, validFeed } from "../scripts/szse-publish.mjs";
import { probeSzseReport } from "../scripts/probe-szse-report.mjs";
import { verifySzseRecovery } from "../scripts/verify-szse-recovery.mjs";

const DATE = "2026-12-17";
const file = fileURLToPath(new URL("./fixtures/szse-history-2026-12-17.xlsx", import.meta.url));
const fetchedAt = "2026-12-18T04:22:00.000Z";
async function withDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "szse-feed-"));
  try { await run(dir); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
}
const publish = (dir, extra = {}) => publishSzse(DATE, { dir, file, expectedCount: 784, fetchedAt, ...extra });

test("offline official XLSX publication is atomic and verified from preserved bytes", async () => {
  await withDir(async (dir) => {
    const result = await publish(dir);
    const feeds = await loadVerifiedSzseFeeds(10, { dir });
    assert.equal(feeds.size, 1);
    const feed = feeds.get(DATE);
    assert.equal(feed.count, 784);
    assert.equal(feed.sourceUnit, "shares");
    assert.equal(feed.shares["158000"], 2192.5835);
    assert.equal(feed.rawSha256, result.rawSha256);
    assert.deepEqual((await fs.readdir(dir)).sort(), [DATE + ".json", "raw"]);
    assert.deepEqual(await fs.readdir(path.join(dir, "raw")), [DATE + ".xlsx"]);
  });
});

test("local shares edited independently of the official XLSX are rejected", async () => {
  await withDir(async (dir) => {
    const result = await publish(dir);
    const feed = JSON.parse(await fs.readFile(result.file, "utf8"));
    feed.shares["158000"] += 1;
    await fs.writeFile(result.file, JSON.stringify(feed));
    const diagnostics = [];
    const feeds = await loadVerifiedSzseFeeds(10, { dir, onDiagnostic: (entry) => diagnostics.push(entry) });
    assert.equal(feeds.size, 0);
    assert.equal(diagnostics[0].error.code, "CONTENT_MISMATCH");
  });
});

test("legacy snapshot cannot be promoted to verified official history by count alone", async () => {
  await withDir(async (dir) => {
    const legacy = { date: DATE, count: 101, shares: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [String(159000 + i), 100])) };
    assert.equal(validFeed(legacy, DATE), false);
    await fs.writeFile(path.join(dir, DATE + ".json"), JSON.stringify(legacy));
    const diagnostics = [];
    assert.equal((await loadVerifiedSzseFeeds(10, { dir, onDiagnostic: (entry) => diagnostics.push(entry) })).size, 0);
    assert.equal(diagnostics[0].error.code, "INVALID_FEED");
  });
});

test("wrong date/count or missing count baseline cannot publish a new feed", async () => {
  await withDir(async (dir) => {
    await assert.rejects(publishSzse("2026-12-16", { dir, file, expectedCount: 784 }), { code: "DATE_MISMATCH" });
    await assert.rejects(publish(dir, { expectedCount: 783 }), { code: "COUNT_MISMATCH" });
    await assert.rejects(publish(dir, { expectedCount: null }), { code: "NO_COVERAGE_BASELINE" });
    assert.equal((await fs.readdir(dir)).some((name) => name.endsWith(".json")), false);
  });
});

test("publisher requires an explicit date and never guesses from an old database", async () => {
  let called = false;
  await assert.rejects(publishSzse(null, { fetchMetadata: async () => { called = true; } }), { code: "INVALID_DATE" });
  assert.equal(called, false);
});

test("availability diagnostic keeps HTTP refusal distinct from zero returned funds", async () => {
  const result = await probeSzseReport(DATE, {
    fetchReport: async () => { throw Object.assign(new Error("HTTP 403"), { code: "HTTP_ERROR", details: { status: 403 } }); },
  });
  assert.equal(result.status, "error");
  assert.equal(result.error.status, 403);
  assert.equal(result.date, null);
  assert.equal(result.count, 0);
});

test("no Tushare access cannot produce a successful independent validation", async () => {
  const result = await verifySzseRecovery({ dates: [DATE], feeds: new Map(), tokenAvailable: () => false });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "TUSHARE_UNAVAILABLE");
  assert.equal(result.summary.both, 0);
});

test("a material difference remains visible even when official download succeeds", async () => {
  const result = await verifySzseRecovery({
    dates: [DATE], feeds: new Map([[DATE, { date: DATE, count: 1, shares: { "159915": 100 } }]]),
    tokenAvailable: () => true, fetchShares: async () => new Map([["159915", 200]]),
  });
  assert.equal(result.status, "differences");
  assert.equal(result.summary.gt1, 1);
});

test("one matching Tushare row cannot validate an otherwise incomplete day", async () => {
  const result = await verifySzseRecovery({
    dates: [DATE], feeds: new Map([[DATE, { date: DATE, count: 2, shares: { "159915": 100, "159919": 200 } }]]),
    tokenAvailable: () => true, fetchShares: async () => new Map([["159915", 100]]),
  });
  assert.equal(result.status, "unavailable");
  assert.equal(result.days[0].status, "incomplete");
  assert.equal(result.days[0].reason, "TUSHARE_COVERAGE_INCOMPLETE");
  assert.equal(result.summary.both, 1);
  assert.equal(result.summary.onlyExchange, 1);
});
