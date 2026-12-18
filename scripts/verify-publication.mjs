// 将部署前的关键文件摘要与 Pages 实际提供的字节比对，防止把旧缓存当作新发布。
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const files = ["index.html", "data/meta.json", "data/legacy/meta.json", "data/lastrun.json",
  "data/tables.json", "data/market.json", "data/quality.json"];
export function digest(parts) {
  const hash = createHash("sha256");
  for (const bytes of parts) hash.update(createHash("sha256").update(bytes).digest());
  return hash.digest("hex");
}
// 使用前端相同的 ?v= 摘要链接验收公开 CDN。核对每组图的完整交易日轴，不以 meta 末日代替。
export async function verifySlices(base, meta, request = fetch) {
  if (!meta.files) return; // 旧包保留原来的 7 项校验
  const keys = Object.keys(meta.files);
  const charts = keys.filter(k => k.startsWith("charts-"));
  if (!charts.length || charts.length !== meta.categories?.length ||
      !meta.categories.every(c => charts.includes("charts-" + c.key + ".json")) ||
      !["market.json", "subs.json", "index.json", "quality.json", "tables.json"].every(k => keys.includes(k))) {
    throw Error("发布清单缺失图表或必要数据");
  }
  const ordered = ["market.json", ...keys.filter(k => k !== "market.json")];
  let axis, valid = 0, total = 0;
  const check = async name => {
    const sha = meta.files[name];
    if (!/^[a-f0-9]{64}$/.test(sha) || !/^(?:etf-ranges\/)?[\p{L}\p{N}_-]+\.json$/u.test(name)) throw Error("非法清单项");
    const url = base + name.split("/").map(encodeURIComponent).join("/") + "?v=" + sha;
    const response = await request(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12000) });
    if (response.status !== 200) throw Error(name + " HTTP " + response.status);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== sha) throw Error(name + " 与清单不符");
    if (name !== "market.json" && name !== "subs.json" && !name.startsWith("charts-")) return;
    const obj = JSON.parse(bytes);
    const dates = name === "subs.json" ? obj.__dates : obj.dates;
    if (!Array.isArray(dates) || dates.at(-1) !== meta.lastTradeDate || dates.length !== meta.range?.days ||
        (axis && dates.some((d, i) => d !== axis[i]))) throw Error(name + " 交易日期不一致");
    if (name === "market.json") axis = dates;
    if (name.startsWith("charts-")) {
      for (const row of obj.series) {
        if (row.scale?.length !== dates.length) throw Error(name + " 规模长度错误");
        total++;
        if (Number.isFinite(row.scale.at(-1))) valid++;
      }
    }
  };
  await check(ordered.shift());
  for (let i = 0; i < ordered.length; i += 4) await Promise.all(ordered.slice(i, i + 4).map(check));
  const result = { scope: meta.taxonomy, files: keys.length, charts: charts.length, days: axis.length,
    last: axis.at(-1), valid, total };
  console.log("PAGES DATA", JSON.stringify(result));
  return result;
}

export async function verify(expected, request = fetch, nonce = Date.now()) {
  if (!/^[a-f0-9]{64}$/.test(expected)) throw Error("缺少部署前摘要");
  const base = "https://li2396803.github.io/ebbflow/";
  const parts = await Promise.all(files.map(async file => {
    const response = await request(base + file + "?published=" + nonce, {
      redirect: "error", signal: AbortSignal.timeout(10000), cache: "no-store",
    });
    if (response.status !== 200) throw Error(file + " HTTP " + response.status);
    return Buffer.from(await response.arrayBuffer());
  }));
  if (digest(parts) !== expected) throw Error("线上关键文件与发布包不一致");
  const m = JSON.parse(parts[1]);
  await verifySlices(base + "data/", m, request);
  await verifySlices(base + "data/legacy/", JSON.parse(parts[2]), request);
  console.log("公开站点校验通过", { files: files.length, date: m.lastTradeDate, sources: m.sources, pending: m.pendingNav });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "prepare") {
    const hash = digest(files.map(file => readFileSync("site/" + file)));
    appendFileSync(process.env.GITHUB_OUTPUT, "digest=" + hash + "\n");
  } else {
    for (const wait of [0, 8000, 16000, 30000, 45000]) {
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      try { await verify(process.env.PAGES_DIGEST); break; }
      catch (e) {
        if (wait === 45000) throw e;
        console.log("正在等待 Pages 完成同步", e.message);
      }
    }
  }
}
