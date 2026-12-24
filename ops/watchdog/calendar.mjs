// 每年按境内交易所休市公告补齐。仅在已核实的闭区间内将未休市的周一至周五视为交易日。
// https://www.sse.com.cn/disclosure/announcement/general/c/c_20251222_10802507.shtml
// https://www.sse.com.cn/disclosure/announcement/general/c/c_20261223_10841920.shtml
// https://www.szse.cn/disclosure/notice/general/t20261223_624535.html
export const calendar = {
  from: "2026-01-01",
  through: "2027-12-31",
  closed: [
    ["2026-01-01", "2026-01-03"], ["2026-02-15", "2026-02-23"],
    ["2026-04-04", "2026-04-06"], ["2026-05-01", "2026-05-05"],
    ["2026-06-19", "2026-06-21"], ["2026-09-25", "2026-09-27"],
    ["2026-10-01", "2026-10-07"],
    ["2027-01-01", "2027-01-03"], ["2027-02-05", "2027-02-13"],
    ["2027-04-03", "2027-04-05"], ["2027-05-01", "2027-05-05"],
    ["2027-06-09", "2027-06-09"], ["2027-09-15", "2027-09-15"],
    ["2027-10-01", "2027-10-07"],
  ],
};

export function validDate(d) {
  if (typeof d !== "string" || !/^\d{4}-\d\d-\d\d$/.test(d)) return false;
  const t = Date.parse(d);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d;
}

export function trading(d, c = calendar) {
  if (!validDate(c.from) || !validDate(c.through) || !validDate(d) || d < c.from || d > c.through ||
      !Array.isArray(c.closed) || !c.closed.length ||
      !c.closed.every(([a, b]) => validDate(a) && validDate(b) && c.from <= a && a <= b && b <= c.through)) {
    throw Error("calendar-unknown");
  }
  const weekday = new Date(d).getUTCDay();
  return weekday >= 1 && weekday <= 5 && !c.closed.some(([a, b]) => a <= d && d <= b);
}

export function previous(d) {
  for (let i = 1; i <= 20; i++) {
    const day = new Date(Date.parse(d) - i * 86400000).toISOString().slice(0, 10);
    if (trading(day)) return day;
  }
  throw Error("calendar-gap");
}
