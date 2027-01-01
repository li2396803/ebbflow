// 逐条核对沪深交易所上市公告。上市以生效日计，主动管理 ETF 仅参与全市场。
// 清算使用管理人披露的清算首日。终止上市日以交易所公告为准，不回推清算起点。
// https://www.sse.com.cn/disclosure/dealinstruc/suspension/fund/
import { inLiquidation } from "./liquidation.mjs";

function listing(code, name, sub, listed, notice) {
  const market = code.startsWith("5") ? "SH" : "SZ";
  const url = market === "SH"
    ? `https://www.sse.com.cn/disclosure/announcement/listing/c/c_${notice}.shtml`
    : `https://www.szse.cn/disclosure/notice/fund/t${notice}.html`;
  return { code, name, market, sub, listed, url };
}

export const roster = [
  listing("158900", "南方均衡配置主动管理ETF", null, "2026-11-23", "20261118_623934"),
  listing("158901", "富国价值优选量化选股主动管理ETF", null, "2026-11-23", "20261118_623932"),
  listing("158902", "大成红利智选主动管理ETF", null, "2026-11-23", "20261118_623936"),
  listing("158903", "鹏华价值臻选主动管理ETF", null, "2026-11-23", "20261118_623933"),
  listing("158905", "工银瑞信红利主动管理ETF", null, "2026-11-23", "20261118_623929"),
  listing("158906", "华宝均衡精选主动管理ETF", null, "2026-11-23", "20261118_623935"),
  listing("158907", "国泰鑫汇均衡收益主动管理ETF", null, "2026-11-23", "20261118_623931"),
  listing("158908", "天弘均衡量化选股主动管理ETF", null, "2026-11-23", "20261118_623930"),
  listing("158909", "建信均衡优选主动管理ETF", null, "2026-11-23", "20261118_623937"),
  listing("581000", "摩根大盘成长主动管理ETF", null, "2026-11-23", "20261120_10838298"),
  listing("581010", "汇添富均衡策略智选主动管理ETF", null, "2026-11-23", "20261120_10838284"),
  listing("581020", "华安均衡慧选主动管理ETF", null, "2026-11-23", "20261120_10838300"),
  listing("581030", "华夏质量甄选主动管理ETF", null, "2026-11-23", "20261120_10838290"),
  listing("581050", "易方达品质均衡主动管理ETF", null, "2026-11-23", "20261120_10838287"),
  listing("581060", "永赢景气均衡主动管理ETF", null, "2026-11-23", "20261120_10838283"),
  listing("581070", "平安红利景气主动管理ETF", null, "2026-11-23", "20261120_10838296"),
  listing("581080", "招商价值智选主动管理ETF", null, "2026-11-23", "20261120_10838292"),
  listing("581090", "华泰柏瑞价值精选主动管理ETF", null, "2026-11-23", "20261120_10838294"),
  listing("526080", "东财恒生生物科技ETF", "港股医药", "2026-11-24", "20261123_10838762"),
  listing("562710", "鹏华上证综合增强策略ETF", "A股全指", "2026-11-24", "20261123_10838760"),
  listing("158088", "博时创业板电池ETF", "电力设备", "2026-11-26", "20261123_623991"),
  listing("562690", "华夏中证畜牧养殖产业ETF", "农林牧渔", "2026-12-01", "20261130_10839456"),
  listing("561860", "大成中证银行ETF", "银行", "2026-12-03", "20261202_10839726"),
  listing("561270", "鹏华中证家电龙头ETF", "家用电器", "2026-12-04", "20261203_10839805"),
  listing("526020", "华泰柏瑞恒生港股通汽车主题ETF", "港股汽车", "2026-12-14", "20261211_10840529"),
  listing("562630", "易方达中证全指通信设备ETF", "通信", "2026-12-14", "20261211_10840531"),
  listing("560430", "中银证券中证A500ETF", "中证A500", "2026-12-15", "20261214_10840781"),
  listing("158060", "长城创业板金融科技ETF", "金融科技", "2026-12-16", "20261211_624349"),
  listing("158091", "汇添富创业板电池ETF", "电力设备", "2026-12-17", "20261214_624394"),
  listing("158110", "天弘中证全指通信设备ETF", "通信", "2026-12-17", "20261214_624393"),
  listing("562210", "华宝中证光伏产业ETF", "电力设备", "2026-12-17", "20261216_10840991"),
  listing("588490", "泰康中证科创创业人工智能ETF", "人工智能", "2026-12-18", "20261217_10841096"),
  listing("589610", "华夏上证科创板芯片ETF", "半导体芯片", "2026-12-21", "20261218_10841256"),
  listing("589910", "易方达上证科创板半导体材料设备主题ETF", "半导体芯片", "2026-12-21", "20261218_10841245"),
  listing("158015", "银华中证全指红利质量ETF", "质量策略", "2026-12-24", "20261221_624481"),
  listing("158016", "嘉实中证工业有色金属主题ETF", "有色金属", "2026-12-24", "20261221_624482"),
  listing("158109", "南方创业板成长ETF", "成长策略", "2026-12-24", "20261221_624483"),
  listing("562100", "永赢中证工程机械主题ETF", "机械设备", "2026-12-24", "20261223_10841929"),
  listing("562220", "富国恒生A股电网设备ETF", "电力设备", "2026-12-24", "20261223_10841930"),
  listing("562790", "华宝中证新能源金属50ETF", "有色金属", "2026-12-24", "20261223_10841931"),
  listing("158077", "广发中证港股通内地金融ETF", "港股金融", "2026-12-28", "20261223_624517"),
  listing("158092", "招商创业板电池ETF", "电力设备", "2026-12-31", "20261228_624569"),
  listing("158102", "南方中证细分化工产业主题ETF", "基础化工", "2026-12-31", "20261228_624568"),
  {
    code: "530080", name: "天弘上证180ETF", market: "SH", sub: "大盘宽基",
    liquidation: "2026-11-16", delisted: "2026-12-31",
    url: "https://www.sse.com.cn/disclosure/announcement/listing/c/c_20261230_10842834.shtml",
    liquidationUrl: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2026-12-17/530080_20261217_YD2Y.pdf",
  },
  {
    code: "159528", name: "富国中证国有企业改革ETF", market: "SZ", sub: "央国企改革",
    liquidation: "2026-11-20", delisted: "2026-11-30",
    url: "https://www.szse.cn/disclosure/notice/fund/t20261125_624042.html",
    liquidationUrl: "https://static.cninfo.com.cn/finalpage/2026-11-25/1225685769.PDF",
  },
  {
    code: "563280", name: "富国MSCI中国A50互联互通增强策略ETF", market: "SH", sub: "大盘宽基",
    liquidation: "2026-11-25",
    url: "https://wap.fullgoal.com.cn/wbs-file/fund_report/20261125/CN_50100000_563280_FC020010_20260002.pdf",
  },
  {
    code: "512970", name: "平安中证粤港澳大湾区发展主题ETF", market: "SH", sub: "区域发展",
    liquidation: "2026-12-07",
    url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2026-12-04/512970_20261204_RW2T.pdf",
  },
  {
    code: "159895", name: "易方达中证物联网主题ETF", market: "SZ", sub: "云计算与数据",
    liquidation: "2026-12-22", delisted: "2026-12-22",
    url: "https://www.szse.cn/disclosure/notice/fund/t20261217_624452.html",
    liquidationUrl: "https://static.cninfo.com.cn/finalpage/2026-12-17/1225729732.PDF",
  },
  {
    code: "512360", name: "平安MSCI中国A股国际ETF", market: "SH", sub: "大盘宽基",
    liquidation: "2026-12-31",
    url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2026-12-30/512360_20261230_S3P4.pdf",
  },
];

const byCode = new Map(roster.map(r => [r.code, r]));

// 上市日只用于派生指标。公告优先；名录日期不合法或与更早的收盘行情冲突时，
// 不凭这一列抹掉可能属于旧代码的历史。按 (code,date) 索引查，不在逐日内层查库。
export function listingDates(db) {
  const dates = new Map();
  const rows = db.prepare(`
    SELECT f.code, f.list_date AS listed FROM fund f
    WHERE f.list_date IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM quote q WHERE q.code=f.code AND q.date<f.list_date AND q.close>0
    )
  `).all();
  for (const { code, listed } of rows) {
    if (/^(19|20)\d{2}-\d{2}-\d{2}$/.test(listed) && Number.isFinite(Date.parse(listed)) &&
        new Date(listed).toISOString().slice(0, 10) === listed) dates.set(code, listed);
  }
  for (const { code, listed } of roster) if (listed) dates.set(code, listed);
  return dates;
}

// 交易所可能提前一天列出募集份额。原始快照与全市场存量仍按披露统计，
// 小类和单只交易指标从上市日起生效，清算后仅保留历史贡献。
export function withdrawn(code, date) {
  const from = byCode.get(code)?.liquidation;
  return (from != null && date >= from) || inLiquidation(code, date);
}

export function outsideListing(code, date, listDate) {
  const listed = byCode.get(code)?.listed ?? listDate?.get(code);
  return (listed != null && date < listed) || withdrawn(code, date);
}
