// Read only public releases. Do not forward visitor headers or credentials.
import { validDate } from './calendar.mjs';

const roots = ['https://li2396803.github.io/ebbflow/data/', 'https://ebbflow.pages.dev/data/'];
const branches = [...roots, ...roots.map(root => root + 'legacy/')];
const decoder = new TextDecoder('utf-8', {fatal: true});

async function read(url, request, limit) {
  const r = await request(url, {
    method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(8000), headers: {Accept: 'application/json'}
  });
  if (r.status !== 200 || r.headers.get('X-Ebbflow-Cache') === 'offline' ||
      !/^application\/json\b/i.test(r.headers.get('content-type') || '') ||
      Number(r.headers.get('content-length')) > limit) {
    await r.body?.cancel();
    throw Error('release-unavailable');
  }
  // Enforce the limit on decoded bytes too, including chunked responses.
  const reader = r.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    if ((n += value.length) > limit) {
      await reader.cancel();
      throw Error('oversize');
    }
    parts.push(value);
  }
  if (parts.length === 1) return parts[0];
  const bytes = new Uint8Array(n);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}

async function version(root, now, request) {
  try {
    const bytes = await read(root + 'meta.json?check=1&fresh=' + now, request, 65536);
    const m = JSON.parse(decoder.decode(bytes));
    if (m.initialized !== true || m.repo !== 'https://github.com/li2396803/ebbflow' ||
        m.taxonomy !== (root.endsWith('legacy/') ? 'legacy' : 'v2') ||
        !validDate(m.lastTradeDate) || m.range?.to !== m.lastTradeDate ||
        m.lastTradeDate > new Date(now + 28800000).toISOString().slice(0,10) ||
        !/^[a-f0-9]{64}$/.test(m.files?.['market.json']) ||
        !Number.isFinite(Date.parse(m.updatedAt)) || Date.parse(m.updatedAt) > now + 300000) return null;
    return {date:m.lastTradeDate, digest:m.files['market.json'], updated:m.updatedAt,
      from:m.range.from, days:m.range.days};
  } catch { return null; }
}

const same = (a, b) => b && a.date === b.date && a.digest === b.digest && a.updated === b.updated &&
  a.from === b.from && a.days === b.days;

// Both taxonomies share one market series. Check all four response bodies, parse it once.
async function audit(meta, request) {
  if (!validDate(meta.from) || !Number.isSafeInteger(meta.days) || meta.days < 1000) return {audit:'invalid-range'};
  const files = await Promise.all(branches.map(async root => {
    try {
      const bytes = await read(root + 'market.json?v=' + meta.digest, request, 524288);
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const digest = Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
      return digest === meta.digest ? bytes : null;
    } catch { return null; }
  }));
  const broken = files.findIndex(b => !b);
  if (broken >= 0) return {audit:'unverified-market', branch:['gh','cf','gh-legacy','cf-legacy'][broken]};
  try {
    const {dates, asOf, total} = JSON.parse(decoder.decode(files[0]));
    const scale = total?.scale;
    if (!Array.isArray(dates) || dates.length !== meta.days || dates[0] !== meta.from ||
        dates.at(-1) !== meta.date || asOf !== meta.date || !Array.isArray(scale) ||
        scale.length !== dates.length) return {audit:'invalid-axis'};
    let gaps = 0;
    for (let i = 0; i < dates.length; i++) {
      if (!validDate(dates[i]) || (i && dates[i] <= dates[i-1])) return {audit:'invalid-axis'};
      if (!Number.isFinite(scale[i]) || scale[i] <= 0) gaps++;
    }
    return {audit:gaps ? 'scale-gaps' : 'verified', days:dates.length, gaps, digest:meta.digest};
  } catch { return {audit:'invalid-market'}; }
}

export async function monitor(slot, env, now, request=fetch) {
  // Use all four manifests only for the two regular checks. Early runs stay lightweight.
  const full = slot.early === false;
  const [gh, cf, oldGh, oldCf] = await Promise.all((full ? branches : roots).map(root => version(root, now, request)));
  const site = !gh ? 'origin-unreachable' : !cf ? 'mirror-unreachable' :
    !same(gh, cf) ? 'mirror-behind' :
    full && (!same(gh, oldGh) || !same(gh, oldCf)) ? 'legacy-mismatch' : 'in-sync';
  const state = {site, origin:gh?.date || null, mirror:cf?.date || null, target:slot.target};
  if (full && site === 'in-sync') Object.assign(state, await audit(gh, request));
  if (!slot.am || !slot.target || (gh && gh.date >= slot.target)) return state;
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
