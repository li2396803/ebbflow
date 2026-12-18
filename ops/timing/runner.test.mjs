import { test } from "node:test";
import assert from "node:assert/strict";
import { observe } from "./runner.mjs";

test("production runner samples actual dates in a bounded pilot and stops after refusals", async () => {
  const state = {};
  let time = Date.parse("2026-12-20T17:00:00Z"), calls = 0;
  const sample = () => observe(state, () => time, (url, options) => {
    assert.equal(new URL(url).origin, "https://query.sse.com.cn");
    assert.equal(options.headers.Authorization, undefined);
    calls++;
    if (calls === 1) return Response.json({ result: [], pageHelp: { total: "0" } });
    return new Response(null, { status: 403 });
  });
  const fri = await sample();
  assert.equal(fri.target, "2026-12-18");
  assert.equal(fri.sse.state, "absent");
  time += 4 * 60000;
  assert.equal(await sample(), null);
  time = Date.parse("2026-12-21T14:02:00Z");
  const mon = await sample();
  assert.equal(mon.target, "2026-12-21");
  assert.equal(mon.sse.state, "error");
  time += 12 * 3600000;
  assert.equal(await sample(), null);
  time = Date.parse("2026-12-23T04:00:00Z");
  assert.equal(await sample(), null);
  time = Date.parse("2027-12-21T14:00:00Z");
  assert.equal(await sample(), null);
  assert.equal(calls, 2);
});

test("one pre-response reset can reconnect under the original deadline, no retries for HTTP or parsing", async () => {
  const clock = () => Date.parse("2026-12-21T14:02:00Z");
  const seen = [];
  const reset = Object.assign(new Error("reset"), { cause: { code: "ECONNRESET" } });
  const result = await observe({}, clock, (url, init) => {
    seen.push({ url, init });
    if (seen.length === 1) throw reset;
    return Response.json({ result: [], pageHelp: { total: 0 } });
  });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].url, seen[1].url);
  assert.equal(seen[0].init, seen[1].init);
  assert.equal(result.sse.retried, true);
  assert.equal(result.sse.state, "absent");
  for (const f of [
    () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 429 }),
    () => Response.json({}),
    () => { throw Object.assign(reset, { status: 403 }); },
  ]) {
    let calls = 0;
    const bad = await observe({}, clock, () => { calls++; return f(); });
    assert.equal(bad.sse.state, "error");
    assert.equal(calls, 1);
  }
});
