// 深市官方恢复独立于 Tushare 完整性；生产入库只接受有明确数据日的完整历史报表。
import { putShares, markDaySource, axisDiagnostics, daySources, metaSet, metaGet, fillFundNames } from "./db.mjs";
import { sourceDiagnostic, fetchSzseHistoryMetadata } from "./sources.mjs";
import { createSzseRelay } from "./szse-relay.mjs";
import { fetchSzseReport, checkSzseMetadata } from "./szse-report.mjs";
import { isSzseReitCode, knownSzseRows, lastDayCandidate, retainedSzseTs } from "./szse-coverage.mjs";

const isDate = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
const szseCode = (code) => /^1\d{5}$/.test(code);
const bjClock = () => new Date(Date.now() + 8 * 3600000);
const verifiedKey = (date) => `szse.verified:${date}`;
const publicationBoundary = (date, morningHour) => Date.parse(date + "T00:00:00Z") + 86400000 + (morningHour - 8) * 3600000;
const failure = (code, message, details = {}) => Object.assign(new Error(message), { code, details });

/** 官网只承诺 T+1 早间更新；9 点是本项目保守等待值，可配置，不是官方定时保证。 */
function publicationReady(date, todayDate, beforeMorning) {
  if (!isDate(todayDate) || date >= todayDate) return false;
  const yesterday = new Date(Date.parse(todayDate + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);
  return !(beforeMorning && date === yesterday);
}

/** 官方首页记录数与完整 XLSX 使用同一预算；缺少元数据时不把文件行数当作外部完整性证据。 */
export async function fetchVerifiedSzseReport(date, {
  budgetMs = 12000, minCount = 100, now = Date.now,
  relay = createSzseRelay(),
  fetchMetadata = relay?.fetchMetadata ?? fetchSzseHistoryMetadata,
  fetchReport = relay?.fetchReport ?? fetchSzseReport,
} = {}) {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw failure("INVALID_BUDGET", "官方报表预算无效");
  const deadline = now() + Math.min(12000, budgetMs);
  const metadata = await fetchMetadata(date, { budgetMs: Math.max(1, deadline - now()) });
  if (metadata?.date !== date || !Number.isInteger(metadata.recordCount) || metadata.recordCount < minCount) {
    throw failure("LOW_COVERAGE", "官方记录总数不足或日期不符", { date, recordCount: metadata?.recordCount ?? null, minCount });
  }
  const remaining = deadline - now();
  if (remaining <= 0) throw failure("BUDGET_EXCEEDED", "官方记录数查询已耗尽报表预算");
  const report = await fetchReport(date, { budgetMs: remaining, minCount, expectedCount: metadata.recordCount });
  if (report?.date !== date || report.count !== metadata.recordCount || report.recordCount !== metadata.recordCount) {
    throw failure("COUNT_MISMATCH", "完整报表与官方记录数不一致", { expectedCount: metadata.recordCount, count: report?.count ?? null });
  }
  checkSzseMetadata(metadata, report);
  return { ...report, expectedCount: metadata.recordCount, countEvidence: "official-json" };
}

/** 验证整个报表后再写；防止 100 行残缺官方记录令剩余 Tushare 行退出聚合。 */
export function validateSzseForDb(db, date, feed, { minCount = 100, morningHour = 9, wallNow = Date.now } = {}) {
  const reject = (code, details = {}) => ({ ok: false, code, ...details });
  if (!Number.isFinite(minCount) || minCount < 0) return reject("INVALID_MIN_COUNT");
  if (!isDate(date) || feed?.date !== date) return reject("DATE_MISMATCH");
  if (feed.schemaVersion !== 2 || feed.source !== "szse" || feed.endpoint !== "history-xlsx") {
    return reject("UNVERIFIED_SOURCE");
  }
  if (feed.unit !== "wan_shares") return reject("UNIT_MISMATCH");
  if (!Number.isInteger(morningHour) || morningHour < 0 || morningHour > 23) return reject("INVALID_PUBLICATION_GRACE");
  const fetchedAt = Date.parse(feed.fetchedAt ?? "");
  if (fetchedAt > wallNow() + 300000) return reject("FUTURE_TIMESTAMP");
  if (!Number.isFinite(fetchedAt) || fetchedAt < publicationBoundary(date, morningHour)) {
    return reject("PENDING_PUBLICATION", { fetchedAt: feed.fetchedAt ?? null });
  }
  if (!feed.shares || typeof feed.shares !== "object" || Array.isArray(feed.shares)) return reject("INVALID_SHARES");
  const entries = Object.entries(feed.shares);
  if (!Number.isInteger(feed.count) || feed.count !== entries.length || feed.recordCount !== feed.count) {
    return reject("COUNT_MISMATCH");
  }
  if (!entries.every(([code, value]) => szseCode(code) && !isSzseReitCode(code, date) && Number.isFinite(value) && value >= 0)) {
    return reject("INVALID_ROW");
  }
  // 只有官方首页总数与逐行解析的 XLSX 同时可信，才允许按 ETF 专用范围校验。
  const confirmed = feed.expectedCount === feed.count && feed.countEvidence === "official-json" &&
    feed.sourceUnit === "shares" && /^[a-f0-9]{64}$/.test(feed.rawSha256 ?? "");
  const known = knownSzseRows(db, date, { excludeConfirmedReits: confirmed });
  const missing = known.filter((row) => !Object.hasOwn(feed.shares, row.code));
  const retainedTs = confirmed && missing.length === 1 && feed.count === known.length - 1 &&
    missing[0].code === lastDayCandidate(db, date, known) ? missing[0].code : null;
  const required = Math.max(100, minCount, known.length - (retainedTs ? 1 : 0));
  if (feed.count < required || (missing.length && !retainedTs)) {
    return reject("LOW_COVERAGE", { count: feed.count, required, knownCount: known.length, missingCount: missing.length });
  }
  return { ok: true, date, count: feed.count, knownCount: known.length, ...(retainedTs ? { retainedTs } : {}) };
}

/** 不接受快照日期推算；验证失败完全不写 share/dayinfo，也不删除 Tushare。 */
export function writeVerifiedSzseFeed(db, date, feed, options) {
  const verdict = validateSzseForDb(db, date, feed, options);
  if (!verdict.ok) return verdict;
  const previous = metaGet(db, verifiedKey(date), null);
  const previousAt = Date.parse(previous?.fetchedAt);
  if (previousAt <= (options?.wallNow ?? Date.now)() + 300000 && previousAt > Date.parse(feed.fetchedAt)) {
    return { ...verdict, skipped: true, code: "OLDER_FEED", fetchedAt: previous.fetchedAt };
  }
  db.exec("SAVEPOINT szse_verified_day");
  try {
    const written = putShares(db, date, Object.fromEntries(Object.entries(feed.shares).map(([code, wan]) => [code, { wan, src: "szse" }])));
    if (written !== feed.count) throw failure("PARTIAL_WRITE", "官方份额未全部写入");
    markDaySource(db, date, "szse");
    metaSet(db, verifiedKey(date), { fetchedAt: feed.fetchedAt, rawSha256: feed.rawSha256 ?? null, count: feed.count,
      ...(verdict.retainedTs ? { retainedTs: verdict.retainedTs } : {}) });
    db.exec("RELEASE szse_verified_day");
    return { ...verdict, written };
  } catch (error) {
    db.exec("ROLLBACK TO szse_verified_day; RELEASE szse_verified_day");
    throw error;
  }
}

/**
 * feeds 来自 loadVerifiedSzseFeeds（已经校验原文件 SHA-256 并重解析）；
 * 在线仅调用受预算约束的完整历史 XLSX，每个已知交易日最多一次。
 */
export async function recoverSzseOfficial(db, {
  feeds = new Map(), from, to, enabled = process.env.SZSE !== "0",
  budgetMs = 24000, requestBudgetMs = 12000,
  fetchReport = fetchVerifiedSzseReport, now = Date.now, wallNow = Date.now,
  morningHour = 9, todayDate = bjClock().toISOString().slice(0, 10), beforeMorning = bjClock().getUTCHours() < morningHour,
  onWrite = () => {}, onDiagnostic = () => {},
} = {}) {
  const started = now();
  const attempts = [];
  const applied = [];
  let info = null;
  const record = (attempt) => { attempts.push(attempt); onDiagnostic(attempt); };
  const inWindow = (date) => isDate(date) && (!from || date >= from) && (!to || date <= to);
  const apply = (kind, date, feed, elapsedMs) => {
    const verdict = writeVerifiedSzseFeed(db, date, feed, { morningHour, wallNow });
    record({ kind, date, status: verdict.skipped ? "skipped" : verdict.ok ? "ok" : "rejected", elapsedMs,
      ...(feed?.transport ? { transport: feed.transport } : {}),
      rawSha256: feed?.rawSha256 ?? null, sourceUnit: feed?.sourceUnit ?? null, ...verdict });
    if (!verdict.ok || verdict.skipped) return;
    // 新上市 ETF 可能早于下一次名录刷新出现。名称只补空，不猜上市日。
    if (feed.names) {
      const names = Object.entries(feed.names).filter(([code]) => Object.hasOwn(feed.shares, code));
      try { fillFundNames(db, names, "szse"); }
      catch (error) { record({ kind: "names", date, status: "error", error: sourceDiagnostic(error) }); }
    }
    applied.push(date);
    if (!info || date >= info.date) info = { date, count: verdict.count };
    onWrite({ kind, date, count: verdict.count });
  };

  for (const [date, feed] of [...feeds].sort(([a], [b]) => a.localeCompare(b))) {
    if (!inWindow(date)) continue;
    if (!publicationReady(date, todayDate, beforeMorning)) {
      record({ kind: "local", date, status: "skipped", code: "PENDING_PUBLICATION" });
      continue;
    }
    const at = now();
    try { apply("local", date, feed, now() - at); }
    catch (error) { record({ kind: "local", date, status: "error", error: sourceDiagnostic(error) }); }
  }

  // 沪市已发布、因深市数据不足而被排除的日子最需要补抓。能补抓不代表能通过最终闸门。
  const { dates, excluded } = axisDiagnostics(db);
  const repairable = excluded.filter(({ date, reason }) =>
    inWindow(date) && (reason.split("+").includes("sz_low") || reason === "nav_thin") && daySources(db, date).sse
  ).map(({ date }) => date);
  const candidates = [...dates.filter(inWindow), ...repairable].sort().reverse();
  const targetDates = candidates.filter((date) => publicationReady(date, todayDate, beforeMorning)).slice(0, 5);
  const latestEligible = targetDates[0];
  if (!enabled) {
    record({ kind: "online", status: "skipped", code: "DISABLED" });
  } else if (!(Number.isFinite(budgetMs) && budgetMs > 0 && Number.isFinite(requestBudgetMs) && requestBudgetMs > 0)) {
    record({ kind: "online", status: "skipped", code: "INVALID_BUDGET" });
  } else {
    for (const date of candidates.slice(0, 5)) {
      if (!publicationReady(date, todayDate, beforeMorning)) {
        record({ kind: "xlsx", date, status: "skipped", code: "PENDING_PUBLICATION" });
      }
    }
    const deadline = now() + budgetMs;
    for (const date of targetDates) {
      const known = knownSzseRows(db, date);
      // 旧 src=szse 没有抓取时刻，不能证明已经过 T+1 等待期；首次恢复需补验。
      const verified = metaGet(db, verifiedKey(date), null);
      // 等待期只表示适合尝试；最新可用日每次仍复核，避免把暂定值永久冻结。
      if (date !== latestEligible && verified &&
          Date.parse(verified.fetchedAt) <= wallNow() + 300000 &&
          Date.parse(verified.fetchedAt) >= publicationBoundary(date, morningHour) &&
          ((verified.count === known.length && known.length >= 100 && known.every((row) => row.src === "szse")) ||
           retainedSzseTs(db, date))) {
        record({ kind: "xlsx", date, status: "skipped", code: "ALREADY_COVERED" });
        continue;
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        record({ kind: "online", status: "skipped", code: "BUDGET_EXCEEDED" });
        break;
      }
      const at = now();
      try {
        // 仅让已复核的候选名单进入下载，实际写入仍逐只比对并核验首页与整表。
        const minCount = Math.max(100, known.length - (lastDayCandidate(db, date, known) ? 1 : 0));
        const feed = await fetchReport(date, { budgetMs: Math.min(12000, requestBudgetMs, remaining), minCount });
        apply("xlsx", date, feed, now() - at);
      } catch (error) {
        const diagnostic = sourceDiagnostic(error);
        record({ kind: "xlsx", date, status: "error", elapsedMs: now() - at, error: diagnostic });
        // 明确拒绝或限流时停止本次在线访问，不换日期重复撞同一个服务。
        if ([401, 403, 429].includes(diagnostic.status) || diagnostic.transport === "cloudflare") break;
      }
    }
  }
  return { ms: now() - started, info, applied, attempts, targetDates };
}
