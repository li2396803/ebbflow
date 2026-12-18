// 用实时 Tushare 校验已验真的官方归档；只写独立报告，不改 production DB / quality.json。
import fs from "node:fs";
import path from "node:path";
import { shareOnDate, hasToken } from "../lib/tushare.mjs";
import { compareCodes } from "./reconcile.mjs";
import { loadVerifiedSzseFeeds } from "./szse-publish.mjs";
import { isMain, projectRoot } from "../lib/cli.mjs";

const ROOT = projectRoot(import.meta.url);

export async function verifySzseRecovery({
  dates, feeds = null, fetchShares = shareOnDate, tokenAvailable = hasToken,
} = {}) {
  const requested = dates || JSON.parse(fs.readFileSync(path.join(ROOT, "data", "quality.json"), "utf8")).days.map((d) => d.date);
  const diagnostics = [];
  const official = feeds || await loadVerifiedSzseFeeds(10, {
    from: requested[0], to: requested.at(-1), onDiagnostic: (entry) => diagnostics.push(entry),
  });
  const report = {
    generatedAt: new Date().toISOString(), status: "unavailable",
    scope: "现有行业分类内的深市 ETF，同日同代码份额（万份）",
    dates: requested, days: [], diagnostics,
    summary: { both: 0, identical: 0, le0_1: 0, le1: 0, gt1: 0, onlyExchange: 0, onlyTs: 0 },
  };
  if (!tokenAvailable()) {
    report.reason = "TUSHARE_UNAVAILABLE";
    return report;
  }
  for (const date of requested) {
    const feed = official.get(date);
    if (!feed) {
      report.days.push({ date, status: "unavailable", reason: "OFFICIAL_FEED_MISSING" });
      continue;
    }
    try {
      const tsAll = await fetchShares(date);
      const ts = new Map([...tsAll].filter(([code, value]) => /^1\d{5}$/.test(code) && Number.isFinite(value) && value > 0));
      const values = new Map(Object.entries(feed.shares));
      const src = new Map([...values.keys()].map((code) => [code, "szse"]));
      const compared = compareCodes(values, src, ts);
      const stats = compared.stats;
      const status = stats.both === 0 ? "unavailable" : stats.gt1 || stats.onlyTs ? "differences" :
        stats.onlyExchange ? "incomplete" : "ok";
      report.days.push({
        date, status, officialCount: feed.count, tushareCount: ts.size, rawSha256: feed.rawSha256,
        ...(status === "incomplete" ? { reason: "TUSHARE_COVERAGE_INCOMPLETE" } : {}),
        stats, differences: compared.detail.slice(0, 50),
        onlyOfficialCodes: compared.onlyExchangeCodes, onlyTushareCodes: compared.onlyTsCodes,
      });
      for (const key of Object.keys(report.summary)) report.summary[key] += stats[key];
    } catch {
      // 不输出请求配置或密钥；故障日不计作校验通过。
      report.days.push({ date, status: "unavailable", reason: "TUSHARE_FETCH_FAILED" });
    }
  }
  report.status = report.days.some((d) => d.status === "differences") ? "differences" :
    report.days.length === requested.length && requested.length > 0 && report.days.every((d) => d.status === "ok") ? "ok" : "unavailable";
  return report;
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--output");
  const file = i < 0 ? path.join(ROOT, ".run", "szse-recovery-verification.json") : args[i + 1];
  const report = await verifySzseRecovery();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ status: report.status, reason: report.reason, summary: report.summary, days: report.days.map((d) => ({ date: d.date, status: d.status, reason: d.reason, officialCount: d.officialCount, tushareCount: d.tushareCount, stats: d.stats, onlyOfficialCodes: d.onlyOfficialCodes, onlyTushareCodes: d.onlyTushareCodes })) }, null, 2));
  process.exitCode = report.status === "ok" ? 0 : report.status === "differences" ? 1 : 2;
}
