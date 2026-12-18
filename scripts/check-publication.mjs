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

// 有明确要求的晚间补数必须在推送、缓存及上传站点之前通过两套口径的校验。
// 不把深市晚间参考表当成早间正式来源，份额来源仍由原管道标明。
export function checkEvening(meta, market, target) {
  const c = meta?.sourceCoverage;
  const last = market?.dates?.length - 1;
  const nav = market?.navCoverage;
  if (!dateOK(target) || meta?.lastTradeDate !== target || c?.date !== target ||
      !Number.isSafeInteger(c?.shares?.sse) || c.shares.sse < 100 ||
      market?.asOf !== target || market?.scaleAsOf !== target ||
      !(last >= 0) || market.dates[last] !== target || nav?.date !== target) {
    throw Error("晚间数据日、上交所官方份额或当日规模尚未齐备");
  }
  for (const k of ["sh", "sz", "total"]) {
    const part = market[k], coverage = nav[k];
    if (!Number.isSafeInteger(part?.etfs) || part.etfs < 100 ||
        ![part.shares, part.scale].every(a => Array.isArray(a) && a.length === last + 1 &&
          Number.isFinite(a[last]) && a[last] > 0) ||
        coverage?.total !== part.etfs || !Number.isSafeInteger(coverage.hit) ||
        coverage.hit > coverage.total || coverage.hit / coverage.total < 0.99 ||
        !Number.isFinite(coverage.weighted) || coverage.weighted < 0.99 || coverage.weighted > 1) {
      throw Error("晚间份额、规模或净值覆盖不足 " + k);
    }
  }
  if (market.sh.etfs + market.sz.etfs !== market.total.etfs) throw Error("晚间两市覆盖与总数不符");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = name => JSON.parse(fs.readFileSync(name, "utf8"));
  const sha = process.env.GITHUB_SHA || "HEAD";
  if (!/^(HEAD|[a-f0-9]{40})$/.test(sha)) throw Error("无效的构建提交");
  const baseline = JSON.parse(execFileSync("git", ["show", sha + ":data/series.json"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
  const request = process.argv.includes("--requested") ? read("ops/refresh-request.json") : undefined;
  const target = request ? request.through ?? null : undefined;
  if (request?.requireEveningCoverage === true) {
    for (const root of ["site/data/", "site/data/legacy/"]) {
      checkEvening(read(root + "meta.json"), read(root + "market.json"), target);
    }
  }
  console.log("发布校验", checkPublication({
    baseline, series: read("data/series.json"), meta: read("site/data/meta.json"),
    legacy: read("site/data/legacy/meta.json"), build: read("site/data/lastrun.json"), target,
  }));
}
