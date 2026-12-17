// 回补被截断的按日净值（历史包袱：navOnDate 曾未翻页，466 天数据不全）。
// 用法：node scripts/backfill-nav.mjs [--days N]   （默认全部可疑日）
import { openDb, putNav } from "../lib/db.mjs";
import { navOnDate, bindBudget } from "../lib/tushare.mjs";

const LIMIT = (() => {
  const i = process.argv.indexOf("--days");
  return i > 0 ? Number(process.argv[i + 1]) : 0;
})();

export async function backfillNav({ maxDays = LIMIT, log = console.log, dbFile, fetchNav = navOnDate } = {}) {
  const db = openDb(dbFile);
  bindBudget(db);
  try {
    const dates = db.prepare("SELECT DISTINCT date FROM dayinfo WHERE has_sse=1 ORDER BY date").all().map((r) => r.date);
    if (!dates.length) {
      log("⚠ 数据库是空的（没有 dayinfo）——多半是缓存没恢复成功，回补无法进行");
      return { todo: 0, filled: 0, empty: true };
    }
    // 只检查该日实际披露份额的 ETF。用今天的完整名录反查历史，会把尚未上市的 ETF
    // 计为「缺净值」，反复请求已完整的日期，并在 --days 小批次中饿死后续可修复日期。
    const coverage = db.prepare(`
      SELECT COUNT(*) AS total,
             COUNT(CASE WHEN nav.nav > 0 THEN 1 END) AS have
      FROM share
      JOIN fund ON fund.code = share.code
      LEFT JOIN nav ON nav.code = share.code AND nav.date = share.date
      WHERE share.date = ? AND share.wan > 0
        AND (fund.name LIKE '%ETF%' OR fund.type LIKE '%ETF%')
    `);
    const rowCounts = db.prepare("SELECT COUNT(*) AS n FROM nav WHERE date=?");
    const counts = dates.map((d) => rowCounts.get(d).n).sort((a, b) => a - b);
    const med = counts[Math.floor(counts.length / 2)];
    let todo = dates.filter((d) => {
      const { total, have } = coverage.get(d);
      return total > 0 && (total - have) / total > 0.02;
    });
    if (maxDays > 0) todo = todo.slice(0, maxDays);
    let filled = 0;
    let done = 0;
    for (const d of todo) {
      try {
        const m = await fetchNav(d);
        if (m.size) {
          putNav(db, [...m].map(([c, v]) => [c, d, v]));
          filled += m.size;
        }
        done++;
      } catch (e) {
        if (/上限|预算/.test(String(e.message))) break;
      }
    }
    log(`净值回补：中位数 ${med} 行 / 待补 ${todo.length} 天 / 补写 ${filled} 行`);
    return { todo: todo.length, done, filled, median: med };
  } finally {
    bindBudget(null);
    db.close();
  }
}

if (process.argv[1] && /backfill-nav\.mjs$/.test(process.argv[1])) {
  await backfillNav();
}
