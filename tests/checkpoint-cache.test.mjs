import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { checkpointCache } from "../scripts/checkpoint-cache.mjs";

const date = "2026-12-17";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ebbflow-test-"));
  const file = join(dir, "etf.db");
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, {recursive:true, force:true}); });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  for (const table of ["dayinfo", "fund", "share", "quote", "nav", "market", "series", "series_v2"]) {
    db.exec(`CREATE TABLE ${table} (date TEXT, scope TEXT);
             INSERT INTO ${table} VALUES ('${date}','ALL')`);
  }
  return {dir, file, db};
}

test("a standalone main file includes the last committed changes without its WAL", t => {
  const {file, db, dir} = fixture(t);
  db.exec("CREATE TABLE reconcile(n INTEGER); INSERT INTO reconcile VALUES (37)");
  assert.ok(statSync(file + "-wal").size > 0);
  checkpointCache(file, date);
  assert.equal(statSync(file + "-wal").size, 0);
  const copy = join(dir, "copy.db");
  copyFileSync(file, copy);
  const recovered = new DatabaseSync(copy, {readOnly:true});
  try { assert.equal(recovered.prepare("SELECT n FROM reconcile").get().n, 37); }
  finally { recovered.close(); }
});

test("an active writer must prevent checkpoint success", t => {
  const {file, db} = fixture(t);
  db.exec("BEGIN IMMEDIATE; DELETE FROM quote");
  try { assert.throws(() => checkpointCache(file, date), /WAL|locked/); }
  finally { db.exec("ROLLBACK"); }
});

test("mismatched market or taxonomy dates and empty inputs cannot replace a good cache", t => {
  const {file, db} = fixture(t);
  for (const table of ["market", "series", "series_v2"]) {
    db.exec(`UPDATE ${table} SET date='2026-12-16'`);
    assert.throws(() => checkpointCache(file, date), /交易日/);
    db.exec(`UPDATE ${table} SET date='${date}'`);
  }
  db.exec("DELETE FROM nav");
  assert.throws(() => checkpointCache(file, date), /缺少 nav/);
  assert.throws(() => checkpointCache(file, "2026-02-31"), /无效/);
});

test("refuse a missing or corrupt main file", t => {
  const {dir} = fixture(t);
  const missing = join(dir, "missing.db");
  assert.throws(() => checkpointCache(missing, date));
  assert.equal(existsSync(missing), false);
  writeFileSync(missing, "not a database");
  assert.throws(() => checkpointCache(missing, date));
});

const workflow = name => readFileSync(new URL("../.github/workflows/" + name + ".yml", import.meta.url), "utf8");
test("both jobs seal the final database before saving and avoid raw log artifacts", () => {
  for (const name of ["update","backfill"]) {
    const config = workflow(name);
    const check = config.indexOf("node scripts/checkpoint-cache.mjs");
    assert.ok(check > config.indexOf("node scripts/check-publication.mjs"));
    assert.ok(check < config.indexOf("actions/cache/save@"));
    assert.doesNotMatch(config, /update\.log|name: update-log/);
  }
});

test("manual days validation allows zero, rejects invalid input before backfill", {skip:process.platform === "win32"}, t => {
  const {dir} = fixture(t);
  const config = workflow("backfill");
  const script = config.slice(config.indexOf("          if [[ !"),config.indexOf("      - uses: actions/checkout"));
  assert.match(config, /--days "\$BACKFILL_DAYS"/);
  const output = join(dir, "env");
  for (const days of ["0","18","2.5","-1","x","2\n3",""]) {
    const run = spawnSync("bash", ["-c", script], {env:{...process.env, DAYS:days, GITHUB_ENV:output}});
    assert.equal(run.status, ["0","18"].includes(days) ? 0 : 1);
  }
  assert.equal(readFileSync(output, "utf8"), "BACKFILL_DAYS=0\nBACKFILL_DAYS=18\n");
});
