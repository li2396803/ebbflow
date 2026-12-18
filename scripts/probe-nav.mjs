// 无凭据读取公开历史净值。只报告格式和对照结果，不写数据库。
import { openDb, tradingDates } from "../lib/db.mjs";
const db = openDb();
const date = tradingDates(db).at(-1);
for (const code of ["513050","159941","513500"]) {
  const url = new URL("https://api.fund.eastmoney.com/f10/lsjz");
  url.search = new URLSearchParams({fundCode:code,pageIndex:"1",pageSize:"10",endDate:date});
  try {
    const r = await fetch(url, { redirect:"error", signal:AbortSignal.timeout(8000),
      headers:{ Accept:"application/json", Referer:"https://fundf10.eastmoney.com/jjjz_"+code+".html" } });
    console.log("FUND F10",code,r.status,r.headers.get("content-type"));
    if ([401,403,429].includes(r.status)) break;
    if (!r.ok) continue;
    const data = await r.json(), rows = data?.Data?.LSJZList ?? [];
    console.log("FUND NAV",code, Object.keys(data.Data ?? {}),JSON.stringify(rows[0]), rows.length);
    const history = db.prepare("SELECT nav FROM nav WHERE code=? AND date=?");
    console.log("FUND MATCH",code,JSON.stringify(rows.map(x=>[x.FSRQ,x.DWJZ,history.get(code,x.FSRQ)?.nav])));
  } catch(e) {console.log("FUND ERROR",code,e.cause?.code || e.name);}
  await new Promise(resolve=>setTimeout(resolve,600));
}
db.close();
