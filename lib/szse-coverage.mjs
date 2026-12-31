import { createHash } from "node:crypto";
import { daySources, metaGet } from "./db.mjs";

// 权益登记和最后运作日均为 12/21，12/22 才开始清算。只保留当日真实的 TS 行。
// https://static.cninfo.com.cn/finalpage/2026-12-17/1225729732.PDF
// T+1 复核的官方 JSON + 历史 XLSX 名单，按六位代码升序、逗号连接后取 SHA-256。
const lastDay = "2026-12-21";
const lastCode = "159895";
const officialCount = 783;
const roster = "cf2a4637f24065962a573a63d11aba6906a5a2ac91f7b6af147fdc3b98385f35";

// 仅针对深交所已公布的不动产基金专用区间，不按条数差额或 18 前缀猜测。
// https://investor.szse.cn/marketServices/technicalservice/notice/t20260306_619323.html
export function isSzseReitCode(code, date) {
  return date >= "2026-03-13" && /^\d{6}$/.test(code) &&
    ((code >= "180101" && code <= "180999") || (code >= "181001" && code <= "181999"));
}

// fund_share 可能混入不动产基金，而官方 jjlb=ETF 报表不含它们。
// 仅收窄比对范围，绝不删除原始行；名录缺失、分类矛盾、已入库官方行都继续逐只核验。
export function knownSzseRows(db, date, { excludeConfirmedReits = true } = {}) {
  const rows = db.prepare(`
    SELECT s.code, s.src, s.wan, f.market, f.name, f.type
    FROM share s LEFT JOIN fund f ON f.code=s.code
    WHERE s.date=? AND s.code GLOB '1[0-9][0-9][0-9][0-9][0-9]'
  `).all(date);
  return rows.filter(r => {
    if (!excludeConfirmedReits) return true;
    const label = (r.name ?? "") + " " + (r.type ?? "");
    return !(r.src === "ts" && r.market === "SZ" && isSzseReitCode(r.code, date) &&
      /REIT/i.test(label) && !/ETF/i.test(label));
  }).map(({ code, src, wan }) => ({ code, src, wan }));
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
