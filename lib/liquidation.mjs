// 仅处理经基金公告核实的历史区间。起点取进入清算的首日，不能用停牌、
// 缺失净值或终止上市时间倒推。上限为本次历史核查截止日，防止误伤复用代码。
// 仅用于派生成分池，原始份额、交易日轴和交易所快照完整性检查仍按原口径。
export const REVIEWED_THROUGH = "2023-03-24";
export const LIQUIDATIONS = [
  { code: "516870", from: "2021-11-05", url: "https://static.cninfo.com.cn/finalpage/2021-12-21/1211975706.PDF" },
  { code: "510690", from: "2021-12-18", url: "https://www.cib-fund.com.cn/upload/pdf/1642420905805-xysz180jrjyxkfszszqtzjjqsbg.pdf" },
  { code: "512350", from: "2021-12-25", url: "https://static.cninfo.com.cn/finalpage/2022-03-15/1212571722.PDF" },
  { code: "510860", from: "2021-12-30", url: "https://static.cninfo.com.cn/finalpage/2022-03-11/1212542631.PDF" },
  { code: "517060", from: "2022-02-19", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2022-03-21/517060_20220321_1_ragssCAs.pdf" },
  { code: "515690", from: "2022-03-11", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2022-04-25/515690_20220425_1_upiFRTBJ.pdf" },
  { code: "515830", from: "2022-04-01", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2022-06-14/515830_20220614_1_qQKJJk7P.pdf" },
  { code: "515820", from: "2022-09-30", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2023-03-16/515820_20230316_3A7E.pdf" },
  { code: "516680", from: "2022-09-30", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2022-11-28/516680_20221128_SN76.pdf" },
  { code: "512780", from: "2022-10-20", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2022-10-19/512780_20221019_1_hPKCzzUT.pdf" },
  { code: "512610", from: "2022-11-01", url: "https://static.cninfo.com.cn/finalpage/2022-12-05/1215277430.PDF#page=3" },
  { code: "561150", from: "2022-11-16", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2022-12-06/561150_20221206_CTF7.pdf#page=2" },
  { code: "510220", from: "2022-11-21", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2022-12-09/510220_20221209_GBV1.pdf#page=2" },
  { code: "510440", from: "2022-11-25", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2022-12-21/510440_20221221_ZWW2.pdf" },
  { code: "512920", from: "2022-12-07", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2023-01-09/512920_20230109_4HF2.pdf" },
  { code: "511310", from: "2023-01-03", url: "https://static.cninfo.com.cn/finalpage/2023-01-20/1215676461.PDF#page=15" },
  { code: "515870", from: "2023-01-17", url: "https://static.cninfo.com.cn/finalpage/2023-01-16/1215620911.PDF#page=1" },
  { code: "512590", from: "2023-02-01", url: "https://static.cninfo.com.cn/finalpage/2023-04-07/1216348229.PDF" },
  { code: "515510", from: "2023-02-01", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2023-02-01/515510_20230201_U8MM.pdf" },
  { code: "517780", from: "2023-02-01", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2023-04-15/517780_20230415_IDSD.pdf" },
  { code: "513680", from: "2023-02-02", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2023-03-10/513680_20230310_D46U.pdf" },
  { code: "515500", from: "2023-02-02", url: "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2023-02-02/515500_20230202_NBAZ.pdf#page=2" },
];

const starts = new Map(LIQUIDATIONS.map(({ code, from }) => [code, from]));
export function inLiquidation(code, date) {
  if (date > REVIEWED_THROUGH) return false;
  const start = starts.get(code);
  return start != null && date >= start;
}
