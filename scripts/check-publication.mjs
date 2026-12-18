// 发布判据使用提交中的快照作为底线。update 已经覆盖了工作区的 series.json。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const dateOK = s => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
export function checkPublication({ baseline, series, meta, legacy, build, target, now = Date.now() }) {
  const last = series?.dates?.at(-1);
  const before = baseline?.dates?.at(-1);
  if (!Array.isArray(baseline?.dates) || !Array.isArray(series?.dates) || !dateOK(last) || !dateOK(before) ||
      series.dates.some((date, i, a) => !dateOK(date) || (i > 0 && date <= a[i - 1]))) {
    throw Error("交易日期无效或未严格递增");
  }
  if (last < before || (target !== undefined && (!dateOK(target) || last < target)) ||
      last > new Date(now + 8 * 3600000).toISOString().slice(0, 10)) {
    throw Error("交易日回退、未达到本次目标或超前");
  }
  for (const [payload, taxonomy] of [[meta, "v2"], [legacy, "legacy"]]) {
    if (payload?.taxonomy !== taxonomy || payload.initialized !== true ||
        payload.lastTradeDate !== last || payload.range?.to !== last || payload.range.days < 1000 ||
        !Number.isSafeInteger(payload.range.days)) throw Error(taxonomy + " 发布日期或历史覆盖不符合要求");
  }
  if (build?.lastTradeDate !== last) throw Error("构建记录与数据日期不一致");
  return { before, last, target };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = name => JSON.parse(fs.readFileSync(name, "utf8"));
  const sha = process.env.GITHUB_SHA || "HEAD";
  if (!/^(HEAD|[a-f0-9]{40})$/.test(sha)) throw Error("无效的构建提交");
  const baseline = JSON.parse(execFileSync("git", ["show", sha + ":data/series.json"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
  const target = process.argv.includes("--requested") ? read("ops/refresh-request.json").through ?? null : undefined;
  console.log("发布校验", checkPublication({
    baseline, series: read("data/series.json"), meta: read("site/data/meta.json"),
    legacy: read("site/data/legacy/meta.json"), build: read("site/data/lastrun.json"), target,
  }));
}
