// One-off public HTTPS measurement. No state or data is written back to the repository.
import fs from "node:fs";
import net from "node:net";
import { isDeepStrictEqual } from "node:util";
import { publishSzse, loadVerifiedSzseFeeds } from "./szse-publish.mjs";

const date = "2026-12-17";
const dir = "probe/archive";
const expected = JSON.parse(fs.readFileSync("data/szse/" + date + ".json", "utf8"));
const result = {
  date, os: process.platform, node: process.version, previousMs: net.getDefaultAutoSelectFamilyAttemptTimeout(),
  attempts: [], stop: false, szse: false
};
net.setDefaultAutoSelectFamilyAttemptTimeout(3500);
result.attemptMs = net.getDefaultAutoSelectFamilyAttemptTimeout();

async function measured(url, options) {
  const u = new URL(url);
  const label = ({
    "https://www.szse.cn/api/report/ShowReport/data": "szse-json",
    "https://www.szse.cn/api/report/ShowReport": "szse-xlsx",
  })[u.origin + u.pathname];
  if (!label || result.stop || result.attempts.filter(a => a.label === label).length >= (label === "szse-json" ? 2 : 1)) throw new Error("Out of scope");
  const a = { label };
  result.attempts.push(a);
  const started = Date.now();
  try {
    const r = await fetch(u, { ...options, redirect: "manual" });
    a.status = r.status;
    if (r.status !== 200 || r.url && new URL(r.url).origin !== u.origin) {
      result.stop = true;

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

try {
  const receipt = await publishSzse(date, { dir, budgetMs: 12000, fetchImpl: measured });
  const verified = (await loadVerifiedSzseFeeds(1, { dir, requireOfficialMetadata: true })).get(date);
  result.szse = !!verified;
  result.szReport = { ...receipt, matchesArchive: isDeepStrictEqual(verified?.shares, expected.shares) };
} catch (e) {
  result.szError = e.code ?? e.name;
}
fs.mkdirSync("probe", { recursive: true });
fs.writeFileSync("probe/evidence.json", JSON.stringify(result, null, 2));
console.log("EVIDENCE", JSON.stringify(result));
if (!result.szse || !result.szReport.matchesArchive) process.exitCode = 1;
