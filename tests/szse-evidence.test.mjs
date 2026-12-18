import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadVerifiedSzseFeeds, publishSzse } from "../scripts/szse-publish.mjs";

const DATE = "2026-12-17";
const base = fileURLToPath(new URL("../data/szse/raw/" + DATE, import.meta.url));
const file = base + ".xlsx";
const metadataFile = base + ".metadata.json";
const fetchedAt = "2026-12-18T04:23:00.000Z";

async function temporary(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "szse-evidence-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function diagnosed(dir) {
  const issues = [];
  const feeds = await loadVerifiedSzseFeeds(1, { dir, requireOfficialMetadata: true, onDiagnostic: x => issues.push(x.error.code) });
  return [feeds.size, ...issues];
}

test("six real XLSX archives agree with all 120 first-page samples and receipts", async () => {
  const issues = [];
  const feeds = await loadVerifiedSzseFeeds(6, {
    from: "2026-12-10", to: DATE, requireOfficialMetadata: true, onDiagnostic: x => issues.push(x),
  });
  assert.deepEqual(issues, []);
  assert.deepEqual([...feeds.values()].map(j => j.count), [781, 781, 781, 782, 784, 784]);
});

test("caller-provided coverage remains available for review but cannot pass unattended checks", async t => {
  const dir = await temporary(t);
  await publishSzse(DATE, { file, dir, fetchedAt, expectedCount: 784 });
  assert.equal((await loadVerifiedSzseFeeds(1, { dir })).size, 1);
  assert.deepEqual(await diagnosed(dir), [0, "OFFICIAL_METADATA_REQUIRED"]);
});

test("official metadata is replayed and cannot be substituted after publication", async t => {
  const dir = await temporary(t);
  const output = await publishSzse(DATE, { file, dir, fetchedAt, metadataFile });
  const page = path.join(dir, "raw", DATE + ".metadata.json");
  const original = await fs.readFile(page, "utf8");
  const originalFeed = await fs.readFile(output.file, "utf8");
  assert.deepEqual(await diagnosed(dir), [1]);
  for (const patch of [{ endpointUrl: "https://example.org/" }, { expectedCount: 783 }, { inputBytes: 100 }]) {
    await fs.writeFile(output.file, JSON.stringify({ ...JSON.parse(originalFeed), ...patch }));
    assert.equal((await diagnosed(dir))[0], 0);
  }
  await fs.writeFile(output.file, originalFeed);
  for (const patch of [{ fund_code: "159999" }, { current_size: "2192.60" }, { size_date: "2026-12-16" }]) {
    const meta = JSON.parse(original);
    Object.assign(meta[0].data[0], patch);
    await fs.writeFile(page, JSON.stringify(meta));
    assert.equal((await diagnosed(dir))[0], 0);
  }
  await fs.unlink(page);
  assert.equal((await diagnosed(dir))[0], 0);
});

test("network publication records a receipt and rejects mismatched hashes, URLs, sizes and times", async t => {
  const dir = await temporary(t);
  const fetchImpl = async url => new URL(url).searchParams.get("SHOWTYPE") === "JSON"
    ? new Response(await fs.readFile(metadataFile))
    : new Response(await fs.readFile(file), { headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } });
  await publishSzse(DATE, { dir, fetchImpl });
  assert.deepEqual(await diagnosed(dir), [1]);
  const receiptFile = path.join(dir, "raw", DATE + ".receipt.json");
  const receipt = JSON.parse(await fs.readFile(receiptFile, "utf8"));
  for (const patch of [{ sha256: "a".repeat(64) }, { bytes: 1 }, { fetchedAt: "2099-01-01T00:00:00Z" }, { url: "https://example.org/" }]) {
    await fs.writeFile(receiptFile, JSON.stringify({ ...receipt, ...patch }));
    assert.deepEqual(await diagnosed(dir), [0, "RECEIPT_MISMATCH"]);
  }
  await publishSzse(DATE, { dir, file, metadataFile, fetchedAt });
  assert.deepEqual(await diagnosed(dir), [1]);
  await assert.rejects(fs.stat(receiptFile), { code: "ENOENT" });
});

test("failed replacement restores the previous metadata and original report", async t => {
  const dir = await temporary(t);
  await publishSzse(DATE, { dir, file, metadataFile, fetchedAt });
  const receipt = path.join(dir, "raw", DATE + ".receipt.json");
  await fs.mkdir(receipt); // fail after the raw file and metadata have been replaced
  await assert.rejects(publishSzse(DATE, { dir, file, expectedCount: 784, fetchedAt }));
  await fs.rmdir(receipt);
  assert.deepEqual(await diagnosed(dir), [1]);
});

test("collector uses confirmed dates, skips verified files, honors the morning boundary and stops on refusal", async () => {
  const { collectRecent, collectionDates } = await import("../scripts/collect-szse.mjs");
  const quality = { days: [{ date: "2026-12-15" }, { date: "2026-12-16" }] };
  const log = { probes: [{ sse: { "2026-12-17": 945, "2026-12-18": 944, "2026-12-13": 0, "2026-12-12": -1 } }] };
  const now = () => Date.parse("2026-12-18T01:00:00Z");
  assert.deepEqual(collectionDates(quality, log, now() - 1), ["2026-12-16", "2026-12-15"]);
  const calls = [];
  const result = await collectRecent({ quality, log, now,
    load: async () => new Map([[DATE, { fetchedAt: "2026-12-18T01:00:00Z", count: 784 }]]),
    publish: async d => { calls.push(d); throw Object.assign(new Error("limit"), { details: { status: 429 } }); },
  });
  assert.deepEqual(calls, ["2026-12-16"]);
  assert.equal(result.complete, false);
  assert.equal(result.attempts[0].status, "verified");
  assert.equal(result.attempts[1].error.status, 429);
});
