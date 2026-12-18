import test from "node:test";
import assert from "node:assert/strict";
import { fetchSzseSnapshot, fetchSzseHistory, fetchSzseHistoryMetadata, sourceDiagnostic } from "../lib/sources.mjs";
import { probeOnce } from "../scripts/probe-publish.mjs";

// Synthetic fixtures mirror the official column names, units and pagination metadata.
// Every request is injected: these tests never contact SZSE or Tushare.
const DATE = "2026-12-17";
const json = value => new Response(JSON.stringify(value));
const historyRow = (fund_code = "158000", current_size = "2,192.58", size_date = DATE) =>
  ({ size_date, fund_code, security_short_name: "测试ETF", current_size });
const snapshotRow = (sys_key = "159915") =>
  ({ sys_key, dqgm: "1,234", jjjcurl: "测试ETF", ssrq: "2021-01-04" });

function page(rows, overrides = {}, snapshot = false) {
  const metadata = {
    catalogid: snapshot ? "1105" : "scsj_fund_jjgm", tabkey: "tab1",
    subname: snapshot ? "2026-12-18" : "",
    pageno: 1, pagecount: rows.length ? 1 : 0, recordcount: rows.length, pagesize: 2,
    cols: snapshot ? { dqgm: "当前规模<br>(万份)" } : {
      size_date: "日期", fund_code: "基金代码", security_short_name: "基金简称", current_size: "基金规模<br>(万份)",
    },
    conditions: snapshot ? [] : [
      { name: "txtStart", defaultValue: DATE },
      { name: "txtEnd", defaultValue: DATE },
      { name: "jjlb", defaultValue: "ETF" },
    ],
    ...overrides,
  };
  return json([{ metadata, data: rows }]);
}

function paged(pages, snapshot = false) {
  const recordcount = pages.reduce((sum, rows) => sum + rows.length, 0);
  return async url => {
    const pageno = Number(new URL(url).searchParams.get("PAGENO"));
    return page(pages[pageno - 1], { pageno, pagecount: pages.length, recordcount }, snapshot);
  };
}

test("snapshot merges complete pages and exposes report date separately", async () => {
  const result = await fetchSzseSnapshot({ fetchImpl: paged([
    [snapshotRow("159915"), snapshotRow("159919")], [snapshotRow("158000")],
  ], true) });
  assert.deepEqual(result.shares, { "159915": 1234, "159919": 1234, "158000": 1234 });
  assert.equal(result.reportDate, "2026-12-18");
  assert.equal(result.recordCount, 3);
});

test("history uses official row dates and keeps its native wan precision", async () => {
  const result = await fetchSzseHistory(DATE, { fetchImpl: paged([
    [historyRow(), historyRow("158001", "10,239.26")], [historyRow("159915", "0")],
  ]) });
  assert.equal(result.date, DATE);
  assert.equal(result.unit, "wan_shares");
  assert.equal(result.recordCount, 3);
  assert.deepEqual(result.shares, { "158000": 2192.58, "158001": 10239.26, "159915": 0 });
});

test("history converts shares to wan only when the official header says shares", async () => {
  const result = await fetchSzseHistory(DATE, { fetchImpl: async () => page([historyRow("158000", "21,925,835.00")], {
    cols: { size_date: "日期", fund_code: "基金代码", security_short_name: "基金简称", current_size: "基金规模(份)" },
  }) });
  assert.equal(result.sourceUnit, "shares");
  assert.equal(result.unit, "wan_shares");
  assert.equal(result.shares["158000"], 2192.5835);
});

test("metadata fetch requests one page while returning the official full row count", async () => {
  let calls = 0;
  const result = await fetchSzseHistoryMetadata(DATE, { fetchImpl: async url => {
    calls++;
    assert.equal(new URL(url).searchParams.get("PAGENO"), "1");
    return page([historyRow(), historyRow("158001")], { pagecount: 40, recordcount: 79 });
  } });
  assert.equal(calls, 1);
  assert.equal(result.recordCount, 79);
  assert.equal(result.pageCount, 40);
  assert.equal(result.rows.length, 2);
  assert.equal(result.unit, "wan_shares");
  assert.equal(result.metadata.cols.current_size, "基金规模<br>(万份)");
});

test("a valid empty official report stays distinguishable from broken schema", async () => {
  const fetchImpl = async () => page([]);
  const result = await fetchSzseHistoryMetadata(DATE, { fetchImpl });
  assert.equal(result.recordCount, 0);
  assert.deepEqual(result.rows, []);
  assert.deepEqual((await fetchSzseHistory(DATE, { fetchImpl })).shares, {});
  await assert.rejects(fetchSzseHistoryMetadata(DATE, { fetchImpl: async () => json([]) }), { code: "SCHEMA_CHANGED" });
  await assert.rejects(fetchSzseHistoryMetadata(DATE, { fetchImpl: async () => page([], { cols: {} }) }), { code: "SCHEMA_CHANGED" });
});

test("invalid requested dates are rejected before any network access", async () => {
  let calls = 0;
  for (const date of ["", "2026-02-30", "2026-13-01", "2026-12-17&jjlb=LOF", "20261217", null, 20261217]) {
    for (const fn of [fetchSzseHistory, fetchSzseHistoryMetadata]) {
      await assert.rejects(fn(date, { fetchImpl: async () => { calls++; return page([]); } }), { code: "INVALID_DATE" });
    }
  }
  assert.equal(calls, 0);
});

test("wrong or missing size_date is rejected, including in metadata-only mode", async () => {
  for (const size_date of ["2026-12-16", "2026-12-17T00:00:00Z", "", null]) {
    const fetchImpl = async () => page([historyRow("158000", "100", size_date)]);
    await assert.rejects(fetchSzseHistory(DATE, { fetchImpl }), { code: "DATE_MISMATCH" });
    await assert.rejects(fetchSzseHistoryMetadata(DATE, { fetchImpl }), { code: "DATE_MISMATCH" });
  }
});

test("server ignoring the requested date filter is rejected", async () => {
  await assert.rejects(fetchSzseHistoryMetadata(DATE, { fetchImpl: async () => page([historyRow()], {
    conditions: [{ name: "txtStart", defaultValue: "2026-12-16" }],
  }) }), { code: "DATE_MISMATCH" });
});

test("an unrelated report is not accepted just because it has similarly named columns", async () => {
  await assert.rejects(fetchSzseHistoryMetadata(DATE, { fetchImpl: async () => page([historyRow()], {
    catalogid: "unrelated_report",
  }) }), { code: "SCHEMA_CHANGED" });
});

test("unsupported or absent unit cannot become a valid source", async () => {
  for (const current_size of ["基金规模(元)", "基金规模", undefined]) {
    await assert.rejects(fetchSzseHistory(DATE, { fetchImpl: async () => page([historyRow()], {
      cols: { size_date: "日期", fund_code: "基金代码", security_short_name: "基金简称", current_size },
    }) }), { code: "UNIT_MISMATCH" });
  }
});

test("garbled, empty, negative and non-finite values are not silently dropped", async () => {
  for (const value of ["123abc", "1,23", "", "  ", null, "Infinity", "-1", -1, true, "1e3"]) {
    await assert.rejects(fetchSzseHistory(DATE, { fetchImpl: async () => page([historyRow("158000", value)]) }), { code: "INVALID_ROW" });
  }
});

test("unexpected exchange codes cannot be imported as SZSE", async () => {
  for (const code of ["510050", "foo", "15991", "", "1234567"]) {
    await assert.rejects(fetchSzseHistory(DATE, { fetchImpl: async () => page([historyRow(code)]) }), { code: "INVALID_ROW" });
  }
});

test("duplicate codes across pages are refused instead of overwriting shares", async () => {
  const pages = [[historyRow(), historyRow("158001")], [historyRow()]];
  await assert.rejects(fetchSzseHistory(DATE, { fetchImpl: paged(pages) }), e =>
    e.code === "DUPLICATE_CODE" && e.details.page === 2);
  await assert.rejects(fetchSzseSnapshot({ fetchImpl: paged([
    [snapshotRow(), snapshotRow("158001")], [snapshotRow()],
  ], true) }), { code: "DUPLICATE_CODE" });
});

test("missing or short later page is refused even when HTTP succeeded", async () => {
  await assert.rejects(fetchSzseHistory(DATE, { fetchImpl: async url => {
    const pageno = Number(new URL(url).searchParams.get("PAGENO"));
    return page(pageno === 1 ? [historyRow(), historyRow("158001")] : [], { pageno, pagecount: 2, recordcount: 3 });
  } }), e => e.code === "PARTIAL_RESPONSE" && e.details.page === 2 && e.details.expectedRows === 1);
});

test("first page truncation cannot masquerade as a complete report", async () => {
  await assert.rejects(fetchSzseHistoryMetadata(DATE, { fetchImpl: async () =>
    page([historyRow()], { pagecount: 2, recordcount: 3 }) }), { code: "PARTIAL_RESPONSE" });
});

test("server returning page 1 again is detected even before duplicate checks", async () => {
  await assert.rejects(fetchSzseHistory(DATE, { fetchImpl: async () =>
    page([historyRow(), historyRow("158001")], { pageno: 1, pagecount: 2, recordcount: 3 }) }),
  e => e.code === "INVALID_PAGINATION" && e.details.page === 2);
});

test("changing record count across otherwise valid pages is refused", async () => {
  await assert.rejects(fetchSzseHistory(DATE, { fetchImpl: async url => {
    const pageno = Number(new URL(url).searchParams.get("PAGENO"));
    return page(pageno === 1 ? [historyRow(), historyRow("158001")] : [historyRow("158002")], {
      pageno, pagecount: 2, recordcount: pageno === 1 ? 4 : 3,
    });
  } }), { code: "PARTIAL_RESPONSE" });
});

test("metadata missing counts or declaring incompatible page count is refused", async () => {
  for (const fields of [{ recordcount: undefined }, { pageno: 0 }, { pagecount: 3000 }, { pagecount: 0 }, { pagesize: null }]) {
    await assert.rejects(fetchSzseHistoryMetadata(DATE, { fetchImpl: async () => page([historyRow()], fields) }), { code: "INVALID_PAGINATION" });
  }
});

test("a unit change mid-pagination cannot mix differently scaled values", async () => {
  await assert.rejects(fetchSzseHistory(DATE, { fetchImpl: async url => {
    const pageno = Number(new URL(url).searchParams.get("PAGENO"));
    return page(pageno === 1 ? [historyRow(), historyRow("158001")] : [historyRow("158002")], {
      pageno, pagecount: 2, recordcount: 3,
      cols: { size_date: "日期", fund_code: "基金代码", security_short_name: "基金简称",
        current_size: pageno === 1 ? "基金规模(万份)" : "基金规模(份)" },
    });
  } }), { code: "UNIT_MISMATCH" });
});

test("snapshot invalid values and absent report date are classified", async () => {
  await assert.rejects(fetchSzseSnapshot({ fetchImpl: async () => page([{ ...snapshotRow(), dqgm: "123abc" }], {}, true) }), { code: "INVALID_ROW" });
  await assert.rejects(fetchSzseSnapshot({ fetchImpl: async () => page([snapshotRow()], { subname: "" }, true) }), { code: "INVALID_DATE" });
});

test("HTTP rejection is classified with page and status and is not retried", async () => {
  let calls = 0;
  await assert.rejects(fetchSzseSnapshot({ fetchImpl: async () => { calls++; return new Response("Forbidden", { status: 403 }); } }), e => {
    const diag = sourceDiagnostic(e);
    return diag.code === "HTTP_ERROR" && diag.status === 403 && diag.page === 1;
  });
  assert.equal(calls, 1);
});

test("HTML and an empty body have distinct failure codes", async () => {
  await assert.rejects(fetchSzseSnapshot({ fetchImpl: async () => new Response("<html>blocked</html>") }), { code: "INVALID_JSON" });
  await assert.rejects(fetchSzseSnapshot({ fetchImpl: async () => new Response("") }), { code: "EMPTY_BODY" });
});

test("network failures retain their cause code", async () => {
  await assert.rejects(fetchSzseHistoryMetadata(DATE, { fetchImpl: async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
  } }), e => e.code === "NETWORK_ERROR" && sourceDiagnostic(e).causeCode === "ENOTFOUND");
});

test("overall budget aborts the underlying request without a retry after timeout", async () => {
  let aborted = false, calls = 0;
  const started = Date.now();
  await assert.rejects(fetchSzseSnapshot({ budgetMs: 30, fetchImpl: async (_, { signal }) => {
    calls++;
    return new Promise((_, reject) => signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true }));
  } }), { code: "BUDGET_EXCEEDED" });
  assert.equal(aborted, true);
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 1000);
});

test("the budget also cancels a stalled response body", async () => {
  let bodyAborted = false;
  await assert.rejects(fetchSzseHistoryMetadata(DATE, { budgetMs: 30, fetchImpl: async (_, { signal }) => ({
    ok: true,
    text: () => new Promise((_, reject) => signal.addEventListener("abort", () => {
      bodyAborted = true;
      reject(signal.reason);
    }, { once: true })),
  }) }), { code: "BUDGET_EXCEEDED" });
  assert.equal(bodyAborted, true);
});

test("official metadata rejects redirects without following or retrying", async () => {
  let calls = 0;
  await assert.rejects(fetchSzseHistoryMetadata(DATE, { fetchImpl: async (_, init) => {
    calls++;
    assert.equal(init.redirect, "manual");
    return new Response(null, { status: 302, headers: { location: "https://example.org/" } });
  } }), { code: "REDIRECT_REJECTED" });
  assert.equal(calls, 1);
});

test("publication probe observes the Beijing date and SZSE=0 without touching SZSE", async () => {
  let calls = 0;
  const result = await probeOnce(new Date("2026-12-17T19:35:00Z"), {
    enabled: false, fetchSse: async () => null, fetchSzse: async () => { calls++; },
  });
  assert.equal(calls, 0);
  assert.equal(result.szse.status, "skipped");
  assert.equal(result.szse.code, "DISABLED");
  assert.equal(Object.keys(result.sse).at(-1), "2026-12-18");
});

test("publication probe keeps the original timeout code instead of reporting an empty day", async () => {
  const result = await probeOnce(new Date("2026-12-18T02:30:00Z"), {
    enabled: true, fetchSse: async () => null,
    fetchSzse: async () => { throw Object.assign(new Error("timeout"), { code: "BUDGET_EXCEEDED" }); },
  });
  assert.equal(result.szse.status, "error");
  assert.equal(result.szse.error.code, "BUDGET_EXCEEDED");
});
