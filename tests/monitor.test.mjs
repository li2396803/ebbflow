import test from "node:test";
import assert from "node:assert/strict";
import { monitor } from "../ops/watchdog/monitor.mjs";
const day='2026-12-17', now=Date.parse('2026-12-18T01:07:00Z');
function site(date,offline=false) {
 return Response.json({repo:'https://github.com/li2396803/ebbflow',initialized:true,taxonomy:'v2',lastTradeDate:date,updatedAt:'2026-12-17T04:00:00Z',range:{to:date},files:{'market.json':'a'.repeat(64)}},{headers:offline?{'X-Ebbflow-Cache':'offline'}:{}});
}
function env(seen,codes) {
 return {SLOTS:{idFromName:n=>n,get:()=>({fetch:async url=>{seen.push(url);return new Response(null,{status:codes.shift()})}})}};
}
test('independent probes keep SZSE when SSE times out',async()=>{
 const seen=[];
 const r=await monitor({target:day,am:true},env(seen,[502,200,200]),now,async()=>site('2026-12-16'));
 assert.deepEqual([r.site,r.sse,r.szse,r.xlsx,seen.length],['in-sync',502,200,200,3]);
});
test('no XLSX on denial, no duplicate downloads on current date or at night',async()=>{
 const seen=[];
 const r=await monitor({target:day,am:true},env(seen,[200,429]),now,async()=>site('2026-12-16'));
 assert.equal(r.szse,429);assert.equal(r.xlsx,undefined);
 assert.equal((await monitor({target:day,am:true},{},now,async()=>site(day))).site,'in-sync');
 assert.equal((await monitor({target:day,am:false},{},now,async url=>site(day,url.includes('pages.dev')))).site,'mirror-unreachable');
 assert.equal((await monitor({target:day,am:false},{},now,async url=>site(url.includes('pages.dev')?'2026-12-16':day))).site,'mirror-behind');
});

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Slots, tick, default as worker } from '../ops/watchdog/worker.mjs';

function publicSites({mutate, corrupt, wrongRange, offline, stale, oversize} = {}) {
  const dates = Array.from({length:1000}, (_,i) =>
    new Date(Date.parse(day) - (999-i)*86400000).toISOString().slice(0,10));
  const data = {asOf:day, dates, total:{scale:dates.map(() => 100)}};
  mutate?.(data);
  const text = JSON.stringify(data) + '\n';
  const digest = createHash('sha256').update(text).digest('hex');
  const seen = [];
  const request = async (url, opts) => {
    const u = new URL(url);
    seen.push(url);
    assert.ok(['li2396803.github.io', 'ebbflow.pages.dev'].includes(u.hostname));
    assert.equal(opts.redirect, 'manual');
    assert.equal(opts.method, 'GET');
    assert.deepEqual(opts.headers, {Accept:'application/json'});
    const legacy = u.pathname.includes('/legacy/');
    const last = legacy && u.hostname === 'ebbflow.pages.dev';
    if (u.pathname.endsWith('/meta.json')) {
      return Response.json({repo:'https://github.com/li2396803/ebbflow', initialized:true,
        taxonomy:legacy ? 'legacy' : 'v2', lastTradeDate:day,
        updatedAt:new Date(now - (last && stale ? 3600000 : 0)).toISOString(),
        range:{from:dates[0], to:day, days:wrongRange ? 1001 : 1000}, files:{'market.json':digest}});
    }
    assert.equal(u.searchParams.get('v'), digest);
    return new Response(last && oversize ? 'x'.repeat(524289) : last && corrupt ? text.trim() : text,
      {headers:{'content-type':'application/json', ...(last && offline ? {'X-Ebbflow-Cache':'offline'} : {})}});
  };
  return {request, seen, digest};
}

function recording(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const storage = {sql:{exec:(sql, ...args) => {
    const rows = db.prepare(sql).all(...args);
    return {toArray:()=>rows};
  }}, async sync() {}};
  const instance = new Slots({storage});
  const writes = [];
  const SLOTS = {idFromName: n=>n, get:()=>({fetch:async(url, init) => {
    writes.push(url);
    return instance.fetch(new Request(url, init));
  }})};
  return {db, writes, settings:{SLOTS, MONITOR_ENABLED:'true', EARLY_ENABLED:'true', DISPATCH_ENABLED:'false'}};
}
const regular = Date.parse('2026-12-18T02:47Z');

test('two origins and both taxonomies verified with one shared axis, no credentials or public history', async t => {
  const {db, writes, settings} = recording(t);
  const {request, seen, digest} = publicSites();
  const read = async () => JSON.parse(await tick(regular, settings, regular, request));
  const r = await read();
  assert.deepEqual([r.audit, r.days, r.gaps, r.digest, r.checks30d], ['verified',1000,0,digest,1]);
  assert.equal(new Set(seen).size, 8);
  assert.equal(r.problems30d, 0);
  assert.equal((await read()).checks30d, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM publication_checks').get().n, 1);
  assert.deepEqual(writes, Array(2).fill('https://slots.internal/check'));
  const early = publicSites();
  await tick(now, settings, now, early.request);
  assert.equal(early.seen.length, 2);
  const later = regular + 13 * 3600000;
  const bad = JSON.parse(await tick(later, settings, later, publicSites({corrupt:true}).request));
  assert.deepEqual([bad.problem, bad.checks30d, bad.problems30d], [true, 3, 1]);
  assert.equal((await worker.fetch(new Request('https://slots.internal/check', {method:'POST'}), settings)).status,404);
});

test('detect bad hash, offline fallback, oversize, differing releases, missing scale and invalid axis', async () => {
  const check = options => monitor({early:false,am:false,target:day}, {}, regular, publicSites(options).request);
  for (const options of [{corrupt:true}, {offline:true}, {oversize:true}]) {
    const r = await check(options);
    assert.deepEqual([r.audit,r.branch], ['unverified-market','cf-legacy']);
  }
  assert.equal((await check({stale:true})).site,'legacy-mismatch');
  assert.equal((await check({wrongRange:true})).audit,'invalid-axis');
  assert.equal((await check({mutate:m=>m.dates[18]=m.dates[17]})).audit,'invalid-axis');
  assert.equal((await check({mutate:m=>m.dates.pop()})).audit,'invalid-axis');
  const gaps = await check({mutate:m=>m.total.scale[13]=null});
  assert.deepEqual([gaps.audit,gaps.gaps],['scale-gaps',1]);
});

test('unknown calendar keeps read-only checks with no dispatch or exchange calls and preserves strict dispatch guard', async t => {
  const {settings, writes} = recording(t);
  const {request, seen} = publicSites();
  for (const [date,reason] of [['2028-01-05T02:47Z','calendar-unknown'], ['2026-10-01T15:47Z','outside-slot']]) {
    const at = Date.parse(date);
    const {request:fetchSite} = publicSites();
    // The holiday fixture predates this release. A future publication must be rejected.
    const result = JSON.parse(await tick(at, settings, at, date.startsWith('2028') ? request : fetchSite));
    assert.equal(result.calendar, reason);
    assert.equal(result.target, null);
    if (date.startsWith('2028')) assert.equal(result.audit,'verified');
    else assert.equal(result.site,'origin-unreachable');
    await assert.rejects(tick(at, {...settings, DISPATCH_ENABLED:'true'}, at, request), new RegExp(reason));
  }
  assert.deepEqual(writes, Array(2).fill('https://slots.internal/check'));
  assert.equal(seen.length,8);
});

test('SQLite history keeps 30 calendar days, duplicates and delayed old writes do not extend retention', async t => {
  const {db, settings} = recording(t);
  const store = settings.SLOTS.get('ebbflow');
  const write = i => store.fetch('https://slots.internal/check', {method:'POST',
    body:JSON.stringify({scheduledTime:regular + 86400000*i, health:{site:'in-sync'}})});
  for (let i = 0; i < 32; i++) await write(i);
  await write(0);
  assert.equal((await (await write(31)).json()).checks,30);
  assert.equal(db.prepare('SELECT MIN(minute) m FROM publication_checks').get().m,regular/60000 + 2*1440);
});
