// 只读诊断官方 XLSX 出口可达性；不写生产数据库、不改变 quality.json。
import fs from "node:fs";
import path from "node:path";
import { fetchSzseReport } from "../lib/szse-report.mjs";
import { fetchVerifiedSzseReport } from "../lib/szse-recovery.mjs";
import { sourceDiagnostic } from "../lib/sources.mjs";
import { isMain, projectRoot } from "../lib/cli.mjs";

export async function probeSzseReport(date, {
  budgetMs = 15000, fetchReport = fetchSzseReport, outputDir = null,
} = {}) {
  const started = Date.now();
  let result;
  try {
    const report = await fetchReport(date, { budgetMs, rawDir: outputDir });
    result = {
      at: new Date().toISOString(), status: "ok", requestedDate: date, date: report.date,
      count: report.count, unit: report.unit, sourceUnit: report.sourceUnit,
      endpointUrl: report.endpointUrl, rawSha256: report.rawSha256,
      inputBytes: report.inputBytes, elapsedMs: Date.now() - started,
    };
  } catch (error) {
    result = {
      at: new Date().toISOString(), status: "error", requestedDate: date, date: null,
      count: 0, elapsedMs: Date.now() - started, error: sourceDiagnostic(error),
    };
  }
  if (outputDir) {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, "result.json"), JSON.stringify(result, null, 2) + "\n");
  }
  return result;
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = (option) => {
    const i = args.indexOf(option);
    return i < 0 ? null : args[i + 1];
  };
  const root = projectRoot(import.meta.url);
  const quality = JSON.parse(fs.readFileSync(path.join(root, "data", "quality.json"), "utf8"));
  const date = value("--date") || quality.days?.at(-1)?.date;
  // 与生产使用相同的官方日期、总数与首页检查，保留单文件诊断入口。
  const verified = (day, { budgetMs, rawDir }) => fetchVerifiedSzseReport(day, {
    budgetMs, relay: null, fetchReport: (d, options) => fetchSzseReport(d, { ...options, rawDir }),
  });
  const result = await probeSzseReport(date, {
    fetchReport: args.includes("--verified") ? verified : fetchSzseReport,
    budgetMs: Number(value("--budget-ms") || 15000), outputDir: value("--output"),
  });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status === "ok" ? 0 : 1;
}
