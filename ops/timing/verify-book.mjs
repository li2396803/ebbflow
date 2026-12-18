// 离线复核留存的深交所完整报表。时间使用原采样时刻，输出不含原始文件或基金明细。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isMain } from "../../lib/cli.mjs";
import { parseSzseReport, checkSzseMetadata } from "../../lib/szse-report.mjs";

export async function verifyBook(input) {
  const { target, at, age, count, pairs, base64 } = input ?? {};
  const start = input?.start || at;
  const result = fields => ({ target, at, book: { start, at, age, ...fields } });
  const error = code => result({ state: "error", code });
  if (![start, at].every(t => typeof t === "string" && Number.isFinite(Date.parse(t))) ||
      Date.parse(start) > Date.parse(at)) return error("INVALID_TIME");
  if (!Number.isSafeInteger(count) || count < 0 || !Array.isArray(pairs) ||
      pairs.length > count || (count > 0 && !pairs.length)) return error("INVALID_METADATA");
  const codes = new Set();
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" ||
        !/^1\d{5}$/.test(pair[0]) || codes.has(pair[0]) ||
        !Number.isFinite(pair[1]) || pair[1] < 0) return error("INVALID_METADATA");
    codes.add(pair[0]);
  }
  if (typeof base64 !== "string" || base64.length > 4 * Math.ceil(10 * 1024 * 1024 / 3)) {
    return error("INVALID_BASE64");
  }
  const bytes = Buffer.from(base64, "base64");
  if (bytes.toString("base64") !== base64) return error("INVALID_BASE64");
  try {
    const report = await parseSzseReport(bytes, { date: target, expectedCount: count || null });
    const rows = pairs.map(([fund_code, current_size]) => ({ fund_code, current_size, size_date: target }));
    checkSzseMetadata({ date: target, recordCount: count, unit: "wan_shares", rows }, report);
    const digest = createHash("sha256").update(JSON.stringify(Object.entries(report.shares).sort())).digest("hex");
    return result({ state: "seen", date: report.date, count: report.count, checked: report.count, digest });
  } catch (e) {
    // LOW_COVERAGE 的 count=0 只会在表头、单位已通过校验时出现。
    // 首页已见而附件为空是来源冲突，不可用作“尚未发布”的时间下界。
    if (e.code === "LOW_COVERAGE" && e.details?.count === 0) {
      if (count) return error("EMPTY_BOOK_WITH_METADATA");
      return result({ state: "absent", date: null, count: 0, checked: 0 });
    }
    return error(e.code || "INVALID_XLSX");
  }
}

export async function verifyBooks(input) {
  const results = [];
  for (const item of Array.isArray(input) ? input : [input]) results.push(await verifyBook(item));
  return results;
}

if (isMain(import.meta.url)) {
  const input = JSON.parse(readFileSync(0, "utf8"));
  console.log(JSON.stringify(await verifyBooks(input)));
}
