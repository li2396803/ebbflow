import assert from "node:assert/strict";
import test from "node:test";
import { exchangeCsvFilename, exchangeReports } from "../web/js/exchange.js";
import { metaGet } from "../lib/db.mjs";
import { recomputeAll } from "../lib/pipeline.mjs";
import { mkUniverse, seedFunds, seedNavRows, seedShareRows, tmpDb } from "./helpers.mjs";

const asOf = "2026-12-23";
const at = "2026-12-24T23:30:00+08:00";
const target = "2026-12-24";
const now = Date.parse(at);
const rows = base => Array.from({length:100}, (_,i) => [String(base+i), i+1]);
const market = { asOf, official:{sse:rows(510000), szse:rows(159000)} };
const coverage = { date:asOf, shares:{sse:100, szse:100, ts:24}, szseVerifiedAt:at };
const sz = {source:"szse", unit:"万份", count:100, rows:rows(159100), at, target};

test("快报按市场独立更新，深市留标记，次日冲突时不将旧快报冒充晨间值", () => {
  const [sh, next] = exchangeReports(market,coverage,[sz],now+86400000);
  assert.equal(sh.target,asOf);
  assert.equal(next.target,target);
  assert.match(next.status,/参考/);
  const fresh = {...sz,at:"2026-12-25T09:01:00+08:00"};
  assert.match(exchangeReports(market,coverage,[fresh],now+86400000)[1].status,/参考 · 待正式入库/);
  assert.equal(exchangeReports({...market,asOf:target},{...coverage,date:target},[sz],now)[1].status,"正式份额");
  assert.equal(exchangeReports(market,{...coverage,szseVerifiedAt:null},[],now).length,1);
});

test("导出文件名区分跨日期和单市场份额", () => {
  const official = exchangeReports(market, coverage, [], now);
  const mixed = exchangeReports(market, coverage, [sz], now);
  assert.equal(exchangeCsvFilename(official), "沪深ETF份额-2026-12-23.csv");
  const expected = "沪深ETF份额-混合日期-2026-12-23至2026-12-24.csv";
  assert.equal(exchangeCsvFilename(mixed), expected);
  assert.equal(exchangeCsvFilename([...mixed].reverse()), expected);
  assert.equal(exchangeCsvFilename([mixed[0]]), "沪市ETF份额-2026-12-23.csv");
  assert.equal(exchangeCsvFilename([mixed[1]]), "深市ETF份额-2026-12-24.csv");
});

test("错日、重复代码、错市场、缺行或异常份额回退到正式记录", () => {
  for (const change of [{target:"2026-12-25"}, {count:101}, {rows:rows(510000)},
    {rows:sz.rows.map(()=>sz.rows[0])}, {rows:sz.rows.map(([code])=>[code,-1])}]) {
    assert.equal(exchangeReports(market,coverage,[{...sz,...change}],now)[1].target,asOf);
  }
});

test("QDII 迟报时其他组独立计价，不把部分净值当作完整规模", () => {
  const {db,cleanup} = tmpDb("pricing-groups");
  try {
    const dates = [asOf,target], codes = ["159001","159002","159003","159005"];
    const universe = mkUniverse({ 测试: {codes} });
    seedFunds(db,codes);
    db.prepare("UPDATE fund SET name='测试ETF(QDII)' WHERE code IN ('159001','159002')").run();
    db.prepare("UPDATE fund SET name='测试货币ETF' WHERE code='159005'").run();
    for (const date of dates) {
      seedShareRows(db,date,codes.map(c=>[c,10000,"szse"]));
      seedNavRows(db,date,[["159001",1],["159003",2]]);
    }
    recomputeAll(db,{dates,universe});
    const result = metaGet(db,"pricing:latest");
    assert.equal(result.date,target);
    assert.deepEqual(result.qdii,{total:2,hit:1,scale:null,missing:["159002"]});
    assert.deepEqual(result.money,{total:1,hit:0,scale:null,missing:["159005"]});
    assert.deepEqual(result.other,{total:1,hit:1,scale:2,missing:[]});
  } finally { cleanup(); }
});
