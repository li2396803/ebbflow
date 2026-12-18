// The source is fixed to the public Pages release. No GitHub credentials or incoming requests.
const base = "https://li2396803.github.io/ebbflow/";
const maxZip = 4 * 1024 * 1024;
const ttl = 35 * 86400;
const iso = t => new Date(t).toISOString();
const validDay = d => typeof d === "string" && /^\d{4}-\d\d-\d\d$/.test(d) &&
  Number.isFinite(Date.parse(d)) && iso(d).slice(0, 10) === d;
const hex = a => Array.from(new Uint8Array(a), b => b.toString(16).padStart(2,"0")).join("");
const check = (condition, message) => { if (!condition) throw Error(message); };

async function get(path, request, size) {
  const res = await request(base + path, {redirect:"manual", signal:AbortSignal.timeout(15000)});
  const length = Number(res.headers.get("content-length"));
  if (res.status !== 200 || length > size || !res.body) {
    await res.body?.cancel();
    throw Error("archive-unavailable");
  }
  if (length === size && !res.headers.get("content-encoding")) {
    const bytes = await res.arrayBuffer();
    check(bytes.byteLength === size, "bad-size");
    return bytes;
  }
  const reader = res.body.getReader();
  const buf = new Uint8Array(size);
  let pos = 0;
  for (;;) {
    const {value,done} = await reader.read();
    if (done) break;
    if (pos + value.length > size) {
      await reader.cancel();
      throw Error("bad-size");
    }
    buf.set(value, pos);
    pos += value.length;
  }
  return buf.buffer.slice(0,pos);
}

export async function archive(store, now, request = fetch) {
  const local = iso(now + 8*3600000), today = local.slice(0,10);
  const stamp = Math.floor(now/600000);
  const read = async path => JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(
    await get(path + "?archive=" + stamp, request, 65536)));
  const manifest = await read("ebbflow-backup.json");
  const {project,format,day,updatedAt,sha256,bytes,files} = manifest;
  const time = Date.parse(updatedAt);
  check(project === "ebbflow" && format === 1 && validDay(day) && day <= today &&
    Number.isFinite(time) && iso(time) === updatedAt && time <= now+300000 &&
    typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256) &&
    Number.isSafeInteger(bytes) && bytes >= 22 && bytes <= maxZip &&
    Number.isSafeInteger(files) && files >= 10 && files <= 128, "bad-manifest");
  const head = await store.get("latest.json","json");
  if (head) {
    check(day >= head.day && time >= Date.parse(head.updatedAt), "archive-regression");
    if (head.sha256 === sha256 && head.savedOn === today) return "already-stored";
  }
  const metas = await Promise.all(["data/meta.json","data/legacy/meta.json"].map(read));
  for (const [i,m] of metas.entries()) {
    check(m.repo === "https://github.com/li2396803/ebbflow" && m.initialized === true &&
      m.taxonomy === ["v2","legacy"][i] && m.lastTradeDate === day && m.range?.to === day &&
      m.updatedAt === updatedAt && /^[0-9a-f]{64}$/.test(m.files?.["market.json"]) &&
      m.files["market.json"] === metas[0].files["market.json"], "mixed-release");
  }
  const data = await get("ebbflow-public.zip?v=" + sha256, request, bytes);
  check(data.byteLength === bytes && new DataView(data).getUint32(0) === 0x504b0304 &&
    hex(await crypto.subtle.digest("SHA-256",data)) === sha256, "bad-archive");
  const key = "release/" + today + (local.slice(11,13) < "12" ? "/am.zip" : "/pm.zip");
  const meta = {project,format,day,updatedAt,sha256,bytes,files};
  await store.put(key, data, {expirationTtl:ttl, metadata:meta});
  await store.put("latest.json", JSON.stringify({...meta,key,savedOn:today}), {expirationTtl:ttl-3600});
  return "stored " + key + " " + day + " " + sha256;
}

export default {
  async scheduled(controller, env) {
    controller.noRetry();
    console.log(await archive(env.ARCHIVE, Date.now()));
  }
};
