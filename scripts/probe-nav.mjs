// 仅由生产回放工作流在临时数据库中运行，不保存缓存。无需任何上游凭据。
import { openDb } from "../lib/db.mjs";
import { recoverQdii } from "../lib/qdii-nav.mjs";
import { verifyClosure } from "./verify-closure.mjs";
const db = openDb();
try {
  // Temporary pre-merge comparison against the CI scratch copy, before any NAV recovery.
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    const { rebuild } = await import("../lib/pipeline.mjs");
    const { execFileSync } = await import("node:child_process");
    const { readFileSync } = await import("node:fs");
    const market = () => JSON.stringify(db.prepare(
      "SELECT * FROM market ORDER BY date,scope").all());
    const before = market();
    for (const t of ["series", "series_v2"]) {
      db.exec(`CREATE TEMP TABLE prev_${t} AS SELECT * FROM ${t}`);
    }
    const r = rebuild(db);
    if (!r.v2?.seriesRows || market() !== before) throw Error("market changed or incomplete");
    for (const t of ["series", "series_v2"]) {
      const result = db.prepare(`SELECT count(*) compared, sum(a.scale IS NOT b.scale) scale,
        sum(a.flow IS NOT b.flow) flow, sum(a.coverage IS NOT b.coverage) coverage,
        sum(a.scale IS NOT b.scale AND a.date >= '2026-11-01') recent,
        sum(a.scale IS NOT b.scale AND a.date >= '2026-11-01' AND a.date <> '2026-12-30') unexpectedRecent
        FROM prev_${t} a JOIN ${t} b ON a.date=b.date AND a.sub=b.sub`).get();
      console.log("LISTING DELTA",t,JSON.stringify(result));
    }
    const run = (args) => execFileSync(process.execPath, args,
      { env: {...process.env,SKIP_VITE:"1"}, encoding:"utf8", timeout:180000 });
    run(["scripts/build.mjs"]);
    console.log("OFFLINE AUDIT",run(["scripts/audit-data.mjs","--quiet"]).trim().split("\n").at(-1));
    for (const scope of ["","legacy/"]) {
      const read = k => JSON.parse(readFileSync("site/data/"+scope+k+".json","utf8"));
      const subs = read("subs"), m = read("market");
      const out = Object.entries(subs).flatMap(([n,item]) => (item.etfs||[])
        .filter(e=>["158092","158102"].includes(e.code)).map(e=>[n,e.code,e.listDate,e.scale,item.currentScale]));
      console.log("LISTING OUTPUT",JSON.stringify([scope,m.asOf,m.scaleAsOf,m.total.scale.at(-1),out]));
    }
  }
  await verifyClosure(db);
  const result = await recoverQdii(db, { includeBacklog: true });
  console.log("QDII REPLAY", JSON.stringify(result));
} finally { db.close(); }
