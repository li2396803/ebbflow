import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { parseSzseReport, fetchSzseReport } from "../lib/szse-report.mjs";
import { networkDiagnostic, fetchSzseHistoryMetadata } from "../lib/sources.mjs";

const DATE = "2026-12-17";
const MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const fixture = (name) => fs.readFile(new URL(`./fixtures/${name}.xlsx`, import.meta.url));
const synthetic = (name) => fixture(`szse-report-${name}`);
const reportResponse = (bytes, headers = {}) => new Response(bytes, { headers: { "content-type": MIME, ...headers } });

test("SZSE official XLSX: all 784 dated rows, share units and archive hash", async () => {
  const buffer = await fixture("szse-history-2026-12-17");
  const report = await parseSzseReport(buffer, { date: DATE, expectedCount: 784 });
  assert.equal(report.schemaVersion, 2);
  assert.equal(report.count, 784);
  assert.equal(report.recordCount, 784);
  assert.equal(report.expectedCount, 784);
  assert.equal(report.sourceUnit, "shares");
  assert.equal(report.unit, "wan_shares");
  assert.equal(report.date, DATE);
  assert.equal(report.shares["158000"], 2192.5835);
  assert.equal(report.shares["158001"], 10239.2624);
  assert.equal(report.rawSha256, createHash("sha256").update(buffer).digest("hex"));
});

test("XLSX units are selected from the header, never guessed from amounts", async () => {
  const shares = await parseSzseReport(await synthetic("shares"), { date: DATE, minCount: 1 });
  const wan = await parseSzseReport(await synthetic("wan"), { date: DATE, minCount: 1 });
  assert.deepEqual(shares.shares, wan.shares);
  assert.equal(shares.shares["158000"], 2192.5835);
  assert.equal(shares.shares["159915"], 1);
  assert.equal(wan.sourceUnit, "wan_shares");
  assert.equal(wan.expectedCount, null);
});

for (const [fixtureName, code] of [
  ["unknown-unit", "UNIT_MISMATCH"], ["duplicate", "DUPLICATE_CODE"],
  ["invalid-number", "INVALID_ROW"], ["negative", "INVALID_ROW"],
  ["wrong-date", "DATE_MISMATCH"], ["missing-date", "DATE_MISMATCH"], ["wrong-market", "INVALID_ROW"],
]) {
  test(`reject ${fixtureName} before any official data is accepted`, async () => {
    await assert.rejects(parseSzseReport(await synthetic(fixtureName), { date: DATE, minCount: 1 }), { code });
  });
}

test("reject low coverage and exact official count mismatch", async () => {
  const buffer = await synthetic("shares");
  await assert.rejects(parseSzseReport(buffer, { date: DATE }), { code: "LOW_COVERAGE" });
  await assert.rejects(parseSzseReport(buffer, { date: DATE, minCount: 1, expectedCount: 3 }), { code: "COUNT_MISMATCH" });
});

test("reject invalid calendar date before network or parsing", async () => {
  let called = false;
  await assert.rejects(fetchSzseReport("2026-02-30", { fetchImpl: async () => { called = true; } }), { code: "INVALID_DATE" });
  assert.equal(called, false);
  await assert.rejects(parseSzseReport(await synthetic("shares"), { date: "2026-02-30" }), { code: "INVALID_DATE" });
});

test("reject HTML even if labelled XLSX; reject truncated ZIP; distinguish empty body", async () => {
  await assert.rejects(parseSzseReport(Buffer.from("<html>blocked</html>"), { date: DATE }), { code: "INVALID_XLSX" });
  await assert.rejects(parseSzseReport(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01]), { date: DATE }), { code: "INVALID_XLSX" });
  await assert.rejects(parseSzseReport(Buffer.alloc(0), { date: DATE }), { code: "EMPTY_BODY" });
});

test("download uses one official request and preserves validated raw bytes atomically", async () => {
  const buffer = await synthetic("shares");
  const rawDir = await fs.mkdtemp(path.join(os.tmpdir(), "szse-report-"));
  let calls = 0;
  try {
    const result = await fetchSzseReport(DATE, {
      minCount: 1, expectedCount: 2, rawDir,
      fetchImpl: async (url, options) => {
        calls++;
        const parsed = new URL(url);
        assert.equal(parsed.origin, "https://www.szse.cn");
        assert.equal(parsed.pathname, "/api/report/ShowReport");
        assert.equal(parsed.searchParams.get("SHOWTYPE"), "xlsx");
        assert.equal(parsed.searchParams.get("txtStart"), DATE);
        assert.equal(parsed.searchParams.get("txtEnd"), DATE);
        assert.equal(options.redirect, "manual");
        return reportResponse(buffer, { "content-type": MIME + ";charset=GBK" });
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.endpoint, "history-xlsx");
    assert.equal(result.inputBytes, buffer.length);
    assert.deepEqual(await fs.readFile(result.rawFile), buffer);
    assert.deepEqual(await fs.readdir(rawDir), [DATE + ".xlsx"]);
  } finally { await fs.rm(rawDir, { recursive: true, force: true }); }
});

for (const status of [403, 429]) {
  test(`HTTP ${status} is diagnosed once without retry`, async () => {
    let calls = 0;
    await assert.rejects(fetchSzseReport(DATE, { fetchImpl: async () => { calls++; return new Response("blocked", { status }); } }),
      (error) => error.code === "HTTP_ERROR" && error.details.status === status);
    assert.equal(calls, 1);
  });
}

test("HTML response MIME and redirect are explicitly rejected", async () => {
  await assert.rejects(fetchSzseReport(DATE, { fetchImpl: async () => new Response("blocked", { headers: { "content-type": "text/html" } }) }), { code: "CONTENT_TYPE_MISMATCH" });
  await assert.rejects(fetchSzseReport(DATE, { fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://example.com/file.xlsx" } }) }), { code: "REDIRECT_REJECTED" });
});

test("network budget cancels a stalled request", async () => {
  let aborted = false;
  await assert.rejects(fetchSzseReport(DATE, {
    budgetMs: 20,
    fetchImpl: async (_, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
    }),
  }), { code: "BUDGET_EXCEEDED" });
  assert.equal(aborted, true);
});

test("network budget also cancels stalled response body reads", async () => {
  let aborted = false;
  await assert.rejects(fetchSzseReport(DATE, {
    budgetMs: 20,
    fetchImpl: async (_, { signal }) => reportResponse(new ReadableStream({
      start(stream) { signal.addEventListener("abort", () => { aborted = true; stream.error(signal.reason); }, { once: true }); },
    })),
  }), { code: "BUDGET_EXCEEDED" });
  assert.equal(aborted, true);
});

test("oversized declared or streamed bodies never reach the XLSX parser", async () => {
  await assert.rejects(fetchSzseReport(DATE, { fetchImpl: async () => reportResponse("x", { "content-length": "10485761" }) }), { code: "BODY_TOO_LARGE" });
  await assert.rejects(fetchSzseReport(DATE, { fetchImpl: async () => reportResponse(Buffer.alloc(10485761)) }), { code: "BODY_TOO_LARGE" });
});

function aggregateNetworkFailure(count = 2) {
  const errors = Array.from({ length: count }, (_, i) => Object.assign(new Error("secret-proxy-credential"), {
    code: i % 2 ? "ENETUNREACH" : "ETIMEDOUT", syscall: "connect",
    address: i % 2 ? "2001:db8::10" : "203.0.113.10", port: 443,
    url: "https://user:secret-proxy-credential@proxy.invalid/", headers: { authorization: "secret-proxy-credential" },
  }));
  const cause = Object.assign(new AggregateError(errors, "secret-proxy-credential"), { code: "ETIMEDOUT" });
  return new TypeError("secret-proxy-credential", { cause });
}

test("connection diagnostics retain only bounded allowed fields", () => {
  const result = networkDiagnostic(aggregateNetworkFailure(12), { redactAddresses: false });
  assert.equal(result.causeCode, "ETIMEDOUT");
  assert.equal(result.cause.name, "AggregateError");
  assert.equal(result.cause.errors.length, 8);
  assert.equal(result.cause.errorsTruncated, 4);
  assert.deepEqual(result.cause.errors[0], {
    name: "Error", code: "ETIMEDOUT", syscall: "connect", address: "203.0.113.10", port: 443,
  });
  assert.equal(JSON.stringify(result).includes("secret-proxy-credential"), false);
  assert.equal(JSON.stringify(result).includes("proxy.invalid"), false);
});

test("connection diagnostics redact addresses and terminate on cyclic causes", () => {
  const error = aggregateNetworkFailure();
  error.cause.errors[0].cause = error;
  const result = networkDiagnostic(error, { redactAddresses: true });
  assert.equal(result.cause.errors[0].address, "[redacted]");
  assert.equal(result.cause.errors[1].address, "[redacted]");
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("203.0.113.10"), false);
  assert.equal(serialized.includes("2001:db8::10"), false);
  assert.ok(serialized.length < 1500);
});

test("XLSX errors preserve connection causes without retry or sensitive messages", async () => {
  let calls = 0;
  await assert.rejects(fetchSzseReport(DATE, { fetchImpl: async () => {
    calls++;
    throw aggregateNetworkFailure();
  } }), error => {
    assert.equal(error.code, "NETWORK_ERROR");
    assert.equal(error.details.causeCode, "ETIMEDOUT");
    assert.equal(error.details.cause.errors[0].syscall, "connect");
    assert.equal(error.details.cause.errors[1].code, "ENETUNREACH");
    assert.equal(error.details.endpoint, "history-xlsx");
    assert.equal(JSON.stringify({ message: error.message, ...error.details }).includes("secret-proxy-credential"), false);
    return true;
  });
  assert.equal(calls, 1);
});

test("JSON errors keep the existing retry count while adding safe connection details", async () => {
  let calls = 0;
  await assert.rejects(fetchSzseHistoryMetadata(DATE, { fetchImpl: async () => {
    calls++;
    throw aggregateNetworkFailure();
  } }), error => {
    assert.equal(error.code, "NETWORK_ERROR");
    assert.equal(error.details.cause.errors[0].code, "ETIMEDOUT");
    assert.equal(error.details.page, 1);
    assert.equal(error.message.includes("secret-proxy-credential"), false);
    return true;
  });
  assert.equal(calls, 2);
});
