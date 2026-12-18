import test from "node:test";
import assert from "node:assert/strict";
import { openDb, putShares, putNav, metaGet } from "../lib/db.mjs";
import { verifyClosure } from "../scripts/verify-closure.mjs";
test("只保存两份核验报表的精确份数，任一报表异常则不写，不覆盖原始表", async t => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const calls = [];
  const from = "2026-11-25", to = "2026-11-26", key = "szse:holiday:159822:" + to;
  const opts = { fetchReport: async (date, args) => {
    calls.push(date);
    assert.ok(args.budgetMs > 0 && args.budgetMs <= 5000);
    return { date, source:"szse", endpoint:"history-xlsx", sourceUnit:"shares", unit:"wan_shares",
      count:780, expectedCount:780, shares:{"159822":29943.4315}, rawSha256:(date === from ? "a" : "b").repeat(64) };
  }, budgetMs:5000, log:()=>{} };
  const write = date => putShares(db, date, { "159822": { wan: 29943.43, src:"ts" } });
  write(to);
  await verifyClosure(db,opts);
  write(from);
  await verifyClosure(db,{...opts,budgetMs:0});
  assert.equal(calls.length,0);
  await verifyClosure(db,{ ...opts, fetchReport:async (d,o) => d===from ? opts.fetchReport(d,o) : {} });
  assert.equal(metaGet(db,key),null);
  let rejected=0;
  await verifyClosure(db,{...opts,fetchReport: async()=>{ rejected++; throw Error("off"); }});
  assert.equal(rejected,1);
  await verifyClosure(db,opts);
  assert.deepEqual(calls,[from,from,to]);
  assert.deepEqual(metaGet(db,key).map(r=>r.shares),[299434315,299434315]);
  assert.equal(db.prepare("SELECT count(*) n FROM share WHERE src='ts' AND wan=29943.43").get().n,2);
  putNav(db, [["159822",to,2]]);
  await verifyClosure(db,opts);
  assert.equal(calls.length,3);
});
