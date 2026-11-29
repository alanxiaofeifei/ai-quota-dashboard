# Agent 额度查询

启动长任务前，检查准备使用的 CLI、账户和额度窗口。确认失败时暂停，等下一次采集或按任务约束选用其他有额度的工具。按原观测时间计算新鲜度。预计重置时间到点后，需等新读数确认。

## 在采集机上

保留仓库中的 `collector/` 和 `shared/` 目录。Linux 上使用 Node 24+，CLI 无需安装 npm 依赖。在仓库根目录执行：

```sh
mkdir -p "$HOME/.local/bin"
ln -s "$(pwd -P)/collector/bin/quota" "$HOME/.local/bin/quota"
export PATH="$HOME/.local/bin:$PATH"
```

已有同名链接时，先核对它指向当前 checkout。wrapper 通过链接找到仓库路径。日常查询只读 `~/.local/state/quota-collector/latest.json`，采集器设置了 `QUOTA_COLLECTOR_STATE_DIR` 时沿用该目录。

| 命令 | 行为 |
| --- | --- |
| `quota` | 表格显示服务商、账户、窗口、剩余值、重置倒计时和读数年龄。时间显示本地时区和 ISO；重置券另列。 |
| `quota codex` | 只显示指定服务商。也接受 `claude`、`antigravity`，可加 `--json`。 |
| `quota --json` | 输出版本化 JSON，含同一套规则产生的告警。 |
| `quota --watch` | 每 30 秒重读本机缓存，Ctrl+C 退出。 |
| `quota check <provider> [--window id] [--min-percent N]` | 默认门槛 10%。Codex 和 Claude 默认检查 5 小时和周窗口。Antigravity 默认检查 Gemini、Claude+GPT 两个池各自的 5 小时和周窗口，建议为实际使用的池指定窗口。检查所选服务商的所有缓存账户。 |
| `quota refresh [provider]` | 主动运行采集器一次。已配对时读取名单，额度只更新本机缓存。Codex / Antigravity 同一账户最短 5 分钟，Claude 最短 30 分钟，成功和失败均计入。省略服务商会尝试所有已配置账户，受限的账户跳过。 |
| `quota refresh claude --force` | 显式跳过 Claude 的最短间隔。每次 Claude 采集消耗一条 Haiku 请求。 |

退出码：`check` 的 **0** 表示所有所选窗口均达标（≥ 门槛），**10** 表示读数均可确认、至少一项低于门槛，**20** 表示至少一项缺失、停用、过期、失败、重置待确认或缓存不可读。**2** 表示参数错误。表格和 JSON 有匹配的缓存条目时退出 **0**，没有时退出 **20**（JSON 仍输出空数组）。刷新中账户未启用、受限或采集失败时退出 **20**。

### 本机 JSON v1

采集器邮箱仅在 Access 总览与账号管理中展示。`quota` 输出与设备摘要使用配置标签，均不含邮箱。

```text
{
  version: 1,
  generatedAt: ISO,
  entries: [{
    provider: "codex" | "claude" | "antigravity",
    account: string,
    plan: string | null,
    observedAt: ISO | null,
    ageSeconds: integer | null,
    stale: boolean,
    windows: [{
      id: string, label: string, remainingPercent: number | null,
      resetsAt: ISO | null, resetsInSeconds: integer | null,
      state: "ok" | "stale" | "disabled" | "unknown",
      needsConfirmation: boolean, observedAt?: ISO
    }],
    resetCredits: {availableCount: integer, nextExpiresAt: ISO | null,
      expiringSoon: boolean, incomplete: boolean} | null,
    lastError: {code: string, at: ISO} | null
  }],
  alerts: Alert[]
}
```

所有 JSON 时间为 UTC ISO 8601。百分比表示剩余量。缺失的窗口可省略，未知或停用窗口值为 `null`。失败保留历史值，输出将其标为 `stale`，窗口原来的 `observedAt` 随该窗口返回。相同账户的另一个窗口可以仍然有效。账户级 `stale` 表示观测太旧、最近采集失败、存在沿用窗口或有重置待确认；选择窗口进行门禁时仍须校验它自己的状态。`resetsInSeconds` 在到点时为 0，需同时看 `needsConfirmation`。`lastError.code` 是 [采集器固定错误码](collector.md#故障排除)。

### 启动 CLI 前的门禁

使用准备调用的池。以下 Claude 门槛表示 5 小时窗口剩余不足 10% 就暂停。启动长任务前也可省略 `--window` 校验两个窗口。

```sh
quota check claude --window five_hour --min-percent 10 && claude
quota check codex --min-percent 10 && codex
quota check antigravity --window gemini_five_hour --min-percent 10 &&
  quota check antigravity --window gemini_weekly --min-percent 10 && agy
```

`agy` 选 Claude 或 GPT 模型时换成 `claude_gpt_five_hour` 和 `claude_gpt_weekly`。多个账号共用缓存时，`check` 对所有匹配账号保守判定。需选择一个标签时读 `quota <provider> --json`，按 `account` 和窗口 ID 精确匹配，要求 `state == "ok"`、`needsConfirmation == false` 和实测数字。

## 在其他机器上

请所有者在看板点「连接浏览器扩展」→「创建一次性配对码」，为调用方单独命名设备。所有者可通过安全渠道提供该设备令牌，或交付配对码给调用方用 `collector/collect.mjs --pair` 从标准输入保存（见 [配对步骤](collector.md#安装与配对)）。配对码含设备令牌，设备令牌相当于密码，且可访问其他设备 API。令牌仅保存在当前用户的 0600 文件，禁止提交、打印、写日志或放进命令参数。配对码与令牌也不应进入 Agent 的上下文；由所有者准备文件，Agent 使用文件路径。设备不再使用时由所有者撤销。

向所有者确认 HTTPS 看板地址，并把示例令牌路径改为所有者准备的文件或配对命令保存的文件。请求 `GET <dashboard>/api/ext/summary`，使用 `Authorization: Bearer <device token>`。下面通过管道向 curl 提供请求头，curl 不读取用户配置，也不跟随重定向。避免使用会显示请求头的调试参数。

```bash
set -o pipefail
QUOTA_DASHBOARD='https://quota.example.invalid'
QUOTA_TOKEN_FILE="$HOME/.config/quota-agent/device-token"
quota_summary() {
  sed '1s/^/Authorization: Bearer /' "$QUOTA_TOKEN_FILE" |
    curl --disable --silent --show-error --fail --max-time 10 --proto '=https' \
      --header @- "${QUOTA_DASHBOARD}/api/ext/summary"
}

# 同一次检查共用一个响应。
summary=$(quota_summary) || exit 20
printf '%s\n' "$summary" | jq '.providers[] | select(.collectorProvider == "codex") | {accountLabel, status, windows, resetCredits}'
printf '%s\n' "$summary" | jq '.providers[] | select(.collectorProvider == "claude") | {accountLabel, status, windows}'
printf '%s\n' "$summary" | jq '.providers[] | select(.collectorProvider == "antigravity") | {accountLabel, status, windows}'
```

每个设备每分钟最多 120 个请求，与其余 `/api/ext/*` 调用共用限额。需要重复检查时至少间隔 60 秒，HTTP 429 按 `Retry-After` 等待。启动任务前查一次即可。轮询不会加速采集；正在等待重置、没有配对令牌或调用与额度无关时跳过请求。本机已有可用缓存时用 `quota`。

### 摘要响应

顶层为 `{providers: ProviderSummary[], alerts: Alert[]}`。所有卡片行都有以下字段：

- `id`、`name`、`providerType`、`accountLabel`、`usageUrl` 为字符串。Codex 采集卡的 `providerType` 是 `chatgpt`。
- `source` 是 `api | manual | extension | collector | null`，`reason` 是固定错误或状态代码，也可能为 `null`。`status` 是 `ok | stale | offline | login_required | layout_changed | error`。
- `primary` 是 `{value, unit}` 或 `null`，`value` 为数字、数字字符串或 `null`。金额、credits 和百分比独立计量。`reset_at` 与 `last_sync_at` 是 ISO 时间或 `null`。门禁以明确窗口为准。

专用采集器卡都有 `collectorProvider`（`codex | claude | antigravity`）。当前快照来自采集器时，行还包含：

- `plan` 为字符串或 `null`。
- `windows[]` 为 `{id, label, remainingPercent, resetsAt, state, needsConfirmation, observedAt?}`。`remainingPercent` 为数字或 `null`，`resetsAt` 为 ISO 或 `null`。沿用的窗口带 `state: "stale"` 和其原观测时间 `observedAt`。预计重置时间已到时 `needsConfirmation: true`。摘要使用绝对重置时间，倒计时由客户端计算。
- `resetCredits` 为 `null` 或 `{availableCount, nextExpiresAt, expiringSoon, incomplete?, credits}`。无已知到期日时 `nextExpiresAt: null`，明细不全时 `incomplete: true`，否则省略。每条 `credits[]` 只含 `{title, status, grantedAt, expiresAt?}`；`status` 为 `available | redeeming | redeemed | unknown`，`title` 和 `grantedAt` 可为 `null`。省略 `expiresAt` 表示未知，显式 `null` 表示无到期日。已过期券不计入张数。

失败时摘要保留最后成功的窗口值和时间，门禁先检查卡片 `status`。Codex / Antigravity 超过 30 分钟、Claude 超过 2 小时即过期。部分采集沿用旧窗口时，整张摘要卡的 `status` 为 `stale`。以下用已缓存的 `summary` 进行远程门禁，先把示例标签换为实际选择的账户：

```bash
remote_check() {
  local provider=$1 account=$2 window=$3 min=$4
  printf '%s\n' "$summary" | jq -e --arg p "$provider" --arg a "$account" \
    --arg w "$window" --argjson min "$min" '
    [.providers[] | select(.collectorProvider == $p and .accountLabel == $a)] |
    length == 1 and (.[0] |
      .source == "collector" and .status == "ok" and
      any(.windows[]; .id == $w and .state == "ok" and .needsConfirmation == false
          and (.remainingPercent | type) == "number" and .remainingPercent >= $min))
  ' >/dev/null
}
remote_check claude '示例账户' five_hour 10 && claude
remote_check codex '示例账户' five_hour 10 && remote_check codex '示例账户' weekly 10 && codex
remote_check antigravity '示例账户' gemini_five_hour 10 &&
  remote_check antigravity '示例账户' gemini_weekly 10 && agy
```

### 告警阈值

本机 JSON 与摘要的 `alerts[]` 字段均为 `{id, severity, provider, account, window?, message, resetsAt?}`，按 `critical`、`warning` 排序。`id` 用于在同一输出源去重；`provider` 对专用采集卡使用采集器名称。`window` 是窗口 ID。`resetsAt` 用于额度重置或券到期，已知时才返回。API 消息为中文。

| 告警 | 规则 |
| --- | --- |
| 额度偏低 | 新鲜窗口剩余 ≤20% 为 `warning`，≤10% 为 `critical`，实测 0% 为「额度已用尽」，有重置时间则显示倒计时。失败、沿用、停用、未知或重置待确认的窗口不触发此告警。 |
| 重置券即将过期 | 最近一张可用券距到期 ≤72 小时为 `warning`，≤24 小时为 `critical`；到期后移除。 |
| 采集数据已过期 | 超过本服务商的新鲜度阈值，或有沿用窗口，`warning`。 |
| 采集器离线 | 已知采集账户既无新鲜读数也无阈值内的联系记录，`critical`。本机以缓存中的尝试为联系记录，看板还认同一实例未撤销的采集器设备心跳。 |
| 需要登录 | 来源报告 `login_required`，`critical`。 |

告警显示在看板和查询结果中。阈值常量见 [告警规则](../shared/quota-alerts.ts) 与 [采集器视图](../shared/collector-view.ts)。

### AGENTS.md snippet

```markdown
### Check quota before starting
- On the collector host, run `quota check <provider> --window <id> --min-percent 10`.
  Continue on exit 0. Pause on 10 (low) or 20 (unconfirmed).
- Elsewhere, GET the owner's dashboard `/api/ext/summary` with a device Bearer token
  read from an owner-provisioned 0600 file. Select the intended collector, account,
  and window. Require provider status and window state `ok`, a numeric remaining
  percent at or above the minimum, and `needsConfirmation: false`.
- Reuse a single response across checks and wait at least 60 seconds between requests.
  Keep credentials out of output, logs, command arguments, and the repository.
```
