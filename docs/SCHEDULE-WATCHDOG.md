# 更新调度和独立补偿

GitHub Actions 在北京时间周一至周六 09:07 增加一次有条件的早间检查，保留周一至周五 23:17 预取和周一至周六 10:17 补齐。仓库配置默认关闭 Cloudflare 提前探测、外部派发和公网中转。手动更新保留原来的 `lookback`，新增的 `watchdog_slot` 请留空。

## 早间检查如何交接

未启用外部调度时，GitHub 在 09:07 先检查目标日、更新记录、运行队列及准确缓存键，再核实热缓存、数据库更新时间、预算和两家交易所的公开报表。任一条件无法确认、任务重跑或启动晚于 10:07 即跳过。每个端点只检查一次。唯一例外是深市 JSON 首页在取得 HTTP 响应前发生连接重置（`ECONNRESET`），可在同一个五秒预算内重试一次。收到 HTTP 响应后，无论是限流、重定向、读取中断还是数据异常都不重试。只有全部条件通过，才进入原有更新任务，抓取前再次核实缓存、预算和时段。预检故障不会让该班次直接运行完整更新。

仓库变量 `EBBFLOW_WATCHDOG_ENABLED=true` 时，原生 09:07 不再抓取。需要提前检查时，应在 Worker 同时启用 `EARLY_ENABLED` 与 `DISPATCH_ENABLED`。Worker 与 Actions 都以 GitHub 中实际执行的主任务为准，确认跳过的预检不会占用当天的抓取额度。关闭仓库变量即恢复原生早班。

## 为什么保留两轮常规调度

2026-12-04 至 12-17（北京时间，含首尾）的 [22 次定时运行](https://github.com/li2396803/ebbflow/actions/workflows/update.yml?query=event%3Aschedule)全部成功，创建至首任务启动只需 3–5 秒（中位 4 秒），至部署完成中位 3 分 49 秒。按当时的 10:00 和 23:00 计划，将每次创建与最近一个已过的计划时点比较，偏移中位约 5 小时 53 分。这是估算，不能据此断定某次运行对应哪个计划。同期 [schedule-probe](https://github.com/li2396803/schedule-probe/actions/workflows/tick.yml) 每五分钟的配置只产生 30 次运行，实际间隔中位约 9 小时 33 分。提高 cron 频率缺少可靠依据。

以 [#77](https://github.com/li2396803/ebbflow/actions/runs/50004292072) 和 [#78](https://github.com/li2396803/ebbflow/actions/runs/50139980942) 为例，两次分别在 15:50 和次日 03:35 左右创建。上午改到 10:17 的[提交](https://github.com/li2396803/ebbflow/commit/88e58dbcde9e55c2dcd252dde5432054a47ccae5)晚于上述样本。错峰可避开整点，但无法承诺准时。新版标题保留触发表达式，第一步记录 UTC 启动时刻。

[#78 的抓取日志](https://github.com/li2396803/ebbflow/actions/runs/50139980942/job/154609549628) 显示，12 月 17 日净值覆盖不足，交易轴停在 12 月 16 日。即使预取成功，交易日 T 的数据也可能尚未通过沪深覆盖和净值闸门。次日早间需检查上一交易日是否发布。

| 北京时间 | 原生调度 | 独立检查 | 允许补偿的情形 |
| --- | --- | --- | --- |
| 周一至周六上午 | 09:07 | 09:07、09:27、09:47 | 原生与外部提前检查择一。前一交易日的沪深官方数据已到，站点仍差一天 |
| 周一至周六上午 | 10:17 | 10:47 | 仍缺上一交易日，且本轮没有执行 |
| 周一至周五晚间 | 23:17 | 23:47 | 当天是交易日，未预取且尚未发布当天数据 |

提前检查先看最新成功任务、站点日期、缓存和运行状态。条件满足后向上交所 HTTPS 接口请求上一个交易日的完整份额表，再取深交所同日 ETF 历史规模首页和 XLSX。上交所返回的数据日、代码、数值须通过校验，行数至少 100 且必须等于官方总数，深交所须有正确报告、目标日期、分页、单位及 XLSX 文件类型和 ZIP 文件头。单请求最多 5 秒，拒绝重定向。任何一项不可用都不会提前派发。`09:00` 是本项目为 T+1 早间更新预留的等待值。实际发布时间因交易所而异。

提前检查仅判断数据是否可取。完整报表仍由 Actions 默认直连交易所，逐行验证日期和代码、核对官方总数及首页份额，经过现有覆盖、净值和审计判定后再发布。提前成功后，10:17 原生任务只在目标日、对应构建和质量报告均匹配、沪深各不少于 100 条、深市校验状态为 `ok`，且两套看板的沪、深和全市场规模均已覆盖目标日时跳过。其余情况保留正常补齐。晚间不因暂定数据额外提前派发。若运行失败、需要多日回补、发布信号不明或预算无法核实，保留原生调度并检查日志。外部触发也会受 GitHub 服务和运行器可用性影响。

## 判定依据与边界

- [交易日历](../ops/watchdog/calendar.mjs) 按[上交所 2026 年休市公告](https://www.sse.com.cn/disclosure/announcement/general/c/c_20251222_10802507.shtml)与[深交所 2027 年境内休市公告](https://www.szse.cn/disclosure/notice/general/t20261223_624535.html)维护，当前有效期截至 **2027-12-31**。每年按新公告在 `closed` 补充全部闭区间，再延长 `through`，保留原年以跨年回查。遇临时休市也需同步更新。超出区间或回查不到前交易日时，09:07、23:47 和外部补偿都停止，10:17 与 23:17 照常执行。周末调休仍按休市处理。
- `site/data/` 在 Git 中被忽略。读取 Pages 的 [meta.json](https://li2396803.github.io/ebbflow/data/meta.json) 与 [lastrun.json](https://li2396803.github.io/ebbflow/data/lastrun.json)，核对项目、初始化状态、`range.to`、`lastTradeDate`、`updatedAt` 和 `at`。数据库更新时间必须落在实际成功更新任务内。构站时间不能早于数据库更新时间或超出当前时钟容差，允许同库后续独立 Pages 重建。#78 的工件中这两个时间分别为 19:38:05 和 19:39:39 UTC。最新交易日来自现有数据管道，补偿不会放宽入轴标准。
- 检查最近 72 小时的 `update.yml` 记录，超过 100 条、历史缺失、主分支最近一次失败或近期已结束任务时不发起补偿。额外按五种未完成状态检查各分支更早的排队、运行或等待审批任务。Worker 只读状态，不读取 Tushare 凭据或数据库内容。
- 同一北京日期和时段，Cloudflare SQLite Durable Object 在 POST 前以唯一键持久占位。即使 GitHub 超时或返回错误，仍保留占位，不自动重发。只向本仓库的 `update.yml` 发送 `ref=master`、`lookback=15` 和 `watchdog_slot=YYYY-MM-DD:early`、`:am` 或 `:pm`。提前探测与 10:47 补偿共用 `:am` 占位。
- 进入原有 `daily-data-update` 串行队列后再次核查。仅允许首次尝试。提前触发仅在北京时间 09:07–10:07 内启动抓取，原有补偿仅在原定时点后 30–90 分钟内启动。原生 cron 迟到时，只有同一时段的补偿成功且发布信息与之匹配才跳过，早间还须达到目标交易日。10:17 和 23:17 遇读取故障仍正常执行。并发查询与 GitHub 接收请求之间仍可能有极短竞态，串行复查用于阻止重复抓取。
- 只接受与上次实际成功更新对应的缓存键、库内更新时间及 `historyComplete`，拒绝种子库或空库启动。按 `lib/tushare.mjs` 的 **UTC** 日计数检查剩余额度。更新仍限 150 次/分钟、4,200 次/轮和 6,000 次/日。独立进程 `reconcile` 未绑定 SQLite 计数，按每轮上限 800 预留，要求 `已用 + 4200 + 800 × (当日已完成轮数 + 1) ≤ 6000`。当日失败、重跑、跨 UTC 日或计数异常均不自动补偿。此估算仅覆盖本工作流，无法核算其他程序共用凭据的用量。

## 验证、部署与回滚

1. 在仓库根目录使用 Node 22.5 或更新版本执行 `npm ci` 和 `node --test tests/watchdog.test.mjs`。离线测试以 SQLite 模拟占位、缓存、限流，使用真实深交所历史样本和模拟沪市数据。测试通过不代表目标 Cloudflare 账户已连通交易所。
2. 确认主分支含配套的 `update.yml` 和 `preflight.mjs`。在 `ops/watchdog/` 用已登录目标账号的 Wrangler 执行 `wrangler deploy --dry-run` 和 `wrangler deploy`。保留 `workers_dev=false` 和 `preview_urls=false`，定时器不需要公开网址。使用 [Wrangler 配置](https://developers.cloudflare.com/workers/wrangler/configuration/) 中的 SQLite Durable Object `Slots`、绑定 `SLOTS`、迁移 `v1` 和[三条 UTC 触发器](https://developers.cloudflare.com/workers/configuration/cron-triggers/)。单独上传模块文件也必须设置这些绑定与定时器。
3. 先保持 `DISPATCH_ENABLED="false"`，按需用 `wrangler secret put GITHUB_TOKEN` 设置仅限本仓库的 Actions 读取令牌。将 `EARLY_ENABLED` 设为字符串 `"true"` 后重新部署，使用 `wrangler tail` 核对早间结果。`exchange-pending` 表示交易所资料尚不可确认，`would-dispatch` 表示只读检查通过。Worker 不需要 Tushare 密钥。
4. 开启自动补偿时，在仓库 Actions Variables 设置 `EBBFLOW_WATCHDOG_ENABLED=true`，把 Worker 的 `GITHUB_TOKEN` 换为仅限本仓库的 Actions 读写令牌。将本地 Wrangler 配置的 `DISPATCH_ENABLED` 改为字符串 `"true"` 再部署，启用值和令牌都不提交。按[GitHub 调度接口](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)核对日志，`dispatched` 仅表示请求已被接受。确认 Actions 的预检、缓存与预算校验、数据更新和 Pages 发布均成功。
5. 只停提前探测时将 `EARLY_ENABLED` 改回 `"false"` 再部署。停全部派发时先取消仓库开关，再以默认配置部署并撤销写入令牌。开关不追溯取消正在抓取的任务。保留 SQLite 占位。

## 可选的深交所只读中转

保持 Actions 直连是默认选择。若未来明确启用中转，才需要以下两项配置。

- Worker 使用 `workers_dev=true`，保留名称 `ebbflow-watchdog` 和 SQLite 绑定。用 `wrangler secret put EBBFLOW_RELAY_TOKEN` 设置独立的 32 字节随机密钥，编码为 64 个小写十六进制字符。不要复用 GitHub 或数据服务令牌。
- 仓库 Actions Secrets 存入同名密钥和 `EBBFLOW_RELAY_ORIGIN`，后者须为 `https://ebbflow-watchdog.<账户子域>.workers.dev`，无端口、路径、查询参数或末尾斜杠。

工作流仅向“增量更新数据”步骤传入这些可选参数。两项均为空时默认直连。

只支持带 `Authorization: Bearer <密钥>` 的 `GET /v1/szse/YYYY-MM-DD/metadata.json` 和同日期的 `report.xlsx`。仅限最近 14 个自然日内且已过 T+1 北京时间 09:00 的已知交易日。公网请求不能指定上游地址或附加参数，也不能发起工作流。拒绝跳转。每个日期和文件五分钟内最多向交易所请求一次，所有文件与内部探测合计每小时最多 30 次。交易所返回 401、403、429 会暂停该交易所一小时。文件响应保留真实抓取时间，客户端仍复核原始报表。配置错误、中转不可用或上游明确拒绝时，不切换出口重试。移除两项凭据、关闭公网路由即可回到默认直连。

## 从 GitHub 部署 Cloudflare

[Cloudflare Worker](../.github/workflows/cloudflare.yml) 工作流对 PR 只做测试、Wrangler 试构建和归档。在 master 上合入 Worker 更新或从 Actions 人工执行时，会检查 Actions 中的 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`。令牌应限制到目标账户和所需的 Worker 权限。缺少配置时不会发布。构建通过与实际发布分开记录。

部署默认启用早间检查并关闭自动派发，Worker 没有公开入口。若要派发，同时设置仅此仓库的 Actions 读写令牌 `EBBFLOW_WATCHDOG_TOKEN`（Actions Secret）和 `EBBFLOW_WATCHDOG_ENABLED=true`（Actions Variable），再执行工作流。部署时用仅限当前进程的临时文件将前者写为 Worker Secret `GITHUB_TOKEN`。该凭据与任务自身的临时令牌相互独立。部署完成后回读云端定时器校验。撤销权限时应在账户中撤销令牌，Wrangler 更新会保留未在配置中提及的旧密钥。
