// @ts-check
import { pendingDates } from "./coverage.js";

/** 交易日轴的首尾必须显示日。自动抽样会把中间日期（例如 12/4）留作最右刻度。 */
export function dateTicks(dates, start = 0, end = dates.length - 1) {
  const withYear = dates[start]?.slice(0, 4) !== dates[end]?.slice(0, 4);
  return {
    showMinLabel: true,
    showMaxLabel: true,
    hideOverlap: true,
    formatter: (value) => {
      const s = String(value ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
      const [, m, d] = s.split("-");
      return withYear ? s : Number(m) + "/" + Number(d);
    },
  };
}

/** 图例和端点标签只反映所选交易日，缺值不取窗口外的数据代替。 */
export function endpointValue(values, index) {
  const value = values?.[index];
  return Number.isFinite(value) ? value : null;
}

/** 主图按完整日历缩放，“其他”的第一个值必须与第一个交易日对齐。 */
export function sumAlignedSeries(dates, series, metric, subs) {
  const values = new Array(dates.length).fill(null);
  const pending = new Set();
  for (const s of series) {
    for (const date of pendingDates(subs?.[s.name], metric)) pending.add(date);
    const raw = s[metric] ?? [];
    for (let i = 0; i < Math.min(raw.length, dates.length); i++) {
      if (Number.isFinite(raw[i])) values[i] = (values[i] ?? 0) + raw[i];
    }
  }
  for (let i = 0; i < dates.length; i++) if (pending.has(dates[i])) values[i] = null;
  return { values, pending };
}
