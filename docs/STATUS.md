# 当前检查点 · 采集器第五阶段（名单自动登记）

任务入口为 `P5.md`，本地分支 `feat/collector-p5-seed` 基线为第四阶段合并提交 `c285ff2`（[PR #20](https://github.com/alanxiaofeifei/ai-quota-dashboard/pull/20)）。

- 新增 `POST /api/ext/collector-accounts`。采集器在 `--loop` 启动和每次推送的 `--once` 时先登记本机 `config.json` 账号，再使用看板名单。登记只增不改：缺失时按 `(provider, label)` 新建并沿用原卡片，已有条目的 HOME、启用状态保持不变，软移除的标签不自动恢复，16 张上限按项返回错误，不删除条目。看板尚未确认的本机账号继续采集，设置里的第一条账号不会再让采集器丢掉原有账号。[自动登记本机账号](collector.md#自动登记本机账号)
- 增量迁移 `0005_collector_primary_home.sql`：最多一个未移除的 Antigravity 账号不填 HOME，使用采集器主 HOME；其余账号仍需不重复的独立 HOME。设置「添加账号」的 HOME 改为可选，冲突时显示中文说明。
- 设置重新添加已软移除的标签会恢复该条目（200，重新启用，HOME 留空时沿用原值）。违反现有约束时仍为 409。快照不删除。
- 私有名单缓存升为 `version: 2`，记录看板已确认的本机标签，可读取 v1。邮箱仍不进入 `/api/ext/*`、`quota --json` 和日志。
- 本地验收通过 `npm ci`、类型检查、21 个文件 278 项 Vitest、Worker 构建 dry-run、44 项扩展测试、17 项源码清单测试和 `git diff --check`。Chrome 156 对本地 demo 跑 `scripts/smoke-browser.mjs` 22 项检查（含恢复标签和主 HOME 冲突），截图输出在仓库外，未更新 `docs/images/p4/`。
- 集成者需要应用 0005、发布 Worker、更新采集器并重启 loop，由采集器完成登记。所有者在设置中核对账号列表。旧版 Worker 上登记会失败，此时采集器继续使用本机账号。不要为主 HOME 账号额外登录 Google 账号。本阶段只有本地提交，未推送或部署。

# 此前检查点 · 采集器第四阶段

任务入口为 `P4.md`，本地分支 `feat/collector-p4` 基线为 [第三阶段 PR #19](https://github.com/alanxiaofeifei/ai-quota-dashboard/pull/19) 的合并提交 `9fb8a22`。

- 总览顶部「需要关注」独立显示分级、账号、窗口、可用读数和本地时间倒计时。保留第三阶段的共享告警规则和阈值。
- Access 总览与「设置 → 账号管理」显示 CLI 提供的邮箱。Codex 支持邮箱，Claude Code 当前返回的状态 JSON 及 Antigravity 的无头额度输出使用标签。设备摘要和本机 `quota` 契约无邮箱。
- 增量迁移 `0004_collector_accounts.sql` 提供名单，设置支持手动添加、停用、启用及软移除。已配对采集器轮询名单，离线使用同一看板的私有缓存，初始使用本机配置。
- 合成 [桌面总览](images/p4/attention-1280x900-dark.png) · [手机总览](images/p4/attention-390x844-light.png) · [手机设置](images/p4/settings-390x844-dark.png)。浏览器验收覆盖三个尺寸和两种主题。
- 本地验收通过 `npm ci`、类型检查、264 项 Vitest、Worker 构建 dry-run、44 项扩展测试、17 项源码清单测试及 Chrome 冒烟。
- 集成者应用 0004 并发布 Worker，再更新采集器。要接管名单时先准备原配置的标签和 HOME，按 [设置与账号名单](collector.md#设置与账号名单) 登记。真实登录和额度核对由所有者在采集机执行。本阶段为本地提交与合成验收。

# 此前检查点 · 采集器第三阶段

2026-11-29。任务入口 `P3.md`，本地分支 `feat/collector-p3` 从第二阶段合并提交 `f13b467` 开始。[第二阶段 PR #18](https://github.com/alanxiaofeifei/ai-quota-dashboard/pull/18)

- `dca20a7` 提供零依赖 `quota` 命令。查询只读本机缓存，兼容 v1/v2。支持服务商筛选、版本化 JSON、窗口门禁、主动刷新和 30 秒监听。刷新只写本机缓存，Claude 最短 30 分钟，显式 `--force` 可跳过。[Agent 安装和门禁](agent-quota.md)
- 同一套规则覆盖窗口额度偏低或用尽、重置券到期、采集数据过期、离线和需要登录。设备摘要新增 `alerts` 和采集卡的 `collectorProvider`。Worker 沿用原有公开契约字段、设备鉴权和限流。无需 D1 迁移。
- `f56e35e` 将告警接入顶部「需要关注」和卡片徽标。手机和平板用单列、固定顶部计数和 44 px 操作目标。原生对话框通过 Escape 和焦点恢复检查。[390 × 844](images/mobile/demo-mobile-390x844-dark.png) · [768 × 1024](images/mobile/demo-mobile-768x1024-light.png) · [重置券行](images/mobile/demo-collector-390x844-light.png)
- 门禁通过（Node 24.22.1、npm 11.21.1、Wrangler 4.162.0）。`npm ci`、`npm run typecheck`、`npm test`（255）、`npm run build`（Worker dry run）、`npm run test:extension`（44）、`npm run test:manifest`（17）、`git diff --check`。Chrome 156.0.8078.47 对本地只读演示验证了 390×844、768×1024 的深色及亮色布局。
- 本阶段交付为本地提交，未推送、合并或部署。集成者审阅后再走 PR 和部署，采集机所有者按指南安装链接并用已配置的账户做真实读数验收。

---

# 此前检查点 · 采集器第二阶段（Claude Code + Antigravity 多账户）

2026-11-29。任务入口 `P2.md`，本地分支 `feat/collector-p2` 从第一阶段的合并提交 `3759666` 开始。[第一阶段 PR #17](https://github.com/alanxiaofeifei/ai-quota-dashboard/pull/17)

- Claude Code 采集器从最后一条带窗口的 `rate_limit_event` 读取 5 小时、周额度及可选的 Opus / Sonnet 周额度。固定登录 shell 命令每次消耗一条简短 Haiku 请求。默认 45 分钟，最低 30 分钟，尝试时间在启动前写入缓存，失败和重启后也按此间隔执行。
- Claude Code 使用独立的「采集器」卡片及 2 小时过期阈值。设备摘要返回各窗口，保留已测得的 0%。缓存仍是 v2，Worker 配置与 D1 迁移沿用第一阶段。
- 两个 Antigravity HOME 的独立读数、缓存、卡片和登录失败通过合成验证。CLI 出现认证提示即终止，卡片显示「需要登录」并提示使用该账户的 HOME。[第二账号登录步骤](collector.md#agy-login)
- 门禁通过（Node 24.22.1、npm 11.21.1、Wrangler 4.162.0）。`npm ci`、`npm run typecheck`、`npm test`（240）、`npm run build`（Worker dry run）、`npm run test:extension`（44）、`npm run test:manifest`（17）、`git diff --check`。
- 交付为本地提交。集成者审阅分支后负责后续 PR、部署与线上验证。所有者需在采集机上完成 Antigravity 第二账号登录并核对读数，也需用已配置的 Claude 登录 shell 实测一次。第三阶段继续实现读取 `latest.json` 的 `quota` CLI。

---

# 此前检查点 · 采集器第一阶段（Codex + Antigravity）

2026-11-29。[PR #17](https://github.com/alanxiaofeifei/ai-quota-dashboard/pull/17) 已合并，合并提交 `3759666`。

## 本阶段完成

- `collector/`：`--once` / `--loop` / `--print` / `--no-push` / `--pair` / `--is-running`，插件接口、版本化本机缓存、0600 令牌文件、退避与 429 处理、单实例锁、`run-loop.sh` / `ensure-running.sh`。见 [采集器说明](collector.md)。
- Worker：`POST /api/ext/collect`；新目录类型 `antigravity`；Codex / Claude 归入现有类型的专用卡片；`GET /api/ext/summary` 增加 plan / windows / resetCredits。**没有新迁移**，`wrangler.jsonc` 未改。
- 界面：采集器卡片多窗口、套餐、重置券行、72 小时「重置券即将过期」徽标与顶部「需要关注」；demo 增加两张合成卡片。
- `collector/` 加入 source-manifest `functionalRoots` 与个人镜像同步。

## 独立审查修复（2026-11-29）

首轮审查修复覆盖配对令牌与地址绑定、缓存跨进程加锁、卡片上限与失败写入的并发条件、扩展旧读数 409、部分读数沿用旧值并标记过期、重置券截断前计数与「明细不全」、CLI 最小环境、日志错误码白名单、令牌 / 日志文件检查、状态目录锁文件、Retry-After 与失败观测时间、日期与停用窗口、公开仓中的部署标识。浏览器扩展只改了 409 处理，版本号未变，需重新打包发布后才到用户端。

复审修复将部分窗口合并移入快照写入语句，保留并发提交的最新有效读数及原观测时间。重置券缺少过期时间时标为「待确认」。缓存写入 `version: 2`，兼容读取 v1。

## 验证

`npm ci`、`npm run typecheck`、`npm test`（含 `tests/collector/`）、`npm run build`、`npm run test:extension`、`npm run test:manifest`、`git diff --check` 通过；`scripts/smoke-browser.mjs` 对本地 demo 通过。本机以不推送配置运行过一次真实 `codex` / `agy` 读取（只核对结构，数值未入库）。未验证：对真实看板的推送、Antigravity 多账户、cron 保活长时间运行。

## 下一步

1. 集成者：审阅分支 → 推送 / PR / CI → 部署 Worker（无需迁移）→ 在采集机 `--once` 验证卡片 → 配置 cron 运行 `ensure-running.sh`。
2. 后续采集器状态见当前检查点。
3. 下方 v1.2 的真实登录验收仍然待办。

---

# 此前检查点 · v1.2 已合并、部署并发布，待 Alan 真实登录验收

2026-11-21（Asia/Bangkok）。入口：[总单 #13](https://github.com/alanxiaofeifei/ai-quota-dashboard/issues/13)。#5–#11 由 [PR #14](https://github.com/alanxiaofeifei/ai-quota-dashboard/pull/14) 关闭（合并提交 `b58a28d`，CI 通过；模型选择见 PR 评论）。[#12](https://github.com/alanxiaofeifei/ai-quota-dashboard/issues/12) 只有 [托盘设计](tray-plan.md)，未实现。

- 个人仓已用 `sync-personal.mjs` 同步（功能源码指纹 `2277e0b3…`）。D1 已应用 `0003_extension_accounts.sql`，应用前已备份。个人实例 Worker 已部署（实例名称、版本号和域名只记录在私有镜像仓的 `docs/PERSONAL.md`，不写入本公开仓）。
- 线上检查：未登录访问 `/`、`/api/overview`、`/?pair=1` 会 302 到 Access 登录页；`/api/ext/summary`、`/api/ext/hello` 不带设备令牌返回 401。D1 数据行数和部署前一致。
- 扩展：[Release v1.2.0](https://github.com/alanxiaofeifei/ai-quota-dashboard/releases/tag/v1.2.0)，ZIP SHA-256 `b691919dffe2848aa3e9c4be4732a1198beab96396cc6d0a0720d7bf506985ae`。
- 待验收：在官方登录页面核对预设读取的字段与数值，验证多账户绑定，以及可用的 API 和页面来源。测试前在扩展中添加或启用待测来源，并授权相关网站。

## 下一步
1. Alan 按 `docs/extension-guide.zh.md` 安装 v1.2.0、配对，再在各官方页点「一键获取当前页数据」，反馈结果。
2. 根据反馈修预设；之后做 #12 托盘伴侣。

## 已完成

- #5：400 × 600 工具栏弹窗、内部滚动、按钮不竖排；440 × 640 可调尺寸独立窗口，复用同布局与快捷键。
- #6：未配对 / 设置页三步说明、配对码密码提醒、已连接主机名；`?pair=1` 自动打开看板原生配对 dialog，Esc / 焦点仍由 dialog 管理。
- #7/#9：统一官方页面预设表、默认启用、逐站授权按钮；识别当前页并添加来源 / 卡片，一键读取并显示账户 / 单位结果；全部同步显示逐来源进度。OpenRouter 页面 USD 余额作为 API 缺失后备，可用 API 主余额优先，普通 Key 预算不当账户余额。明确区分需授权、需登录、页面改版、无数字、超时、未启用等原因。
- #8：教学后备向导、数值 / 单位预览、默认剩余额度、保存后同步；优先标签 / aria / 稳定属性，不新建 React `_r_` ID 或 nth 链；兼容保存的旧定位器，失效时重新教学。
- #10：每账户独立卡片、可编辑标签，来源与快照保存标签，Google URL 序号绑定与读取时复核；摘要和看板按服务商 → 账户排序。迁移 `0003_extension_accounts.sql` 加法保存 API 类页面后备，不改凭据与旧表结构。
- #11：[中文图文教程](extension-guide.zh.md)、README / 扩展帮助链接、协议 / 服务商说明，真实加载 MV3 扩展的 Chrome 合成截图位于 `docs/images/guide/`，副本 `/workspace/quota-20261115/p12/shots/`。
- 扩展版本 1.2.0；ZIP 打包纳入新 presets 模块。AGENTS 入口改为 GitHub issues / PRs 并指向本检查点。

## 验证基线

Node 24.22.1、npm 11.21.1；锁文件依赖未升级，Wrangler 4.162.0、Chrome 156.0.8078.47。

已通过：`npm ci`（0 vulnerabilities）、`npm run typecheck`、`npm test`（143）、`npm run build`（Vite + Worker dry run）、`npm run test:extension`（43）、`npm run test:manifest`（17）、`npm run build:extension`、`git diff --check`。最终执行日志与门禁结果记录在 `/workspace/quota-20261115/p12/DONE.md`。Worker 配置未修改，types 随 typecheck 生成且忽略。

`node scripts/smoke-extension-v12.mjs /workspace/quota-20261115/p12/shots` 已验证真实扩展加载、当前页 runtime 链路、逐行同步、原生 Chrome 125% 缩放、双账户、教学保存、未配对三步和 `?pair=1` 原生 dialog，以及局部 DOM 的隐私读取界限。看板传输、权限和页面执行适配器模拟；来源标签页均为网络拦截夹具。早期浏览器试跑曾因未预置全部后台标签页触发外部加载尝试，未使用真实账号；最终脚本预先拦截所有来源页。截图并不证明真实供应商页面已适配成功。

source-manifest 本地验证显式使用 `--worktree`，默认发布模式继续拒绝脏工作树。没有新增顶层源码目录，原白名单已覆盖。既有 Access / 设备令牌隔离、失败保留快照与非法单位回归测试均保留。

## 待 Alan / 集成者验收

- 已完成提交与合并（`b58a28d`）、个人实例部署和扩展发布。[PR #14](https://github.com/alanxiaofeifei/ai-quota-dashboard/pull/14) · [Release v1.2.0](https://github.com/alanxiaofeifei/ai-quota-dashboard/releases/tag/v1.2.0)
- 按[中文教程](extension-guide.zh.md)安装 v1.2.0 并配对，在各服务商的真实官方登录页实测预设、读数及 Google 多账户绑定。[验收 #13](https://github.com/alanxiaofeifei/ai-quota-dashboard/issues/13)
  - 核对 OpenRouter、GLM、Coding Plan、ChatGPT/Codex、Claude、AI Studio、DeepSeek、Kimi、xAI、火山、阿里云 / 百炼及 SiliconFlow 的标签与布局。合成夹具只验证明确标签和数值契约。
  - 核对 Google 多账户的 URL 序号、标签及登录账号。其他平台共享相同 URL 的不同账号可使用独立 Chrome 配置文件，或关闭自动读取、逐账号手动获取。若要分别保留 ChatGPT 和 Codex 的读数，使用两张绑定各自来源的卡片。预计重置时间到达后仍需重新确认。
- 根据实测反馈修预设，再做 [#12 托盘伴侣](https://github.com/alanxiaofeifei/ai-quota-dashboard/issues/12)。

## 模型与上下文记录

任务指定的 Phase 1.1 已验证基线是 Codex CLI gpt-6.1-sol / reasoning high（并说明 agy 当日 Google 浏览器验证不可用）。本会话没有工具可核实精确模型 / 档位、上下文占用、费用或额度，没有切换模型，也不将历史基线冒称本轮实际配置。以本仓门禁及合成浏览器检查作为本轮证据。未使用子 Agent。未声称已执行原生压缩。
