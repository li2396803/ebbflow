import test from "node:test";
import assert from "node:assert/strict";
import { fetchSzseSnapshot, fetchSzseHistory, sourceDiagnostic } from "../lib/sources.mjs";
const page = (rows, pagecount = 1) => new Response(JSON.stringify([{ metadata: { pagecount, subname: "2026-12-18" }, data: rows }]));
test("snapshot merges pages", async () => {
  const result = await fetchSzseSnapshot({ fetchImpl: async url => page([{ sys_key: url.endsWith("=1") ? "159915" : "159919", dqgm: "1,234" }], 2) });
  assert.deepEqual(result.shares, { "159915": 1234, "159919": 1234 });
});
test("history rejects missing later page", async () => {
  await assert.rejects(fetchSzseHistory("2026-12-17", { fetchImpl: async url => page(url.endsWith("=1") ? [{ fund_code: "159915", current_size: "100" }] : [], 2) }), e => e.code === "PARTIAL_RESPONSE" && e.details.page === 2);
});
test("HTTP rejection is classified", async () => {
  await assert.rejects(fetchSzseSnapshot({ fetchImpl: async () => new Response("Forbidden", { status: 403 }) }), e => sourceDiagnostic(e).status === 403);
});
test("HTML is not JSON", async () => {
  await assert.rejects(fetchSzseSnapshot({ fetchImpl: async () => new Response("<html>blocked</html>") }), { code: "INVALID_JSON" });
});
test("empty body is distinct", async () => {
  await assert.rejects(fetchSzseSnapshot({ fetchImpl: async () => new Response("") }), { code: "EMPTY_BODY" });
});
test("request is aborted within budget", async () => {
  let aborted = false;
  await assert.rejects(fetchSzseSnapshot({ budgetMs: 30, fetchImpl: async (_, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true })) }));
  assert.equal(aborted, true);
});
