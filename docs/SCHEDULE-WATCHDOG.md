# 更新调度和独立补偿

当前配置未部署，两个触发开关默认关闭。合并工作流只会将北京时间周一至周五的晚间预取从 23:00 移到 23:17，保留周一至周六的 10:17 早间补抓，每周仍有 11 个时点。手动更新保留原来的 `lookback`，新增的 `watchdog_slot` 请留空。

## 为什么保留两轮

2026-12-04 至 12-17（北京时间，含首尾）的 [22 次定时运行](https://github.com/li2396803/ebbflow/actions/workflows/update.yml?query=event%3Aschedule)全部成功，创建至首任务启动只需 3–5 秒（中位 4 秒），至部署完成中位 3 分 49 秒。按当时的 10:00 和 23:00 计划，将每次创建与最近一个已过的计划时点比较，偏移中位约 5 小时 53 分。这是估算，不能据此断定某次运行对应哪个计划。同期 [schedule-probe](https://github.com/li2396803/schedule-probe/actions/workflows/tick.yml) 每五分钟的配置只产生 30 次运行，实际间隔中位约 9 小时 33 分。提高 cron 频率缺少可靠依据。

以 [#77](https://github.com/li2396803/ebbflow/actions/runs/50004292072) 和 [#78](https://github.com/li2396803/ebbflow/actions/runs/50139980942) 为例，两次分别在 15:50 和次日 03:35 左右创建。上午改到 10:17 的[提交](https://github.com/li2396803/ebbflow/commit/88e58dbcde9e55c2dcd252dde5432054a47ccae5)晚于上述样本。错峰可避开整点，但无法承诺准时。新版标题保留触发表达式，第一步记录 UTC 启动时刻。

[#78 的抓取日志](https://github.com/li2396803/ebbflow/actions/runs/50139980942/job/154609549628) 显示，12 月 17 日净值覆盖不足，交易轴停在 12 月 16 日。即使预取成功，交易日 T 的数据也可能尚未通过沪深覆盖和净值闸门。次日早间需检查上一交易日是否发布。

| 北京时间 | 原生调度 | 独立检查 | 允许补偿的情形 |
| --- | --- | --- | --- |
| 周一至周六上午 | 10:17 | 10:47 | 仍缺上一交易日，且本轮没有执行 |
| 周一至周五晚间 | 23:17 | 23:47 | 当天是交易日，未预取且尚未发布当天数据 |

独立补偿适用于原生任务迟迟未创建的情况。若已有任务成功但数据暂未齐全，等待后续正常补数。若运行失败、需要多日回补、发布信号不明或预算无法核实，保留原生调度并检查日志。外部触发也会受 GitHub 服务和运行器可用性影响。

## 判定依据与边界

- [交易日历](../ops/watchdog/calendar.mjs) 按[上交所 2026 年休市公告](https://www.sse.com.cn/disclosure/announcement/general/c/c_20251222_10802507.shtml)维护，当前有效期截至 **2026-12-31**。每年按新公告在 `closed` 补充全部闭区间，再延长 `through`，保留原年以跨年回查。遇临时休市也需同步更新。超出区间或回查不到前交易日时停止补偿。周末调休仍按休市处理。
- `site/data/` 在 Git 中被忽略。读取 Pages 的 [meta.json](https://li2396803.github.io/ebbflow/data/meta.json) 与 [lastrun.json](https://li2396803.github.io/ebbflow/data/lastrun.json)，核对项目、初始化状态、`range.to`、`lastTradeDate`、`updatedAt` 和 `at`。时间需与成功运行对应。#78 的工件中这两个时间分别为 19:38:05 和 19:39:39 UTC。最新交易日来自现有数据管道，补偿不会放宽入轴标准。
- 检查最近 72 小时的 `update.yml` 记录，超过 100 条、历史缺失、主分支最近一次失败或一小时内已结束任务时不发起补偿。额外按五种未完成状态检查各分支更早的排队、运行或等待审批任务。Worker 只读状态，不读取 Tushare 凭据或数据库内容。
- 同一北京日期和时段，Cloudflare SQLite Durable Object 在 POST 前以唯一键持久占位。即使 GitHub 超时或返回错误，仍保留占位，不自动重发。只向本仓库的 `update.yml` 发送 `ref=master`、`lookback=15` 和 `watchdog_slot=YYYY-MM-DD:am` 或 `:pm`。
- 进入原有 `daily-data-update` 串行队列后再次核查。仅允许首次尝试，超过原定时点 90 分钟则停止补偿。原生 cron 迟到时，只有同一时段的补偿成功且发布信息与之匹配才跳过，早间还须达到目标交易日。原生路径遇读取故障仍正常执行。并发查询与 GitHub 接收请求之间仍可能有极短竞态，串行复查用于阻止重复抓取。
- 只接受与上次实际成功更新对应的缓存键、库内更新时间及 `historyComplete`，拒绝种子库或空库启动。按 `lib/tushare.mjs` 的 **UTC** 日计数检查剩余额度。更新仍限 150 次/分钟、4,200 次/轮和 6,000 次/日。独立进程 `reconcile` 未绑定 SQLite 计数，按每轮上限 800 预留，要求 `已用 + 4200 + 800 × (当日已完成轮数 + 1) ≤ 6000`。当日失败、重跑、跨 UTC 日或计数异常均不自动补偿。此估算仅覆盖本工作流，无法核算其他程序共用凭据的用量。

## 验证、部署与回滚

1. 在仓库根目录用 Node 22.5 或更新版本运行 `node --test tests/watchdog.test.mjs`。测试在本地模拟 GitHub 和 Pages，用临时 SQLite 验证唯一占位、预算与缓存。CI 在 Ubuntu 单独执行。可在 `ops/watchdog/` 运行 `wrangler deploy --dry-run` 检查打包。
2. 经审核后再部署。先确保主分支含本版工作流。用 Wrangler 登录选定的 Cloudflare 账号，在 `ops/watchdog/` 下保留 `DISPATCH_ENABLED = "false"`，执行 `wrangler deploy`。如需读取私有状态，用 `wrangler secret put GITHUB_TOKEN` 录入仅限本仓库且只有 Actions 读取权限的令牌。不要把令牌写进文件或命令行。配置没有公开 HTTP 入口。
3. 通过 `wrangler tail` 核对 10:47 和 23:47 的结果。建议观察 7–14 天，对照任务创建、首任务启动、最新交易日与部署时间。仅 `would-dispatch` 表示外部检查认为可补偿，实际消耗仍由 Actions 中的缓存和预算守卫判定。先解决日历、网络、缓存或历史记录异常再启用。
4. 获得上线授权后，在仓库 Actions Variables 设置 `EBBFLOW_WATCHDOG_ENABLED=true`，用相同 secret 命令换为仅限本仓库且只有 Actions 读写权限的令牌。将本地 Wrangler 配置的 `DISPATCH_ENABLED` 改成字符串 `"true"` 再部署，不提交启用配置。按[GitHub 调度接口](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)核对日志，`dispatched` 只表示请求已被接受。
5. 回滚时先删除仓库变量或设为 `false`，再以默认配置部署并撤销写入令牌。检查正在执行的任务，开关不追溯取消已经开始抓数的任务。保留 SQLite 占位。若仅需恢复原始时刻，再单独回退晚间 cron。人工补数始终使用普通手动入口。
