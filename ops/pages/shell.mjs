// Only publish a new entrypoint after the complete shell has passed SHA-256 checks.
// GitHub Pages is the trusted publisher. Digests detect incomplete deployments.
const shellOrigin = "https://li2396803.github.io/ebbflow/";
// Replaced only by the Pages packager. Local files are part of the same immutable deployment.
const bakedShell = null;
const shellTypes = {html:"text/html; charset=utf-8", js:"text/javascript; charset=utf-8",
  css:"text/css; charset=utf-8", webmanifest:"application/manifest+json", png:"image/png",
  jpg:"image/jpeg",jpeg:"image/jpeg",svg:"image/svg+xml",webp:"image/webp",woff:"font/woff",woff2:"font/woff2"};
const shellPath = /^(?:index\.html|sw\.js|manifest\.webmanifest|assets\/[A-Za-z0-9_-]{1,100}\.(?:js|css|png|svg|jpe?g|webp|woff2?))$/;
const hashedShellPath = /^assets\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8,}\.(?:css|js)$/;
const shellUpdates = new Map();
function checkShell(files) {
  const entries = Object.entries(files);
  if (entries.length>15 || !["index.html","sw.js","manifest.webmanifest"].every(k=>files[k]) ||
    !entries.some(([k])=>k.startsWith("assets/index-")&&k.endsWith(".js")) ||
    !entries.every(([k,d])=>shellPath.test(k)&&typeof d==="string"&&/^[0-9a-f]{64}$/.test(d)&&
      (!/^assets\/.*\.(js|css)$/.test(k)||hashedShellPath.test(k)))) throw Error("invalid-shell");
  return entries;
}
async function shellRead(path,version,limit,signal) {
  const r = await fetch(shellOrigin+path+"?shell="+version,{redirect:"manual",signal});
  if (r.status!==200 || Number(r.headers.get("content-length"))>limit) throw Error("shell-upstream");
  const bytes=await r.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength>limit) throw Error("shell-size");
  return bytes;
}
async function shellDigest(bytes) {
  const result=await crypto.subtle.digest("SHA-256",bytes);
  return Array.from(new Uint8Array(result),b=>b.toString(16).padStart(2,"0")).join("");
}
function shellKey(prefix,k,d) {
  return prefix+(hashedShellPath.test(k)?k:d+"/"+k);
}
async function stageShell(prefix,cache,old) {
  const c=new AbortController(),timer=setTimeout(()=>c.abort(),7000);
  try{
    const bytes=await shellRead("shell-release.json",Math.floor(Date.now()/180000),8192,c.signal);
    const release=JSON.parse(new TextDecoder().decode(bytes));
    const entries=checkShell(release.files);
    if (release.project!=="ebbflow"|| !Number.isSafeInteger(release.builtAt)||
        release.builtAt>Date.now()+300000 || release.builtAt<(old?.builtAt||0)) throw Error("shell-date");
    if (!old || entries.some(([k,d])=>old.files[k]!==d)) {
      // Same bytes as our own deployment never need an upstream transfer. A reused
      // cached file is valid only if the previous manifest pinned this exact digest.
      for(let i=0;i<entries.length;i+=5)await Promise.all(entries.slice(i,i+5).map(async ([k,d])=>{
        if (hashedShellPath.test(k)&&[bakedShell,old].some(v=>v?.files[k]&&v.files[k]!==d))throw Error("shell-name-reused");
        if (bakedShell?.files[k]===d) return;
        if (old?.files[k]===d && i<10) {
          // Limit extra cache reads to ten for the free subrequest budget.
          const hit=await cache.match(shellKey(prefix,k,d));
          if(hit){hit.body?.cancel().catch(()=>{});return}
        }
        const b=await shellRead(k,d,2097152,c.signal);
        if(await shellDigest(b)!==d)throw Error("shell-digest");
        await cache.put(shellKey(prefix,k,d),new Response(b,{headers:{
          "Content-Type":shellTypes[k.split(".").pop()],"Cache-Control":"public,max-age=604800"}}));
      }));
    }
    const record={...release,checked:Date.now()};
    await cache.put(prefix+"current",Response.json(record,{headers:{"Cache-Control":"public,max-age=86400"}}));
    return record;
  } finally {clearTimeout(timer)}
}
export async function serveShell(request,env,ctx) {
  const url=new URL(request.url),k=url.pathname==="/"?"index.html":url.pathname.slice(1);
  if (!["GET","HEAD"].includes(request.method))return new Response(null,{status:405,headers:{Allow:"GET, HEAD"}});
  if (!shellPath.test(k)) return env.ASSETS.fetch(request);
  const prefix=url.origin+"/__ef-shell1/",cache=caches.default;
  const entry=k==="index.html"||k==="sw.js"||k==="manifest.webmanifest";
  try{
    let current=await (await cache.match(prefix+"current"))?.json();
    // No arbitrary asset request may stage an entire release on a cold edge.
    if (entry && (!current || Date.now()-current.checked>=180000)){
      let update=shellUpdates.get(prefix);
      if(!update && !await cache.match(prefix+"backoff")){
        update=stageShell(prefix,cache,current).catch(async()=>{
          await cache.put(prefix+"backoff",new Response("retry",{headers:{"Cache-Control":"public,max-age=60"}})).catch(()=>{});
          return null;
        }).finally(()=>shellUpdates.delete(prefix));
        shellUpdates.set(prefix,update);
      }
      if(!current)current=await update;
      else if(update)ctx.waitUntil(update);
    }
    current ||= bakedShell;
    const d=current?.files[k];
    // An open tab may still need an older content-named chunk.
    if (d || hashedShellPath.test(k)) {
      const key=shellKey(prefix,k,d);
      const local=d && bakedShell?.files[k]===d;
      let res=local ? await env.ASSETS.fetch(new Request(url.origin+(k==="index.html"?"/":"/"+k))) : await cache.match(key);
      if(local && res.status!==200) return env.ASSETS.fetch(request);
      if(!res&&d){
        const b=await shellRead(k,d,2097152,AbortSignal.timeout(5000));
        if(await shellDigest(b)!==d)throw Error("shell-evicted");
        res=new Response(b,{headers:{"Content-Type":shellTypes[k.split(".").pop()],"Cache-Control":"public,max-age=604800"}});
        ctx.waitUntil(cache.put(key,res.clone()).catch(()=>{}));
      }
      if (res) return new Response(request.method==="HEAD"?null:res.body,{headers:{
        "Content-Type":res.headers.get("Content-Type"),"X-Content-Type-Options":"nosniff",
        "Cache-Control":hashedShellPath.test(k)?"public,max-age=604800,immutable":"no-cache",
        "X-Ebbflow-Shell":current?.files["index.html"]?.slice(0,12)||"prior"}});
    }
  }catch{}
  return env.ASSETS.fetch(request);
}
