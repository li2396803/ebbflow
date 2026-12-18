// 在能正常访问深交所的采集机上，按已有交易日证据补齐归档。只写 data/szse，不推送。
import fs from "node:fs";
import path from "node:path";
import { isMain, projectRoot } from "../lib/cli.mjs";
import { publishSzse, loadVerifiedSzseFeeds, validDate } from "./szse-publish.mjs";
import { sourceDiagnostic } from "../lib/sources.mjs";

const data = path.join(projectRoot(import.meta.url), "data");
const read = name => JSON.parse(fs.readFileSync(path.join(data, name + ".json"), "utf8"));
const readyAt = date => Date.parse(date + "T01:00:00Z") + 86400000; // T+1 北京 09:00
export function collectionDates(quality, log, now) {
  const dates = new Set(quality.days.map(day => day.date));
  for (const p of log.probes.slice(-20)) {
    for (const [date, count] of Object.entries(p.sse ?? {})) {
      if (Number.isSafeInteger(count) && count > 0) dates.add(date);
    }
  }
  return [...dates].filter(d => validDate(d) && now >= readyAt(d)).sort().reverse().slice(0, 6);
}

export async function collectRecent({
  quality = read("quality"), log = read("publish-log"), dir = path.join(data, "szse"),
  publish = publishSzse, load = loadVerifiedSzseFeeds, now = Date.now, budgetMs = 90000,
} = {}) {
  const start = now();
  const dates = collectionDates(quality, log, start);
  if (!dates.length) throw Error("没有可采集的交易日");
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw Error("采集预算无效");
  const feeds = await load(10, { dir, from: dates.at(-1), to: dates[0], requireOfficialMetadata: true });
  const attempts = [];
  for (const date of dates) {
    const feed = feeds.get(date);
    const captured = Date.parse(feed?.fetchedAt);
    if (captured >= readyAt(date) && captured <= start + 300000) {
      attempts.push({ date, status: "verified", count: feed.count });
      continue;
    }
    const remaining = start + budgetMs - now();
    if (remaining <= 0) {
      attempts.push({ date, status: "error", code: "BUDGET_EXCEEDED" });
      break;
    }
    try {
      const { count, rawSha256 } = await publish(date, { dir, budgetMs: Math.min(30000, remaining) });
      attempts.push({ date, status: "collected", count, rawSha256 });
    } catch (error) {
      const diagnostic = sourceDiagnostic(error);
      attempts.push({ date, status: "error", error: diagnostic });
      if ([401, 403, 429].includes(diagnostic.status) || diagnostic.code === "NETWORK_ERROR") break;
    }
  }
  return { dates, attempts, complete: attempts.length === dates.length && attempts.every(a => a.status !== "error") };
}

if (isMain(import.meta.url)) {
  const result = await collectRecent();
  console.log(JSON.stringify(result, null, 2));
  if (!result.complete) process.exitCode = 1;
}
