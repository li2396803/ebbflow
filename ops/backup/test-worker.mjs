import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker, { archive } from "./worker.mjs";

const now = Date.parse('2026-12-18T14:00:00Z');
const bytes = Buffer.alloc(64,1);
bytes.writeUInt32BE(0x504b0304);
const descriptor = {project:'ebbflow',format:1,day:'2026-12-17',updatedAt:'2026-12-18T08:00:00.000Z',
  files:65,bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")};
function fixture(opts={}) {
  const calls=[], writes=[], records=new Map();
  const kv={async get(k){return opts.head || JSON.parse(records.get(k)||'null')},
    async put(k,v,o){if(opts.fail)throw Error("storage-failure");records.set(k,v);writes.push([k,o]);}};
  const request=async(url,options)=>{
    const u=new URL(url);
    assert.equal(u.origin,"https://li2396803.github.io");
    assert.equal(options.redirect,"manual");
    assert.equal(options.headers,undefined);
    calls.push(u.pathname);
    const key=u.pathname.slice(9);
    if(key==='ebbflow-backup.json')return Response.json({...descriptor,...opts.manifest});
    if(key==='ebbflow-public.zip')return new Response(opts.zip||bytes);
    assert.ok(['data/meta.json','data/legacy/meta.json'].includes(key));
    return Response.json({repo:'https://github.com/li2396803/ebbflow',initialized:true,
      taxonomy:key.includes('legacy')?'legacy':'v2',lastTradeDate:descriptor.day,range:{to:descriptor.day},
      updatedAt:descriptor.updatedAt,files:{'market.json':opts.mixed && key.includes('legacy')?'b'.repeat(64):'a'.repeat(64)}});
  };
  return {writes,calls,records,run:(time=now)=>archive(kv,time,request)};
}
test('private scheduled archive is idempotent, bounded, and retains the prior day',async()=>{
  assert.equal(worker.fetch,undefined);
  const f=fixture();
  assert.match(await f.run(),/^stored release\/2026-12-18\/pm.zip/);
  assert.equal(f.calls.length,4);
  assert.equal(await f.run(),'already-stored');
  assert.equal(f.calls.length,5);
  assert.equal(f.writes.length,2);
  assert.deepEqual(f.writes[0][1],{expirationTtl:35*86400,metadata:descriptor});
  assert.match(await f.run(now+6*3600000),/^stored release\/2026-12-19\/am.zip/);
  assert.equal(f.records.size,3);
});
test('rollback, split releases, invalid dates and oversized or corrupt uploads cannot displace backups',async()=>{
  for(const opts of [{head:{day:'2026-12-18',updatedAt:descriptor.updatedAt}},{mixed:true},
    {manifest:{day:'2026-02-30'}},{manifest:{bytes:4194305}},{zip:Buffer.alloc(64)},{zip:Buffer.alloc(65)},
    {manifest:{sha256:"a".repeat(64)}},{fail:true}]){
    const f=fixture(opts);await assert.rejects(f.run());assert.equal(f.writes.length,0);
  }
});

test("a redirected archive stops before reading any other resource or changing KV", async () => {
  const urls=[];
  await assert.rejects(archive({}, now, async (url, init) => {
    urls.push(url);
    assert.equal(init.redirect, "manual");
    return new Response(null, {status:302, headers:{Location:'https://other.invalid/'}});
  }), /archive-unavailable/);
  assert.equal(urls.length, 1);
});
