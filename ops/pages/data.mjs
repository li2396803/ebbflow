// Ebbflow Pages data mirror. Only published JSON ever comes from the fixed GitHub site.
// The application shell and the verified baseline stay on Cloudflare Pages.
const publisher = 'https://li2396803.github.io/ebbflow';
// The packager embeds only the static file hashes. Never pin the mutable manifest.
const bakedData = null;
const digestRE = /^[a-f0-9]{64}$/;
const dateRE = /^\d{4}-\d\d-\d\d$/;
const sha = async b => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),c=>c.toString(16).padStart(2,'0')).join('');
const fileRE = /^(?:meta|market|tables|index|quality|subs|(?:charts-|etf-ranges\/)[\p{L}\p{N}_-]{1,60})\.json$/u;
function valid(next,base) {
  return next && next.initialized===true && next.repo===base.repo && next.taxonomy===base.taxonomy &&
    dateRE.test(next.lastTradeDate) && next.lastTradeDate>=base.lastTradeDate &&
    next.range?.to===next.lastTradeDate && Date.parse(next.updatedAt)>=Date.parse(base.updatedAt) &&
    Date.parse(next.updatedAt)<Date.now()+300000 && next.files &&
    Object.keys(base.files).every(k=>digestRE.test(next.files[k])) &&
    Object.keys(next.files).length<=100 && Object.entries(next.files).every(([n,v])=>fileRE.test(n)&&digestRE.test(v));
}
function json(data,source,age=0) {
  return new Response(data,{headers:{'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':age?'public,max-age='+age:'no-store','X-Content-Type-Options':'nosniff',
    'X-Ebbflow-Source':source,...(source==='offline'?{'X-Ebbflow-Cache':'offline'}:{})}});
}
const raw = async (path,limit) => {
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),5000);
  try {
    const r=await fetch(publisher+path,{redirect:'manual',signal:controller.signal,headers:{Accept:'application/json'}});
    if(r.status!==200){await r.body?.cancel();throw Error('status-'+r.status)}
    if (!/^application\/json\b/i.test(r.headers.get('content-type')||'') ||
        Number(r.headers.get('content-length'))>limit){await r.body?.cancel();throw Error('unavailable')}
    const bytes=await r.arrayBuffer();
    if(!bytes.byteLength||bytes.byteLength>limit) throw Error('bad size');
    return bytes;
  } finally {clearTimeout(timer)}
};
// A separate, read-only feed. Only normalized exchange rows can leave this
// endpoint. No request parameters are used as keys or forwarded to an origin.
async function preview(req, env, ctx) {
  const key = new URL("/__ef-preview-v1", req.url).href;
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "public, max-age=45",
    "Access-Control-Allow-Origin": "https://li2396803.github.io",
    "X-Content-Type-Options": "nosniff",
  };
  try {
    const cached = await caches.default.match(key);
    if (cached) return req.method === "HEAD" ? new Response(null, {headers}) : cached;
    const reports = await Promise.all(["sse","szse"].map(async source => {
      const item = await env.PREVIEW.get("latest/" + source, {type:"json", cacheTtl:60});
      if (!item) return null;
      const {target, at, unit, count, rows} = item;
      const pattern = source === "sse" ? /^5\d{5}$/ : /^1\d{5}$/;
      if (item.source !== source || unit !== "万份" || !dateRE.test(target) ||
          !Number.isFinite(Date.parse(at)) || Date.parse(at) > Date.now() + 60000 ||
          !Array.isArray(rows) || count !== rows.length || count < 100 || count > 2000 ||
          !rows.every((pair,i) => Array.isArray(pair) && pair.length === 2 &&
            typeof pair[0] === "string" && pattern.test(pair[0]) &&
            (!i || pair[0] > rows[i-1][0]) && Number.isFinite(pair[1]) && pair[1] >= 0))
        return null;
      return {source, target, at, unit, count, rows};
    }));
    const response = Response.json({reports:reports.filter(Boolean)}, {headers});
    ctx.waitUntil(caches.default.put(key, response.clone()).catch(()=>{}));
    return req.method === "HEAD" ? new Response(null, {headers}) : response;
  } catch {
    return new Response(null, {status:503, headers:{"Cache-Control":"no-store"}});
  }
}
export default {
  async fetch(req,env,ctx) {
    const url=new URL(req.url);
    if (!['GET','HEAD'].includes(req.method) || !url.pathname.startsWith('/data/')) return env.ASSETS.fetch(req);
    if (url.pathname === "/data/preview.json" && !url.search) return preview(req, env, ctx);
    const root=url.pathname.startsWith('/data/legacy/')?'/data/legacy/':'/data/';
    let name;
    try{name=decodeURIComponent(url.pathname.slice(root.length))}catch{return new Response(null,{status:400})}
    const archive=/^archive\/\d{4}-\d\d-\d\d\.json$/.test(name);
    const special=archive||['lastrun.json','signature.json'].includes(name);
    const fail=status=>new Response(null,{status,headers:{'Cache-Control':'no-store'}});
    if(!special&&!fileRE.test(name))return fail(404);
    const versions=url.searchParams.getAll('v');
    if(versions.length && (versions.length!==1||!digestRE.test(versions[0])||special||name==='meta.json'))return fail(400);
    const version=versions[0];
    const path=root+name.split('/').map(encodeURIComponent).join('/');
    const local=p=>env.ASSETS.fetch(new Request(url.origin+p));
    const respond=(b,s)=>{
      const r=json(req.method==='HEAD'?null:b,s);
      if(version)r.headers.set('Cache-Control','public,max-age=259200,immutable');
      return r;
    };
    const cache=caches.default;
    const read=async key=>{try{return await cache.match(url.origin+key)}catch{return null}};
    const keep=(key,b,ttl)=>ctx.waitUntil(cache.put(url.origin+key,json(b,'verified',ttl)).catch(()=>{}));
    // Failure markers use only canonical published keys, never user-provided query values.
    const paused=async key=>!!await read(key+'/retry');
    const pause=key=>keep(key+'/retry','{}',15);
    const localJson=async()=>{
      const r=await local(path);
      return r.status===200 && /^application\/json\b/i.test(r.headers.get('Content-Type')||'')
        ?respond(r.body,'snapshot'):fail(404);
    };
    if(archive) {
      const day=name.slice(8,-5);
      const date=new Date(day+'T00:00Z');
      if(!Number.isFinite(+date)||date.toISOString().slice(0,10)!==day||
        [0,6].includes(date.getUTCDay())||day<'2021-11-22'||day>new Date().toISOString().slice(0,10))return fail(404);
      // The publisher retains 120 trading days. Still serve older packaged copies.
      if(Date.now()-date>366*86400000) return localJson();
    }
    if(special) {
      const key='/__ef3'+path;
      let hit=await read(key);
      if(hit)return respond(hit.body,'edge');
      if(await paused(key))return localJson();
      try{const bytes=await raw(path+'?mirror='+Math.floor(Date.now()/60000),4194304);
        JSON.parse(new TextDecoder().decode(bytes));keep(key,bytes,archive?86400:60);return respond(bytes,'github');
      }catch{
        pause(key);
        return localJson();
      }
    }
    const metaPath=root+'meta.json';
    const fileKey=d=>'/__ef3'+path+'?v='+d;
    if(version&&bakedData?.[root]?.[name]===version)return localJson();
    if(version){const c=await read(fileKey(version));if(c)return respond(c.body,'edge')}
    const baseline=await (await local(metaPath)).json();
    if(version && baseline.files[name]===version) return localJson();
    let meta,source;
    const key='/__ef3'+metaPath+'?floor='+encodeURIComponent(baseline.updatedAt);
    const parse=b=>JSON.parse(new TextDecoder().decode(b));
    // A new manifest is usable only if its matching dated axis is already available.
    const axisReady=async (v,download)=>{
      const id=v.files['market.json'];
      if(id===baseline.files['market.json'])return v.lastTradeDate===baseline.lastTradeDate;
      const marketPath=root+'market.json',slot='/__ef3'+marketPath+'?v='+id;
      if(await read(slot))return true;
      if(!download)return false;
      const bytes=await raw(marketPath+'?v='+id,2097152);
      if(await sha(bytes)!==id)return false;
      const dates=parse(bytes).dates;
      if(!Array.isArray(dates)||dates.length<3||dates.at(-1)!==v.lastTradeDate)return false;
      await cache.put(url.origin+slot,json(bytes,'verified',259200));
      return true;
    };
    const latest=await read(key);
    if(latest){meta=await latest.arrayBuffer();source='edge'}
    else {
      const prior=await read(key+'&saved=1');
      const saved=prior?await prior.arrayBuffer():null;
      if(name!=='meta.json'&&!baseline.files[name]&&!(saved&&parse(saved).files[name]))return fail(404);
      try{
        if(await paused(key))throw Error('backoff');
        const fresh=await raw(metaPath+'?mirror='+Math.floor(Date.now()/60000),65536);
        const candidate=parse(fresh);
        if(!valid(candidate,baseline)||(saved&&!valid(candidate,parse(saved)))) throw Error('invalid version');
        if(!await axisReady(candidate,true))throw Error('missing axis');
        meta=fresh;source='github';
        keep(key,meta,60);keep(key+'&saved=1',meta,259200);
      }catch(error){
        if(error.message!=='backoff')pause(key);
        if(saved){meta=saved;source='offline'}
        else if(name==='meta.json'){
          const fallback=respond((await local(metaPath)).body,'offline');
          const known=/^(status-[0-9]{3}|missing axis|unavailable|bad size|invalid version)$/.test(error.message);
          fallback.headers.set('X-Ebbflow-Fallback',known?error.message:'network');
          return fallback;
        }
      }
    }
    if(name==='meta.json'){
      if(source!=='github'&&!await axisReady(parse(meta),false))return respond((await local(metaPath)).body,'offline');
      return respond(meta,source);
    }
    const target=(meta?parse(meta):baseline).files[name];
    if(!target)return fail(404);
    if(version&&version!==target)return fail(409);
    if(baseline.files[name]===target)return localJson();
    const cached=await read(fileKey(target));
    if(cached)return respond(cached.body,'edge');
    if(await paused(fileKey(target)))return fail(503);
    try{
      const bytes=await raw(path+'?v='+target,4194304);
      if(await sha(bytes)!==target)throw Error('wrong version');
      keep(fileKey(target),bytes,259200);
      return respond(bytes,'github');
    }catch{pause(fileKey(target));return fail(503)}
  }
};
