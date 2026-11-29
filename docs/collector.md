# 无头采集器（collector）

在一台常开的 Linux 机器上，从各家 **CLI 自带的官方命令** 读取订阅额度，缓存到本机，并用看板的设备令牌推送到 `POST /api/ext/collect`。手机和电脑上的看板（仍由 Cloudflare Access 保护）即可看到最新数值；Agent 可读本机缓存或 `GET /api/ext/summary`。

零依赖，只需 Node 24+。单实例锁依赖 Linux。不使用 systemd。

## 支持的来源

| provider | 命令 | 窗口 | 默认 / 允许间隔 |
| --- | --- | --- | --- |
| `codex` | `codex app-server`（stdio JSON-RPC：`initialize` → `initialized` → `account/rateLimits/read`），读完即结束子进程，超时 20 秒 | `five_hour`（300 分钟）、`weekly`（10080 分钟），账户只返回哪个就显示哪个；另有套餐和重置券 | 10 / 5–15 分钟 |
| `antigravity` | `agy --print "/usage"`，关闭标准输入，超时 15 秒 | `gemini_weekly`、`gemini_five_hour`、`claude_gpt_weekly`、`claude_gpt_five_hour` | 10 / 5–15 分钟 |
| `claude` | `bash -lc 'claude -p ok --model haiku --output-format stream-json --verbose --no-session-persistence'`，在临时目录启动，超时 90 秒 | `five_hour`、`weekly`、可选 `weekly_opus`、`weekly_sonnet` | 45 / 最低 30 分钟 |

采集器只运行这些命令，CLI 自行处理登录。Codex 和 Antigravity 直接查询额度。请先完成要启用的 CLI 的登录。

Codex 和 Antigravity 子进程只继承白名单环境变量。基础名单包括 `PATH HOME USER LOGNAME SHELL LANG LANGUAGE LC_ALL LC_CTYPE LC_MESSAGES TZ TERM TMPDIR`、`XDG_{CONFIG,DATA,STATE,CACHE}_HOME XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS`、代理变量（`HTTP(S)_PROXY NO_PROXY ALL_PROXY` 及小写）、`SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS`。Codex 另加 `CODEX_HOME`。配置独立 `home` 的 Antigravity 账户会去掉四个 `XDG_*_HOME` 覆盖。

### Claude Code

每次采集发送一条简短的 Haiku 请求 `ok`，消耗一条请求的额度。登录 shell 从自己的启动环境加载 `CLAUDE_CODE_OAUTH_TOKEN`，并需要能在其 PATH 中找到 `claude`。采集器只向 shell 提供 `HOME PATH USER LANG TERM TMPDIR`，不会从自身环境传入令牌或读取 CLI 的凭据文件。配置的 `accounts.claude` 最多一个账户，使用该登录 shell 的 Claude 登录。

采集器按行读取 stream-json，取最后一条含 `rate_limit_info.unifiedWindows` 的 `rate_limit_event`。`five_hour` 对应「5 小时」，`seven_day` 对应「周额度」，模型专属的 `seven_day_opus` / `seven_day_sonnet` 显示为各自的周额度。已用比例换算为 0–100 的剩余百分比并四舍五入到一位小数。窗口耗尽或明确拒绝时，剩余 0% 仍是有效观测。即使请求返回错误，只要事件带有可读窗口，采集仍成功。套餐仅取流中已识别的套餐字段。

在配置的 `intervals.claude` 修改分钟数，默认 45；小于 30 的非负整数按 30 执行。看板读数超过 2 小时会标为过期。`--loop`、`--once`、`--print` 共用同一状态目录的尝试时间。每次启动请求前持锁记录时间，成功和失败都计入间隔，重启或并发运行也遵守。间隔内 `--print` 打印缓存的最后成功读数及原观测时间，最近一次采集失败则将沿用读数标为 `stale`。需要主动刷新时可用 `--once --force` 或 `--print --force`，会额外消耗一次请求。

## 安装与配对

1. 取得本仓库代码（采集器位于 `collector/`，`quota` 另外使用 `shared/`，无需 `npm ci`）。
2. 在看板点「连接浏览器扩展」→ 创建一个 **专用于采集器的** 配对码（不要与浏览器扩展共用，否则会影响「扩展离线」判断，也无法单独撤销）。
3. 在采集机上不回显地粘贴配对码：

   ```sh
   read -rs CODE && printf '%s' "$CODE" | node collector/collect.mjs --pair; unset CODE
   ```

   令牌写入权限 0600 的文件，看板地址写入配置。命令不打印令牌。每次配对都写一个 **新的** 令牌文件（`device-token.<随机后缀>`），再一次性原子替换配置中的地址和令牌路径：正在运行的 loop 继续用旧地址配旧令牌，中途失败则原配置不变。重启 loop 后删除命令提示的旧令牌文件，并在看板撤销旧设备。配对码相当于设备密码，不要放进命令参数、Shell 历史、日志或聊天。

4. 先在本机检查读数（不推送），再推送一次：

   ```sh
   node collector/collect.mjs --print
   node collector/collect.mjs --once
   ```

部署顺序：先部署包含 `/api/ext/collect` 的 Worker，再启动采集器。沿用现有的 `/api/ext/*` Access Bypass 与设备鉴权，**没有新迁移、新绑定或新密钥**。

## 配置

默认 `~/.config/quota-collector/config.json`（可用环境变量 `QUOTA_COLLECTOR_CONFIG` 改路径），位于仓库之外：

```json
{
  "dashboardUrl": "https://quota.example.com",
  "tokenFile": "device-token",
  "accounts": {
    "codex": [{ "label": "默认账户" }],
    "antigravity": [
      { "label": "个人" },
      { "label": "Google 账号 2", "home": "/home/<user>/.agy-account2" }
    ],
    "claude": [{ "label": "默认账户" }]
  },
  "intervals": { "codex": 10, "antigravity": 10, "claude": 45 }
}
```

- `dashboardUrl` 与 `tokenFile` 必须同时出现或同时省略（省略时只写本机缓存）。仅接受 HTTPS（本机调试允许 `http://localhost`）。
- `tokenFile` 相对路径以配置文件所在目录为基准。文件只要对组或其他用户可读写（`mode & 077`）、属于其他用户、是符号链接或不是普通文件就拒绝使用。
- `intervals` 单位为分钟。超出允许范围、出现未知键（包括把 `token` 直接写进配置）都会报错退出。
- 已有配置中，某个 provider 不写账户即停用。`label` 是看板上的账户标签，请不要填邮箱等个人信息。
- **改动 `label` 会在看板上建立一张新卡片**（卡片按 provider + 标签识别）。在看板上改「账户标签」只改显示名，不影响采集器匹配。
- 完全没有配置文件时：读取默认登录、账户标签「默认账户」、不推送。
- 配置只在启动时读取，修改后重启 loop。

<a id="agy-login"></a>

### 登录第二个 Antigravity 账户

1. 在采集机的交互终端创建独立目录并启动 `agy`。子 shell 同时清除可能指向原账户的 XDG 目录覆盖。

   ```sh
   mkdir -m 700 -p "$HOME/.agy-account2"
   (
     unset XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME
     HOME="$HOME/.agy-account2" agy
   )
   ```

2. 复制终端打印的 Google 登录 URL，在已登录第二个 Google 账户的浏览器资料中打开。选中第二个账户并完成授权，把浏览器显示的授权码粘贴回 `agy` 终端。确认登录成功后退出 `agy`。
3. 在 `config.json` 的 `accounts.antigravity` 数组中保留原账户并追加 `{"label":"Google 账号 2","home":"/home/<user>/.agy-account2"}`，把 `/home/<user>` 替换为采集机上实际的主目录。每个标签对应一份独立缓存和一张看板卡片。
4. 重启 loop 前可用 `node collector/collect.mjs --print` 在本机核对两个标签及各自的读数。若卡片显示「需要登录」，用该账户配置的 `HOME` 重做上述登录。相同登录存储只靠独立 HOME 能否隔离，仍需所有者用真实账户核对。本阶段覆盖两个独立 HOME 的模拟 CLI、缓存和看板链路。

## 运行

| 命令 | 作用 |
| --- | --- |
| `--once` | 采集账户、写缓存、推送。Claude 遵守配置间隔，`--provider <name>` 可限定服务商。此次任一读取或推送失败时退出码 1 |
| `--loop` | 常驻，按各 provider 间隔读取；单实例 |
| `--print` | 向标准输出打印归一化 JSON，不推送。Claude 在间隔内使用缓存，到期后采集并写缓存 |
| `--force` | 搭配 `--once` / `--print`，跳过 Claude 间隔 |
| `--no-push` | 搭配 `--once` / `--loop`，只更新本机缓存 |
| `--pair` | 从标准输入读配对码 |
| `--is-running` | loop 在运行则退出码 0，否则 1 |

本机 Agent 使用 [`quota` 命令](agent-quota.md) 查询缓存和执行门禁。`quota refresh [provider]` 使用采集器 `--once --no-push --refresh`，指定服务商时加 `--provider`。手动刷新在锁内核查最短间隔：Codex / Antigravity 5 分钟，Claude 30 分钟。仅显式 `quota refresh --force` 会跳过 Claude 的限制。

后台运行（`setsid nohup`，日志写到状态目录的 `collector.log`，超过 5 MiB 在下次启动时轮转一份；已有日志会收紧到 0600，日志是符号链接或不属于当前用户时拒绝启动）：

```sh
collector/run-loop.sh          # 启动
collector/ensure-running.sh    # 幂等：没有运行才启动
kill -TERM "$(cat ~/.local/state/quota-collector/collector.pid)"   # 停止
```

用 cron 类调度保活（脚本会把 `~/.local/bin`、`/usr/local/bin` 补进 PATH；`node`、`codex`、`agy` 装在别处时请在 crontab 里设置 PATH）：

```cron
@reboot     /path/to/repo/collector/ensure-running.sh
*/5 * * * * /path/to/repo/collector/ensure-running.sh
```

使用非默认配置路径时，在 crontab 里一并设置绝对路径的 `QUOTA_COLLECTOR_CONFIG`。

单实例锁是状态目录（0700）里的锁文件 `loop.lock.<pid>-<进程启动时间>-<启动 ID>-<随机>`：每个进程只创建自己的文件（`O_EXCL`），只有目录里没有其他存活进程的锁文件时才算持有。进程被杀或机器重启后，残留文件会被识别为失效并删除。`--is-running` 只读检查，不占锁。`collector.pid` 仅用于方便停止。缓存的每次读改写同样用 `cache.lock.*` 串行化，`--once` / `--print` 可以和 loop 同时运行。收到 SIGTERM / SIGINT 会结束正在运行的子进程组后退出。日志只含时间、事件、provider、账户标签和固定错误码，不含令牌和上游原文。

## 归一化数据格式

百分比在采集器、缓存、服务端和界面中 **只有一种含义：剩余百分比**（Codex 的 `usedPercent` 在解析时换算为 `100 - used`，超用记 0）。

```jsonc
{
  "provider": "codex",            // codex | antigravity | claude
  "account": "默认账户",
  "observedAt": "2030-01-01T00:00:00.000Z",
  "plan": "pro",                  // 可省略
  "windows": [
    { "id": "weekly", "label": "周额度", "remainingPercent": 41,
      "resetsAt": "2030-01-06T00:00:00.000Z", "state": "ok" }   // 推送时：ok | disabled | unknown
  ],
  "resetCredits": {               // 可省略
    "availableCount": 1,
    "moreExpiries": ["…", null],  // 可省略：明细 20 条之外的可用券过期时间，最多 200
    "credits": [ { "title": "…", "status": "available", "grantedAt": "…", "expiresAt": "…" } ]
  }
}
```

读取失败时只发送 `{provider, account, observedAt, windows: [], error}`，`error` 是固定代码：`not_installed`、`timeout`、`login_required`、`invalid_response`、`upstream_error`、`rate_limited`、`internal_error`。

真值规则：

- 推送的数据里 `state` 为 `ok` 时才有数值；`disabled` 和 `unknown` 的 `remainingPercent` 一定是 `null`，不会变成 0 或 100。`disabled` 窗口也没有重置时间。
- 本次读不到（`unknown`）或缺失的窗口：本机缓存和看板沿用上一次读到的值，标为 `state: "stale"` 并带该值 **原本的** `observedAt`，卡片和摘要状态为过期。超过 8 天的旧值不再沿用。明确 `disabled` 的窗口保持空值。`stale` 只出现在缓存、看板和摘要中，推送时按 `unknown` 发送，服务端拒绝接收 `stale`。
- Antigravity 缺少某一行或数值无法识别时，该窗口记为 `unknown`（没有旧值可沿用时显示「本次未读到」）；没有任何可识别窗口时整次记为失败，保留上次成功值。不存在的日历日期（如 2 月 30 日）不会被当作重置时间。
- 重置券只保留标题、状态、发放与过期时间。先剔除已过期的券并算出张数和最近过期时间，再截到 20 条明细（可用且最先过期的优先）。余下的可用券若有明确的过期信息，记入 `moreExpiries`，张数仍能随时间递减。明细中 `expiresAt: null` 表示永不过期，省略 `expiresAt` 表示过期时间未知。可用券的过期时间未知或缺少明细时，看板显示「部分无过期明细，待确认」，摘要带 `incomplete: true`。
- Codex 的付费 `credits` 余额不在本格式内，也不会与百分比换算。

## 本机缓存

`~/.local/state/quota-collector/latest.json`（目录 0700、文件 0600、原子替换；可用 `QUOTA_COLLECTOR_STATE_DIR` 改目录）。供 `quota` CLI 读取，格式带版本号：

```jsonc
{ "version": 2, "updatedAt": "…", "accounts": [ {
  "provider": "codex", "account": "默认账户",
  "observation": { /* 最后一次成功读数，没有成功过则为 null */ },
  "observedAt": "…", "fetchedAt": "…", "lastAttemptAt": "…",  // Claude 启动请求前也会更新 lastAttemptAt
  "lastError": { "code": "timeout", "at": "…" },   // at 是失败的观测时间（写入时间见 lastAttemptAt）；之后成功则清为 null
  "pushed": { "origin": "…", "observedAt": "…", "errorAt": "…" }
} ] }
```

v2 的窗口可用 `state: "stale"` 并带原始 `observedAt`。读取 v1 时在内存中升级，保留读数、时间、失败状态和推送标记，下一次持锁更新时原子写入 v2。升级前缓存中已有的 `expiresAt: null` 无法反推出字段是否曾被省略，下一次成功读取会更新券明细。

缓存条目只向前走：较旧的观测或失败不会覆盖较新的（存下的时间若来自未来，例如时钟回拨，则不阻挡）。读取缓存的程序必须结合 `observedAt`、`lastError`、各窗口的 `state`（`stale` 带自己的 `observedAt`）和 `resetsAt` 判断新鲜度：过期、沿用或已过重置时间的数值需要重新确认。

## 推送与离线

- `Authorization: Bearer <设备令牌>`，JSON 不超过 32 KiB，不跟随重定向（返回重定向通常说明 Access Bypass 未配置，日志记 `redirected`）。
- 网络错误或 5xx：退避 1 秒、5 秒各重试一次，仍失败则保留缓存、下一周期再发。离线期间只补发最后一次成功读数（带 **原始观测时间**）和更新的失败状态。
- 429：遵守 `Retry-After`；不超过 60 秒就地等待，否则推迟后续推送到该时间（超过一小时也不缩短；loop 运行期间有效）。
- 日志里的代码只取看板已知的错误码，其他回复一律记为 `http_<状态码>`。
- 409（早于看板已有记录）、其他 4xx：记录代码，不反复重发。401 / 403：检查令牌是否被撤销。

## 看板行为

- 每个 provider + 账户自动建立一张专用卡片（Codex 归入 `chatgpt` 类型，Antigravity 为 `antigravity` 类型，Claude 归入 `claude`），来源标记「采集器」。**不会接管** 已有的手动或扩展卡片，浏览器扩展也不会自动给采集器卡片添加来源。最多 16 张。
- 过期阈值固定：Codex / Antigravity 30 分钟，Claude 2 小时。
- 采集失败时保留上次成功数值并显示原因。早于现有记录的观测返回 409；若手动给采集器卡片添加了扩展来源，较旧的页面读数返回 409、不记为同步成功（较新的会覆盖，直到下一次采集）。采集值仍在显示时，摘要按采集器的过期阈值判断，不受扩展来源间隔影响。
- 顶部「需要关注」和卡片徽标显示窗口余量偏低或用尽、重置券到期、采集过期、离线和登录提示。看板、设备摘要、本机 CLI 共用 [告警阈值](agent-quota.md#告警阈值)。已过期的券不计入张数。

## 故障排除

| 日志代码 | 处理 |
| --- | --- |
| `not_installed` | 检查 `codex` / `agy` 的 PATH，或 Claude 登录 shell 的 PATH |
| `login_required` | 在采集机上重新登录对应 CLI。第二个 Antigravity 账户用其配置的 [独立 HOME](#agy-login) 登录 |
| `timeout` / `upstream_error` / `invalid_response` | 手动运行对应命令核对；CLI 升级可能改变输出格式 |
| `token_file_permissions` | `chmod 600` 令牌文件 |
| `unauthorized` | 令牌被撤销或写错，重新 `--pair` |
| `redirected` | 为 `<域名>/api/ext/*` 配置 Access Bypass |
| `collector_card_limit` | 卡片超过 16 张，通常是标签被频繁改动 |
