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
