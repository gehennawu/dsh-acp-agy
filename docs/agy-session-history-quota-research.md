# Antigravity CLI/ACP 会话历史与额度：官方可用性、1.5.17 证据与实现对照

- 检索时间：**2026-11-26 06:53–07:05 UTC**（上海 14:53–15:05）。
- 条款与项目用法复核：**2026-12-01**。原有版本与第三方源码发现仍按上述时间点解读。
- 研究范围：原生 Google Antigravity `agy` CLI 与 `agy acp` 的会话 **list / load / resume / close / delete / fork**；官方额度 UI / 命令 / API 与上下文用量的区别；成熟第三方实现（T3 Code，辅以 acpx）的精确源码位置。
- 方法：只读官方文档、官方 GitHub Releases/Issues、ACP 规范、固定 commit 的公开源码。**未启动 `agy`、未登录、未读取任何本机凭据、未调用任何 Antigravity 配额端点、未安装或启用插件、未修改插件代码。**
- 合规边界：本文只记录“存在什么、官方怎么说、代码怎么做”，**不提供私有 endpoint、请求参数、header、token 刷新或账号操作的任何可执行配方**；涉及 T3 的私有额度路径时只做风险分类。本文不构成法律意见。
- 证据分级：**A** = 官方文档 / 官方 release notes / ACP 规范 / 固定 commit 源码事实；**B** = Google 官方论坛回复、Google collaborator 的 issue 回复；**C** = 用户 issue 报告、第三方 README/实现自述（未经 Google 运行时复现）。

> 背景见[协议与授权风险](protocol-research.md)。本文聚焦会话历史与额度。

---

## 0. 结论先行

### 0.1 一句话结论

**`agy acp` 从 1.5.0 起提供 ACP v1 会话接口；在已核查的 1.5.x 证据（1.5.9 / 1.5.14 / 1.5.17）中，已见 `session/list`、`session/load`、`session/resume`、`session/close`，未见 `session/delete` 和 `session/fork` 可用。没有查到公开 HTTP 配额 API；ACP 的 `usage_update` 报告的是上下文用量与可选成本，不是套餐额度。侧栏插件只通过原装 CLI 的只读命令读取额度快照，不复用 T3 Code 的凭据提取和私有接口。**

### 0.2 关键结论表

| 问题 | 结论 | 主要依据 |
|---|---|---|
| 1.5.17 是否真实存在 | 是，2026-11-25 07:23 UTC 发布；但 **1.5.18 已于 2026-11-26 05:52 UTC 发布**，1.5.17 不是当前最新 | [1.5.17 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.17)、[1.5.18 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.18) |
| ACP 会话列表 | **可用**：`sessionCapabilities.list`；1.5.17 有用户实测 `session/list`，但路径含空格/非 ASCII 时 `cwd` 会保持 percent-encoded | [官方 ACP 文档 Sessions](https://antigravity.google/docs/ide/extensions/acp#sessions)、[1.5.9 实测 capability](https://github.com/google-antigravity/antigravity-cli/issues/1604)、[1.5.17 cwd bug](https://github.com/google-antigravity/antigravity-cli/issues/1861) |
| ACP 加载历史 | **可用**：`loadSession: true`；`session/load` 会重放历史（包括 tool calls），代价高；1.5.15 修了“提前回包/重放被截断” | [ACP load 规范](https://agentclientprotocol.com/protocol/v1/session-setup#loading-sessions)、[1.5.15 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.15)、[T3 注释](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts#L244) |
| ACP 恢复会话 | **可用**：`sessionCapabilities.resume`；1.5.0 引入；不重放历史；1.5.17 有“跨进程误恢复活跃会话”的开放 bug 报告 | [1.5.0 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.0)、[ACP resume 规范](https://agentclientprotocol.com/protocol/v1/session-setup#resuming-sessions)、[1.5.17 issue #1872](https://github.com/google-antigravity/antigravity-cli/issues/1872) |
| ACP 关闭会话 | **可用**：`sessionCapabilities.close`；官方文档明确“closing” | [官方 Sessions](https://antigravity.google/docs/ide/extensions/acp#sessions)、[1.5.9 capability](https://github.com/google-antigravity/antigravity-cli/issues/1604) |
| ACP 删除会话 | **不可用**：`session/delete` 未宣告，1.5.9 返回 `-32601`；官方文档只列 loading/resuming/listing/closing | [issue #1559](https://github.com/google-antigravity/antigravity-cli/issues/1559)、[官方 Sessions](https://antigravity.google/docs/ide/extensions/acp#sessions) |
| ACP fork | **不可用**：1.5.14 返回 `-32601`；ACP `session/fork` 仍是 RFD，不是 v1 稳定方法 | [issue #1770](https://github.com/google-antigravity/antigravity-cli/issues/1770)、[ACP fork RFD](https://agentclientprotocol.com/rfds/session-fork) |
| 官方额度 UI/命令 | `/usage`（别名 `/quota`）打开 Model Quotas 面板；`/credits` 打开 AI credits 面板；Settings 页可看 baseline quota | [usage 文档](https://antigravity.google/docs/cli/commands/usage/)、[credits 文档](https://antigravity.google/docs/cli/commands/credits/)、[Plans](https://antigravity.google/docs/plans/) |
| 官方额度 API | **未查到公开 HTTP 配额 API**；文档化的 `statusLine` 本地 JSON 含 `quota` 对象，不是网络 API。侧栏解析的 `/usage` 文本不属于公开配额契约 | [statusLine 文档](https://antigravity.google/docs/cli/statusline/#available-json-fields)、[headless 文档](https://antigravity.google/docs/cli/headless/) |
| 上下文用量 | **官方有**：`/context` 面板、`statusLine.context_window`、ACP `usage_update`（`used`/`size`，可选 `cost`） | [context 文档](https://antigravity.google/docs/cli/commands/context/)、[ACP usage_update](https://agentclientprotocol.com/protocol/v1/prompt-turn#session-usage-updates) |
| 额度 vs 上下文 | 两个不同指标：额度是账号/模型组的 5 小时与每周套餐限制；上下文是单会话 token 窗口。上下文大会更耗额度，但不能由 token 反推剩余额度 | [Plans](https://antigravity.google/docs/plans/)、[Context windows and tokens](https://antigravity.google/docs/learn/context-and-tokens/) |
| API key 路径的额度 | `GEMINI_API_KEY` 没有 Antigravity 账号额度；1.5.11 起 `/usage`、`/quota`、`/credits` 在 key 模式下被隐藏/解释，`-p` 下退出码 2 | [1.5.11 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.11)、[install 文档](https://antigravity.google/docs/install#using-a-gemini-api-key) |
| T3 Code 的额度实现 | 读取 profile 内 OAuth token/keyring、刷新 token，并调用 Google 未公开的 `cloudcode-pa` 内部配额接口；**不是官方 API，不能复制** | [T3 `antigravityUsageLimits.ts`](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/antigravityUsageLimits.ts#L320-L480) |
| T3 Code 的会话实现 | 不用 `session/list` 作为 Antigravity 历史来源；持久化 native ACP session id，优先 `session/resume`，避免 `session/load` 的 tool-call 重放 | [T3 `AntigravityAcpSupport.ts`](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/acp/AntigravityAcpSupport.ts#L122-L129)、[T3 `adapter.ts`](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/packages/provider-acp/src/server/adapter.ts#L1172-L1215) |
| acpx 的会话实现 | 有 `sessions list`：优先 agent 的 `session/list`，未宣告或 spawn 失败时回退本地记录；恢复优先 `session/resume`，再回退 `session/load` | [acpx `session-management.ts`](https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/src/session/execution/session-management.ts#L147-L164)、[acpx `sessions.md`](https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/docs/sessions.md#L51-L56) |

### 0.3 给实现者的三条硬结论

1. **会话历史按能力位实现，不按版本号猜。** 先读 `initialize` 的 `loadSession` 与 `sessionCapabilities.{list,resume,close}`；有 `resume` 就优先 `resume`，只有 `load` 才走重放；不要假设 `delete`/`fork` 存在。
2. **不要把 `session/list` 当成“自己的历史”。** 它会返回桌面 App 的会话；1.5.17 还会把含空格/非 ASCII 的 `cwd` 以 percent-encoded 返回；恢复这类“外来会话”后 `session/prompt` 可能报 `trajectory not found`。只恢复本客户端创建并持久化的 native session id。
3. **额度走原装 CLI，不接私有接口、不读 token。** [现行条款](https://antigravity.google/terms)允许通过受支持接口运行未修改的 CLI（含 headless），但不允许在官方运行时外直接复用凭据或权益。侧栏只读取 `agy -p /usage --output-format json` 的额度快照；这是项目基于已观察的 CLI 输出实现，不是公开配额 API。

---

## 1. 版本与分发线：1.5.17、1.5.18 与 ACP Registry 不是同一条线

### 1.1 时间线（官方 release）

| 版本 | 发布时间（UTC） | 与本主题相关的变更 |
|---|---|---|
| **1.5.0** | 2026-11-04 05:23 | `agy acp` 正式加入；`session/resume` 恢复会话且不重放历史；ACP 内 Google 登录 `--login`；每会话独立 model/thinking | 
| **1.5.1** | 2026-11-05 07:32 | `agy acp` 对所有 ACP client 开放账号内全部模型（此前非 Gemini 模型只对白名单编辑器开放）；修复会话关闭/重载/恢复时 prompt 挂起等 | 
| **1.5.4** | 2026-11-10 04:32 | 修复编辑器 reload/resume 后会话 mode 掉回 default | 
| **1.5.9** | 2026-11-14 05:39 | 修复 `agy acp --login` 后因 settings 指定无凭据方法而报 `Authentication required`（改为回退 saved login）、MCP 名含空格、失败 turn 只报泛化错误等 | 
| **1.5.10** | 2026-11-17 05:41 | 修复“编辑器通过 `agy acp` 刷新 session list 时，新建会话 race 导致 `trajectory not found`” | 
| **1.5.15** | 2026-11-23 06:59 | **修复 `session/load` 在历史重放完成前回包、长会话重放 2 秒被截断、attach 运行中会话丢权限/问题、未知 session 返回 `-32603` 而非 `-32002`**；本地会话改为全部保留在 `~/.gemini/antigravity-cli/conversations`（不再启动时裁到 500） | 
| **1.5.16** | 2026-11-24 04:06 | **新增 `-r` / `--resume` 作为 `--conversation` 的别名**；长 turn 中周期性刷新 quota，使 `/usage`、`/quota`、`statusLine` 在 turn 结束前保持最新 | 
| **1.5.17** | 2026-11-25 07:23 | `/usage` 的 24h+ 倒计时改为天/时/分；OAuth token 1h 过期自动刷新；503 续传；**release notes 没有 ACP 会话方法变更** | 
| **1.5.18** | **2026-11-26 05:52** | 修复 Remote Control 设置里 model quota 区加载失败一直转圈；**release notes 没有会话方法变更** | 

依据：各版本 GitHub Releases，逐条对应上方链接；本节只摘与本主题相关条目，未列全部 release notes。

**要点：**

- **1.5.17 是真实版本，但不是最新版本。** 截至本文写作（2026-11-26 07:05 UTC），1.5.18 已发布约 1 小时；如果任务要求“1.5.17 是否有证据”，答案是“有，且 1.5.17 有两条针对该版本的开放会话 bug”；如果要求“当前最新”，应写 1.5.18。
- **1.5.16 的 `-r/--resume` 是 CLI 会话恢复，不是 ACP `session/resume`。** 两者同名但层面不同：前者是 `agy` 启动参数；后者是 JSON-RPC 方法。
- **1.5.15 是 `session/load` 的关键修复版本。** 任何声称“load 可靠”的实现，至少应以 1.5.15+ 为基线；1.5.17 继承该修复。
- **1.5.17 的 release notes 没有新增/删除 ACP 会话方法**，所以 1.5.17 的会话能力应从 1.5.15 + 1.5.0 继承，而不是从 1.5.17 的新特性推断。

### 1.2 三条分发线不能混用

| 分发线 | 当前版本 | 说明 |
|---|---|---|
| `agy` CLI（含 `agy acp` 子命令） | **1.5.18**（2026-11-26） | Google CLI Releases 的最新版；T3 Code 当前走这条线 |
| ACP Registry 的 `antigravity-acp` 独立 server | **1.5.2** | `agy_acp_server.par` / `agy_acp_server.exe` + `localharness_external`；`license: proprietary`；带每平台 sha256；**不是 `agy acp` CLI** |
| T3 Code 的支持口径 | `>=1.5.0 <2` supported，推荐 `>=1.5.12 <2` | T3 v0.1.12 的 `model-manifest.json`；它不 pin 1.5.17 |

依据：[ACP Registry JSON](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json)（`antigravity-acp` 1.5.2）、[T3 `model-manifest.json`](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/model-manifest.json#L89-L97)、[T3 用户文档](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/docs/user/providers-antigravity.md#L64-L70)。

**含义：**

- “ACP Registry 1.5.2 支持什么”不能直接回答“`agy acp` 1.5.17 支持什么”。
- acpx 的 Antigravity 路径用的是 Registry 独立 server（见 §5.3），所以它的行为不能直接外推到 1.5.17 CLI。
- 讨论版本时必须分别写：**CLI 版本 / 独立 server 版本 / 客户端支持范围**。

---

## 2. CLI 侧会话历史：`/resume`、`-c`、`--conversation`、`-r`

### 2.1 官方命令与语义

官方 [Resume command (`/resume`)](https://antigravity.google/docs/cli/commands/resume/) 与 [CLI reference](https://antigravity.google/docs/cli/reference/) 给出：

| 入口 | 行为 | 版本/备注 |
|---|---|---|
| `/resume`（别名 `/switch`、`/conversation`） | 打开 interactive conversation picker TUI；按最近使用排序；可搜索 title / 首条 prompt 第一行 / conversation ID；`F2` 重命名；`F4` 删除 | 官方文档 |
| `agy -c` / `agy --continue` | 恢复当前 workspace 最近一条会话 | 官方文档 |
| `agy --conversation <id>` | 按 conversation ID 恢复 | 官方文档 |
| `agy -r <id>` / `agy --resume <id>` | 同上，1.5.16 新增别名 | [1.5.16 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.16) |
| `Tab` 切到 `Other` 标签 | 导入 Antigravity App 中开始的会话（克隆 history/context/tool trajectories） | 官方文档 |

**workspace 作用域**：官方 [Managing conversations](https://antigravity.google/docs/cli/conversations/) 的原文是“scopes conversation histories directly to your current working directory”；`agy` 从某目录启动时，只显示/恢复该 repo 或子目录关联的 sessions。这是 CLI 层的 scope，不是 ACP `session/list` 的 scope（见 §3.1）。

**`-c` 的解析机制**（官方文档明确写出）：读取 `~/.gemini/antigravity-cli/cache/last_conversations.json`，它是“绝对 workspace 路径 → 最近 conversation ID”的 map；找到 ID 后还会向后端验证会话仍存在，再加载；删除或缺失则新开。依据：[Resume command — Under the hood](https://antigravity.google/docs/cli/commands/resume/#under-the-hood-the-session-cache)。

**本地存储**：1.5.15 起所有保存的会话默认在 `~/.gemini/antigravity-cli/conversations`；此前启动时只保留最近 500 条。依据：[1.5.15 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.15)。

### 2.2 CLI 层没有公开的 `sessions --json` / 程序化列表

- 官方 CLI reference 的 flag 表中与本主题相关的是 `-c/--continue`、`--conversation`、`-i/--prompt-interactive`、`-p/--print` 等；没有 `agy sessions` 子命令或 `--json` session 列表。依据：[CLI reference — Command-line flags](https://antigravity.google/docs/cli/reference/)。
- 1.5.16 上仍有人提出 feature request，明确说“`agy` exposes no documented CLI query mapping a running `agy` PID to its active root `conversationId`”，并请求 `agy sessions --json`；该请求截至本文仍 open。依据：[issue #1811](https://github.com/google-antigravity/antigravity-cli/issues/1811)。
- 因此：**CLI 层“程序化列会话”没有官方接口**；`/resume` 是 TUI，`-c/--conversation` 是按 ID 恢复，不是 list。ACP `session/list` 是另一条线，见 §3.1。

> 结论：如果产品只需要“恢复上次会话”，CLI 的 `-c`/`--conversation` 足够；如果要“跨进程/跨客户端列出历史”，官方程序化路径只有 ACP `session/list`（且必须处理其 bug），或自己持久化本客户端创建的 session id。不要解析 `last_conversations.json` 或 `conversations/*.db` 作为公共接口。

---

## 3. ACP 会话方法：规范、Antigravity 实际能力与已知限制

### 3.1 先分清“ACP 规范有”与“Antigravity 实现了”

ACP v1 规范（stable）已经定义了这些方法；是否可用取决于 agent 在 `initialize` 中宣告的 capability：

| 方法 | ACP v1 规范 | 能力位 | 语义 |
|---|---|---|---|
| `session/list` | 稳定（2026-03-09 stabilized） | `sessionCapabilities.list` | 列出 agent 知道的 sessions；可选 `cwd` 过滤、`cursor` 分页 |
| `session/load` | 稳定 | `loadSession`（顶层） | 恢复 session 并**重放全部 history**（`session/update`） |
| `session/resume` | 稳定 | `sessionCapabilities.resume` | 恢复 session，**不重放 history** |
| `session/close` | 稳定（2026-04-23 stabilized） | `sessionCapabilities.close` | 取消进行中工作并释放资源；幂等 |
| `session/delete` | 稳定（2026-06-05 stabilized） | `sessionCapabilities.delete` | 从未来 `session/list` 移除；允许软/硬删除 |
| `session/fork` | **仍是 RFD，不是 v1 稳定方法** | 无 | 从现有 session fork 新 session |

依据：[Session Setup](https://agentclientprotocol.com/protocol/v1/session-setup)、[Session List](https://agentclientprotocol.com/protocol/v1/session-list)、[Session Delete](https://agentclientprotocol.com/protocol/v1/session-delete)、[Session List stabilized](https://agentclientprotocol.com/announcements/session-list-stabilized)、[Session Close stabilized](https://agentclientprotocol.com/announcements/session-close-stabilized)、[Session Delete stabilized](https://agentclientprotocol.com/announcements/session-delete-stabilized)、[Fork RFD](https://agentclientprotocol.com/rfds/session-fork)。

**协议事实：**

- `session/list` 的 `cwd` 参数必须绝对路径；`cursor` 是 opaque；无 `nextCursor` 即结束。依据：[Session List — Pagination](https://agentclientprotocol.com/protocol/v1/session-list#pagination)。
- `session/load` 的 agent **MUST** replay 整个 conversation，并在所有条目流完后才回复；`session/resume` **MUST NOT** replay。依据：[Session Setup — Loading / Resuming](https://agentclientprotocol.com/protocol/v1/session-setup)。
- `session/close` 幂等；未知/已关闭 session 应返回空结果；客户端可把 `-32002` 当成功。依据：[Session Setup — Closing active sessions](https://agentclientprotocol.com/protocol/v1/session-setup#closing-active-sessions)。
- ACP 没有 quota 方法；`usage_update` 只报告 context window 的 `used`/`size` 和可选 `cost`。依据：[Prompt Turn — Session usage updates](https://agentclientprotocol.com/protocol/v1/prompt-turn#session-usage-updates)。

### 3.2 Antigravity 实际宣告的 capability（1.5.9 实测回显）

issue #1604 贴出了 `agy acp` 1.5.9 对 `initialize` 的真实回显（节选，省略 snake_case 别名）：

```json
{
  "protocolVersion": 1,
  "agentCapabilities": {
    "loadSession": true,
    "promptCapabilities": { "image": true, "audio": false, "embeddedContext": true },
    "sessionCapabilities": {
      "resume": {},
      "close": {},
      "load": {},
      "list": {},
      "additionalDirectories": {}
    },
    "auth": { "logout": {} },
    "_meta": {
      "antigravity": { "tier": true, "systemPrompt": { "append": true } }
    }
  },
  "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.9" }
}
```

依据：[issue #1604 的 Actual Behavior](https://github.com/google-antigravity/antigravity-cli/issues/1604)（用户抓取，C 级；但这是目前最直接的 `initialize` 回显）。

**能确认的：**

- `loadSession: true`；
- `sessionCapabilities` 有 `resume`、`close`、`load`、`list`、`additionalDirectories`；
- 没有 `delete`、`fork`；
- `protocolVersion: 1`（不是 2）；
- 有 `auth.logout` 和 `_meta.antigravity.systemPrompt.append`。

1.5.14 的 issue #1770 再次确认 capability 集合是 `{resume, close, load, list, additionalDirectories}`，没有 `fork`，且 `session/fork` 返回 `-32601`。依据：[issue #1770](https://github.com/google-antigravity/antigravity-cli/issues/1770)。

1.5.17 的 issue #1861 直接对 1.5.17 发送 `initialize` + `session/list`，证明 `session/list` 在该版本可用（尽管有 `cwd` 编码 bug）。依据：[issue #1861](https://github.com/google-antigravity/antigravity-cli/issues/1861)。

### 3.3 逐方法结论（含 1.5.17 证据与精确限制）

#### `session/list`：可用，但不要把它当“自己的历史”

- **可用性**：1.5.9 capability 有 `list`；1.5.17 用户实测可用；官方文档明确“listing”。
- **scope**：不传 `cwd` 时，它会返回 agent 知道的 sessions；issue #1672 显示它还返回 Antigravity 桌面 App 的会话（`app_data_dir=antigravity`）。传 `cwd` 可过滤，但 1.5.6/1.5.9 有“后创建的 session 继承前一个 session 的目录、list 报第一个 cwd”的 bug。
- **1.5.17 精确 bug**：路径含空格或非 ASCII 时，`session/list` 返回的 `cwd` 仍是 percent-encoded（如 `/tmp/My%20Project`、`/tmp/workspace-%E4%B8%AD%E6%96%87/project`），客户端 `stat`/workspace 匹配失败。issue 仍 open。
- **分页**：ACP 规范支持 `cursor`/`nextCursor`；Antigravity 的实际分页行为**未验证**（没有公开证据）。
- **建议**：只把 `session/list` 用于“用户明确要浏览/导入”的场景；恢复时只信任本客户端持久化的 session id；对 `cwd` 做显示层 decode，但不要把它当文件系统权威路径。

依据：[issue #1672](https://github.com/google-antigravity/antigravity-cli/issues/1672)、[issue #1558](https://github.com/google-antigravity/antigravity-cli/issues/1558)、[issue #1861](https://github.com/google-antigravity/antigravity-cli/issues/1861)、[ACP Session List](https://agentclientprotocol.com/protocol/v1/session-list)。

#### `session/load`：可用，但会重放历史；1.5.15 才修好回包时机

- **可用性**：`loadSession: true`；官方文档明确 loading。
- **语义**：服务端 MUST 通过 `session/update` 重放整个 conversation，然后才回复 `session/load`。这会重放 user/agent message、tool calls、compaction 等。
- **代价**：T3 的注释直接写“Loading history replays tool calls; resume avoids replay.”，所以 T3 对 Antigravity 强制 `resumeMethod: "resume"`。
- **1.5.15 修复**：此前会“在历史重放完成前回复 `session/load`”，长会话重放 2 秒被截断；1.5.15 修复为完成重放后再回包。1.5.17 继承该修复。
- **1.5.12 的 desktop 会话问题**：`session/load` 对桌面 App 会话可以先返回成功（0 条 replay），随后 `session/prompt` 报 `trajectory not found`；`session/resume` 同样。
- **建议**：能用 `resume` 就不要用 `load`；必须用 `load` 时，做好“重放事件去重/不二次注入 prompt”的处理，并对 `trajectory not found` 做失败关闭。

依据：[ACP load 规范](https://agentclientprotocol.com/protocol/v1/session-setup#loading-sessions)、[1.5.15 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.15)、[T3 注释](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts#L244)、[issue #1672](https://github.com/google-antigravity/antigravity-cli/issues/1672)。

#### `session/resume`：可用，不重放，但 1.5.17 有跨进程回归

- **可用性**：1.5.0 引入；capability `resume: {}`；1.5.17 仍可用（#1872 描述的就是 1.5.17 的 resume 行为）。
- **语义**：恢复 session context，不 replay history；适合“继续上次对话”。
- **限制**：
  1. **不能 rewind**：Antigravity 不能把会话回退到某条消息；T3 的 “Edit from here” 是新建 session 并把保留的对话重放过去，不是原生 rewind。依据：[T3 用户文档](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/docs/user/providers-antigravity.md#L88-L91)。
  2. **desktop 会话**：`session/resume` 可先成功，随后 `session/prompt` 报 `trajectory not found`（1.5.12）。依据：[issue #1672](https://github.com/google-antigravity/antigravity-cli/issues/1672)。
  3. **1.5.17 跨进程回归**：多个 `agy acp` 进程共享默认 app data dir 时，新进程可能把另一个**正在运行**的会话当作“server restart 后中断的会话”来 resume，出现 split brain，并可能复用另一个会话的 MCP server。报告者对比 1.5.16（113 次 0 次）与 1.5.17（95 次 2 次），issue 仍 open。依据：[issue #1872](https://github.com/google-antigravity/antigravity-cli/issues/1872)（C 级用户报告，非 Google 确认）。
- **建议**：`resume` 优先；并发多进程时隔离 app data/profile，或暂缓 1.5.17 的多进程部署；不要 resume 非本客户端创建的 session id。

#### `session/close`：可用，适合 teardown

- 官方文档明确 closing；capability `close: {}`。
- ACP 规范：取消进行中工作、释放资源、幂等；`-32002` 可视为成功。
- Antigravity 侧还有版本修复：1.5.1 修了“prompt 运行时 close/reload/resume 导致 prompt 挂起”；1.5.3 修了“client 关闭连接时 CLI 在 agent backend 完成保存前退出”。依据：[1.5.1 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.1)、[1.5.3 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.3)。
- **实际幂等性未单独验证**；按规范做 best-effort，不要因 close 失败而破坏本地会话记录。

#### `session/delete`：不可用

- 1.5.9 实测：`initialize` 不宣告 `delete`；发送 `session/delete` 返回 `-32601 Method not found`。
- 官方 Sessions 文档只列 “loading, resuming, listing, and closing”，没有 deleting。
- CLI 只能在 `/resume` picker 里按 `F4` 删除；ACP 没有对应方法。issue #1559 仍 open。
- **建议**：不要在 UI 里承诺“删除远端会话”；删除只能引导用户去 CLI `/resume`，或仅删除本地投影（并明确说明不等于删除 Antigravity 侧数据）。

依据：[issue #1559](https://github.com/google-antigravity/antigravity-cli/issues/1559)、[官方 Sessions](https://antigravity.google/docs/ide/extensions/acp#sessions)、[ACP Session Delete](https://agentclientprotocol.com/protocol/v1/session-delete)。

#### `session/fork`：不可用，但这不是 Antigravity 的“缺陷”

- 1.5.14 实测 `session/fork` 返回 `-32601`；capability 没有 `fork`。依据：[issue #1770](https://github.com/google-antigravity/antigravity-cli/issues/1770)。
- ACP `session/fork` 仍是 RFD，不在 v1 stable schema 中；T3 的通用 ACP runtime 支持它，但 Antigravity flavor 不用。依据：[Fork RFD](https://agentclientprotocol.com/rfds/session-fork)、[T3 `AcpSessionRuntime.ts`](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/packages/provider-acp/src/server/AcpSessionRuntime.ts#L2743-L2758)。
- **建议**：不要把它列为“Antigravity 缺失的稳定能力”；如果要 fork，只能客户端新建 session 并重放上下文（这会带来合规与成本问题，见 §6）。

#### `additionalDirectories`：宣告了，但有已知 workspace bug

- capability 有 `additionalDirectories`；官方文档说 multi-root editors（如 Zed）可以发送额外 workspace folders。
- 但 issue #1558（1.5.6/1.5.9）显示同进程后续 session 会继承前一个 session 的目录，`session/list` 的 `cwd` 也会报错；1.5.17 的 `cwd` percent-encoding 也会影响多根判断。
- **建议**：不要把多根 workspace 当作可靠能力；若要支持，按 session 隔离进程/目录，并在 UI 里允许用户修正。

依据：[官方 Sessions](https://antigravity.google/docs/ide/extensions/acp#sessions)、[issue #1558](https://github.com/google-antigravity/antigravity-cli/issues/1558)、[issue #1861](https://github.com/google-antigravity/antigravity-cli/issues/1861)。

### 3.4 1.5.17 专项可用性表

> 下表中 1.5.17 的运行时行为来自用户 issue（C 级），不是 Google 官方 release notes；官方只确认“1.5.17 发布了这些变更”。

| 能力 | 1.5.17 可用？ | 证据/限制 |
|---|---|---|
| `session/list` | **是** | #1861 直接对 1.5.17 发 `session/list`；但空格/非 ASCII cwd 被 percent-encode |
| `session/load` | **是（继承 1.5.15 修复）** | `loadSession: true`；1.5.15 修回包时机；1.5.17 notes 无变更 |
| `session/resume` | **是** | 1.5.0 引入；#1872 描述 1.5.17 resume 行为；有跨进程误恢复 bug |
| `session/close` | **是（继承）** | 1.5.9 capability + 官方文档；1.5.17 notes 无变更 |
| `session/delete` | **否** | 1.5.9 `-32601`；官方文档不列；无后续加入证据 |
| `session/fork` | **否** | 1.5.14 `-32601`；ACP RFD，非 v1 stable |
| CLI `-r/--resume` | **是** | 1.5.16 新增；1.5.17 继承 |
| `/usage` 套餐额度 | **是（账号登录）** | 1.5.17 只改倒计时格式；`GEMINI_API_KEY` 模式无额度 |
| 公开配额 API | **否** | 官方只有 UI/`statusLine` JSON；见 §4 |

### 3.5 协议版本口径

- Antigravity 官方文档说 `agy acp` speaks **ACP protocol version 1** over stdio，server 自报 `Antigravity ACP Server`。依据：[Other editors (ACP)](https://antigravity.google/docs/ide/extensions/acp)。
- 1.5.9 的实际 `initialize` 回显 `protocolVersion: 1`。依据：[issue #1604](https://github.com/google-antigravity/antigravity-cli/issues/1604)。
- T3 发送 `protocolVersion: 2`，但安装校验接受 server 返回 1 或 2；对 1.5.x 实际协商到 1。依据：[T3 `AcpSessionRuntime.ts`](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/packages/provider-acp/src/server/AcpSessionRuntime.ts#L2324-L2332)、[T3 `AntigravityInstallation.ts`](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/AntigravityInstallation.ts#L788-L795)。
- **不要**把 ACP docs 的 schema v2 工件误读成 wire protocol v2；wire 版本由 `initialize` 的整数 `protocolVersion` 协商。

---

## 4. 额度：官方 UI / 命令 / “API” vs 上下文用量

### 4.1 官方额度面（人类可见）

| 面 | 位置 | 读什么 | 说明 |
|---|---|---|---|
| **Model Quotas** | CLI `/usage`（别名 `/quota`） | 每个 model group 的剩余额度；组内模型共享 **weekly limit** 与 **five-hour limit** | 打开时主动刷新“on disk 与 backend”的 quota；interactive TUI |
| **AI credits** | CLI `/credits` | AI Premium credit balance、当前 billing cycle 消耗、购买/升级链接 | 与 baseline quota 分开；credits 是 overage 货币 |
| **Baseline quota（App）** | Antigravity App 的 **Settings** 页 | 跨模型的 baseline quota 使用 | Plans 文档明确 |
| **Statusline** | CLI 右下角 | 剩余 AI credits（如 `AI Credits: 42`）；低额度高亮 | credits guide |
| **Remote Control 设置** | 浏览器版设置 | model quota 区 | 1.5.18 修了加载失败转圈 |
| **Overages 设置** | `/config` 或 `settings.json` 的 `useG1Credits` | 是否在 baseline 耗尽后自动用 AI credits | `Never` / `Always` 语义见 Plans |

依据：[`/usage`](https://antigravity.google/docs/cli/commands/usage/)、[`/credits`](https://antigravity.google/docs/cli/commands/credits/)、[CLI AI credits](https://antigravity.google/docs/cli/credits/)、[Plans](https://antigravity.google/docs/plans/)、[1.5.18 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.18)。

**官方原文（关键句）：**

- `/usage`：“refreshes your model configuration and quota status **from the backend** and opens an interactive TUI panel.”；“The models in a group share a **weekly limit** and a **five-hour limit**.”
- `/credits`：“displays your current AI Premium credit balance, consumption history, and links to manage your subscription or purchase additional credits.”
- Plans：“Users on Google AI Pro or Ultra plans can use purchased AI credits ... for additional overage usage above the baseline quota.”；“You can view baseline quota usage across models on the **Settings** page.”

### 4.2 机器可读面：`statusLine` JSON 与 headless 输出

官方 [`statusLine` 文档](https://antigravity.google/docs/cli/statusline/#available-json-fields) 说明：配置 `statusLine.type = "command"` 后，CLI 在 agent state 变化时用 `sh -c` 运行用户脚本，把 session state 作为 JSON 从 stdin 管道输入。该 JSON 包含：

| 字段 | 内容 | 与额度/上下文的关系 |
|---|---|---|
| `quota` | map：bucket ID → `remaining_fraction` 或 `remaining_amount`、`reset_time`、`reset_in_seconds`、可选 `disabled` | **套餐额度**；账号级 |
| `context_window` | `total_input_tokens`、`total_output_tokens`、`context_window_size`、`used_percentage`、`remaining_percentage`、`current_usage` | **上下文用量**；会话级 |
| `cost` | `total_usd`、`subagent_usd`、`estimated` | 估算花费，不是套餐额度；可能缺失 |
| `plan_tier` / `email` | 套餐/账号 | PII；不要日志/外传 |

依据：[statusLine — Available JSON fields](https://antigravity.google/docs/cli/statusline/#available-json-fields)、[statusLine — JSON payload example](https://antigravity.google/docs/cli/statusline/#json-payload-example)。

**关键限制：**

1. 它是**本地进程管道**，不是 HTTP API；没有 endpoint、没有鉴权协议、没有跨机器访问。
2. 官方文档把它描述为交互式 CLI 的 TUI status line 机制；没有 headless/批处理用法。
3. `quota` 是 vendor 定义的 bucket ID 与语义；官方文档没有给出 bucket 的稳定枚举/含义。
4. 它包含 `email`、`plan_tier` 等 PII；第三方插件读取/转发会扩大隐私面。
5. 1.5.16 起长 turn 中会周期性刷新 quota，使 `statusLine` 在 turn 结束前保持最新；这不改变“本地 JSON”的性质。

依据：[statusLine 文档](https://antigravity.google/docs/cli/statusline/)、[1.5.16 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.16)。

**官方 headless JSON**：

`agy -p ... --output-format json` 返回单个 envelope，含：

- `conversation_id`（“ID of the conversation, for resuming later”）；
- `usage`：`input_tokens`、`output_tokens`、`thinking_tokens`、`cache_read_tokens`、`total_tokens`；
- 没有 quota 字段。

依据：[Headless — JSON](https://antigravity.google/docs/cli/headless/)。

**结论：**

> 截至本文检索，Antigravity 官方文档**没有公开 HTTP 配额 API**。有文档的额度数据面包括 `/usage`、`/credits`、Settings 页、status line 和 `statusLine` 的本地 JSON。普通 headless JSON 的 `usage` 字段是 token 用量；插件读取 `/usage` 是解析该命令的 `response` 文本，不是把 `usage` 字段当作套餐额度。

### 4.3 上下文用量：官方有独立面板和协议字段

| 面 | 内容 | 说明 |
|---|---|---|
| CLI `/context` | Context Usage 面板：context window 的比例网格；按 user messages、agent responses、tool calls、system prompt/tools/overhead、rules/skills/subagents/workflows/plugins、MCP tools、free space、checkpoint buffer 分类 | 只反映当前会话的 context window，不是套餐额度 |
| `statusLine.context_window` | 总 input/output tokens、window size、used/remaining percentage、current usage（input/output/cache creation/cache read） | 机器可读，但仍是本地 JSON |
| ACP `usage_update` | `used`（当前 context tokens）、`size`（context window）、可选 `cost`（amount/currency） | agent **MAY** 发送；不是 quota |
| headless `usage` | 单次 run 的 input/output/thinking/cache read/total tokens | 不是 quota |

依据：[`/context`](https://antigravity.google/docs/cli/commands/context/)、[statusLine](https://antigravity.google/docs/cli/statusline/#available-json-fields)、[ACP Prompt Turn — usage_update](https://agentclientprotocol.com/protocol/v1/prompt-turn#session-usage-updates)、[Headless — JSON](https://antigravity.google/docs/cli/headless/)。

**Antigravity 是否实际发送 `usage_update`？**

- ACP 规范只规定 `usage_update` 是 MAY；但 T3 的 Antigravity flavor 明确设置 `replyEndsWithUsageUpdate: true`，注释说“Every model reply ends with `usage_update`”，说明 T3 在 Antigravity 1.5.x 上观察到了该通知。依据：[T3 `AntigravityAdapterV2.ts`](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts#L251)、[T3 `adapter.ts` 注释](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/packages/provider-acp/src/server/adapter.ts#L708-L712)。
- 1.5.15 release notes 说 ACP turn 在后台任务/子代理完成后“reports the combined token usage”，与该通知方向一致。依据：[1.5.15 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.15)。
- **但本文没有独立抓取 1.5.17 的实时 `usage_update` 报文**；以上是规范 + T3 源码的间接证据（A/C）。

### 4.4 额度 vs 上下文：不能互相换算

| 维度 | 额度（quota） | 上下文（context） |
|---|---|---|
| 计量对象 | 账号/模型组的套餐消耗与速率限制 | 当前会话的 token 窗口占用 |
| 作用域 | 账号级；可能跨设备/跨客户端 | 单 session |
| 官方 UI | `/usage`、Settings、`/credits` | `/context` |
| 机器可读 | `statusLine.quota`（本地 JSON） | `statusLine.context_window`、ACP `usage_update`、headless `usage` |
| 重置 | 5 小时窗口 / 每周；credits 按 billing cycle | 会话内 compaction/checkpoint；新会话重置 |
| 单位 | 剩余 fraction/amount、reset time | tokens、used/size、percentage |
| 能否换算 | **不能**：模型组费率、缓存、thinking、工具、后端计量都不同 | **不能**：token 少不等于额度剩余多 |

官方 [Context windows and tokens](https://antigravity.google/docs/learn/context-and-tokens/) 同时说“clean context makes replies ... lighter on quota”和“Larger prompts ... consume more model quota”：上下文会影响额度消耗，但两者不是同一指标。

**实操含义：**

- 不要在 UI 里用 `context_window.used_percentage` 冒充“剩余额度”。
- 不要把 `usage_update.cost` 当套餐额度；它是可选的累计成本估算，可能缺失。
- 不要从 headless `usage.total_tokens` 推算 quota；它只是单次 run 的 token 计数。

### 4.5 `GEMINI_API_KEY` 路径：没有 Antigravity 套餐额度

官方 install 文档说：使用 `GEMINI_API_KEY` 时“Model requests go directly to the Gemini API, and the CLI **never establishes an account session**”；只设置 env 不够，还要 `modelProvider: "gemini"`。依据：[Install — Using a Gemini API key](https://antigravity.google/docs/install#using-a-gemini-api-key)。

1.5.11 release notes 进一步说：用 `GEMINI_API_KEY` 连接时，`/usage`、`/quota`、`/credits` 会“loading forever or showing an empty quota”，因为“**which has no account quota to show**”；现在它们从 autocomplete/`/help` 移除，运行时会解释并指向 **AI Studio 的 key usage**，`-p` 下退出码 2。依据：[1.5.11 release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.11)。

**结论：**

- API key 模式没有 Antigravity 套餐额度可展示；不要为它做 quota UI。
- API key 的 token usage 仍可从 headless `usage` 获得；Gemini API 侧的用量/计费按 1.5.11 release notes 的指引去 AI Studio 查看，不是 Antigravity quota。
- 若产品坚持 API key 路径，额度/计费应走 Google AI Studio / Cloud Billing，而不是 Antigravity `/usage`。

### 4.6 T3 Code 的额度实现：私有接口 + 本地 token，不可复制

T3 Code 的用户文档说 **Usage > Limits** 可以看 Gemini 与共享 Claude/GPT 的剩余额度，按 5 小时/每周分组，且“include usage outside T3 Code”。依据：[T3 `providers-antigravity.md`](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/docs/user/providers-antigravity.md#L157-L159)。

但它的实现不是官方 API：

- `antigravityUsageLimits.ts` 定义了两个 Google **未公开**的 `cloudcode-pa` host，并按 `oauth-personal` / `oauth-business` 选择 endpoint 顺序。依据：[`antigravityUsageLimits.ts` L28-L34](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/antigravityUsageLimits.ts#L28-L34)。
- 它读取 profile 下的 `acp_token.json` 或 `antigravity-oauth-token`，`oauth-business` 还会读 OS keyring；会刷新 OAuth token。依据：[`antigravityUsageLimits.ts` L331-L337](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/antigravityUsageLimits.ts#L331-L337) 及 L343-L432。
- 它用用户的 OAuth access token 调用 `cloudcode-pa` 上的未公开内部配额操作，并把 User-Agent 伪装成 `antigravity/hub` 客户端。依据：[`antigravityUsageLimits.ts` L449-L456](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/antigravityUsageLimits.ts#L449-L456)。
- 它合并两个 endpoint 的 quota 结果；先试 quota summary 操作，失败再退回 model catalog 操作。依据：同文件 L470-L474。

> **合规分类：这是 vendor/private 路径，不是 Google 文档化 API。** 在官方运行时外直接使用用户的 Antigravity OAuth 凭据调用未公开接口，落入现行条款第 6 条的限制（见 §6）。本文不复制 endpoint、参数或 token 刷新步骤，DSH 插件也不采用该路径。
>
> 注意：这里说的是 T3 的 **Usage > Limits 探针**；不等于说 T3 的聊天/ACP 请求读取了用户在其他 IDE/CLI 实例中的凭据。T3 自己的文档把聊天与 quota 路径分开，本文沿用这个区分。

---

## 5. 成熟实现对照：T3 Code 与 acpx

### 5.1 T3 Code（固定 v0.1.12，commit `ca81b7b`）

固定点：[v0.1.12](https://github.com/pingdotgg/t3code/releases/tag/v0.1.12) / [`ca81b7b97a1c4b91e5ac25768d0f6629f37732fd`](https://github.com/pingdotgg/t3code/tree/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd)（2026-11-25 07:36 UTC）。

**会话历史策略：**

1. **不用 `session/list` 作为 Antigravity 历史来源。** T3 把 native ACP session id 存在自己的 provider thread 里（`nativeThreadRef.nativeId`，`strength: "strong"`），恢复时用这个 id。依据：[`adapter.ts` L1172-L1215](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/packages/provider-acp/src/server/adapter.ts#L1172-L1215)。
2. **强制 `resumeMethod: "resume"`。** Antigravity flavor 设 `resumeMethod: "resume"`；通用 runtime 在有 `loadSession` 时默认可以走 load，但 Antigravity 明确避开。依据：[`AntigravityAcpSupport.ts` L122-L129](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/acp/AntigravityAcpSupport.ts#L122-L129)、[`AcpSessionRuntime.ts` L2455-L2500](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/packages/provider-acp/src/server/AcpSessionRuntime.ts#L2455-L2500)。
3. **原因：load 会重放 tool calls。** 源码注释直说“Loading history replays tool calls; resume avoids replay.” 依据：[`AntigravityAdapterV2.ts` L244](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts#L244)。
4. **安装时校验能力。** T3 要求 `agentInfo.name === "Antigravity ACP Server"`、版本匹配、`protocolVersion` 1 或 2、`loadSession === true`、`sessionCapabilities.resume` 存在、`auth.logout` 存在、提供 `oauth-personal`。依据：[`AntigravityInstallation.ts` L788-L795](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/AntigravityInstallation.ts#L788-L795)。
5. **版本范围。** T3 需要 Antigravity >=1.5，推荐 >=1.5.12；`<1.5` 标记 broken。依据：[`model-manifest.json` L89-L97](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/model-manifest.json#L89-L97)、[用户文档 L64-L70](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/docs/user/providers-antigravity.md#L64-L70)。
6. **“Edit from here”不是原生 rewind。** T3 新开 Antigravity session，把保留下来的对话重发过去；删掉的分支不再出现。依据：[用户文档 L88-L91](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/docs/user/providers-antigravity.md#L88-L91)。

**T3 没有做什么：**

- 没有为 Antigravity 调用 `session/list` 作为恢复来源；通用 `listSessions` 存在，但 Antigravity driver/adapter 没有调用。依据：固定 commit 中 `grep listSessions` 只命中通用 runtime 与测试，未命中 Antigravity adapter/driver。T3 另有一个 ACP Registry 的 session 浏览入口，与本 Antigravity 线程恢复无关。
- 没有用 `session/delete` 或 `session/fork` 管理 Antigravity 会话（capability 也不提供）。
- 没有把 Antigravity 的历史复制成自己的 source of truth；它自己保存的是 UI 投影 + native id。

**T3 的私有辅助读取（不要把它当协议）：**

- T3 只读打开 `<profile>/antigravity-acp/conversations/<sessionId>.db`，解析 `trajectory_metadata_blob` 来确认 session 归属/workspace；用于子代理展示等。依据：[`AntigravitySessionFiles.ts` L57-L85](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/acp/AntigravitySessionFiles.ts#L57-L85)。
- 这不是公开契约；字段号随运行时变化，且需要防符号链接。DSH 插件不应把私有 SQLite 解析作为功能前提。

### 5.2 T3 Code 的额度实现（风险对照）

- 文档呈现：Usage > Limits，5h/weekly，包含 T3 之外的用量。依据：[用户文档 L157-L159](https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/docs/user/providers-antigravity.md#L157-L159)。
- 实现：读 token/keyring + 刷新 OAuth + 调 `cloudcode-pa` 的未公开内部操作 + 伪装 User-Agent；见 §4.6。
- **这不是公开的 Google API，也不属于 ACP。** 不能把第三方做到了额度展示当成该凭据与私有接口路径获准的证据。

### 5.3 acpx（辅助对照）

固定点：[`3bc048964a4fd3ef1e4c3a683646ee7d926b8382`](https://github.com/openclaw/acpx/tree/3bc048964a4fd3ef1e4c3a683646ee7d926b8382)（2026-11-24）。

**会话策略：**

- `sessions list` 优先 agent 的 ACP `session/list`（仅当 `sessionCapabilities.list` 存在）；未宣告 `list` 或 agent 无法启动（spawn failed）时回退本地 `~/.acpx/sessions` 记录；已宣告但请求失败则抛错，不静默伪造。依据：[`command-handlers.ts` L622-L655](https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/src/cli/command-handlers.ts#L622-L655)、[`sessions.md` L51-L56](https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/docs/sessions.md#L51-L56)。
- 恢复优先 `session/resume`，否则 `session/load`，两者都没有则报错。依据：[`session-management.ts` L147-L164](https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/src/session/execution/session-management.ts#L147-L164)、[`client.ts` L505-L515](https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/src/acp/client.ts#L505-L515)。
- 本地 session 以 `(agentCommand, absoluteCwd, optional name)` 为 key，支持 `sessions new/list/show/history/close/prune`。依据：[`sessions.md`](https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/docs/sessions.md#L10-L47)。

**Antigravity 路径的重要区别：**

- acpx 的 `antigravity` 用的是 ACP Registry 的独立 server（`agy_acp_server.par` / `.exe`），不是 `agy acp` CLI；它明确说“separate download and sign-in from the Antigravity IDE and CLI”，不 wrap `agy --print`。依据：[`agents/Antigravity.md` L3-L18](https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/agents/Antigravity.md#L3-L18)。
- 因此 acpx 的 list/resume 行为只能证明“ACP 客户端模式的通用做法”，不能直接证明 `agy acp` 1.5.17 的行为；后者的证据在 §3。
- acpx 没有套餐 quota 探针；它跟踪 ACP 的 token usage/`usage_update`，并只在输出层把 provider 的 quota/rate-limit 错误转成可读提示。依据：[acpx CHANGELOG](https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/CHANGELOG.md#L133-L137)、[acpx `conversation-reducer.ts`](https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/src/session/conversation-reducer.ts#L452-L460)。

### 5.4 可复用 / 不可复用的模式

**可复用（协议层）：**

- capability-gated：list/load/resume/close 各自检查能力位，不靠版本号。
- 恢复优先 `resume`，`load` 只作 fallback。
- 持久化 native session id，而不是复制历史。
- list 的结果只用于“用户主动浏览”，恢复只用本客户端创建的 id。
- close 做 best-effort，失败不破坏本地记录。

**不可复用（合规/稳定性）：**

- 读 token/keyring + 刷新 OAuth + 私有 quota 接口（T3 的 quota 路径）。
- 解析私有 SQLite/protobuf（T3 的子代理/归属校验）。
- 用 `SSH_CONNECTION` 绕过 keyring 共享（T3 的 profile 隔离技巧）。
- 冒充 Zed `clientInfo` 解锁模型（T3 历史 PR #26876；1.5.1 后已改回）。
- 用 `session/list` 返回的 desktop/foreign session 直接 resume。

---

## 6. 合规边界：官方 vs vendor/private

### 6.1 分类表

| 类别 | 具体例子 | 官方？ | 对 DSH 插件可用？ |
|---|---|---|---|
| **官方协议** | `agy acp` over stdio；ACP `initialize`/`session/new`/`session/prompt`/`session/load`/`session/resume`/`session/list`/`session/close` | 是（Google 文档 + ACP 规范） | 侧栏用未修改的 agent 做 ACP 聊天，不注册模型 provider（见 §6.2） |
| **官方 CLI UI** | `agy` 的 `/usage`、`/credits`、`/context`、`/resume` | 是 | 插件不驱动或抓取交互式终端界面 |
| **官方本地 JSON** | `statusLine` 的 `quota`/`context_window` | 是（文档化本地接口） | 不建议：需要运行交互式 CLI，且含 PII；不是网络 API |
| **官方 headless JSON** | `agy -p --output-format json` 的 `usage`/`conversation_id`；`/usage` 的 `response` 文本 | headless 格式有文档；`/usage` 文本形状是项目观察 | 现行条款允许原装 CLI 的 headless 模式；侧栏只使用只读 `/usage` 快照，不读取凭据、不调用私有 API |
| **vendor/private** | T3 的 `cloudcode-pa` 内部 quota 探针 | 否 | **禁止**：未公开接口 + 读 token |
| **私有凭据** | `acp_token.json`、`antigravity-oauth-token`、OS keyring | 否 | **禁止**：读取/刷新/导入 OAuth 凭据 |
| **私有存储** | `conversations/*.db`、`conversation_summaries.db` | 否 | 不应作为功能前提；只读解析也没有公开契约 |
| **本地缓存** | `cache/last_conversations.json` | 官方文档描述，但不是 API | 只适合 CLI 自身；插件不应依赖 |

### 6.2 与本主题直接相关的官方口径

- [现行条款第 6 条](https://antigravity.google/terms)与[官方 headless FAQ](https://antigravity.google/docs/faq#can-i-use-antigravity-cli-headless-mode-from-another-harness-or-share-accounts)明确允许经受支持接口运行未修改的 Antigravity，包括第三方 ACP 界面、在另一套 agent 框架中作为工具或子代理调用，以及 headless CLI。仍禁止在官方运行时外直接使用凭据或权益、把 agent 改作裸模型代理或推理后端，以及跨用户共享、汇集或转售个人权益。违规可能暂停 Antigravity 访问，可申诉，不影响整个 Google 账号。
- **只看额度不构成例外。** 外部程序直接拿 OAuth token 调私有接口，和让原装 CLI 自己认证、再读取其命令输出，是两条不同的路径。headless 模式的许可不等于 Google 承诺 `/usage` 的输出格式稳定。

> 2026 年 11 月论坛回复是历史背景；现行条款与完整时间线见[协议调研](protocol-research.md)。

### 6.3 本文明确不提供的东西

- 不提供 `cloudcode-pa` 的 endpoint 路径、请求体、header、operation 参数、token 刷新步骤。
- 不提供读取 `acp_token.json` / `antigravity-oauth-token` / keyring 的方法。
- 不提供多账号、账号轮换、代理/回调中继、`--dangerously-skip-permissions` 的用法。
- 不提供从 `session/list` 恢复 desktop/foreign session 的操作步骤。

---

## 7. 对 DSH 的可执行结论

### 7.1 会话历史（如果未来接真实 ACP）

1. **只做 capability-gated。** `initialize` 后读取：
   - `agentCapabilities.loadSession`
   - `agentCapabilities.sessionCapabilities.list`
   - `agentCapabilities.sessionCapabilities.resume`
   - `agentCapabilities.sessionCapabilities.close`
   不要从 `agentInfo.version >= 1.5.17` 推断任何一项。
2. **持久化 native session id + cwd + 创建来源。** 恢复时只恢复本客户端创建的 id；不要用 `session/list` 返回的任意 session 直接 resume。
3. **`resume` 优先，`load` 只 fallback。** 如果只有 `load`：
   - 预期会收到完整历史重放（包括 tool calls）；
   - 不要把重放内容再次作为 prompt 发回；
   - 对重放事件做幂等/去重；
   - 对 `trajectory not found`、超时、`-32002` 做失败关闭。
4. **不要假设 `delete`/`fork`。** UI 不要提供“删除远端会话”或“原生 fork”；原生会话由 CLI 管理。本项目不通过重发历史来模拟 fork。
5. **处理 1.5.17 已知 bug：**
   - `session/list` 的 `cwd` 可能 percent-encoded；显示层 decode，但不要用它做文件系统权威判断。
   - `session/list` 可能返回 desktop sessions；不要自动 resume。
   - 多进程共享 app data 时，1.5.17 可能跨进程误 resume；隔离 profile/app data，或限制并发。
   - `additionalDirectories` 有继承/编码 bug；不要把它当可靠多根能力。
6. **close 做 best-effort。** 按 ACP 幂等语义处理；close 失败只记录，不要丢弃本地会话记录。

### 7.2 额度（侧栏现行做法）

1. **只在用户刷新时读取套餐额度快照。** 侧栏用 `agy -p /usage --output-format json`，解析 `response` 中的每周和五小时剩余额度行；此前本机 1.5.17 观察到 `num_turns: 0`。格式变更或结果不可用时不编造额度，也不回退到私有接口、凭据或 `statusLine`。
2. **上下文用量单独展示。** 用 ACP `usage_update` 的 `used`/`size`，不要从 token 数量或 `usage_update.cost` 推算套餐额度。
3. **API key 不使用 Antigravity 订阅额度。** `/usage` 在 key 模式下不可用；按对应 API/Cloud 的方式查看用量及计费。

实现与验证入口：[侧栏说明](../.dsh-created-plugins/e7f3e888-c0cc-4218-8d23-485d67989bbc/README.md#runtime-panel-and-plan-quota)、[离线额度测试](../.dsh-created-plugins/e7f3e888-c0cc-4218-8d23-485d67989bbc/test/quota.test.mjs)。本次未重跑真实额度查询。

### 7.3 版本与并发（2026-11-26 核查）

- **1.5.18 是原核查时的最新版本**；1.5.17 是原任务要求核查的版本，当时有两条 1.5.17 专项开放 issue（#1861 cwd 编码、#1872 跨进程 resume）。
- **1.5.15+ 是 `session/load` 的最低可靠基线**（回包时机修复）。
- **1.5.16+ 才有 CLI `-r/--resume` 别名**；如果只支持 `--conversation`，不要声称支持 `-r`。
- **1.5.0+ 才有 ACP `session/resume`**；1.5.0 以下没有 `agy acp`。
- **并发**：多个 `agy acp` 进程共享默认 app data 时，1.5.17 有跨进程 resume/MCP 误路由报告；在隔离 app data/profile 前，不要按“每会话一个进程 + 同一默认目录”部署。
- **T3 的推荐是 >=1.5.12**，但它没有验证 1.5.17/1.5.18；不要把 T3 的推荐当成 1.5.17 的兼容性证明。

### 7.4 离线测试建议（不启动 agy）

在现有 fixture 中增加以下场景，全部用 JSON-RPC 替身，不运行真实 `agy`：

1. `initialize` 宣告 `list`/`resume`/`close`，但**不宣告** `delete`/`fork`；客户端只调用已宣告的方法。
2. 只宣告 `loadSession`、不宣告 `resume`：客户端走 load，并正确处理重放（不重复注入 prompt）。
3. `session/list` 返回含空格/非 ASCII 的 percent-encoded `cwd`：客户端 decode 显示但不拿它做恢复权威。
4. `session/list` 返回 desktop session，`session/resume` 成功但 `session/prompt` 返回 `trajectory not found`：客户端失败关闭，不静默新开。
5. `session/delete` 返回 `-32601`：客户端显示“不支持删除”，不重试。
6. `session/close` 返回 `-32002`：按成功处理。
7. `usage_update` 缺失：客户端不显示假 quota，只显示“unavailable”。
8. 1.5.17 跨进程误 resume：无法在 fixture 里真实复现，但可模拟“resume 到了非本客户端创建的 session id”并拒绝。

---

## 8. 未决问题 / 未验证项

1. **1.5.18 是否修复 #1861 / #1872？** 1.5.18 release notes 没有提到；本文未运行 1.5.18，不能确认。需要官方 issue 更新或实测。
2. **`session/list` 的 cursor 分页在 Antigravity 上是否真正实现？** ACP 规范要求；没有公开实测。不要假设 `nextCursor` 一定出现。
3. **`session/list` 的 `cwd` 过滤在 1.5.17 是否可靠？** 规范支持；#1558/#1861 表明 workspace/cwd 有 bug。需要实测。
4. **`additionalDirectories` 在 1.5.17 的实际行为？** capability 宣告；#1558 表明继承 bug；未验证修复。
5. **`usage_update` 在 1.5.17 的具体字段/频率？** T3 源码表明存在；本文未抓取实时报文。
6. **quota bucket ID 的稳定语义？** `statusLine` 只给 map；官方没有 bucket 枚举/文档。不要硬编码 bucket ID。
7. **T3 的 `cloudcode-pa` 路径是否会被 Google 执法？** 本文只按现行条款和固定版本源码分类，不预测对具体软件或账号的处理。
8. **ACP Registry 1.5.2 独立 server 是否支持 list/resume/close？** 未验证；不要用 acpx 的行为外推到 CLI 1.5.17。

---

## 9. 证据索引

### 9.1 官方 Antigravity 文档

| 主题 | 链接 | 关键原文/用途 |
|---|---|---|
| ACP 会话 | https://antigravity.google/docs/ide/extensions/acp#sessions | “The server supports loading, resuming, listing, and closing sessions.”；“Resuming a session reopens the conversation without replaying its history.” |
| CLI reference | https://antigravity.google/docs/cli/reference/ | `/resume`、`/usage`、`/quota`、`/context`、`/credits`；`-c/--continue`、`--conversation`、`-p` |
| Resume | https://antigravity.google/docs/cli/commands/resume/ | picker、`-c`、`--conversation`、`last_conversations.json`、导入 App |
| Managing conversations | https://antigravity.google/docs/cli/conversations/ | workspace scoping、`/fork`、`/compact` |
| `/usage` | https://antigravity.google/docs/cli/commands/usage/ | backend refresh；weekly + 5-hour limits |
| `/credits` | https://antigravity.google/docs/cli/commands/credits/ | balance、consumption、purchase links |
| `/context` | https://antigravity.google/docs/cli/commands/context/ | context window 分类；不是 quota |
| Status line | https://antigravity.google/docs/cli/statusline/#available-json-fields | `quota`、`context_window`、`cost`、`plan_tier`、`email` |
| Headless | https://antigravity.google/docs/cli/headless/ | `--output-format json`；`usage` token counts；`conversation_id` |
| Plans | https://antigravity.google/docs/plans/ | baseline quota；5h/weekly；AI credits overage；Settings 页 |
| CLI AI credits | https://antigravity.google/docs/cli/credits/ | statusline credit indicator；`useG1Credits` |
| Context/tokens | https://antigravity.google/docs/learn/context-and-tokens/ | context 与 quota 的关系/区别 |
| Install API key | https://antigravity.google/docs/install#using-a-gemini-api-key | “never establishes an account session”；必须 `modelProvider: "gemini"` |
| FAQ | https://antigravity.google/docs/faq | 第三方 UI、工具或子代理调用、headless 的用法与限制 |
| Terms | https://antigravity.google/terms | §6 受支持接口与运行时外使用的区别 |

### 9.2 官方 Releases（逐版本）

| 版本 | 链接 | 本文使用点 |
|---|---|---|
| 1.5.0 | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.0 | `agy acp` 加入；`session/resume` |
| 1.5.1 | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.1 | 模型开放；会话 bug 修复 |
| 1.5.3 | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.3 | client close 时保存 |
| 1.5.4 | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.4 | reload/resume mode |
| 1.5.9 | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.9 | auth/ACP 修复 |
| 1.5.10 | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.10 | session list race |
| 1.5.11 | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.11 | API key 无 quota |
| 1.5.15 | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.15 | `session/load` 修复；会话存储 |
| 1.5.16 | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.16 | `-r/--resume`；quota 刷新 |
| 1.5.17 | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.17 | 任务指定版本；`/usage` 格式；无会话方法变更 |
| 1.5.18 | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.18 | 当前最新；Remote Control quota 修复 |

### 9.3 Issues（运行时证据/限制）

| Issue | 版本 | 用途 |
|---|---|---|
| [#1604](https://github.com/google-antigravity/antigravity-cli/issues/1604) | 1.5.9 | 实际 `initialize` capability 回显：list/resume/close/load/additionalDirectories；无 delete/fork |
| [#1559](https://github.com/google-antigravity/antigravity-cli/issues/1559) | 1.5.9 | `session/delete` 返回 `-32601`；无 delete |
| [#1558](https://github.com/google-antigravity/antigravity-cli/issues/1558) | 1.5.6/1.5.9 | 后续 session 继承目录；`session/list` cwd 错 |
| [#1672](https://github.com/google-antigravity/antigravity-cli/issues/1672) | 1.5.12 | list/resume 接受 desktop session，prompt 报 `trajectory not found` |
| [#1770](https://github.com/google-antigravity/antigravity-cli/issues/1770) | 1.5.14 | 无 fork；`session/fork` `-32601` |
| [#1861](https://github.com/google-antigravity/antigravity-cli/issues/1861) | 1.5.17 | `session/list` cwd percent-encoded（空格/非 ASCII） |
| [#1872](https://github.com/google-antigravity/antigravity-cli/issues/1872) | 1.5.17 | 多进程跨进程 resume 活跃会话；MCP 误路由 |
| [#1811](https://github.com/google-antigravity/antigravity-cli/issues/1811) | 1.5.16 | 无 `agy sessions --json` / 程序化 session introspection |

### 9.4 ACP 规范

| 主题 | 链接 |
|---|---|
| Session Setup（new/load/resume/close/additionalDirectories） | https://agentclientprotocol.com/protocol/v1/session-setup |
| Session List | https://agentclientprotocol.com/protocol/v1/session-list |
| Session Delete | https://agentclientprotocol.com/protocol/v1/session-delete |
| Prompt Turn / usage_update | https://agentclientprotocol.com/protocol/v1/prompt-turn#session-usage-updates |
| Schema | https://agentclientprotocol.com/protocol/v1/schema |
| Session List stabilized | https://agentclientprotocol.com/announcements/session-list-stabilized |
| Session Close stabilized | https://agentclientprotocol.com/announcements/session-close-stabilized |
| Session Delete stabilized | https://agentclientprotocol.com/announcements/session-delete-stabilized |
| Fork RFD（非 stable） | https://agentclientprotocol.com/rfds/session-fork |

### 9.5 T3 Code 源码（固定 `ca81b7b`）

| 主题 | 链接 |
|---|---|
| Antigravity flavor（resumeMethod、clientInfo、capabilities） | https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/acp/AntigravityAcpSupport.ts#L122-L140 |
| Adapter（load replay 注释、usage_update） | https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts#L244-L251 |
| Generic ACP session setup（resume 优先/load fallback） | https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/packages/provider-acp/src/server/AcpSessionRuntime.ts#L2455-L2500 |
| Generic ACP listSessions（能力门控） | https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/packages/provider-acp/src/server/AcpSessionRuntime.ts#L2762-L2780 |
| Native thread ref | https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/packages/provider-acp/src/server/adapter.ts#L1172-L1215 |
| Install validation | https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/AntigravityInstallation.ts#L788-L795 |
| Version manifest | https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/model-manifest.json#L89-L97 |
| Quota probe（私有 endpoint/token；仅分类引用） | https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/antigravityUsageLimits.ts#L320-L480 |
| Private SQLite session reading | https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/apps/server/src/provider/acp/AntigravitySessionFiles.ts#L57-L85 |
| 用户文档（版本/limits/Edit） | https://github.com/pingdotgg/t3code/blob/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd/docs/user/providers-antigravity.md#L64-L70 |

### 9.6 acpx 源码（固定 `3bc0489`）

| 主题 | 链接 |
|---|---|
| 恢复优先 resume、fallback load | https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/src/session/execution/session-management.ts#L147-L164 |
| `sessions list` 优先 agent list、回退本地 | https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/src/cli/command-handlers.ts#L622-L655 |
| 能力位检查 | https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/src/acp/client.ts#L505-L515 |
| sessions 文档 | https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/docs/sessions.md#L51-L56 |
| Antigravity 使用 Registry 独立 server | https://github.com/openclaw/acpx/blob/3bc048964a4fd3ef1e4c3a683646ee7d926b8382/agents/Antigravity.md#L3-L18 |

---

## 10. 最终一句话

**会话历史可以按 ACP 能力位做“resume 优先、list 只作浏览、绝不假设 delete/fork”；额度则只能承认“官方 UI + 本地 statusLine JSON”，不能把 T3 的私有 quota 探针带进 DSH。1.5.17 可用，但先处理它的 cwd 编码与多进程 resume 两个开放 bug；1.5.18 已是更新版本。**
