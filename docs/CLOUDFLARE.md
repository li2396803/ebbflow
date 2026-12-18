# Ebbflow 双站发布与故障恢复

[GitHub Pages](https://li2396803.github.io/ebbflow/) 发布完整构建。[Cloudflare Pages](https://ebbflow.pages.dev/) 有一份独立发布的静态快照，平时按访问请求跟随前者。两个站点共用同一份经过来源审核的数据。加入桌面后，旧入口仍指向原域名。

## 自动更新

- 主流程仍为 `update.yml`。北京时间周一至周六 09:07 有条件检查、10:17 补齐，周一至周五 23:17 预取。定时任务可能有延迟，资金份额与海外净值应按各自实际披露日期理解。上游拒绝时不切换出口重试。
- 双口径报告与交易日轴通过校验后再发布。Pages 发布回执失败时，仅在本轮的关键文件摘要和逐分片回读都匹配时允许恢复成功。其他情况保留失败，检查日志后仅重跑失败的部署作业。不要重复跑抓取任务来修复网页。
- `ops/pages/build-shell.mjs` 为主站生成页面、脚本、图标和 SW 的 SHA-256 清单。每个 Cloudflare 边缘节点按需检查新版，页面资源约三分钟、数据清单约一分钟。GitHub 是受信任的发布源，摘要用于保证完整性，不是独立签名。新的页面资源齐备后再切换；发现坏文件保留旧版。新交易日轴先验证并缓存，再开放新清单。请求的哈希不匹配时返回 409，无法取得正确分片时返回 503。源站、边缘缓存和到访时间均影响可见延迟。
- Cloudflare 的 `ebbflow-watchdog` 无公开入口。默认部署开启独立只读检查，定时比对站点日期与市场摘要，上午数据尚缺时分开检查两所报表。上交所失败不阻塞深交所，深交所首页不通过就不取 Excel。仅记录结果和时间。早间调度权仍在 GitHub。没有派发令牌时不要开启外部派发。细节见 [调度说明](SCHEDULE-WATCHDOG.md)。
- Cloudflare 的自动故障分组与日志仅用于诊断。限额用尽时 Pages 的公开静态回退仍可阅读，日期可能较早。健康检查应同时检查日期、版本和 `X-Ebbflow-Cache: offline`。切勿将这项公开回退用于鉴权内容。

## 重新发布静态保底版本

日常无需在 GitHub 存放 Cloudflare 凭据。变更镜像逻辑或刷新静态保底版本时，使用已完成线上校验的 GitHub Actions 站点产物，解压到独立的空目录 `release/`。保留其根目录下的 index.html、sw.js、assets 和 data。请勿将源码、数据库、日志、密钥或用户上传文件放入该目录。

```sh
node ops/pages/test-shell.mjs release
node ops/pages/test-data.mjs release
node ops/pages/package-pages.mjs release
npx wrangler@4.175.0 pages deploy release --project-name ebbflow --branch data-verify
```

在预览地址检查首页、两套 data/meta 清单、交易轴和分片哈希。通过后，将上面最后一条命令中的 data-verify 改为 master。回滚可在 Cloudflare Pages 的部署记录中选择上一份稳定生产版本。若故障来自源站内容，先修复源站或单独部署已验证的纯静态产物。

交易日历只使用交易所公告确认的日期。跨年时保留旧年份并追加新区间，校验跨年上一交易日，再重新部署 Worker；常规定时更新独立保留。
