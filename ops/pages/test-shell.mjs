import {serveShell} from "./shell.mjs";
import {cpSync,mkdtempSync,rmSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync} from "node:child_process";
import assert from "node:assert/strict";
const src=process.argv[2]||"site";
const dir=mkdtempSync(join(tmpdir(),"shell-test-"));
const get=k=>readFileSync(join(dir,k)),set=(k,data)=>writeFileSync(join(dir,k),data);
const build=()=>execFileSync(process.execPath,[fileURLToPath(new URL("./build-shell.mjs",import.meta.url)),dir]);
let now=Date.now(),mode="ok",n=0;
Date.now=()=>now;
const map=new Map(),pending=[],errors=[];
globalThis.caches={default:{async put(key,r){map.set(key,r)},async match(key){return map.get(key)?.clone()}}};
globalThis.fetch=async (url,opt)=>{
  n++;
  const u=new URL(url);
  if(u.origin!=="https://li2396803.github.io"||!u.pathname.startsWith("/ebbflow/")||opt.redirect!=="manual"||opt.headers||url.includes("private"))errors.push(url);
  const key=u.pathname.slice("/ebbflow/".length);
  if(mode==="down")throw Error();
  if(mode==="redirect")return new Response("",{status:302,headers:{Location:"https://invalid.example/"}});
  if(mode==="bad"&&key.endsWith(".js")&&key.startsWith("assets/index-"))return new Response("bad");
  return new Response(get(key));
};
const run=(k,method="GET")=>serveShell(new Request("https://ebbflow.pages.dev/"+k,{method,headers:{Cookie:"private",Authorization:"private"}}),
  {ASSETS:{fetch:async()=>new Response("baseline")}}, {waitUntil(p){pending.push(p)}});
try{
  cpSync(src,dir,{recursive:true});
  build();
  const count=Object.keys(JSON.parse(get("shell-release.json")).files).length;
  assert.equal((await run("","POST")).status,405);
  assert.equal(await(await run("evil?private")).text(),"baseline"); assert.equal(n,0);
  mode="bad"; assert.equal(await(await run("")).text(),"baseline");
  const failedCount=n;assert.equal(await(await run("")).text(),"baseline");assert.equal(n,failedCount);
  mode="ok";map.clear();n=0;
  const r=await run("?private");
  assert.equal(await r.text(),get("index.html").toString());assert.equal(n,count+1);
  for(const k of Object.keys(JSON.parse(get("shell-release.json")).files)){
    assert.deepEqual(Buffer.from(await (await run(k)).arrayBuffer()),get(k));
  }
  assert.equal(await(await run("sw.js","HEAD")).text(),"");
  assert.equal(n,count+1);
  const old=get("index.html").toString();
  now+=240000;
  set("index.html",old+"<!-- next -->");build();
  mode="bad";
  await run("");await Promise.all(pending);
  assert.equal(await(await run("")).text(),old);await Promise.all(pending);
  mode="ok";now+=240000;map.delete("https://ebbflow.pages.dev/__ef-shell1/backoff");
  await run("");await Promise.all(pending);
  assert.equal(await(await run("")).text(),get("index.html").toString());
  mode="down";now+=240000;
  assert.equal(await(await run("")).text(),get("index.html").toString());await Promise.all(pending);
  map.clear();mode="redirect";assert.equal(await(await run("")).text(),"baseline");
  assert.deepEqual(errors,[]);
  console.log(`OK: ${count} files, ${count+1} upstream reads on a cold cache. Valid update, stale fallback, failed digest, GET/HEAD, fixed origin and no redirects verified.`);
}finally{rmSync(dir,{recursive:true,force:true})}
