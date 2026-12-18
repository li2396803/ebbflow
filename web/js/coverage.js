// @ts-check
/* ==========================================================================
   coverage：低覆盖区间的判定与端点回退
   --------------------------------------------------------------------------
   · 数据层的 coverage[i] ∈ [0,1]，按历史规模加权，缺权重时使用估算
   · <0.6 视为「低覆盖」：折线虚线 + 灰底；区间端点只允许在所选窗口内调整
   · 不做插值、不改数值：只是端点选择与视觉标注
   ========================================================================== */
export const LOW_COVERAGE = 0.6;

/** 取序列的 coverage（缺失返回 null，视为全覆盖） */
export function coverageOf(obj) {
  const c = obj && obj.coverage;
  return Array.isArray(c) && c.length ? c : null;
}

export function isLow(coverage, i) {
  if (!coverage) return false;
  const v = coverage[i];
  return typeof v === "number" ? v < LOW_COVERAGE : false;
}

// 期末最多回看一个常规周（与站点最近五个交易日的统计窗口一致）。
// 历史分类可能含已退市成员，连续多年低覆盖不能把当期数据替换成多年前的值。
const END_LOOKBACK = 5;

/**
 * 期初向区间内找首个达标日，期末只在最近五个交易日内向前找。
 * 找不到时保留原端点和低覆盖标记，不填值。显式缺净值仍交给消费方留空。
 * @param {number[]|null|undefined} coverage
 * @param {number} idx
 * @param {number} [fromIdx]
 * @param {number} [toIdx]
 */
export function effectiveIndex(coverage, idx, fromIdx = 0, toIdx = (coverage?.length ?? 0) - 1) {
  if (!coverage || idx < fromIdx || idx > toIdx || idx >= coverage.length || !isLow(coverage, idx)) return idx;
  const usable = i => Number.isFinite(coverage[i]) && coverage[i] >= LOW_COVERAGE;
  if (idx === fromIdx) {
    for (let i = idx + 1; i < Math.min(toIdx, coverage.length); i++) {
      // 窗口内只剩一个可用点时，不能让首尾同时变成它并显示虚假的 0%。
      if (usable(i)) return effectiveIndex(coverage, toIdx, fromIdx, toIdx) === i ? idx : i;
    }
  } else {
    const floor = Math.max(fromIdx + 1, idx - END_LOOKBACK);
    for (let i = idx - 1; i >= floor; i--) {
      if (usable(i)) return i;
    }
  }
  return idx;
}

/**
 * 连续低覆盖区段（绝对索引），用于虚线叠加与灰底 markArea。
 * @param {number[]|null|undefined} coverage
 * @param {number} a
 * @param {number} b
 * @returns {Array<[number, number]>}
 */
export function lowSpans(coverage, a, b) {
  if (!coverage) return [];
  const spans = [];
  let start = -1;
  const lo = Math.max(0, a);
  const hi = Math.min(b, coverage.length - 1);
  for (let i = lo; i <= hi; i += 1) {
    if (isLow(coverage, i)) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      spans.push([start, i - 1]);
      start = -1;
    }
  }
  if (start >= 0) spans.push([start, hi]);
  return spans;
}

/** 旧数据没有独立的净申购缺口。新数据的空数组表示该小类净申购可用。 */
export function pendingDates(entry, metric) {
  return (metric === "flow" ? entry?.pendingFlow : null) ?? entry?.pendingNav ?? [];
}

/** 只解释数据包明确标记的休市日，不根据交易日或份额自行推断。 */
export function closureNote(entries, range) {
  const dates = new Map();
  for (const entry of entries) {
    for (const date of entry?.navClosures ?? []) {
      if (date < range.from || date > range.to) continue;
      dates.set(date, dates.get(date) || pendingDates(entry, "flow").includes(date));
    }
  }
  return [...dates].map(([date, missing]) =>
    `${date} 纽约休市，159822 暂停申赎，无同日净值，相关分类当日规模留空。` +
    (missing ? "当日净申购无法核实。" : "官方份额未变，159822 当日净申购为零，其他成分照常计入。")
  ).join(" ");
}
