// One-off public HTTPS measurement. No state or data is written back to the repository.
import fs from "node:fs";
import net from "node:net";
import { isDeepStrictEqual } from "node:util";
import { publishSzse, loadVerifiedSzseFeeds } from "./szse-publish.mjs";
import { fetchSzseReport } from "../lib/szse-report.mjs";

const date = "2026-12-17";
const dir = "probe/archive";
const expected = JSON.parse(fs.readFileSync("data/szse/" + date + ".json", "utf8"));
const result = {
  date, os: process.platform, node: process.version, previousMs: net.getDefaultAutoSelectFamilyAttemptTimeout(),
  attempts: [], stop: false, szse: process.env.PRIOR_SZ === "true", sse: process.env.PRIOR_SH === "true"
};
net.setDefaultAutoSelectFamilyAttemptTimeout(3500);
result.attemptMs = net.getDefaultAutoSelectFamilyAttemptTimeout();

async function once(url, options) {
  const u = new URL(url);
  const label = ({
    "https://www.szse.cn/api/report/ShowReport/data": "szse-json",
    "https://www.szse.cn/api/report/ShowReport": "szse-xlsx",
    "https://query.sse.com.cn/commonQuery.do": "sse-json"
  })[u.origin + u.pathname];
  if (!label || result.stop || result.attempts.some(a => a.label === label)) throw new Error("Out of scope");
  const a = { label };
  result.attempts.push(a);
  const started = Date.now();
  try {
    const r = await fetch(u, { ...options, redirect: "manual" });
    a.status = r.status;
    if (r.status !== 200 || r.url && new URL(r.url).origin !== u.origin) {
      result.stop = true;
      await r.body?.cancel();
      throw new Error("Unexpected response");
    }
    return r;
  } catch (e) {
    a.error = e.cause?.code ?? e.code ?? e.name;
    a.codes = e.cause?.errors?.map(e => e.code);
    throw e;
  } finally {
    a.ms = Date.now() - started;
  }
}

if (!result.szse) {
  try {
    const receipt = await publishSzse(date, { dir, budgetMs: 21000, fetchImpl: once });
    const verified = (await loadVerifiedSzseFeeds(1, { dir, requireOfficialMetadata: true })).get(date);
    result.szse = !!verified;
    result.szReport = { ...receipt, matchesArchive: isDeepStrictEqual(verified?.shares, expected.shares) };
  } catch (e) {
    result.szError = e.code ?? e.name;
    if (!["NETWORK_ERROR", "BUDGET_EXCEEDED"].includes(e.code)) result.stop = true;
    if (!result.stop && !result.attempts.some(a => a.label === "szse-xlsx")) {
      try {
        const report = await fetchSzseReport(date, { budgetMs: 12000, fetchImpl: once, expectedCount: expected.count });
        result.xlsxOnly = { count: report.count, matchesArchive: isDeepStrictEqual(report.shares, expected.shares) };
      } catch (e) {
        result.xlsxError = e.code ?? e.name;
        if (!["NETWORK_ERROR", "BUDGET_EXCEEDED"].includes(e.code)) result.stop = true;
      }
    }
  }
}
if (!result.stop && !result.sse) {
  const url = "https://query.sse.com.cn/commonQuery.do?isPagination=true&pageHelp.pageSize=2000" +
    "&pageHelp.pageNo=1&pageHelp.beginPage=1&pageHelp.cacheSize=1&pageHelp.endPage=1" +
    "&sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE=" + date;
  try {
    const r = await once(url, { signal: AbortSignal.timeout(12000), headers: {
      Referer: "https://www.sse.com.cn/market/funddata/volumn/etfvolumn/",
      "User-Agent": "Ebbflow-source-diagnostic/1.0"
    } });
    const j = await r.json();
    const rows = j.result;
    const total = Number(j.pageHelp?.total);
    const valid = rows.filter(row => String(row.STAT_DATE).slice(0,10) === date &&
      /^5\d{5}$/.test(String(row.SEC_CODE).trim()) &&
      /^\d+(?:\.\d+)?$/.test(String(row.TOT_VOL).trim().replaceAll(",", "")));
    const distinct = new Set(valid.map(row => String(row.SEC_CODE).trim())).size;
    result.shReport = { count: rows.length, distinct, valid: valid.length, total };
    result.sse = distinct === rows.length && distinct === 945 && (!Number.isFinite(total) || total === distinct);
    if (!result.sse && !rows.length) result.stop = true;
  } catch (e) {
    result.shError = e.code ?? e.name;
    if (result.attempts.at(-1)?.status === 200) result.stop = true;
  }
}
fs.mkdirSync("probe", { recursive: true });
fs.writeFileSync("probe/evidence.json", JSON.stringify(result, null, 2));
console.log("EVIDENCE", JSON.stringify(result));
for (const k of ["stop", "szse", "sse"]) fs.appendFileSync(process.env.GITHUB_OUTPUT, k + "=" + result[k] + "\n");
