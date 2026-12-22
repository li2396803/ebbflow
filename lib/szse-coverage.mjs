import { createHash } from "node:crypto";
import { daySources, metaGet } from "./db.mjs";

// 权益登记和最后运作日均为 12/21，12/22 才开始清算。只保留当日真实的 TS 行。
// https://static.cninfo.com.cn/finalpage/2026-12-17/1225729732.PDF
// T+1 复核的官方 JSON + 历史 XLSX 名单，按六位代码升序、逗号连接后取 SHA-256。
const lastDay = "2026-12-21";
const lastCode = "159895";
const officialCount = 783;
const roster = "cf2a4637f24065962a573a63d11aba6906a5a2ac91f7b6af147fdc3b98385f35";

export function knownSzseRows(db, date) {
  return db.prepare("SELECT code, src, wan FROM share WHERE date=?").all(date).filter(r => /^1\d{5}$/.test(r.code));
}

// 必须正好是已复核的整份名单加一只，不能按差额猜代码，也不能覆盖已有官方行。
export function lastDayCandidate(db, date, rows) {
  if (date !== lastDay || rows.length !== officialCount + 1 || !daySources(db, date).ts) return null;
  const row = rows.find(r => r.code === lastCode);
  if (row?.src !== "ts" || !Number.isFinite(row.wan) || row.wan <= 0) return null;
  const others = rows.map(r => r.code).filter(code => code !== lastCode).sort();
  return createHash("sha256").update(others.join(",")).digest("hex") === roster ? lastCode : null;
}

/** 派生指标只读已通过整表核验的留存凭证，并复核当前各行的真实来源。 */
export function retainedSzseTs(db, date) {
  if (date !== lastDay) return null;
  const receipt = metaGet(db, "szse.verified:" + date, null);
  if (receipt?.count !== officialCount || receipt.retainedTs !== lastCode) return null;
  const rows = knownSzseRows(db, date);
  if (!rows.every(r => r.code === lastCode || r.src === "szse")) return null;
  return lastDayCandidate(db, date, rows);
}
