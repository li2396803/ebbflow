import test from "node:test";
import assert from "node:assert/strict";
import { openDb, putShares, putNav } from "../lib/db.mjs";
import { verifyClosure } from "../scripts/verify-closure.mjs";
test("仅针对缺净值且未获得两端官方份额的已知休市日复查，不越过访问预算", async t => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const calls = [];
  const opts = { recover: async (conn, args) => {
    assert.equal(conn,db);
    calls.push(args);
    return { attempts: [] };
  }, log: () => {} };
  const from = "2026-11-25", to = "2026-11-26";
  const write = (date, src = "ts") => putShares(db, date, { "159822": { wan: 909, src } });
  write(to);
  await verifyClosure(db,opts);
  write(from);
  await verifyClosure(db,{...opts,budgetMs:0});
  assert.equal(calls.length,0);
  await verifyClosure(db,{...opts,budgetMs:5000});
  assert.deepEqual(calls,[{ from, to, budgetMs:5000 }]);
  putNav(db, [["159822",to,2]]);
  await verifyClosure(db,opts);
  db.exec("DELETE FROM nav");
  write(from,"szse"); write(to,"szse");
  await verifyClosure(db,opts);
  assert.equal(calls.length,1);
});
