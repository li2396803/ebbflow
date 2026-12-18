// No GitHub credential needed. This path only reads official reports and public releases.
import { validDate } from './calendar.mjs';

async function version(origin, now, request) {
  try {
    const r=await request(origin+'data/meta.json?check=1&fresh='+now,{
      method:'GET',redirect:'manual',signal:AbortSignal.timeout(8000),headers:{Accept:'application/json'}
    });
    if(r.status!==200 || r.headers.get('X-Ebbflow-Cache')==='offline') return null;
    const m=await r.json();
    if(!m.initialized || m.repo!=='https://github.com/li2396803/ebbflow' ||
       m.taxonomy!=='v2' || !validDate(m.lastTradeDate) || m.range?.to!==m.lastTradeDate ||
       !/^[a-f0-9]{64}$/.test(m.files?.['market.json']) || !Number.isFinite(Date.parse(m.updatedAt)))return null;
    return {date:m.lastTradeDate,digest:m.files['market.json'],updated:m.updatedAt};
  } catch {return null}
}
export async function monitor(slot,env,now,request=fetch) {
  const [gh,cf]=await Promise.all(['https://li2396803.github.io/ebbflow/','https://ebbflow.pages.dev/'].map(url=>version(url,now,request)));
  const site=!gh?'origin-unreachable':!cf?'mirror-unreachable':
    gh.date!==cf.date||gh.digest!==cf.digest||gh.updated!==cf.updated?'mirror-behind':'in-sync';
  const state={site,origin:gh?.date||null,mirror:cf?.date||null,target:slot.target};
  if(!slot.am || gh&&gh.date>=slot.target) return state;
  // Preserve independent results. Never use one exchange to bypass a refusal from the other.
  const probe=env.SLOTS.get(env.SLOTS.idFromName('ebbflow'));
  async function status(path){
    try{
      const reply=await probe.fetch('https://slots.internal'+path);
      await reply.body?.cancel();
      return reply.status;
    } catch {return 502}
  }
  state.sse=await status('/sse/'+slot.target);
  const base='/v1/szse/'+slot.target+'/';
  state.szse=await status(base+'metadata.json');
  if(state.szse===200)state.xlsx=await status(base+'report.xlsx');
  return state;
}
