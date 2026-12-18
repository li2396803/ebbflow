import assert from 'node:assert/strict';
import {readFileSync as read,existsSync as exists} from 'node:fs';
import {createHash} from 'node:crypto';
import worker from './data.mjs';
// Cold CI builds have no SQLite timestamp. Supply a deterministic test timestamp in memory only.
const local=f=>{
 const body=read((process.argv[2]||'site')+f);
 if(!f.endsWith('/meta.json'))return body;
 const m=JSON.parse(body);
 if(m.updatedAt)return body;
 m.updatedAt=m.lastTradeDate+'T02:00:00Z';
 return Buffer.from(JSON.stringify(m));
};
const hash=b=>createHash('sha256').update(b).digest('hex');
const clock=Date.now;
let state='ok', requests=[], map=new Map(), wait=[], remote={};
globalThis.caches={default:{
 async match(key){return map.get(key)?.clone()},
 async put(key,r){map.set(key,r.clone())}
}};
let localReads=0;
const env={ASSETS:{fetch:async req=>{
 localReads++;
 const path=decodeURIComponent(new URL(req.url).pathname);
 if(!exists((process.argv[2]||'site')+path))return new Response('not found',{status:404});
 return new Response(local(path),{headers:{'content-type':'application/json'}});
}}};
const ctx={waitUntil(p){wait.push(p)}};
globalThis.fetch=async (x,opts)=>{
 const u=new URL(x);
 assert.equal(u.origin,'https://li2396803.github.io');
 assert.equal(opts.redirect,'manual');
 assert(!opts.headers.Cookie&&!opts.headers.Authorization);
 assert(!u.search.includes('secret'));
 requests.push(u.pathname);
 if(state==='offline')throw Error('network');
 const path=decodeURIComponent(u.pathname).slice('/ebbflow'.length);
 return new Response(remote[path]||local(path),{headers:{'content-type':'application/json'}});
};
async function get(p){const r=await worker.fetch(new Request('https://ebbflow.pages.dev'+p,{headers:{Cookie:'untrusted=secret',Authorization:'secret'}}),env,ctx);await Promise.all(wait);wait=[];return r}
function expirePause(){
 const keys=[...map.keys()].filter(k=>k.endsWith('/retry'));
 assert(keys.length);
 for(const k of keys){assert.equal(map.get(k).headers.get('cache-control'),'public,max-age=15');map.delete(k)}
}
for (const base of ['/data/','/data/legacy/']){
 map.clear();requests=[];state='ok';
 const m=JSON.parse(local(base+'meta.json'));
 Date.now=()=>Math.max(clock(),Date.parse(m.updatedAt)+1000);
 for(const [path,status] of [['market.json?v=',400],['market.json?v=oops',400],
   ['meta.json?v='+'a'.repeat(64),400],['tables.json?v='+m.files['tables.json']+'&v=bad',400],
   ['charts-unknown.json',404],['archive/2026-02-30.json',404],['archive/2026-12-12.json',404],
   ['archive/2021-11-22.json',404],['x/secret.json',404]]){
   assert.equal((await get(base+path)).status,status);
 }
 assert.equal(requests.length,0);
 const patched=read(new URL('data.mjs',import.meta.url),'utf8').replace('const bakedData = null;', 'const bakedData = '+JSON.stringify({[base]:m.files})+';');
 const pkg=(await import('data:text/javascript;base64,'+Buffer.from(patched).toString('base64'))).default;
 localReads=0;
 const direct=await pkg.fetch(new Request('https://ebbflow.pages.dev'+base+'tables.json?v='+m.files['tables.json']),env,ctx);
 assert.equal(hash(Buffer.from(await direct.arrayBuffer())),m.files['tables.json']);
 assert.match(direct.headers.get('cache-control'),/immutable/);
 assert.equal(localReads,1);
 assert.equal(requests.length,0);
 let first=await get(base+'meta.json?fresh=secret');
 assert.equal(first.headers.get('X-Ebbflow-Source'),'github');
 assert.equal(first.headers.get('cache-control'),'no-store');
 assert.deepEqual(await first.json(),m);
 assert.equal((await get(base+'meta.json')).headers.get('X-Ebbflow-Source'),'edge');
 assert.equal((await get(base+'charts-unknown.json')).status,404);
 for(const [f,d] of Object.entries(m.files)){
  const v=await get(base+encodeURI(f)+'?v='+d);
  assert.equal(hash(Buffer.from(await v.arrayBuffer())),d)
 }
 assert.equal(requests.length,1);
 console.log('verified',m.taxonomy,Object.keys(m.files).length,'files');
 map.clear();requests=[];state='offline';
 let r=await get(base+'meta.json');assert.equal(r.headers.get('X-Ebbflow-Cache'),'offline');assert.deepEqual(await r.json(),m);
 await get(base+'meta.json?fresh=secret');
 assert.equal(requests.length,1);
 expirePause();
 state='ok';
 const n=structuredClone(m);
 n.updatedAt=new Date(Date.parse(m.updatedAt)+1000).toISOString();
 const content=JSON.stringify({dates:['2020-01-01','2020-01-02',m.lastTradeDate],data:1});
 n.files['market.json']=hash(content);
 remote[base+'meta.json']=JSON.stringify(n);
 r=await get(base+'meta.json');assert.deepEqual(await r.json(),m);
 expirePause();
 remote[base+'market.json']=content;
 r=await get(base+'meta.json');assert.deepEqual(await r.json(),n);
 let path=base+'market.json?v='+hash(content);
 for(const k of map.keys())if(k.includes('market.json'))map.delete(k);
 assert.deepEqual(await(await get(base+'meta.json')).json(),m);
 delete remote[base+'market.json'];
 assert.equal((await get(path)).status,503);
 const before=requests.length;
 assert.equal((await get(path+'&fresh=secret')).status,503);
 assert.equal(requests.length,before);
 expirePause();
 remote[base+'market.json']=content;
 assert.equal(await(await get(path)).text(),content);
 state='offline';
 assert.equal((await get(path)).headers.get('X-Ebbflow-Source'),'edge');
 assert.equal((await get(base+'market.json?v='+'0'.repeat(64))).status,409);
 assert.equal((await get(base+'market.json?v=xyz')).status,400);
 for(const k of map.keys())if(k.includes('meta.json')&&!k.includes('saved=1'))map.delete(k);
 r=await get(base+'meta.json');assert.equal(r.headers.get('X-Ebbflow-Cache'),'offline');assert.deepEqual(await r.json(),n);
 expirePause();
 state='ok';remote[base+'meta.json']=JSON.stringify(m);
 assert.deepEqual(await(await get(base+'meta.json')).json(),n);
 delete remote[base+'meta.json'];delete remote[base+'market.json'];
}
console.log('verified baseline, update, hash mismatch refusal, cache, rollback prevention and offline copy')
