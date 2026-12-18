# SZSE report fixtures

`szse-history-2026-12-17.xlsx` is an unchanged public SZSE ETF history report downloaded on 2026-12-18 from:

https://www.szse.cn/api/report/ShowReport?SHOWTYPE=xlsx&CATALOGID=scsj_fund_jjgm&TABKEY=tab1&jjlb=ETF&txtStart=2026-12-17&txtEnd=2026-12-17

- SHA-256: `97b6a312989dd40dc741c98a1a7bfa364138fd953b8846fb653ee0c66868367f`
- 784 data rows; all dates are 2026-12-17.
- Original header unit: 基金规模(份). The JSON page for the same query uses 万份 and rounds to two decimals.

Every `szse-report-*.xlsx` file is a small synthetic test workbook with inline string cells and two data rows. These include deliberately invalid dates, units, duplicate codes and numbers. They are never production market data or official source evidence. They exercise parser rejection and unit conversion without network access or a workbook-writing dependency at test time.
