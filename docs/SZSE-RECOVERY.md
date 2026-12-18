# 深交所官方份额恢复：实测、验收与运行

## 本次找到的可用渠道

2026-12-18 北京时间中午，正常 HTTPS 请求成功取得深交所的 ETF 历史规模报表。
官方页面：<https://www.szse.cn/market/fund/volume/etf/index.html>。

完整报表使用：

```text
https://www.szse.cn/api/report/ShowReport?SHOWTYPE=xlsx&CATALOGID=scsj_fund_jjgm&TABKEY=tab1&jjlb=ETF&txtStart=YYYY-MM-DD&txtEnd=YYYY-MM-DD
```

官方网页自身的 JSON 数据路径为 `/api/report/ShowReport/data`，相同目录
`scsj_fund_jjgm` 和 `jjlb=ETF`。JSON 首页可用于核对 `metadata.recordcount`，
完整 XLSX 一次取齐，避免历史接口 40 页、1105 基金列表快照 55 页的连续请求。

本次请求没有使用验证码绕过、IP 轮换或关闭 TLS 校验。当前执行环境可达不代表所有
GitHub Runner 或国内网络都可达；HTTP 403/429 会明确记录并停止本轮请求。

## 日期和单位的实证

历史 JSON 中 `size_date` 为真实数据日期，`cols.current_size` 为
`基金规模<br>(万份)`；XLSX 实际表头为 `日期 / 基金代码 / 基金简称 / 基金规模(份)`。
XLSX 的份额除以 10,000 后才进入内部万份字段。未知单位、错日、重复代码、坏数值均拒绝。

例如 2026-12-17 的 158000：XLSX 为 21,925,835 份，即 2,192.5835 万份；
JSON 显示 2,192.58 万份。两种格式精度不同，抽样核对允许 JSON 两位小数的舍入差，
不能将份与万份直接比较。

官方元数据同时说明 T 日晚间的规模仅供参考，应以 T+1 早间更新为准。
生产恢复不再通过 1105 的报告日推算上一交易日；在线采集采用项目的发布宽限判断，
并保留最新日期的后续复核，避免把晚间暂定数永久固定。宽限时间不是交易所承诺的发布时间。

## 已保存的真实官方数据

| 数据日期 | 官方 JSON 声明条数 | XLSX 唯一代码数 | 结果 |
| --- | ---: | ---: | --- |
| 2026-12-10 | 781 | 781 | 日期与条数一致 |
| 2026-12-11 | 781 | 781 | 日期与条数一致 |
| 2026-12-14 | 781 | 781 | 日期与条数一致 |
| 2026-12-15 | 782 | 782 | 日期与条数一致 |
| 2026-12-16 | 784 | 784 | 日期与条数一致 |
| 2026-12-17 | 784 | 784 | 日期与条数一致 |

原 `data/quality.json` 的五日窗口为 12/10、11、14、15、16，对应官方归档共 3,909 条；
加上 12/17 共 4,693 条。这些是完整官方报表行数，不能等同于原报告中行业分类范围内的
3,801 条 Tushare 预期单源记录。两源是否一致必须逐日期、逐代码比较。

`data/szse/YYYY-MM-DD.json` 保存归一化数据；`data/szse/raw/` 保存原始 XLSX、
官方 JSON 首页元数据及请求收据。每个 feed 包含原始 SHA-256、源单位、抓取时间、
下载 URL 和总条数。原始文件重复下载的 ZIP 时间戳可能不同，所以哈希可能变化；
相同日期重下载还需比较解析后的数据。本次 12/17 的两次独立下载解析结果完全相同。

## 生产行为

- Tushare 继续提供日常份额与连续性兜底；官方请求失败不删除或改标 Tushare。
- 本地 feed 先与保存的 XLSX 重新解析结果比对；旧版无来源凭证的快照只记诊断，不自动升格。
- 官方写入必须包含数据库中该日全部已知深市基金代码。只有 100 条的残缺响应不能令
  其余 Tushare 行退出聚合。
- 在线按最近五个已知交易日补缺，所有深交所请求共用默认 24 秒预算；每日报表至多 12 秒。
- `SZSE=0` 禁用所有在线深交所请求，仍能消费经核验的本地文件。
- 每次尝试写入 `sources.szse.attempts`，包括失败类型、耗时、实际数据日、条数及可用的来源哈希。
- `share` 仍维持原先的优先来源设计，不新增数据库迁移。独立交叉校验读取实时 Tushare；
  无实时 Tushare 时不能宣称双源验证通过。

## 使用

安装更新后的依赖：

```bash
npm ci
npm test
```

网络能正常访问官方报表时：

```bash
npm run szse -- 2026-12-17
```

该命令明确指定交易日、先读官方首页总条数，再取得 XLSX；两次请求共享
`SZSE_BUDGET_MS`（默认 30 秒）。不再从旧数据库推测数据日期。

正常浏览器可以下载官方报表、程序请求被拒时，可以保留官方原文件后离线导入：

```bash
npm run szse -- 2026-12-17 --file /path/to/report.xlsx --metadata /path/to/page1.json
```

若没有 JSON 首页元数据，可用 `--expected-count N` 明确提供从官方报表页核对的完整条数。
它会标记为调用者提供的覆盖基准，不会冒称已验证了官方 JSON 总数。
文件写入成功后，提交 `data/szse/YYYY-MM-DD.json` 和对应 `data/szse/raw/YYYY-MM-DD.xlsx`，
云端才能消费；脚本本身不进行 Git 提交或推送。

只读检测当前出口：

```bash
npm run szse:probe -- --date 2026-12-17 --output .run/szse-probe
```

使用已经配置的 Tushare 凭证，独立核对原质量报告五日窗口：

```bash
node scripts/verify-szse-recovery.mjs --output .run/szse-recovery-verification.json
```

后者不修改生产数据库或 `quality.json`。退出码 0 表示五日分类范围内两源完整覆盖、公共记录处于现有容差内，
1 表示存在需要处理的差异，2 表示无法完成校验。不可用状态不会改写为成功。

## CI 与上线判断

原有 CI 在 Linux 和 Windows 执行完整离线测试。新增 `SZSE official download diagnostic`
工作流执行一次限时官方下载，并在同仓库 PR/手动运行时使用已有 `TUSHARE_TOKEN` 做独立比较。
结果及原文件保存在 `szse-official-probe` artifact。该网络诊断允许失败而不阻塞离线 CI；
**工作流显示绿色不能单独证明数据源恢复，必须读取 `result.json` 与 `cross-validation.json`。**

合并后仍需运行正常 update/reconcile，并检查生产 `quality.json` 的逐日 `perSource.szse.codes`
与公共代码数。未经实际生产重算，不应把原有覆盖为零的报告手工改为成功。

## GitHub 实际验收结果（2026-12-18）

提交 `2b8103f` 的 [Linux/Windows CI](https://github.com/li2396803/ebbflow/actions/runs/50225703030)
均通过：原有测试 50 通过、2 因空库跳过，新增 SZSE 测试 69 通过，构建与类型检查通过。
6 份原始文件也在隔离的内存数据库中成功验收入库，共 4,693 条，未改生产数据。

[独立诊断运行](https://github.com/li2396803/ebbflow/actions/runs/50225702766) 的实际内容如下：

- GitHub Runner 的 Node 官方下载失败：`NETWORK_ERROR / ETIMEDOUT`，耗时 2,722 毫秒，
  没有 HTTP 状态码。这是网络连接失败，不能写成 403 拒绝，也不能因为步骤呈绿色而称为成功。
- GitHub 使用仓库已有 Tushare 凭证，成功查询五日数据，与本 PR 保存的官方原始报表独立比较。
- 原质量报告中的 3,801 条预期 Tushare 单源记录，全部找到同日同代码的官方记录，数值全部一致。
- 另有 3 条仅官方有值，因此总体保留 `unavailable`、对应两日为 `incomplete`，没有伪报全量通过。

| 日期 | 官方全报表 | Tushare 深市记录 | 分类范围内公共记录 | 完全一致 | 仅官方有值 |
| --- | ---: | ---: | ---: | ---: | --- |
| 2026-12-10 | 781 | 781 | 760 | 760 | 无 |
| 2026-12-11 | 781 | 781 | 760 | 760 | 无 |
| 2026-12-14 | 781 | 781 | 760 | 760 | 无 |
| 2026-12-15 | 782 | 781 | 760 | 760 | 158060 |
| 2026-12-16 | 784 | 782 | 761 | 761 | 158091、158110 |

以上缺项只说明本次 Tushare 查询没有对应记录，不据此推断交易所或 Tushare 数值错误。
原始诊断输出保存在 [result.json](evidence/szse-recovery-2026-12-18/result.json) 和
[cross-validation.json](evidence/szse-recovery-2026-12-18/cross-validation.json)，可追溯到该工作流 artifact。

当前执行环境的正常出网使用平台已有代理配置，GitHub Runner 的路径可能不同。
诊断额外提供一次相同 URL 的 IPv4 curl 对照：仅 Node 连接失败时运行，最多 15 秒，无重试，
保留证书验证、不跟随重定向；HTTP 403/429 不触发额外请求。此对照只输出证据，不自动切换生产传输。

云端直接访问不通时，可用已验证可达的环境执行显式日期发布，提交归档后由云端正常 update/reconcile 消费。
这恢复的是「官方文件独立校验 + Tushare 日常兜底」；持续每日恢复仍需让可达采集环境按日运行发布命令。
