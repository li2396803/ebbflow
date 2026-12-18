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
