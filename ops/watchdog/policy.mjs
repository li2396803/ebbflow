// Worker 和 Actions 在串行锁前后分别检查，二者使用同一套日历与判定。
import { trading, previous, validDate } from "./calendar.mjs";

export const repo = "li2396803/ebbflow";
export const nativeEarly = "7 1 * * 1-6";
export const nativeReady = "47 15 * * 1-5";
const isNativeEarly = run => run.event === "schedule" && run.display_title === "Data update · " + nativeEarly;
const isNativeReady = run => run.event === "schedule" && run.display_title === "Data update · " + nativeReady;
const api = "https://api.github.com/repos/" + repo + "/actions/";
const workflow = api + "workflows/update.yml/";
const pages = "https://li2396803.github.io/ebbflow/data/";
const minute = 60000;
const hour = 60 * minute;
const iso = (ms) => new Date(ms).toISOString();
const day = (ms) => iso(ms).slice(0, 10);
const offset = 8 * hour;

export function slotFor(time, kind) {
  // 以北京日历命名。02:17、15:17 UTC 均与北京时间同日。
  if (!["early", "am", "pm"].includes(kind)) throw Error("invalid-slot");
  const early = kind === "early", am = kind !== "pm";
  const due = Date.parse(day(time + offset) + (early ? "T01:07Z" : am ? "T02:17Z" : "T15:17Z"));
  const start = time < due ? due - 24 * hour : due;
  const date = day(start);
  const weekday = new Date(start).getUTCDay();
  const open = trading(date);
  if (!weekday || (!am && !open) || time - start >= 8 * hour) throw Error("outside-slot");
  return { key: date + ":" + kind, start, am, early, target: am ? previous(date) : date };
}

// 提前检查限定 09:07–10:07，北京 10:17 原生补齐仍保留。常规补偿沿用原窗口。
export function inWindow(slot, now) {
  return now >= slot.start + (slot.early ? 0 : 30) * minute &&
    now <= slot.start + (slot.early ? 60 : 90) * minute;
}

function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(value) ||
      !validDate(value.slice(0, 10)) || !Number.isFinite(Date.parse(value))) throw Error("invalid-time");
  return Date.parse(value);
}

// 所有远端 URL 为常量或由已验证的数字构造，Pages 永远不接收 GitHub 凭据。
function headers(token) {
  return { "User-Agent": "ebbflow-schedule-watchdog", Accept: "application/vnd.github+json",
    ...(token ? { Authorization: "Bearer " + token } : {}) };
}
async function read(url, token, request) {
  const response = await request(url, {
    headers: url.startsWith(api) ? headers(token) : { Accept: "application/json" },
    redirect: "manual", signal: AbortSignal.timeout(6000),
  });
  if (response.status !== 200) throw Error("read-failed-" + response.status);
  return response.json();
}

// 覆盖最近三天（含周末），超过一页时保守停发，避免截断运行记录导致错误决策。
export async function history(now, token, request = fetch) {
  const since = encodeURIComponent(">=" + iso(now - 72 * hour).slice(0, 19) + "Z");
  const result = await read(workflow + "runs?per_page=100&created=" + since, token, request);
  const runs = result.workflow_runs;
  if (!Array.isArray(runs) || !runs.length || runs.length !== result.total_count ||
      new Set(runs.map(r => r.id)).size !== runs.length) throw Error("incomplete-runs");
  return runs.map(r => {
    const created = timestamp(r.created_at), updated = timestamp(r.updated_at);
    if (!Number.isSafeInteger(r.id) || r.id < 1 || !r.head_branch || !r.status || !r.event ||
        !Number.isInteger(r.run_attempt) || r.run_attempt < 1 ||
        created > updated || updated > now + minute || (r.status === "completed" && !r.conclusion)) {
      throw Error("invalid-run");
    }
    return { ...r, created, updated };
  }).sort((a, b) => b.updated - a.updated);
}

async function publication(now, run, token, request) {
  const [m, last] = await Promise.all(["meta", "lastrun"].map(file =>
    read(pages + file + ".json?t=" + now, token, request)));
  const updated = timestamp(m.updatedAt), built = timestamp(last.at);
  // updatedAt 为数据库更新时刻。lastrun.at 也可能来自后续独立 Pages 重建。
  if (m.initialized !== true || m.repo !== "https://github.com/" + repo ||
      !Number.isSafeInteger(m.range?.days) || m.range.days < 200 ||
      m.range.to !== m.lastTradeDate || last.lastTradeDate !== m.lastTradeDate ||
      !trading(m.lastTradeDate) || m.lastTradeDate > day(now + offset) ||
      updated < run.created || updated > run.updated || built < updated ||
      built > now + minute || now - updated > 72 * hour) throw Error("untrusted-publication");
  return m;
}

export async function inspect(slot, now, token, request = fetch, ownId = null, scheduled = null) {
  if (!inWindow(slot, now)) throw Error("expired-slot");
  const all = await history(now, token, request);
  if (ownId && !all.some(r => String(r.id) === ownId && r.head_branch === "master" &&
      r.status === "in_progress" && r.run_attempt === 1 &&
      (scheduled === "early" ? slot.early && isNativeEarly(r) && inWindow(slot, r.created) :
       scheduled === "ready" ? !slot.am && isNativeReady(r) && inWindow(slot, r.created) :
       r.event === "workflow_dispatch"))) throw Error("unknown-current-run");
  const others = all.filter(r => String(r.id) !== ownId);
  if (others.some(r => r.status !== "completed")) return { reason: "active-run" };
  const runs = others.filter(r => r.head_branch === "master");
  let latest = runs[0];
  if (!latest || latest.conclusion !== "success") return { reason: "no-successful-baseline" };
  // 迟到的原生 cron 可能只执行 preflight，工作流显示 success 但没有新构建或缓存。
  // 必须由 jobs 确认主任务确实 skipped，不能仅因 Pages 仍旧就猜测它被跳过。
  const outcome = async run => {
    const jobs = await read(api + "runs/" + run.id + "/jobs?per_page=100", token, request);
    return jobs.jobs?.find(j => j.name === "抓数 → 重算 → 构站 → 提交")?.conclusion;
  };
  const executed = [...runs];
  for (let i = 0; i < 3; i++) {
    const update = await outcome(latest);
    if (update === "success") break;
    if (update !== "skipped") return { reason: "unknown-job" };
    executed.shift();
    latest = executed[0];
    if (!latest || latest.conclusion !== "success" || i === 2) return { reason: "missing-execution" };
  }
  // 09:07 原生早班可能因已启用外部检查而跳过，不能据它阻止同日外部探测。
  if (latest.updated >= slot.start - (slot.early ? 60 : 30) * minute) return { reason: "ran-recently" };
  const today = runs.filter(r => day(r.updated) === day(now));
  if (today.some(r => r.conclusion !== "success" || r.run_attempt !== 1 || day(r.created) !== day(now))) {
    return { reason: "uncertain-budget" };
  }
  const m = await publication(now, latest, token, request);
  if (m.lastTradeDate >= slot.target) return { reason: "target-published" };
  if (m.lastTradeDate !== previous(slot.target)) return { reason: "backfill-required" };
  const key = "etf-db-v3-" + latest.id;
  const caches = await read(api + "caches?ref=refs%2Fheads%2Fmaster&key=" + key, token, request);
  if (caches.total_count !== 1 || caches.actions_caches?.length !== 1 ||
      caches.actions_caches[0].key !== key || caches.actions_caches[0].ref !== "refs/heads/master" ||
      !(caches.actions_caches[0].size_in_bytes > 0)) return { reason: "missing-cache" };
  // 等待审批、重跑或并发插入的任务可能不在 72 小时创建窗口内。
  const busy = await Promise.all(["in_progress", "queued", "waiting", "pending", "requested"].map(async status => {
    const data = await read(workflow + "runs?per_page=2&status=" + status, token, request);
    const list = data.workflow_runs;
    return !Array.isArray(list) || list.length !== data.total_count ||
      list.some(r => String(r.id) !== ownId);
  }));
  if (busy.some(Boolean)) return { reason: "active-run" };
  const counted = executed.filter(r => day(r.updated) === day(now));
  // 如果正常早班已执行，前面的空 09:07 不应挤占晚间补偿预算。仅凭 jobs 证据扣除。
  const skippedEarly = counted.find(r => r.id !== latest.id && isNativeEarly(r));
  const discount = skippedEarly && await outcome(skippedEarly) === "skipped" ? 1 : 0;
  return { reason: "eligible", key, updatedAt: m.updatedAt, runsToday: counted.length - discount };
}

export async function dispatch(slot, token, request = fetch) {
  const r = await request(workflow + "dispatches", {
    method: "POST", headers: { ...headers(token), "Content-Type": "application/json" },
    redirect: "manual", signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ ref: "master", inputs: { lookback: "15", watchdog_slot: slot.key } }),
  });
  if (![200, 204].includes(r.status)) throw Error("dispatch-unconfirmed");
}

// 原生 cron 不能因为状态不明而停跑。只有同一时段已成功补偿、实际部署匹配时才跳过。
// 上午的两套口径都要有目标交易日的正式规模；晚间只要求预取完成。
export async function coveredByWatchdog(slot, now, token, request = fetch, external = true) {
  const runs = await history(now, token, request);
  const early = slot.am ? slotFor(slot.start, "early") : null;
  const matches = (r, s) => s && inWindow(s, r.created) && (
    (external && r.event === "workflow_dispatch" && r.display_title === "Data update · watchdog " + s.key) ||
    (s.early && isNativeEarly(r)) || (!s.am && isNativeReady(r)));
  const run = runs.find(r => r.head_branch === "master" && r.run_attempt === 1 &&
    r.status === "completed" && r.conclusion === "success" && (matches(r, slot) || matches(r, early)));
  if (!run) return false;
  const m = await publication(now, run, token, request);
  if (!slot.am) return true;
  if (m.lastTradeDate < slot.target) return false;
  const markets = await Promise.all(["market", "legacy/market"].map(file =>
    read(pages + file + ".json?t=" + now, token, request)));
  if (!markets.every(market => {
    const dates = market?.dates;
    if (!Array.isArray(dates) || dates.at(-1) !== m.lastTradeDate ||
        !validDate(market.scaleAsOf) || market.scaleAsOf < slot.target ||
        market.scaleAsOf > m.lastTradeDate || !dates.includes(market.scaleAsOf)) return false;
    const index = dates.indexOf(slot.target);
    return index >= 0 && dates.lastIndexOf(slot.target) === index && ["sh", "sz", "total"].every(key => {
      const scale = market[key]?.scale;
      return Array.isArray(scale) && scale.length === dates.length &&
        Number.isFinite(scale[index]) && scale[index] > 0;
    });
  })) return false;
  if (!matches(run, early)) return true;
  // 提前派发后若只用回补源达到了目标日，仍让原生早间任务补验两家交易所。
  const quality = await read(pages + "quality.json?t=" + now, token, request);
  const checked = timestamp(quality.generatedAt);
  const entry = quality.detail?.days?.find(row => row.date === slot.target);
  return checked >= run.created && checked <= run.updated + minute && quality.summary?.ok === true &&
    Number.isInteger(entry?.perSource?.sse?.codes) && entry.perSource.sse.codes >= 100 &&
    Number.isInteger(entry?.perSource?.szse?.codes) && entry.perSource.szse.codes >= 100 &&
    entry.perSource.szse.validation?.status === "ok";
}
