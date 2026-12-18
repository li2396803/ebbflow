# 独立调度补偿（待部署）

本方案不创建新的 GitHub Actions 定时任务。Cloudflare Worker 仅调用现有 update.yml 的 workflow_dispatch，不接触 Tushare Token。默认只观察，不触发。

## 时间与策略

- 北京时间 10:17 / 23:17 保留原生 cron。
- 外部检查建议 UTC 02:47（周一至周六）及 15:47（周一至周五）。
- 只在对应时段没有成功运行、没有任何正在排队或运行的 update.yml 时考虑补偿。
- 上午必须结合交易日历和已发布的 lastTradeDate 判断目标交易日；晚间只判断预取是否执行，不要求 T 日完整发布。
- 外部检查失败、日历不明、状态不明时只告警，不触发。
- 每个北京时间日期与时段最多一次自动 dispatch；在发送请求前持久化占位（例如 Durable Object），请求结果不明时不自动重发。
- 原生 cron 迟到仍可能造成串行重复抓取；现有 concurrency 不是去重机制。启用外部触发前应验证跨 run 的预算与去重，冷启动尤其需要人工处理。

## API（仅部署后由外部服务调用）

读取 GET /repos/li2396803/ebbflow/actions/workflows/update.yml/runs?branch=master&per_page=100 ，必要时分页。检查 created_at、event、status、conclusion；不要把 success 当作数据完整。

确认允许补偿后，POST /repos/li2396803/ebbflow/actions/workflows/update.yml/dispatches ，请求体：

```json
{"ref":"master","inputs":{"lookback":"15"}}
```

使用仅限该仓库的 Actions 读写权限令牌，保存为 Worker secret。不要将令牌写入仓库或日志。

## 上线前检查

1. 确认实际发布站点的 meta.json URL、lastTradeDate 格式及完整性语义，确认交易日历来源。
2. 先只读观察 7–14 天，记录 cron 创建延迟、排队延迟和完整数据发布时间。
3. 验证节假日、迟到任务、并发、失败、API 超时及冷启动场景；确认每日 Tushare 预算跨 run 生效。
4. 通过人工审批后才开启外部 dispatch。外部服务未配置时，原生 cron 独立工作。
5. 回滚时先关闭外部 dispatch，再按需恢复 cron。

本 PR 不部署 Worker、不配置密钥、不执行 dispatch；外部补偿尚未启用。
