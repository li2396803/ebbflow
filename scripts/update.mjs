// 增量更新：沪深交易所 + Tushare 三源合并 → 重算序列 → 重建站点
//
// 口径：小类值 = 成分 ETF 份额之和 ÷1e4（亿份）；9_债券 ×100（债券 ETF 面值 100 元）。
// 优先级：经校验的交易所官方披露 > Tushare（历史回补 / 连续性兜底）。
import fs from "node:fs";
import path from "node:path";
import { openDb, putShares, recordRun, metaSet, metaGet, dbStats, tradingDates, axisDiagnostics, dayCoverage } from "../lib/db.mjs";
import { createSseBatch, candidateDates, mapLimit, sourceDiagnostic } from "../lib/sources.mjs";
import { shareOnDate, navOnDate, hasToken, bindBudget, callStats } from "../lib/tushare.mjs";
import { acquireLock, releaseLock, lockInfo } from "../lib/lock.mjs";
import { assessDay, BAND } from "../lib/invariants.mjs";
import { rebuild, refreshFunds, exportSeriesJson, ingestExchangeRange, ingestTushareRange, ingestTushareNav, ingestQuotes, detectShareEvents, etfCodes } from "../lib/pipeline.mjs";
import { putEvents, markDaySource, fillFundNames, shareSourceCounts } from "../lib/db.mjs";
import { putNav } from "../lib/db.mjs";
import { readMarketDays } from "../lib/market.mjs";
import { recoverQdii } from "../lib/qdii-nav.mjs";
import { verifyClosure } from "./verify-closure.mjs";
import { buildSite } from "../lib/build/site.mjs";
import { loadUniverse } from "../lib/universe.mjs";
import { isMain, projectRoot } from "../lib/cli.mjs";
import { loadVerifiedSzseFeeds } from "./szse-publish.mjs";
import { recoverSzseOfficial } from "../lib/szse-recovery.mjs";
import { trading } from "../ops/watchdog/calendar.mjs";

const UNIVERSE = loadUniverse();
const SUB = UNIVERSE.SUB;
const CATS = UNIVERSE.CATS;

const ROOT = projectRoot(import.meta.url);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// 冷启动（库里还没有历史）时，判断「当天出齐了吗」没有中位数可用，退化为绝对下限。
// 依据：2021 年沪深 ETF 合计约 1100 只，2026 年约 1750 只；500 是明显偏低但仍能排除
// 「1 / 32 / 99 行」这类残缺响应的安全下限（docs/AUDIT-PIPELINE.md P1-7）。
const COLD_START_MIN_CODES = 500;

// 复市早上可能还没有当天快照，春节前的最后一个交易日已在十个自然日之外。
// 只用已核实的休市日换取更早的候选，不增加原十天窗口的请求上限。
export function snapshotDates(end = new Date().toISOString().slice(0, 10)) {
  const since = back => new Date(Date.parse(end) - back * 86400000).toISOString().slice(0, 10);
  const recent = candidateDates(since(9), end).reverse();
  const extended = candidateDates(since(14), end).reverse();
  try {
    return extended.filter(d => trading(d)).slice(0, recent.length);
  } catch {
    return recent; // 日历未覆盖时保留原先的工作日探测，不阻断正常更新。
  }
}

/** 近 20 个交易日的覆盖中位数（沪深合计只数）；库里没有历史时返回 null */
function recentCoverageMedian(db) {
  try {
    const axis = tradingDates(db).slice(-20);
    if (!axis.length) return null;
    const cov = dayCoverage(db);
    const totals = axis
      .map((d) => {
        const c = cov.get(d);
        return c ? c.sh + c.sz : 0;
      })
      .filter((n) => n > 0)
      .sort((a, b) => a - b);
    if (!totals.length) return null;
    return totals[Math.floor((totals.length - 1) / 2)];
  } catch {
    return null;
  }
}

/**
 * 抢更新锁（实现在 lib/lock.mjs，可单测）：
 *   · 持有进程已死 / 旧格式残留 / 超过 15 分钟 → 清理后继续
 *   · 持有进程还活着 → 拒绝，并说明 pid 与已持有时长（而不是静默跳过）
 */
function acquire() {
  const r = acquireLock(ROOT);
  if (r.ok) {
    if (r.cleaned) log(`清理残留锁（${r.cleaned}）后继续`);
    return { ok: true };
  }
  const info = lockInfo(ROOT);
  return { ok: false, reason: r.reason, holder: r.holder ?? info.pid ?? null };
}
const release = () => releaseLock(ROOT, (msg) => console.warn(msg));

/** 历史是否完整：交易日数、标的数（沪深全覆盖）、净值行数三个维度都要够 */
function historyComplete(db) {
  if (metaGet(db, "historyComplete", null)) return true;
  const dates = tradingDates(db).length;
  const codes = db.prepare("SELECT COUNT(DISTINCT code) n FROM share").get()?.n ?? 0;
  const navRows = db.prepare("SELECT COUNT(*) n FROM nav").get()?.n ?? 0;
  const ok = dates >= 200 && codes >= 1500 && navRows >= 500000;
  if (ok) metaSet(db, "historyComplete", new Date().toISOString());
  return ok;
}

/** 历史不完整（新库/CI 首次运行/深市缺失）时自动做一次全量回补 */
async function ensureHistory(db, warn, quiet, fetchSseDay) {
  if (historyComplete(db)) return null;
  const have = tradingDates(db).length;
  const codesHave = db.prepare("SELECT COUNT(DISTINCT code) n FROM share").get()?.n ?? 0;
  const navRows = db.prepare("SELECT COUNT(*) n FROM nav").get()?.n ?? 0;
  if (!quiet) log(`历史不完整（交易日 ${have} / 标的 ${codesHave} / 净值行 ${navRows}），执行全量回补…`);
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 5 * 365 * 86400000).toISOString().slice(0, 10);

  const sse = await ingestExchangeRange(db, { from, to, fetchSseDay, onProgress: (n) => { if (!quiet && n % 30000 < 1000) process.stdout.write("."); } });
  if (!quiet) log(`\n上交所回补：${sse.ok} 个交易日 / 写入 ${sse.written} 行`);
  if (hasToken()) {
    // 名录为空时先拉名录，否则 etfCodes() 是空数组，回补会「0 只」
    const fundCount = db.prepare("SELECT COUNT(*) n FROM fund").get()?.n ?? 0;
    if (fundCount < 100) {
      try {
        await refreshFunds(db);
        metaSet(db, "fundsAt", new Date().toISOString());
        if (!quiet) log(`名录已刷新：${db.prepare("SELECT COUNT(*) n FROM fund").get()?.n ?? 0} 只`);
      } catch (e) {
        warn.push("名录刷新失败，回补可能不完整");
      }
    }
    const codes = etfCodes(db);
    const ts = await ingestTushareRange(db, { from, to, codes, resume: true });
    if (!quiet) log(`Tushare 份额回补：${ts.codes} 只 / 写入 ${ts.written} 行`);
    const nv = await ingestTushareNav(db, { from, to, codes, resume: true });
    if (!quiet) log(`Tushare 净值回补：${nv.codes} 只 / 写入 ${nv.rows} 行`);
  }
  return { sse, have };
}

// 净值表既缺少「零行」日，也可能包含周末披露。候选日和历史基线都从有份额的交易日选。
export async function healRecentNav(db, { days, maxDays = 12, fetchNav = navOnDate, now = Date.now(), fetchedDate = null }) {
  const result = { written: [], failed: [] };
  if (!Number.isSafeInteger(maxDays) || maxDays <= 0) return result;
  const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  const cutoff = new Date(now - 400 * 86400000).toISOString().slice(0, 10);
  // 先读取上一轮实际被屏蔽的日期。不能用全体基金返回行数代替 ETF 覆盖率，
  // 也不能拿今天的市场大小要求几年前规模较小的市场。
  const market = readMarketDays(db);
  const gaps = [...market].filter(([date, m]) => date <= today && m.ALL?.nav_etfs != null &&
    m.ALL.scale == null).map(([date]) => date);
  const from = [...days, ...gaps].reduce((a, b) => a < b ? a : b, cutoff);
  // 与交易轴的来源判定一致。没有上交所快照时，须有全市场份额及同日行情。
  const published = db.prepare(`
    SELECT d.date, COUNT(*) n FROM dayinfo d JOIN share s ON s.date = d.date
    WHERE d.date BETWEEN ? AND ? AND strftime('%w', d.date) BETWEEN '1' AND '5'
      AND (d.has_sse = 1 OR d.has_ts = 1)
      AND (d.date >= ? OR d.date IN (SELECT value FROM json_each(?)))
    GROUP BY d.date
    HAVING d.has_sse = 1 OR (d.has_ts = 1 AND COUNT(*) >= 800 AND d.date IN (SELECT date FROM quote))
  `).all(from, today, cutoff, JSON.stringify([...days, ...gaps]));
  const shares = new Map(published.map(({ date, n }) => [date, n]));
  const recent = [...new Set(days)].filter(d => shares.has(d)).sort().reverse();
  const rows = db.prepare("SELECT date, COUNT(*) n FROM nav WHERE date BETWEEN ? AND ? AND nav > 0 GROUP BY date ORDER BY date")
    .all(days.reduce((a, b) => a < b ? a : b, cutoff), today).filter(({ date }) => shares.has(date));
  const byDate = new Map(rows.map(({ date, n }) => [date, n]));
  const history = rows.filter(({ date }) => date >= cutoff);
  const counts = history.map(({ n }) => n).sort((a, b) => a - b);
  const floor = counts.length > 10 ? counts[Math.floor(counts.length / 2)] * 0.9 : 0;
  // 跨境 ETF 的净值会晚于份额。即使当天总行数已达标，也对最近三个交易日按代码查漏。
  const missing = db.prepare(`
    SELECT 1 FROM share s WHERE s.date = ? AND s.wan > 0 AND NOT EXISTS (
      SELECT 1 FROM nav n WHERE n.code = s.code AND n.date = s.date AND n.nav > 0
    ) LIMIT 1
  `);
  const priority = recent.filter((date, i) =>
    (byDate.get(date) ?? 0) < shares.get(date) / 2 || (i < 3 && missing.get(date)) ||
      Object.keys(metaGet(db, "nav:qdii:" + date, {})).length > 0
  );
  // 只有旧库和首次入库日缺少真实计价统计时，才使用行数作保守补救。
  const old = history.filter(({ date, n }) =>
    market.get(date)?.ALL?.nav_etfs == null && n < floor && missing.get(date)
  ).map(({ date }) => date);
  const historyKey = "nav:repair-attempts";
  const previous = metaGet(db, historyKey, {});
  const attempts = {};
  // 少量跨境成分迟报时两市仍能过 99% 的全市场线，小类却不完整。按代码检查并独立复核。
  const crossBorderFrom = new Date(now - 45 * 86400000).toISOString().slice(0,10);
  const crossBorder = db.prepare(`
    SELECT DISTINCT s.date FROM share s JOIN fund f ON f.code=s.code
    JOIN quote q ON q.date=s.date AND q.code=s.code LEFT JOIN nav n ON n.date=s.date AND n.code=s.code
    WHERE s.date BETWEEN ? AND ? AND s.wan>0 AND q.close>0 AND f.name LIKE '%ETF%' AND f.name LIKE '%QDII%'
      AND (n.nav IS NULL OR n.nav<=0) ORDER BY s.date DESC
  `).all(crossBorderFrom,today).map(r => r.date).filter(d => shares.has(d));
  const backlog = new Set([...gaps.filter(d => shares.has(d) && missing.get(d)), ...crossBorder, ...old]);
  const retryable = [];
  for (const d of backlog) {
    const last = Number(previous?.[d]);
    // 近期迟报下一轮仍复查。陈年不可补记录冷却 30 天，以免每天重刷同一批。
    const wait = d < cutoff ? 30 * 86400000 : 6 * 3600000;
    if (Number.isFinite(last) && last <= now && now - last < wait) attempts[d] = last;
    else retryable.push(d);
  }
  // 最近缺口从新到旧。旧库兜底维持原顺序。已尝试但尚未补齐的日期排到同组末尾。
  const gapSet = new Set([...gaps, ...crossBorder]);
  retryable.sort((a, b) => Number(gapSet.has(b)) - Number(gapSet.has(a)) ||
    (Number(previous?.[a]) || 0) - (Number(previous?.[b]) || 0) ||
    (gapSet.has(a) ? b.localeCompare(a) : a.localeCompare(b)));
  const pending = new Set([...priority, ...retryable]);
  pending.delete(fetchedDate); // 快照阶段刚请求过的净值留给下次更新复核
  for (const date of [...pending].slice(0, maxDays)) {
    let values;
    try { values = await fetchNav(date); }
    catch { result.failed.push(date); continue; }
    if (backlog.has(date)) attempts[date] = now;
    if (!values.size) continue;
    putNav(db, [...values].map(([code, value]) => [code, date, value]));
    result.written.push(date);
  }
  metaSet(db, historyKey, attempts);
  return result;
}

// 批次被拒不代表目标日期返回空表；Tushare 快照也不会覆盖已入库的交易所份额。
export function sseFallbackWarning(db, date, { denied, empty, tsRows }) {
  const { sse = 0, szse = 0, ts = 0 } = shareSourceCounts(db, date);
  const batch = denied ? `上交所本批请求遇到 HTTP ${denied}` : "上交所本批无新增快照";
  const result = empty ? "上交所返回 0 行" : "本次未更新上交所快照";
  return `${batch}；${date} ${result}，Tushare 返回 ${tsRows} 条；库内份额来源：上交所 ${sse}、深交所 ${szse}、Tushare ${ts} 条`;
}

async function run({ quiet = false, lookback = 15 } = {}) {
  const t0 = Date.now();
  const db = openDb();
  bindBudget(db);
  const warn = [];
  // info 级：不影响正确性、也无需人处理的说明（例如交易所接口不可达但已被兜底覆盖）
  const note = [];

  const fetchSseDay = createSseBatch();
  try {
    await ensureHistory(db, warn, quiet, fetchSseDay);
  } catch (e) {
    warn.push(`历史自动回补失败：${String(e.message || e).slice(0, 80)}`);
  }

  const tTs0 = Date.now();
  // 1) Tushare：全市场（沪深）最近交易日快照，用于补齐交易所缺口与维持数据连续性。
  //    「有数据」≠「出齐了」：实测遇到过当天只返回 1 / 32 / 99 / 1775 行。
  //    判据：只数 ≥ max(冷启动下限, 近 20 个交易日中位数 × minRatio) 才算完整；
  //    未出齐的日子**不写库、不标 has_ts、不当作 anchor**（否则残缺日会进时间轴 → 假暴跌）。
  let anchor = null;
  const tsSnapshot = { date: null, rows: null, expected: null, skipped: [] };
  if (hasToken()) {
    try {
      const expected = recentCoverageMedian(db);
      tsSnapshot.expected = expected;
      const floor = Math.max(COLD_START_MIN_CODES, Math.round((expected ?? 0) * BAND.minRatio));
      for (const d of snapshotDates()) {
        const m = await shareOnDate(d);
        if (!m.size) {
          tsSnapshot.skipped.push({ date: d, rows: 0, state: "empty" });
          continue;
        }
        const state = assessDay({ rows: m.size, expected: floor, minRatio: 1 });
        if (state !== "ok") {
          tsSnapshot.skipped.push({ date: d, rows: m.size, state });
          note.push(`Tushare ${d} 仅 ${m.size} 只（< ${floor}，尚未出齐），不作为当日基准`);
          continue;
        }
        anchor = d;
        tsSnapshot.date = d;
        tsSnapshot.rows = m.size;
        putShares(db, d, Object.fromEntries([...m].map(([c, w]) => [c, { wan: w, src: "ts" }])));
        markDaySource(db, d, "ts"); // 标记了才算「当日有 Tushare 全量」，时间轴才敢用它兜底
        const navs = await navOnDate(d);
        if (navs.size) putNav(db, [...navs].map(([c, v]) => [c, d, v]));
        if (!quiet) log(`Tushare ${d}：份额 ${m.size} 只 / 净值 ${navs.size} 只（沪深全市场）`);
        break;
      }
      if (!anchor) warn.push("Tushare 近期候选日数据均不完整或为空，本次未取得完整的 Tushare 基准");
    } catch (e) {
      warn.push(`Tushare 抓取失败：${String(e.message || e).slice(0, 90)}`);
    }
  } else {
    warn.push("未配置 TUSHARE_TOKEN：Tushare 回补与实时交叉校验不可用");
  }

  const tsMs = Date.now() - tTs0;
  const tSse0 = Date.now();
  // 2) 上交所：最近 lookback 天逐日（沪市官方口径，优先于 Tushare）
  // 注意：窗口上界必须取「今天（北京）」，不能取 Tushare 的 anchor ——
  // Tushare 当天数据往往晚上才齐，anchor 会停在旧日期，导致交易所那边永远看不到新的一天。
  const bjNow = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const end = [anchor ?? bjNow, bjNow].sort().pop();
  const from = new Date(new Date(end + "T00:00:00Z").getTime() - lookback * 86400000).toISOString().slice(0, 10);
  const days = candidateDates(from, end);
  let sseDays = 0, sseDenied = null;
  const sseNames = new Map();
  const sseEmpty = new Set();
  await mapLimit(days, 4, async (d) => {
    try {
      const r = await fetchSseDay(d);
      if (r === null) { sseEmpty.add(d); return; }
      for (const [c, nm] of Object.entries(r.names ?? {})) if (!sseNames.has(c)) sseNames.set(c, nm);
      putShares(db, d, Object.fromEntries(Object.entries(r.shares).map(([c, w]) => [c, { wan: w, src: "sse" }])));
      markDaySource(db, d, "sse"); // 交易日轴依赖这个标志，漏了会让新的一天永远进不了轴
      sseDays++;
    } catch (e) {
      if ([401, 403, 429].includes(e?.details?.status)) sseDenied = e.details.status;
      // 区分「这天真的缺数据」和「这天早已入库、只是本次重抓失败」：
      // lookback 会重复抓最近 15 天，偶尔一次网络抖动不该每天刷一条告警。
      // 判据：库里该日已有近 20 日中位数 60% 以上的沪市官方份额 → 视为已入库，降级为 info。
      const haveEvening = (() => {
        try {
          const n = db.prepare("SELECT COUNT(*) n FROM share WHERE date=? AND src='sse'").get(d)?.n ?? 0;
          const med = db
            .prepare("SELECT COUNT(*) n FROM share WHERE src='sse' AND date < ? GROUP BY date ORDER BY date DESC LIMIT 20")
            .all(d)
            .map((r) => r.n)
            .sort((a, b) => a - b);
          const m = med.length ? med[Math.floor(med.length / 2)] : 0;
          return m > 0 && n >= m * 0.6;
        } catch {
          return false;
        }
      })();
      // 当天可能尚未发布，仍计入 info；请求失败本身不能证明未发布。
      if (haveEvening) note.push(`上交所 ${d} 本次重抓失败（该日已入库，忽略）：${String(e.message || e).slice(0, 30)}`);
      else if (d >= bjNow) note.push(`上交所 ${d} 本次抓取失败，发布状态未知`);
      else warn.push(`上交所 ${d} 失败`);
    }
  });
  if (!quiet) log(`上交所补到 ${sseDays} 个交易日`);

  const sseMs = Date.now() - tSse0;
  const tSzse0 = Date.now();
  let szseInfo = null;
  const szseAttempts = [];
  // 先核验本地原始报表，再限时补抓最近五个已知交易日；不根据 1105 报告日猜测数据日。
  // SZSE=0 只关闭在线访问，已验真的本地数据仍可消费。全部在线请求共享一次预算。
  try {
    const feeds = await loadVerifiedSzseFeeds(10, {
      from, to: end, requireOfficialMetadata: true,
      onDiagnostic: (entry) => szseAttempts.push({ kind: "local-file", ...entry }),
    });
    const recovered = await recoverSzseOfficial(db, {
      feeds, from, to: end, enabled: process.env.SZSE !== "0",
      budgetMs: Number(process.env.SZSE_RECOVERY_BUDGET_MS || 24000),
      morningHour: Number(process.env.SZSE_MORNING_HOUR ?? 9),
      onWrite: ({ kind, date, count }) => {
        if (!quiet) log(`深交所历史报表（${kind === "local" ? "本地" : "在线"}）${date}：${count} 只`);
      },
    });
    szseInfo = recovered.info;
    szseAttempts.push(...recovered.attempts);
  } catch (error) {
    szseAttempts.push({ kind: "recovery", status: "error", error: sourceDiagnostic(error) });
  }
  for (const attempt of szseAttempts) {
    if (attempt.status === "error" || attempt.status === "rejected") {
      note.push(`深交所 ${attempt.date || "本地文件"}：${JSON.stringify(attempt.error || attempt)}`);
    }
  }
  if (process.env.CHECK_NAV_CLOSURE === "1" && process.env.SZSE !== "0" &&
      !szseAttempts.some(a => [401,403,429].includes(a.error?.status) || a.error?.transport === "cloudflare")) {
    try { await verifyClosure(db, { budgetMs: 24000 - (Date.now() - tSzse0), log }); }
    catch { note.push("暂停申赎日的历史份额未完成官方复核，保留原始数据"); }
  }
  const szseMs = Date.now() - tSzse0;
  // 2.02) 新旧缺口共用回补预算。写入后仍需通过下方原有的交易轴覆盖检查。
  if (hasToken()) {
    const nav = await healRecentNav(db, { days, fetchedDate: anchor, maxDays: Number(process.env.NAV_HEAL_DAYS || 12) });
    if (nav.written.length && !quiet) log(`净值回补写入 ${nav.written.length} 天（${nav.written.join("、")}）`);
    if (nav.failed.length) note.push(`净值回补请求失败（${nav.failed.join("、")}），沿用已有数据`);
  }

  // 2.05) 完整性闸门（P0-1）：进时间轴的每一天，两市覆盖都要在「近 20 个交易日中位数」的合理区间内。
  //       判据不写死 300/800：宽度随历史自动缩放，2021 年只有几百只时不误杀、2026 年 1700 只时不放过残缺日。
  //       官方恢复已在前面独立完成；不满足 → 用 Tushare 全天修复，仍不满足 → 不进轴 + 显式告警。
  const gate = { checked: days.length, repaired: [], excluded: [], alerts: [] };
  {
    let ax = axisDiagnostics(db);
    const failing = days.filter((d) => !ax.dates.includes(d));
    const repairFloor = Math.max(COLD_START_MIN_CODES, Math.round((recentCoverageMedian(db) ?? 0) * BAND.minRatio));
    for (const d of failing) {
      const ex = ax.excluded.find((x) => x.date === d);
      if (!ex) continue; // 没有来源标记 / 当天还没数据：交给下一次运行
      if (ex.reason === "ts_thin") continue; // 沪市还没到，深市先入库等着被激活
      // 修复尝试 1：Tushare 全市场当日（1 次请求、最稳；交易所数据某天没抓到就补不回来）
      try {
        const m = await shareOnDate(d);
        if (m.size >= repairFloor) {
          putShares(db, d, Object.fromEntries([...m].map(([c, w]) => [c, { wan: w, src: "ts" }])));
          markDaySource(db, d, "ts");
          gate.repaired.push({ date: d, via: "ts", rows: m.size });
          if (!quiet) log(`${d} 缺口已用 Tushare 补齐：${m.size} 只`);
          continue;
        }
      } catch {}
    }

    // 修复后再判一次：仍不合格的写进告警，并保证它不会进轴
    ax = axisDiagnostics(db);
    for (const d of days) {
      const ex = ax.excluded.find((x) => x.date === d);
      if (!ex || ax.dates.includes(d)) continue;
      if (ex.reason === "ts_thin") continue;
      gate.excluded.push({ date: d, reason: ex.reason, sh: ex.sh, sz: ex.sz, medSh: ex.medSh, medSz: ex.medSz });
      const msg = `${d} 覆盖不足（${ex.reason}：沪 ${ex.sh} / 深 ${ex.sz}，近 20 日中位数 ${ex.medSh ?? "-"}/${ex.medSz ?? "-"}），暂不纳入时间轴`;
      gate.alerts.push(msg);
      warn.push(msg);
      if (!quiet) log(`⚠ ${msg}`);
    }
  }

  if (sseNames.size) {
    try {
      const r = fillFundNames(db, sseNames, "sse");
      if (!quiet && r.filled) log(`沪市名称补缺：${r.filled} 只（名录未收录的新代码）`);
    } catch (e) {
      warn.push("沪市名称写入失败");
    }
  }

  // 2.2) 哨兵：本批未取得上交所快照时，用完整的 Tushare 快照补缺。
  //      抓取状态和合并后的实际来源分开报告，不把请求失败当成合法空表。
  if (hasToken() && sseDays === 0 && days.length) {
    const floor = Math.max(COLD_START_MIN_CODES, Math.round((recentCoverageMedian(db) ?? 0) * BAND.minRatio));
    let suspect = null;
    for (const d of snapshotDates(end).filter(date => date >= from).slice(0, 3)) {
      try {
        const r = await shareOnDate(d);
        const n = r?.size ?? 0;
        if (n >= floor) { suspect = { date: d, rows: r }; break; }
      } catch {}
    }
    if (suspect) {
      const { date: d, rows } = suspect;
      putShares(db, d, Object.fromEntries([...rows].map(([c, w]) => [c, { wan: w, src: "ts" }])));
      markDaySource(db, d, "ts");
      const msg = sseFallbackWarning(db, d, { denied: sseDenied, empty: sseEmpty.has(d), tsRows: rows.size });
      warn.push(msg);
      if (!quiet) log(`⚠ ${msg}`);
    }
  }

  // 2.5) 兜底：SQLite 里的派生序列若还不完整，用仓库自带的 data/series.json 补上（只补缺的日期）
  try {
    const have = db.prepare("SELECT COUNT(DISTINCT date) n FROM series").get()?.n ?? 0;
    const file = path.join(ROOT, "data", "series.json");
    if (have < 1000 && fs.existsSync(file)) {
      const legacy = JSON.parse(fs.readFileSync(file, "utf8"));
      const known = new Set(db.prepare("SELECT DISTINCT date FROM series").all().map((r) => r.date));
      const rows = [];
      for (const [sub, vals] of Object.entries(legacy.subs)) {
        for (let i = 0; i < legacy.dates.length; i++) {
          const d = legacy.dates[i];
          if (vals[i] == null || known.has(d)) continue;
          rows.push([sub, d, vals[i]]);
        }
      }
      if (rows.length) {
        const { putSeries } = await import("../lib/db.mjs");
        putSeries(db, rows);
        warn.push(`派生序列不完整，已用 data/series.json 补齐 ${rows.length} 条`);
      }
    }
  } catch (e) {
    warn.push("序列兜底失败：" + String(e.message || e).slice(0, 60));
  }

  const tQuotes0 = Date.now();
  // 2.6) 行情（收盘价/成交额）与份额折算事件：每天增量维护，供折溢价/成交额/净流入修正使用
  try {
    const q = await ingestQuotes(db, { from, to: end, quiet: true });
    if (!quiet && q.days) log(`行情：${q.days} 天 / ${q.rows} 行`);
  } catch (e) {
    warn.push("行情更新失败：" + String(e.message || e).slice(0, 60));
  }
  // 只复核前一交易日及近期仍缺净值的跨境 ETF。接口不可用时留空，沿用主流程。
  if (process.env.QDII_NAV !== "0") {
    try {
      const extra = await recoverQdii(db, { includeBacklog: true });
      if (!quiet) log("QDII NAV", JSON.stringify(extra));
      if (extra.stopped) note.push("跨境净值补充源暂不可用，保留已核验净值");
    } catch { note.push("跨境净值补充失败，稍后自动复查"); }
  }
  try {
    const evs = detectShareEvents(db);
    putEvents(db, evs);
    if (!quiet) log(`份额折算事件：${evs.length} 起`);
  } catch (e) {
    warn.push("折算检测失败：" + String(e.message || e).slice(0, 60));
  }

  const quotesMs = Date.now() - tQuotes0;
  // 3) 基金名录（每周一次；名称以这份为准，交易所只补空缺）
  const lastFunds = metaGet(db, "fundsAt", null);
  if (!lastFunds || Date.now() - new Date(lastFunds).getTime() > 7 * 86400000) {
    try {
      await refreshFunds(db);
      metaSet(db, "fundsAt", new Date().toISOString());
    } catch (e) {
      warn.push("基金名录刷新失败");
    }
  }

  // 4) 重算 + 构站
  const rc = rebuild(db);
  const info = buildSite(db, { warnings: warn });
  exportSeriesJson(db, path.join(ROOT, "data", "series.json"));
  metaSet(db, "updatedAt", new Date().toISOString());
  // 结构化运行台账（P2-11）：每个源的耗时/行数/覆盖 + 闸门结果 + 告警，便于事后定位
  const stats = {
    ...dbStats(db),
    seriesRows: rc.seriesRows,
    marketRows: rc.marketRows,
    mixedDays: rc.mixedDays ?? 0,
    site: info,
    ms: Date.now() - t0,
    tushare: callStats(),
    sources: {
      ts: { ms: tsMs, date: tsSnapshot.date, rows: tsSnapshot.rows, expected: tsSnapshot.expected, skipped: tsSnapshot.skipped },
      sse: { ms: sseMs, days: sseDays, requested: days.length, denied: sseDenied },
      szse: { ms: szseMs, info: szseInfo, attempts: szseAttempts },
      quotes: { ms: quotesMs },
    },
    gate,
    alerts: [...warn.map((m) => ({ severity: "warn", message: m })), ...note.map((m) => ({ severity: "info", message: m }))],
    warnings: warn,
  };
  recordRun(db, { at: new Date().toISOString(), kind: "update", ok: true, stats });
  const lastrun = {
    at: new Date().toISOString(),
    lastTradeDate: info.lastTradeDate,
    dates: info.dates,
    ms: stats.ms,
    sources: stats.sources,
    gate: { repaired: gate.repaired.length, excluded: gate.excluded.length },
    mixedDays: stats.mixedDays,
    warnings: warn,
    alerts: stats.alerts,
  };
  fs.writeFileSync(path.join(ROOT, "data", "lastrun.json"), JSON.stringify(lastrun));
  if (!quiet) log(`完成：最新交易日 ${info.lastTradeDate}，${info.dates} 个交易日 / ${CATS.length} 个大类 / ${Object.keys(SUB).length} 个细分行业，用时 ${(stats.ms / 1000).toFixed(1)}s`);
  return { last: info.lastTradeDate, ...stats };
}

export async function update(opts = {}) {
  const lock = acquire();
  if (!lock.ok) return { skipped: lock.reason || "locked", holder: lock.holder ?? null };
  try {
    return await run(opts);
  } finally {
    release();
  }
}

if (isMain(import.meta.url)) {
  const li = process.argv.indexOf("--lookback");
  const lookback = li > 0 ? Number(process.argv[li + 1]) : Number(process.env.LOOKBACK || 15);
  update({ lookback })
    .then((r) => {
      // 被锁跳过时必须显式说明，否则用户只看到「退出码 0、什么都没发生」
      if (r?.skipped) {
        log(`已跳过：${r.skipped}`);
        process.exitCode = 0;
      }
    })
    .catch((e) => {
      console.error("更新失败:", e);
      process.exit(1);
    });
}
