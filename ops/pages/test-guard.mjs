import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {protectPages,securityHeaders} from './guard.mjs';

const dir = mkdtempSync(join(tmpdir(),'ebbflow-headers-'));
const read = path => readFileSync(join(dir,path));
const command = script => execFileSync(process.execPath,[fileURLToPath(new URL(script,import.meta.url)),dir]);
const hash = script => "'sha256-"+createHash('sha256').update(script).digest('base64')+"'";
const request = (path,method='GET')=>new Request('https://ebbflow.pages.dev/'+path,{method});
function inspect(response) {
  const headers = response.headers;
  assert.equal(headers.get('X-Frame-Options'),'DENY');
  assert.equal(headers.get('X-Content-Type-Options'),'nosniff');
  assert.equal(headers.get('Referrer-Policy'),'no-referrer');
  assert.match(headers.get('Permissions-Policy'),/camera=\(\)/);
  assert.match(headers.get('Strict-Transport-Security'),/^max-age=\d+/);
  const csp = headers.get('Content-Security-Policy');
  assert.match(csp,/frame-ancestors 'none'/);
  assert.match(csp,/script-src 'self'(?: 'sha256-[\w+/=]+')*;/);
  assert.match(csp,/worker-src 'self'/);
  assert.match(csp,/connect-src 'self'/);
  assert.match(csp,/manifest-src 'self'/);
  assert.match(csp,/img-src 'self' data: blob:/);
  return csp;
}

try {
  cpSync(process.argv[2] || 'site',dir,{recursive:true});
  command('./package-pages.mjs');
  const entry = read('index.html');
  const baseline = await securityHeaders(entry.toString());
  const staticFile = read('_headers').toString();
  assert(staticFile.startsWith('/*\n'));
  for (const [key,value] of Object.entries(baseline)) assert(staticFile.includes('  '+key+': '+value+'\n'));
  for (const line of staticFile.split('\n')) assert(line.length<2000);

  // Simulate a network outage, including the immutable Files fallback.
  globalThis.fetch = async ()=>{ throw Error('offline'); };
  const map = new Map(), pending = [];
  globalThis.caches = {default:{async match(key){return map.get(key)?.clone();},async put(key,r){map.set(key,r);}}};
  const workerPath = join(dir,'test-worker.mjs');
  writeFileSync(workerPath,read('_worker.js'));
  const worker = (await import(pathToFileURL(workerPath))).default;
  const env = {ASSETS:{async fetch(req){
    const key = decodeURIComponent(new URL(req.url).pathname.slice(1)) || 'index.html';
    const type = key.endsWith('.json') ? 'application/json' : key.endsWith('.js') ? 'text/javascript' : 'text/html';
    let body;
    try { body = read(key); } catch { return new Response(entry,{headers:{'content-type':'text/html'}}); }
    return new Response(req.method==='HEAD'?null:body,{headers:{'content-type':type}});
  }}};
  const get = async (path,method) => {
    const response = await worker.fetch(request(path,method),env,{waitUntil(p){pending.push(p);}});
    await Promise.all(pending.splice(0));
    inspect(response);
    return response;
  };
  const home = await get('');
  const csp = inspect(home);
  assert.equal(csp,baseline['Content-Security-Policy']);
  for (const match of entry.toString().matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) {
    if (match[1].trim()) assert(csp.includes(hash(match[1].replace(/\r\n?/g,'\n'))));
  }
  assert.deepEqual(Buffer.from(await home.arrayBuffer()),entry);
  assert.equal(await (await get('index.html','HEAD')).text(),'');
  assert.deepEqual(Buffer.from(await (await get('sw.js')).arrayBuffer()),read('sw.js'));
  for (const path of ['','sw.js','assets/unknown.js','data/meta.json','data/legacy/market.json']) {
    const r = await get(path,'POST');
    assert.equal(r.status,405);
    assert.equal(r.headers.get('Allow'),'GET, HEAD');
  }
  for (const path of ['data/market.json?v=','data/market.json?v=xx','data/market.json?v='+'0'.repeat(64)+'&v='+'1'.repeat(64),'data/legacy%2Fmeta.json']) {
    assert.equal((await get(path)).status,400);
  }
  assert.equal((await get('assets/missing.js')).status,404);
  for (const root of ['data/','data/legacy/']) {
    const file = JSON.parse(read(root+'meta.json')).files['market.json'] ? 'market.json' : 'subs.json';
    const digest = JSON.parse(read(root+'meta.json')).files[file];
    const ok = await get(root+file+'?v='+digest);
    assert.equal(ok.status,200);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()),read(root+file));
    assert.equal((await get(root+file+'?v='+'f'.repeat(64))).status,409);
  }

  // The policy follows verified HTML updates even when the static deployment is older.
  const script = "window.test = 123;\r\n";
  let html = '<script>'+script+'</script>', id = '001122334455';
  const app = protectPages({fetch:async()=>new Response(html,{headers:{
    'Content-Type':'text/html','X-Ebbflow-Shell':id
  }})},baseline,'original');
  const changed = await app.fetch(request('','HEAD'),env,{});
  assert.equal(await changed.text(),'');
  assert(inspect(changed).includes(hash(script.replace('\r\n','\n'))));
  const updated = await app.fetch(request(''),env,{});
  assert.equal(inspect(updated),inspect(changed));
  assert.equal(await updated.text(),html);
  html = 'x'.repeat(262145); id = '112233445566';
  const oversized = await app.fetch(request(''),env,{});
  assert.equal(inspect(oversized),csp);
  assert.deepEqual(Buffer.from(await oversized.arrayBuffer()),entry);
  console.log('OK: static and dynamic CSP, version changes, bounded HTML, read-only methods, JSON, fallback and HEAD');
} finally { rmSync(dir,{recursive:true,force:true}); }
