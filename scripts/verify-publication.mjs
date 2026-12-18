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
