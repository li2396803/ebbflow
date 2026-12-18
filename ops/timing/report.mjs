#!/usr/bin/env node
// node ops/timing/report.mjs < probes.json   （KV 每轮对象组成的 JSON 数组）
import { isMain, readJsonFile } from "../../lib/cli.mjs";
import { trading, validDate } from "../watchdog/calendar.mjs";

const exchanges = {
  ssePage: "上交所首页抽查", sse: "上交所整表", szse: "深交所历史报表首页", book: "深交所已核整表", list: "深交所 1105 参考规模首页",
};
const sites = { gh: "GitHub Pages", cf: "Cloudflare Pages" };
const bj = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 23);
const stamp = ms => bj(ms).slice(5).replace("T", " ").replace(/\.000$/, "");
const seconds = ms => (ms / 1000) + "秒";
const instant = iso => typeof iso === "string" && validDate(iso.slice(0, 10)) &&
  /T\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/.test(iso) ? Date.parse(iso) : NaN;

function mornings(target) {
  const after = n => new Date(Date.parse(target) + n * 86400000).toISOString().slice(0, 10);
  const nextDay = after(1);
  for (let i = 1; i <= 20; i++) {
    const day = after(i);
    try {
      if (trading(day)) return { nextDay, nextTrade: day };
    } catch { break; } // 日历以外不能把工作日假定为交易日。
  }
  return { nextDay, nextTrade: null };
}

// 仅使用源的响应时间，定时计划、轮次启动时间和站点构建时间都不能代替它。
function observations(rows, key, target) {
  return rows.filter(r => r[key]).map(r => {
    const p = r[key];
    const at = instant(p.at), start = instant(p.start);
    let state = p.state;
    if (state === "seen" || state === "absent") {
      if (!Number.isFinite(at) || start > at || (p.date && p.date !== target &&
          (state === "seen" || !validDate(p.date) || p.date > target))) state = "invalid";
    } else if (state !== "cooldown" && state !== "error") state = "invalid";
    return { ...p, state, at, start, fresh: p.age == null || p.age === 0 };
  }).sort((a, b) => (Number.isFinite(a.at) ? a.at : Infinity) - (Number.isFinite(b.at) ? b.at : Infinity));
}

function windowOf(samples) {
  const first = samples.find(p => p.state === "seen") ?? null;
  const last = samples.findLast(p => p.state === "absent" && p.fresh && (!first || p.at < first.at)) ?? null;
  return {
    last, first,
    gap: first && last ? first.at - last.at : null,
    // 最后一次负样本可能在请求开始时就已判定。扩展到其开始时刻，避免低估不确定性。
    width: first && Number.isFinite(last?.start) ? first.at - last.start : null,
  };
}

function review(samples, day) {
  const from = Date.parse(day + "T06:00:00+08:00");
  const morning = samples.filter(p => p.at >= from && p.at < from + 6 * 3600000);
  const latest = morning.findLast(p => p.fresh && ["seen", "absent"].includes(p.state));
  if (!latest) return morning.length ? "无有效复核" : "无样本";
  if (latest.state === "absent") return "末次未见";
  const before = samples.findLast(p => p.at < from && p.state === "seen" && p.fresh);
  if (!before) return "已见，缺晨前基准";
  if (!before.digest || !latest.digest) return "已见，缺摘要";
  return before.digest === latest.digest ? "末次摘要相同" : "末次摘要变化";
}

function diagnostics(samples, { nextDay, nextTrade }) {
  const digests = samples.filter(p => p.state === "seen" && p.fresh && p.digest);
  const revisions = digests.filter((p, i) => i && p.digest !== digests[i-1].digest).map(p => p.at);
  return {
    total: samples.length,
    errors: samples.filter(p => p.state === "error").length,
    cooldowns: samples.filter(p => p.state === "cooldown").length,
    invalid: samples.filter(p => p.state === "invalid").length,
    cachedMisses: samples.filter(p => p.state === "absent" && !p.fresh).length,
    digests: digests.length, revisions,
    nextDay: review(samples, nextDay),
    nextTrade: nextTrade ? review(samples, nextTrade) : null,
  };
}

function marketWindow(samples, key, exchange) {
  // 站点日期前进时可能只有一个市场的份额，不可用另一市场或整站更新时间代填。
  const window = windowOf(samples.map(p => {
    if (p.state !== "seen") return p;
    const n = p[key];
    return { ...p, state: !Number.isSafeInteger(n) || n < 0 ? "invalid" : n ? "seen" : "absent" };
  }));
  const delta = window.first && exchange.first ? window.first.at - exchange.first.at : null;
  return { ...window, delta, ordered: window.last?.start > exchange.first?.at };
}

/** 导出毫秒时间戳及毫秒间隔，null 表示缺少证据。 */
export function summarize(rows) {
  if (!Array.isArray(rows)) throw Error("需要 JSON 数组");
  const grouped = new Map();
  for (const row of rows) {
    if (!validDate(row?.target)) throw Error("目标交易日无效");
    if (!grouped.has(row.target)) grouped.set(row.target, []);
    grouped.get(row.target).push(row);
  }
  return [...grouped.keys()].sort().map(target => {
    const rounds = grouped.get(target);
    const days = mornings(target);
    const sampled = rounds.filter(r => r.scheduled || !r.book || r.sse || r.szse || r.list || r.cf || r.gh);
    const result = { target, ...days, rounds: sampled.length || rounds.length };
    for (const key of Object.keys(exchanges)) {
      const samples = observations(rounds, key, target);
      result[key] = { ...windowOf(samples), ...diagnostics(samples, days) };
    }
    for (const key of Object.keys(sites)) {
      const samples = observations(rounds, key, target);
      const benchmark = result.book.first ? "book" : "szse";
      result[key] = { ...windowOf(samples), ...diagnostics(samples, days), benchmark,
        sse: marketWindow(samples, "sse", result.sse), szse: marketWindow(samples, "szse", result[benchmark]) };
    }
    return result;
  });
}

function interval({ last, first, gap, width }, market) {
  const lower = last ? stamp(last.at) + " 未见" + (last.date && !market ? "（数据日 " + last.date + "）" : "") : "无有效下界";
  if (!first) return lower + "，尚无首见";
  const coverage = market === "site" ? "沪 " + (first.sse ?? "?") + "，深 " + (first.szse ?? "?") :
    market ? "覆盖 " + first[market] :
    "报表 " + (first.count ?? "?") + " 条" + (first.checked != null ? "，实查 " + first.checked : "");
  const upper = stamp(first.at) + " 首见（" + coverage + (first.fresh ? "" : "，有缓存") + "）";
  return lower + " → " + upper + (gap == null ? "" : "，间隔 " + seconds(gap) +
    "，含请求的窗口宽 " + (width == null ? "未知" : seconds(width)));
}

function details(s, days) {
  if (!s.total) return "无样本";
  const changes = s.digests < 2 ? "摘要不足" : "摘要变化 " + s.revisions.length + " 次" +
    (s.revisions.length ? "（末次 " + stamp(s.revisions.at(-1)) + "）" : "");
  const morning = days.nextTrade === days.nextDay ? "次晨即交易日晨 " + s.nextDay :
    "次晨 " + s.nextDay + "，交易日晨 " + (s.nextTrade ?? "日历未覆盖");
  const extra = [["错误", s.errors], ["冷却", s.cooldowns], ["无效", s.invalid],
    ["缓存未见", s.cachedMisses]].filter(([, n]) => n).map(([k, n]) => k + " " + n);
  return [s.total + " 次", ...extra, changes, morning].join("，");
}

function delay({ delta, ordered }) {
  if (delta == null) return "缺少可比首见";
  if (delta < 0) return "站点先见，无法推断同步耗时";
  return "首见差 " + seconds(delta) + (ordered ? "" : "，上线先后未定");
}

export function formatReport(rows) {
  const lines = [
    "北京时间，按实际响应结束计。窗口只描述采样误差，不能据此认定官方发布时间或固定规律。",
    "首见差按同市场站点减交易所计算，深市优先对照实核整表。首页不代表全表，首见差不等于同步耗时。",
    "晨检为 06:00 至 12:00 前。摘要变化仅提示可能修订，站点摘要覆盖整份 market.json。",
  ];
  for (const d of summarize(rows)) {
    lines.push("", d.target + "（" + d.rounds + " 轮）次日 " + d.nextDay + "，下一交易日 " + (d.nextTrade ?? "未知"));
    for (const [key, title] of Object.entries(exchanges)) {
      const s = d[key];
      lines.push(title + "  " + (s.total ? interval(s) + "\n  " : "") + details(s, d));
    }
    for (const [key, title] of Object.entries(sites)) {
      const s = d[key];
      lines.push(title + "  " + (s.total ? interval(s, "site") + "\n  " : "") + details(s, d));
      if (s.total) for (const market of ["sse", "szse"]) {
        const label = market === "sse" ? "  沪 " : s.benchmark === "book" ? "  深（对照整表）" : "  深（对照首页）";
        lines.push(label + interval(s[market], market) + "，" + delay(s[market]));
      }
    }
  }
  return rows.length ? lines.join("\n") : "无探测样本";
}

if (isMain(import.meta.url)) {
  try { console.log(formatReport(readJsonFile(0))); }
  catch (e) {
    console.error(e instanceof SyntaxError ? "输入不是有效 JSON" : e.message);
    process.exitCode = 1;
  }
}
