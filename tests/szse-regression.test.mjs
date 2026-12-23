import test from "node:test";
import assert from "node:assert/strict";
import { fetchSseDay, createSseBatch, fetchSzseSnapshot, fetchSzseSnapshotMetadata, fetchSzseHistory, fetchSzseHistoryMetadata, sourceDiagnostic } from "../lib/sources.mjs";
import { probeOnce } from "../scripts/probe-publish.mjs";

// Synthetic fixtures mirror the official column names, units and pagination metadata.
// Every request is injected: these tests never contact either exchange or Tushare.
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

const sseRow = { SEC_CODE: "510300", STAT_DATE: DATE, SEC_NAME: "沪市ETF", TOT_VOL: "1,234.5678" };
const ssePage = (result, total = result.length) => json({ result, pageHelp: { total } });

test("SSE uses HTTPS and the verified date and count, including a genuine empty day", async () => {
  const result = await fetchSseDay(DATE, { fetchImpl: async (url, options) => {
    const u = new URL(url);
    assert.equal(u.origin, "https://query.sse.com.cn");
    assert.equal(u.searchParams.get("STAT_DATE"), DATE);
    assert.equal(new URL(options.headers.Referer).origin, "https://www.sse.com.cn");
    assert.equal(options.redirect, "manual");
    return ssePage([sseRow, { ...sseRow, SEC_CODE: "510500", TOT_VOL: 0 }], "2");
  } });
  assert.deepEqual(result.shares, { "510300": 1234.5678, "510500": 0 });
  assert.equal(result.names["510300"], "沪市ETF");
  assert.equal(result.date, DATE);
  assert.equal(await fetchSseDay(DATE, { fetchImpl: async () => ssePage([]) }), null);
});

test("SSE rejects mixed dates, duplicate codes, malformed rows, partial totals and redirects", async () => {
  for (const [body, code] of [
    [ssePage([sseRow, { ...sseRow, STAT_DATE: "2026-12-16", SEC_CODE: "510500" }]), "DATE_MISMATCH"],
    [ssePage([sseRow, sseRow]), "DUPLICATE_CODE"],
    [ssePage([{ ...sseRow, SEC_CODE: "159915" }]), "INVALID_ROW"],
    [ssePage([{ ...sseRow, TOT_VOL: "12x" }]), "INVALID_ROW"],
    [ssePage([sseRow], 2), "PARTIAL_RESPONSE"],
    [ssePage([], 945), "PARTIAL_RESPONSE"],
    [json({}), "SCHEMA_CHANGED"],
    [new Response(null, { status: 302, headers: { location: "http://example.org" } }), "REDIRECT_REJECTED"],
  ]) {
    let calls = 0;
    await assert.rejects(fetchSseDay(DATE, { fetchImpl: async () => { calls++; return body; } }), { code });
    assert.equal(calls, 1);
  }
});

test("HTTP denials stop the SSE batch and the SZSE metadata retries", async () => {
  for (const status of [401, 403, 429]) {
    let count = 0;
    const denied = async () => { count++; return new Response(null, { status }); };
    const read = createSseBatch(denied);
    for (const date of [DATE, "2026-12-16"]) {
      await assert.rejects(read(date), error => error.details.status === status);
    }
    assert.equal(count, 1);
    await assert.rejects(fetchSzseHistoryMetadata(DATE, { fetchImpl: denied }), error => error.details.status === status);
    assert.equal(count, 2);
  }
});

test("one transient reset allows one metadata retry, repeated SSE errors stop after two attempts", async () => {
  const reset = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); };
  let count = 0;
  const result = await fetchSzseHistoryMetadata(DATE, { fetchImpl: async () => ++count === 1 ? reset() : page([historyRow()]) });
  assert.equal(result.recordCount, 1);
  assert.equal(count, 2);
  count = 0;
  await assert.rejects(fetchSseDay(DATE, { fetchImpl: async () => { count++; reset(); } }), { code: "NETWORK_ERROR" });
  assert.equal(count, 2);
});

test("SSE request budget aborts a stalled request without another attempt", async () => {
  let count = 0;
  await assert.rejects(fetchSseDay(DATE, { budgetMs: 30, fetchImpl: async (_, { signal }) => {
    count++;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } }), { code: "BUDGET_EXCEEDED" });
  assert.equal(count, 1);
});

const notice = "当前规模<br>（万份）该字段T日晚间更新的T日规模仅供参考，以T+1日早间更新的T日规模为准（2026-12-17）";
test("SZSE list probe reports the dated unit notice separately from the report date and reads one page", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return page([snapshotRow(), snapshotRow("158000")], {
      cols: { dqgm: notice }, pagecount: 2, recordcount: 3,
    }, true);
  };
  const { szse } = await probeOnce(new Date(), { enabled: true, fetchSse: async () => null,
    fetchSzse: () => fetchSzseSnapshotMetadata({ fetchImpl }) });
  assert.equal(calls, 1);
  assert.equal(szse.date, DATE);
  assert.equal(szse.reportDate, "2026-12-18");
  assert.equal(szse.status, "metadata");
  assert.equal(szse.count, 3);
  assert.equal(szse.checkedRows, 2);
  const plain = await fetchSzseSnapshotMetadata({ fetchImpl: async () => page([snapshotRow()], {}, true) });
  assert.equal(plain.sizeDate, null);
  assert.equal(plain.reportDate, "2026-12-18");
  assert.equal(plain.shares, undefined);
});
test("SZSE list accepts the exact short dated share heading as one-page metadata", async () => {
  let calls = 0;
  const short = "当前规模(万份)(2026-12-17)";
  const actual = await fetchSzseSnapshotMetadata({ fetchImpl: async () => {
    calls++;
    return page([snapshotRow(), snapshotRow("158000")], {
      cols: { dqgm: short }, pagecount: 2, recordcount: 3,
    }, true);
  } });
  assert.equal(calls, 1);
  assert.equal(actual.sizeDate, DATE);
  assert.equal(actual.reportDate, "2026-12-18");
  assert.equal(actual.recordCount, 3);
  assert.equal(actual.shares, undefined);
  for (const [dqgm, code] of [
    [short.replace("万份", "万元"), "UNIT_MISMATCH"],
    [short + "元", "UNIT_MISMATCH"],
    [short.replace("12-17", "02-29"), "INVALID_DATE"],
  ]) {
    await assert.rejects(fetchSzseSnapshotMetadata({ fetchImpl: async () =>
      page([snapshotRow()], { cols: { dqgm } }, true) }), { code });
  }
});
test("SZSE list rejects altered units, ambiguous notes, wrong dates and mid-download date changes", async () => {
  for (const dqgm of [notice.replace("万份", "万元"), notice + "元", notice.replace("12-17","02-29")]) {
    await assert.rejects(fetchSzseSnapshotMetadata({ fetchImpl: async () => page([snapshotRow()], { cols: { dqgm } }, true) }),
      { code: dqgm.includes("02-29") ? "INVALID_DATE" : "UNIT_MISMATCH" });
  }
  let i = 0;
  await assert.rejects(fetchSzseSnapshot({ fetchImpl: async () => page([snapshotRow(i ? "158001" : "158000")], {
    cols: { dqgm: i ? notice.replace("12-17","12-16") : notice },
    pagesize: 1, pageno: ++i, pagecount: 2, recordcount: 2,
  }, true) }), { code: "PARTIAL_RESPONSE" });
});
