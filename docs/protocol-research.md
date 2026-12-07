# Antigravity CLI × ACP × DSH：官方支持、协议版本与授权风险（原始来源笔记）

- 初稿检索：2026-11-26（上海时区）；**条款复核：2026-12-01 11:52 UTC（上海 19:52）**。
- **现行依据**：第 3 节对照 2026-12-01 核对的正式条款与 FAQ；旧版条文、FAQ 与论坛答复仅作历史记录。论坛答复与仓库维护者评论不替代正式条款。
- **交付范围**：[根验证包](../README.md)只运行离线替身；[侧栏插件](../.dsh-created-plugins/e7f3e888-c0cc-4218-8d23-485d67989bbc/README.md)是单用户 ACP 界面，由原装 `agy` 处理登录与会话。两者都不是下文比较的外部 `KouzakiUmi/dsh-antigravity-acp`。第 9 节的 API key 隔离研究不是当前交付计划。
- 研究范围：Google Antigravity CLI 对第三方 ACP client（尤其是 DSH 这类 coding agent / harness）的官方支持；公开 ACP 规范与版本；Google 官方条款、FAQ、论坛口径与授权/许可风险；`KouzakiUmi/dsh-antigravity-acp` 的 README/方案描述。
- 操作边界：未启动 `agy`、未登录/使用任何 Google 账号、未安装或启用插件、未读取该仓库 `src/` 与 `tests/` 实现代码；协议事实来自 ACP 官方规范，产品事实来自 Antigravity 官方文档/条款/论坛与仓库 README。
- 证据分级：**A** = 条款/官方文档/官方仓库/ACP 规范；**B** = Google Antigravity 论坛的官方回复（具体，但不是正式法律文本）；**C** = 第三方仓库 README 的自我声明（未核验实现）。

---

## 0. 结论先行（TL;DR）

### 0.1 一句话结论

**Antigravity 官方提供 ACP server（`agy acp`，ACP protocol v1 over stdio）。2026-12-01 的现行 Terms 第 6 条明确允许：用第三方 UI 通过 ACP 包装未修改的 Antigravity、把它作为另一 harness 的 tool/subagent、使用 headless 模式 `agy -p`、以及通过受支持的扩展机制（custom agents、MCP servers、skills、rules、hooks、plugins、prompt extensions）配置它；同时仍禁止把 Antigravity 的凭据/权益直接拿到官方 runtime 之外使用、修改或绕过 runtime、把 Antigravity 降级为外部 agent loop 的“裸模型代理/推理后端”，以及共享/池化/转售权益。**

因此，合规判断已从“第三方 harness 一律不允许”转为“**是否仍让 Antigravity 作为 agent、是否只走受支持接口**”。thin ACP client（`agy` 拥有会话、system prompt、工具与历史，DSH 只负责把用户直接输入送进去并渲染结果）落在允许侧；把 `agy` 注册成 DSH 的 model provider、由 DSH 拥有 system prompt/工具/外部循环、只从 `agy` 取模型 token，仍可能命中 §6(b) 的 “raw model proxy for an external agent loop”。违反的后果被限定为暂停 Antigravity access（有申诉路径），条款明确不影响 broader Google account；但历史封禁是否追溯、执法是否一致，仍需另行评估。

### 0.2 建议（按优先级）

1. **保持 `agy` 是 agent。** 让 ACP 提示词只含用户直接输入的内容和附件；会话、system prompt、工具、历史都由 `agy` 拥有。当前侧栏是薄 ACP 客户端，不注册 DSH model provider、不桥工具；不要把它改成 DSH 的外部 agent loop 只从 `agy` 取模型输出——这是 §6(b) “raw model proxy for an external agent loop or inference backend” 的风险区。把 `agy` 作为 tool/subagent 调用是明文允许的，但被调用的必须仍是执行自身 loop 的 `agy`，而不是被降级成推理端点。
2. **不读取/写入任何凭据。** 不读 OAuth token、钥匙串、`~/.gemini` 凭据文件；不导入本机 CLI 登录态；不做 OAuth 回调中继/代理模式。§6(a) 明确禁止把 Antigravity 提供的 entitlement/credential 直接用于官方 runtime 之外的第三方软件；让 `agy` 自己持有并使用登录态才是允许侧。
3. **不修改/绕过 runtime、不伪装客户端。** 使用官方二进制和受支持的 ACP 接口；如实声明 `clientInfo`；不注入请求头；不把历史重新拼进提示词。
4. **headless 与额度查询。** 现行 FAQ 明确 `agy -p`（包括作为其他 harness 的 tool/subagent）允许；但只用于官方支持的用途，不能把 `agy -p` 变成 DSH loop 的模型推理端点。产品只实现 `/usage`：把 `agy -p /usage --output-format json` 的返回当作**已观察的 CLI 输出**——在 1.5.17 上观察到 `num_turns: 0`，这不是官方保证，也不是公开的 JSON quota schema；不做跨用户共享、池化或转售。
5. **区分“直连 Gemini API”与“原装 Antigravity 的 API-key 认证模式”。** 若需求是 raw 模型/外部 loop，应使用 **Gemini API（Google AI Studio / Gemini Enterprise Agent Platform）直接调用**，不经 Antigravity；这是另一条产品路径，不是 Antigravity 的合规豁免。若仍运行原装 `agy`/`agy acp` 并用 `gemini-api-key`/`agent-platform`，它只是认证与计费方式：**不解除 §6(b)**，也不扩大模型范围（非名单 ACP client 仍只有 Gemini）。**注意：仅设置 `GEMINI_API_KEY` 环境变量不够**——官方 GitHub issue #1542 明确说，如果本机已有缓存的 `oauth-personal` 登录，`agy acp` 启动时仍可能静默复用它；必须在 `session/new` 前显式发送 ACP `authenticate({ methodId: "gemini-api-key" })`（或设置 `modelProvider: "gemini"`，或先 `agy logout`）。详见第 9 节。
6. **技术实现按 ACP v1 做对**：`initialize` 协商 `protocolVersion: 1`、诚实 `clientInfo`、按能力协商、在使用 API key 时于 `session/new` 前显式 `authenticate`、处理 `-32000 Authentication required`、用 `configOptions` 暴露模型/思考档位、正确实现 `session/load`/`cancel`/权限请求；不要把“协议约束”当成 OS 沙箱。
7. **供应链与许可**：ACP Registry 的 `antigravity-acp` 条目已给每个平台压缩包的 `sha256`，并标注 `license: "proprietary"`、`license_url: https://antigravity.google/terms`；不要再分发 Google 二进制，运行时下载需用户同意并校验校验和；插件 MIT 只覆盖插件自身代码。
8. **`--dangerously-skip-permissions` 仍按官方文档处理**：只建议 sandbox 或一次性环境；条款没有点名它，不要把它说成“条款明文禁止”，但也不要默认使用。
9. **商业分发/非官方声明**：MIT 只覆盖插件自身；保留 Antigravity Terms 链接；不使用 Google/Antigravity 标志暗示背书；若收费或企业部署，另做法律评估。

### 0.3 使用方式与条款依据

| 形态 | 条款依据（明文/推断/非条款） | 结论 |
|---|---|---|
| 在 Zed / JetBrains / Android Studio / Xcode / VS Code 中交互使用 `agy acp`，Antigravity 作为 agent | §6 允许句 “supported interfaces” + 官方 ACP 文档（A，明文） | 允许 |
| 第三方 UI（含 thin interactive client）通过 ACP 包装未修改的 Antigravity；人直接输入，`agy` 拥有登录、system prompt、工具、历史 | §6 允许句 “wrapping it with a third-party UI (e.g., via agent client protocol)”（A，明文） | 允许 |
| 另一 harness 把未修改的 `agy`（`agy acp` 或 `agy -p`）作为 tool/subagent 调用，`agy` 仍执行自己的 agent loop | §6 允许句 “calling it as a tool or subagent from another harness” + FAQ（A，明文） | 允许 |
| DSH 把 `agy acp` 注册为 model provider，DSH 拥有 system prompt/工具/外部 loop，只取模型输出 | §6(b) “raw model proxy for an external agent loop” 的适用事实判断；条款未定义边界（A 文本，推断适用） | 可能禁止 |
| 第三方 UI/子代理（包括向他人分发）；终端用户 consumer OAuth，但仅作 thin UI/子代理、`agy` 仍是 agent | 接口使用：允许句（明文）；§6 不评价“商业/分发”本身，只受 (a)(c) 与其他条款约束 | 接口允许；商业/分发需另评估，不要写成 §6 明文许可 |
| 自建代理模式 / 中继 OAuth 回调 | 无逐字“代理模式”；推断命中 (a) “credentials ... outside the official runtime” 与 (b) “bypassing the Antigravity runtime”（推断） | 推断禁止 |
| 读取/写入 CLI 凭据文件、导入登录态 | (a) “using entitlements or credentials ... directly within third-party software ... outside the official Antigravity runtime”（明文） | 禁止 |
| `--dangerously-skip-permissions` 驱动 harness 工具 | 条款未提；官方文档只建议 sandbox/一次性环境（非条款问题） | 不据此判断条款 |
| 跨用户共享/池化/转售 individual entitlements | (c) “sharing, pooling, or reselling individual entitlements across multiple users”（明文） | 禁止 |
| 同一用户自己的多账号轮换 | 第 6 条未单独列举；旧 FAQ 曾称 “automating account rotation ... not supported”（见历史归档） | 不能把现行文本未单列该情形读成许可；本项目不提供 |
| 在非名单 ACP client 使用第三方模型（Opus/Sonnet 等） | 非条款：官方 ACP 文档的模型可用性限制（A） | 功能不可用 |
| `agy -p /usage` 查询套餐额度（产品只实现 `/usage`） | 允许句 “using the Antigravity CLI in headless mode”（明文）；输出是观察文本，非官方 quota schema | 允许查询；数据性质需标注 |

> 历史口径提示：2026-12-01 之前，论坛官方回复把允许形状收窄为 “thin client only”，并称 outer harness / model provider 不允许。该口径是 B 级解释性证据，与现行 A 级条款冲突处**不再适用**；保留在 3.3 仅作历史与执法语境参考。

---

## 1. 官方 Antigravity CLI 的 ACP 支持（事实）

### 1.1 命令、传输与定位

官方文档 [Agent Client Protocol (ACP) - Antigravity CLI](https://antigravity.google/docs/cli/acp/)：

> “Use Antigravity CLI as the coding agent inside your editor. The `agy acp` command starts an Agent Client Protocol (ACP) server, so editors that support ACP, such as Zed, JetBrains IDEs, Android Studio, and Xcode, can run the agent in their own chat panel.”

> “Your editor launches `agy acp` as a subprocess and talks to it with JSON-RPC over `stdin` and `stdout`. You don't run the command yourself. The agent, its tools, your sign-in, and your settings come from Antigravity CLI, so the agent behaves the same in the editor as it does in the terminal.”

更完整的 [Other editors (ACP)](https://antigravity.google/docs/ide/extensions/acp) 文档给出关键事实：

> “Any ACP client can launch Antigravity CLI. Configure it to run this command with the project directory as the working directory: `agy acp`. The server speaks ACP protocol version 1 over `stdio` and identifies itself as `Antigravity ACP Server`.”

> “`agy acp` starts an ACP server that talks JSON-RPC over `stdin` and `stdout`. Your editor launches it as a subprocess, sends prompts, and renders the agent's replies, tool calls, file diffs, and permission requests in its native UI.”

要点：
- 官方 ACP server 是 **`agy acp`**；JSON-RPC over stdio；**ACP protocol version 1**；server 自报名称 **`Antigravity ACP Server`**。
- 官方页面以 “editor / IDE 的 chat panel” 描述用法；现行 Terms 的允许范围更宽（第三方 UI via ACP、tool/subagent、headless），不要把该页的 editor 场景当成 ACP 的唯一允许用途（见 3.1）。
- 官方同时说明：agent、工具、登录态、设置都来自 Antigravity CLI，即 **Antigravity 仍是 agent**。

### 1.2 官方列出的客户端

- 原生支持：**Zed、JetBrains IDEs（AI Chat）、Android Studio、Xcode**。
- **VS Code 不原生支持 ACP**，需要社区扩展 [ACP Client](https://marketplace.visualstudio.com/items?itemName=formulahendry.acp-client)。
- “Other clients” 标签页说“任何 ACP client 都可以启动”。2026-12-01 之前论坛曾把允许形状收窄为交互式 editor / thin client；现行条款已明确允许第三方 UI 与 tool/subagent（见 3.1、3.3）。

### 1.3 认证方式（官方表格）

官方 ACP 文档 [Authentication](https://antigravity.google/docs/ide/extensions/acp#authentication)：

> “`agy acp` uses the credentials you cached with an interactive `agy` session. If no credentials are available, requests fail with the error `Authentication required` (code `-32000`)...”

| 方法 | ID | 说明 |
|---|---|---|
| Log in with Google | `oauth-personal` | 浏览器登录个人 Google 账号 |
| Log in with Gemini Enterprise | `oauth-business` | 浏览器登录 Gemini Enterprise |
| Gemini API key | `gemini-api-key` | 从 agent 环境读 `GEMINI_API_KEY` |
| Gemini Enterprise Agent Platform | `agent-platform` | 原 Vertex AI；ADC + `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION`（或 `settings.json` 的 `gcp.*`） |
| Log in from the terminal | `terminal-login` | 终端粘贴 code 登录；仅提供给支持 ACP terminal authentication 的 client |

注意：`terminal-login` 是 ACP `type: "terminal"` 的认证方法，client 必须声明 `clientCapabilities.auth.terminal = true`，且**不能**对它调用 `authenticate`（见 2.4）。

**关键补充（2026-11-26 核对）**：官方 ACP 文档说 `gemini-api-key` “Reads `GEMINI_API_KEY` from the agent's environment”，但**仅注入 env 不足以覆盖已有的缓存 `oauth-personal` 登录**。官方 GitHub issue #1542 的 Google collaborator 明确要求：在 `session/new` 之前发送显式 ACP `authenticate`，`methodId` 为 `gemini-api-key`；或者设置 `modelProvider: "gemini"`，或者先 `agy logout`。否则 `agy acp` 可能静默复用缓存个人 OAuth。详见第 9 节。

### 1.4 模型与思考档位

官方 ACP 文档：

> “The server exposes two session options that clients show as pickers: Model（The models available to your account）; Thinking level（`Low`, `Medium`, `High`, `Extra`, `Max`）.”

> “Gemini models are available in every client. Third-party models are only offered to JetBrains IDEs (including JetBrains Air), Android Studio, Android Performance Analyzer, Zed, and Xcode.”

含义：
- **Gemini 模型对所有 ACP client 开放**。
- **第三方模型（Claude/GPT 等）只对上述第一方/特定 IDE 开放**；DSH 不在名单内。Google 论坛 2026-11-12 的回复也明确：“General ACP clients outside supported IDEs (JetBrains, Android Studio, Zed, and Xcode) are scoped to Gemini models.”
- 这与 `dsh-antigravity-acp` README 中出现的 Opus 5.5 / Sonnet 5.5、Claude/GPT 额度组存在潜在冲突：在 DSH 这类非名单 ACP client 中它们很可能不可用。这是**模型可用性限制**，不是条款层面的许可判断。

### 1.5 权限、会话与工具

官方 ACP 文档：
- 权限请求：client 显示 Allow/Deny；用户已有的 permission rules 仍生效；`--dangerously-skip-permissions` 可跳过全部提示，但**只建议在 sandbox 或一次性环境**使用。
- 会话：server 支持 **loading、resuming、listing、closing** sessions；resume 不重放历史；多根工作区可发送额外 workspace folders。
- 工具/编辑：tool calls 实时显示；edits 以 diff 流回；slash commands 出现在 client 命令菜单；图片/附件可作为上下文；支持 elicitation 的 client 显示原生表单。
- Steering：turn 进行中再发 prompt 会 steer 当前 turn；Cancel：结束打开的 tool calls 并放弃 pending permission requests。

### 1.6 版本

- 官方 ACP 文档与论坛（2026-11-18）把“supported editor integrations”与 **Antigravity CLI v1.5.11** 绑定。
- 官方 GitHub Releases 最新为 **1.5.17（2026-11-25）**；1.5.13–1.5.16 包含多项 `agy acp` 修复（`session/load` 历史重放、取消时 tool call 收尾、附件内容、编辑器模型选择器去重、ACP 里 subagent 权限/提问转发等）。
- ACP Registry 的 `antigravity-acp` 条目当前仍是 **1.5.2**（独立 ACP server 分发），说明“CLI 版本”和“ACP server 分发版本”是两条线，不能混为一谈。

### 1.7 官方 ACP Registry 条目（重要许可证据）

`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json` 中：

```json
{
  "id": "antigravity-acp",
  "name": "Google Antigravity",
  "version": "1.5.2",
  "description": "Google's AI coding agent",
  "website": "https://antigravity.google/docs/ide/extensions",
  "authors": ["Google LLC"],
  "license": "proprietary",
  "license_url": "https://antigravity.google/terms",
  "distribution": {
    "binary": {
      "linux-x86_64": {
        "archive": "https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.5.2-linux-x86_64.zip",
        "cmd": "./agy_acp_server.par",
        "args": ["--uid="],
        "sha256": "99dd8612450805011619d7b8447ce374c289e00549d8557f36790e1dd6256852"
      }
    }
  }
}
```

要点：
- Google 自己把 Antigravity 发布进 ACP Registry，说明 **ACP 接入是官方渠道，不是逆向**。
- registry 明确写 **`license: "proprietary"`**，许可指向 Antigravity Terms；**这不是开源软件**。
- registry 为每个平台压缩包提供 **sha256**。`dsh-antigravity-acp` README 说“官方未提供校验和”，至少对 ACP Registry 这条分发线不成立；建议区分“CLI 安装器”与“ACP Registry 二进制”两种来源，或直接改用 registry 的 sha256。

---

## 2. 公开 ACP 规范与版本

### 2.1 当前稳定版本：protocol v1

ACP 官方仓库 [agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol) README：

> “**The current stable ACP protocol version is `1`.**”

> “ACP wire compatibility is determined separately by the protocol version exchanged during `initialize` via `protocolVersion`.”

补充：仓库同时有 `schema/v1` 与 `schema/v2` 的 **JSON Schema 工件**，但 README 明确说“两个 schema 工件版本可以描述同一个 wire-compatible ACP protocol version”。**不要**把 `schema/v2` 误读成 wire protocol v2；wire 版本仍由 `initialize` 的整数 `protocolVersion` 协商。

### 2.2 消息模型与生命周期

[Overview](https://agentclientprotocol.com/protocol/v1/overview)：
- JSON-RPC 2.0；Methods = request-response；Notifications = 单向。
- 典型流程：`initialize` → 认证（如需要）→ `session/new` 或 `session/load` → `session/prompt` → agent 发 `session/update` / 文件操作 / 权限请求 → `session/cancel`（可选）→ `session/prompt` 返回 stop reason。
- Agent baseline：`initialize`、`authenticate`、`session/new`、`session/prompt`；可选 `session/load`、`logout`、`session/set_mode`；通知 `session/cancel`。
- Client baseline：`session/request_permission`；可选 `fs/read_text_file`、`fs/write_text_file`、`terminal/*`、`elicitation/create`；通知 `session/update`。
- 所有文件路径必须是**绝对路径**；行号 1-based；JSON key 默认 camelCase。

### 2.3 初始化与能力协商

[Initialization](https://agentclientprotocol.com/protocol/v1/initialization)：
- Client **MUST** 先 `initialize`，带上自己支持的**最新** `protocolVersion` 与 `clientCapabilities`，SHOULD 提供 `clientInfo`。
- Agent MUST 返回选定的 `protocolVersion` 与 `agentCapabilities`，SHOULD 返回 `agentInfo`、`authMethods`。
- 版本协商：Agent 支持请求版本 → 必须回同一版本；否则回自己最新支持的版本；Client 不支持则可关闭连接并告知用户。
- Capabilities 全部可选；**省略即视为不支持**；新增 capability 不算 breaking change。
- `clientInfo` / `agentInfo` 是自报字段，**不应**用于安全决策（见 2.6）。

### 2.4 认证

[Authentication](https://agentclientprotocol.com/protocol/v1/authentication)：
- Agent 在 `initialize` 的 `authMethods` 中公布方法；每个方法有 `id`。
- 默认 `type: "agent"`：client 调 `authenticate({ methodId })`，agent 自己完成流程。
- `type: "terminal"`：client 必须能“复现配置的 agent 启动命令”到交互终端；需要 `clientCapabilities.auth.terminal = true`；client 启动**同一 agent 程序 + 方法 args + env**，等待退出，成功后重连并重新 `initialize`；**不能**对 terminal 方法发 `authenticate`。
- `logout`：只有 agent 声明 `agentCapabilities.auth.logout` 时才能调用。
- Agent 要求认证但无凭据时返回 `auth_required`；Antigravity 具体用 `-32000 Authentication required`。
- 安全建议：args 作为独立参数传递，不要拼 shell；不要应用会改变 PATH/LD_*/DYLD_*/NODE_OPTIONS/PYTHONPATH/代理/TLS 信任的 env，除非用户批准。

### 2.5 会话配置（模型 / 思考档位）

[Session Config Options](https://agentclientprotocol.com/protocol/v1/session-config-options)：
- `session/new`（或 `session/load`）返回值可包含 `configOptions`；client 用 `session/set_config_option` 修改；agent 用 `session/update` 的 `config_option_update` 通知变更。
- 语义分类：`mode`、`model`、`model_config`、`thought_level`。
- Client 应尊重 agent 给的顺序；无法识别的 `type` 应忽略；每次 set 后 agent 返回**完整**配置状态。
- 这是“模型选择器 / 思考档位”的标准做法；比硬编码模型 ID 更稳。

### 2.6 安全模型（与“工具桥”直接相关）

[Security](https://agentclientprotocol.com/protocol/v1/security)：
- “The Agent runs with whatever permissions its process is given. **ACP itself does not sandbox it.**”
- “**Permission requests are advisory**: the Agent performs its own operations and is responsible for honoring the user's decision. The Client performs file system and terminal operations itself.”
- “`clientInfo` and `agentInfo` are self-reported. Implementations **SHOULD NOT** use them for security decisions...”
- “An intermediary between the Client and the Agent, such as a proxy, can read and change every message... Clients SHOULD only use intermediaries the user trusts.”
- Prompt injection、Agent 内容渲染、URI 抓取、credentials 不进 `_meta` 等均有明确 SHOULD/MUST 条款。

这解释了为什么“ACP fs/terminal 关闭 + 私有 MCP 工具桥”并不等于安全沙箱：ACP 只是协议边界，OS 权限、工具审批、凭据隔离仍要 client 自己做。

### 2.7 许可

- ACP 规范/仓库：**Apache-2.0**（仓库页面标注 Apache-2.0 license；贡献政策也写明 Apache 2.0）。
- 因此实现一个 ACP client / 使用 schema 没有许可障碍；需要保留版权/NOTICE，遵守 Apache-2.0。
- ACP 名称/标志的使用还应遵循其 Brand 指南（本次未展开）；不要用 ACP 或 Google 的标志暗示官方背书。

---

## 3. 官方条款与授权风险

### 3.1 现行 Terms §6（2026-12-01 核对）

**核验方式与日期**：2026-12-01 11:52 UTC 直接抓取 <https://antigravity.google/terms>（HTTP 200；`Last-Modified: Tue, 01 Dec 2026 07:24:57 GMT`）。页面**没有** “Last updated / effective date” 字样；日期只能靠响应头、Wayback 与二手报道交叉确定：

- Wayback 旧版 <https://web.archive.org/web/20261130074056/https://antigravity.google/terms>（`2026-11-30 07:40:56 UTC`）仍是旧 §6；新版 <https://web.archive.org/web/20261201050552/https://antigravity.google/terms>（`2026-12-01 05:05:52 UTC`）已是新 §6。→ 只能观察到“新版在该窗口内已出现”：**2026-11-30 07:40 – 2026-12-01 05:05 UTC**。
- [9to5Google 2026-11-30 20:30 PT](https://9to5google.com/2026/11/30/google-antigravity-terms-account-bans/)（= 2026-12-01 04:30 UTC）报道新版已上线，并称 Google 的 Varun Mohan 宣布会更新 TOS。这是二手报道，不是条款文本本身。
- 未找到 Google 官方博客/文档页给出独立生效日期。因此本文只把 **2026-12-01 作为“核对日”**；Wayback 只能证明观察窗口，不能证明上线日或法律生效日。

第 6 条现行原文（逐字）：

> “Do not abuse, harm, interfere with, or disrupt the Service. This includes, but is not limited to: (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users. However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party UI (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted. Violations may result in suspension of your Antigravity access with an appeal path for re-enablement. This will have no impact on your broader Google account.”

现行结构：

| 类别 | 条文（摘录/概括） | 含义 |
|---|---|---|
| 禁止 (a) | “using entitlements or credentials (such as OAuth tokens) ... directly within third-party software ... outside the official Antigravity runtime” | 登录/凭据应留在官方 runtime 内；不能把 token 或权益拿到插件、代理或第三方软件里直接用 |
| 禁止 (b) | “modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend” | 不改/不绕过 runtime；不把 `agy` 降级成外部 loop 的模型端点或推理后端 |
| 禁止 (c) | “sharing, pooling, or reselling individual entitlements across multiple users” | 不共享、池化、转售个人权益 |
| 允许 | “running the unmodified Antigravity harness through its supported interfaces—wrapping with a third-party UI (e.g., via ACP), calling it as a tool or subagent from another harness, headless CLI, supported customization/extension ...” | thin UI、tool/subagent、headless、受支持扩展都在允许侧，前提是 harness 未修改且走受支持接口 |
| 后果 | “suspension of your Antigravity access with an appeal path ... no impact on your broader Google account” | 只影响 Antigravity access，可申诉；明确不连带整个 Google 账号 |

历史文本（2026-12-01 之前，已被替代；保留以便核对旧结论）：

> “You must not abuse, harm, interfere with, or disrupt the Service. This includes, but is not limited to, **using the Service in connection with products not provided by us**. **Using third party software, tools, or services to access the Service** (e.g. using OpenClaw with Antigravity OAuth) **is a breach of this Agreement.** Such actions may be grounds for suspension or termination of your Antigravity and/or Gemini CLI accounts.”

旧版归档：<https://web.archive.org/web/20261130074056/https://antigravity.google/terms>（2026-11-30 07:40:56 UTC 抓取）。

**结论**：旧文“第三方软件访问即 breach”已不是现行文本；旧第 6 条自身写的是可暂停/终止 **Antigravity 和/或 Gemini CLI 账号**，不是“封整个 Google 账号”。现行文本的红线是**使用方式**——是否外带凭据、是否修改/绕过 runtime、是否把 harness 降级为裸模型代理、是否共享/池化/转售权益；而不是把“第三方 harness”本身一律列为禁止。

### 3.2 FAQ 两条（已同步，不是滞后）

[Antigravity FAQ](https://antigravity.google/docs/faq) 在 2026-12-01 与 Terms 同步改版，两条问答的锚点也已更换：

- 第三方软件：<https://antigravity.google/docs/faq#can-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-account>
- headless / 共享账号：<https://antigravity.google/docs/faq#can-i-use-antigravity-cli-headless-mode-from-another-harness-or-share-accounts>

现行原文：

> “Under our Terms of Service, you may not use Antigravity entitlements or credentials (such as OAuth tokens) directly inside third-party software, tools, or services outside the official Antigravity runtime. You also may not modify or bypass the Antigravity runtime, repurpose the Antigravity harness as a raw model proxy for an external agent loop or inference backend, or share, pool, or resell individual entitlements across multiple users.”

> “Running the unmodified Antigravity harness through its supported interfaces is permitted—including wrapping it with a third-party UI (for example, via Agent Client Protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions).”

> “Violations may result in suspension of your Antigravity access with an appeal path for re-enablement, and have no impact on your broader Google account. To connect a third-party coding agent directly to Gemini models outside Antigravity, use a Gemini API key from Google AI Studio or Gemini Enterprise Agent Platform.”

Headless 条目：

> “Yes, running the unmodified Antigravity CLI in headless mode (`agy -p`)—including calling it as a tool or subagent from another harness—is permitted under our Terms of Service. However, repurposing the Antigravity harness as a raw model proxy for an external agent loop or sharing, pooling, or reselling individual entitlements across multiple users is not permitted.”

同步时间（Wayback + 响应头）：FAQ 在 `2026-11-30 05:16 UTC` 还是旧答（“violation ... suspension or termination of your account”；“Wrapping `agy` inside third-party coding agents ... is not supported under consumer plans”），`2026-12-01 05:06 UTC` 已为新答；当前 `Last-Modified: 2026-12-01 07:25:05 GMT`。旧答归档：<https://web.archive.org/web/20261130051620/https://antigravity.google/docs/faq>。

**结论**：FAQ 不再是“说 not supported”的滞后文本；它现在与 Terms 同口径，并把 “calling it as a tool or subagent from another harness” 明确写进允许列表。

### 3.3 官方论坛的具体口径（2026-10–11 历史，B 级）

> **历史提示（2026-12-01）**：以下回复都早于现行 Terms。它们对当时的执法/解释有价值，但其中“outer harness / model provider 一律不允许”“thin client only”等口径已被 2026-12-01 的 A 级条款取代；与现行条款冲突时，以条款为准。保留原文是为了记录口径演变，以及“raw model proxy”边界的历史解释。

Google Antigravity 论坛的官方回复账号（Rebbanpalli_Naveen）在 2026-10–11 月给出了一系列比文档更具体的解释。按时间排序：

**2026-10-26 — T3 Code：允许（架构理由）**

[ToS Clarification — Is T3 Code ... permitted](https://discuss.ai.google.dev/t/tos-clarification-is-t3-code-official-antigravity-acp-agent-permitted-under-the-antigravity-terms-of-service/192027)：

> “Yes, using T3 Code with your personal Antigravity subscription is permitted for your own single-user, interactive development, as long as it runs the official `antigravity-acp` binary from the ACP Registry and signs in through its native OAuth flow (`"auth": { "type": "oauth-personal" }`).”

> “The reason T3 Code is fine here is architectural: it communicates over standard JSON-RPC with our unmodified `antigravity-acp` agent binary rather than scraping credentials or driving the desktop app externally.”

**2026-11-12 — OMP：把 ACP 当 model provider 不允许**

[Policy question: OMP hosting unmodified antigravity-acp for one user](https://discuss.ai.google.dev/t/policy-question-omp-hosting-unmodified-antigravity-acp-for-one-user/199753/2)：

> “While any interactive ACP client (such as Zed, JetBrains, Xcode, T3 Code, or a custom interactive UI) may launch the unmodified `antigravity-acp` / `agy acp` binary when a human directly drives the session, **wrapping `antigravity-acp` as a model provider (`antigravity-acp/*`) inside a third-party coding agent harness like Oh My Pi (OMP) is not permitted on consumer `oauth-personal` plans**.”

> “General ACP clients outside supported IDEs (JetBrains, Android Studio, Zed, and Xcode) are **scoped to Gemini models**.”

**2026-11-13 — 直接点名 DeepSeek Harness（最强证据）**

[An ACP Service Compliance Question](https://discuss.ai.google.dev/t/an-acp-service-compliance-question/200200)：

> “Running the unmodified `agy acp` server ... inside JetBrains IDEs ..., Android Studio, Zed, Xcode, or VS Code for interactive coding is officially supported ... However, **connecting `agy acp` as a model backend inside a third-party coding agent or autonomous harness such as DeepSeek Harness is not permitted on consumer `oauth-personal` logins**.”

> “Community editor plugins that connect an editor's interactive chat panel to `agy acp` over `stdio` ... using native `oauth-personal` or `agy acp --login` are allowed. **Adapter plugins that extract local OAuth credentials or drive third-party harnesses are prohibited on consumer logins**; for third-party harnesses, please use a **Google AI Studio API key (`gemini-api-key`) or Gemini Enterprise Agent Platform (`agent-platform`)**.”

这条几乎逐字覆盖了 `dsh-antigravity-acp` 的定位：DSH 是第三方 coding agent/harness，插件把 `agy acp` 作为 model backend。

**2026-11-16 — Codex 委托也不允许（即使 human-in-the-loop）**

[ToS clarification: Is human-supervised Codex to Antigravity ACP delegation permitted?](https://discuss.ai.google.dev/t/tos-clarification-is-human-supervised-codex-to-antigravity-acp-delegation-permitted/200697)：

> “the restriction depends on **which application initiates and orchestrates the session**, not solely on whether a human approves each delegated step”

> “wrapping or connecting `agy` (including `agy acp` or `agy -p`) inside third-party coding agents such as OpenAI Codex or Claude Code so the external agent can delegate subtasks to Antigravity is **not supported under consumer plans—even with human-in-the-loop approval—and can trigger automated account suspension**.”

**2026-11-16 — 商业插件内嵌也不允许（即使不改二进制、不碰 token）**

[Is a desktop plugin allowed to launch the official agy acp server ...](https://discuss.ai.google.dev/t/is-a-desktop-plugin-allowed-to-launch-the-official-agy-acp-server-with-the-users-own-google-sign-in/200702)：

> “**No—shipping a commercial third-party plugin** ... that downloads `agy` and launches `agy acp` using end users' personal Google Antigravity sign-ins (`oauth-personal`) **is not permitted**...”

> “**Embedding `agy` as the AI backend inside a commercial third-party application or creative-suite plugin—even if the binary is unmodified and tokens remain in `agy`'s folder—counts as accessing the consumer service through unauthorized third-party software** and risks automated account suspension for your users.”

> “To let users chat with Gemini inside your Adobe plugin safely, please integrate directly with the **Gemini API**...”

**2026-11-18 — 没有 allowlist；官方支持的形状收窄**

[Whitelist for certain third party harnesses](https://discuss.ai.google.dev/t/whitelist-for-certain-third-party-harnesses/201903)：

> “Today, there is **no allowlist or qualification program** for third-party coding harnesses under consumer plans. Per the Antigravity Terms and FAQ, **accessing Antigravity through third-party software or wrapping the CLI inside external coding agents is not permitted**; to use external harnesses with Gemini models, please use a Google AI Studio or Gemini Enterprise API key.”

> “For official Antigravity plan access across editors today, we support our **IDE extensions and Agent Client Protocol (ACP) editor integrations** alongside **Antigravity CLI v1.5.11**.”

**2026-11-19 — “Antigravity 必须是 agent”的判定标准**

[A question regarding the usage limitations of Antigravity ACP](https://discuss.ai.google.dev/t/a-question-regarding-the-usage-limitations-of-antigravity-acp/202556)：

> “**Permitted (`oauth-personal`):** An editor or **thin interactive client where Antigravity is the agent**—sending your direct prompts to `agy acp`, letting it own its history, identity, and tools, and adding custom tools via MCP...”

> “**Not Permitted on Consumer Sign-In:** Wrapping `agy acp` in an outer harness that **injects its own system prompt, serialized tool definitions, replayed history, or automated loops** violates Section 6 and risks rate limits or account suspension.”

> “**Supported Path for Custom Harnesses:** Authenticate via `gemini-api-key` ... or `agent-platform` ..., and run `/logout` in `agy` first (or call ACP `authenticate` explicitly) so cached personal OAuth isn't reused.”

**2026-11-20 — “outer harness 注入”的具体定义**

[ToS Clarification — Is opencode-antigravity-acp ... permitted](https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970)：

> “Launching unmodified `agy acp` interactively is permitted **only in a thin client where Antigravity is the agent**—meaning the human sends raw prompts directly to `agy acp` and Antigravity owns its sign-in, system prompt, tools, and session history.”

> “**Wrapping `agy acp` inside an outer third-party coding agent harness** (such as OpenCode) that **injects system instructions, serialized tool definitions, replayed cross-model context, or automated loops** is **not permitted on `oauth-personal`—even without extracting OAuth tokens**—and risks automated enforcement or suspension.”

> “**Compliant Path:** For an outer agent harness, authenticate via `gemini-api-key` (`GEMINI_API_KEY`) or Google Cloud `agent-platform` ..., passing explicit ACP `authenticate` or running `/logout` so cached consumer OAuth is not reused.”

### 3.4 对本仓库的影响

- **根验证包**不启动真实 `agy`、不使用 Google 账号或订阅、不注册可用模型；新版条款不改变它的用途。
- **侧栏插件**用受支持的 ACP 接口与未修改的 `agy` 通信，提示词只含用户输入和附件。由 `agy` 管理登录、工具和原生会话，不由 DSH 接管推理，符合第 6 条明确举例的第三方 ACP 界面用法。项目仍不注册真实 DSH 模型 provider、不执行工具回调、不提供 DSH 委派或扩展配置，也不读取凭据。条款允许的能力不等于插件已实现，模型与额度也仍取决于上游与账号计划。
- **外部项目** `KouzakiUmi/dsh-antigravity-acp` 在 README 中描述了模型 provider、工具桥和代理模式，不是以上任何一个交付物。方案对照见第 4 节。

### 3.5 仍待确认的适用边界

1. **受支持的接口和扩展。** 条款列举 ACP、headless、MCP 等，没有逐个定义其他接口或定制方式是否受支持。能发出某个 ACP 请求，不等于该用法获准。
2. **完整 agent 与裸模型代理。** 通过受支持接口让 `agy` 作为工具或子代理完成任务，与让外层框架掌控 agent 循环、把 `agy` 仅当推理端点是两回事。复杂桥接需按实际数据流判断，不能只看是否使用 ACP，也不能仅凭有 MCP、扩展或自动化判定违规。只需要 Gemini 模型推理时，官方 FAQ 推荐直接走 Gemini API 或 Gemini Enterprise Agent Platform，而不是把 Antigravity 改作模型代理。
3. **企业与分发。** 条款开头列明特定企业访问方式适用管理员接受或签署的服务条款；第 9 条另规定企业或其他已签署/接受的条款不适用于 Antigravity Marketplace 的使用。第 6 条允许接口用法，不单独授权商业分发或转售。

### 3.6 违规后果与既有暂停

违规可能暂停 Antigravity 访问，可申诉恢复，且此项暂停不影响整个 Google 账号。现行条款没有说明既有暂停是否自动复核或解除，也不保证申诉结果。

---

## 4. 对 `KouzakiUmi/dsh-antigravity-acp` README/方案的核对

> 本节只对照外部项目的 README 与公开资料，未核验外部实现；不描述本仓库的根验证包或侧栏插件。

### 4.1 README 的关键自述

- 定位：“**在 DSH 里使用 Antigravity 模型，工具仍交给 DSH。** 接入 Google 官方 Antigravity ACP agent，在同一个对话界面选择模型、查看额度、预热连接。”
- 架构：“DSH 对话 → 本插件 LlmAdapter / worker 池 →（stdio · ACP v1）官方 Antigravity agent →（私有 loopback MCP）本插件工具桥 → DSH 校验 / 审批 / 执行 → 工具结果回填原 prompt。”
- Host 职责：“注册模型 provider、管理官方进程和工具桥”；“不修改 DSH Core，也不把官方 CLI 包装成聊天接口；CLI 仅用于 ACP 只读模型目录，以及…额度查询。”
- 认证/凭据：“插件优先复用已有 ACP 登录态，或导入本机已登录的官方 CLI 登录态；必要时才进入官方浏览器授权。”；“插件可能读取 CLI 登录文件，并为官方 ACP 写入 / 更新本机凭据文件；这些文件不是加密凭据库，Windows 访问保护依赖目录 ACL。”
- 代理模式：“**无需安装 agy CLI**，在运行 DSH 的同一台电脑上授权，账户和已有项目检测通过后自动读取模型。”
- 工具/权限：“AGY 内置工具、ACP fs / terminal 关闭；只允许已识别的私有桥请求进入 DSH，`allow_once` 不等于绕过 DSH 审批。**协议约束不是 OS 沙箱**。”
- 官方程序：“按需从 `https://dl.google.com` 下载，拒绝重定向并检查 ZIP 路径；**官方未提供校验和**，不宣称签名验证通过。默认 server 版本为 **1.5.2**，不跟随 registry 自动升级。”
- 版本：“上游协议 **ACP v1**；SDK **1.4.0** 与默认 server **1.5.2** 是两个独立版本。”
- 许可：“MIT License”；“Google Antigravity 官方程序是独立下载的第三方软件，不随本包再分发；**本插件并非 Google 官方产品**。”
- 额度：“额度查询默认不调用本机 `agy`…只有在设置页「额度」打开「用 agy CLI 查询额度」并保存后，才会调用 `agy -p /usage` 与 `agy -p /credits`。”

### 4.2 与官方口径逐项对照

| README 声明 | 现行条款/官方口径 | 评价 |
|---|---|---|
| DSH 注册 model provider；工具仍归 DSH | §6(b) 明文禁止 “raw model proxy for an external agent loop”；是否命中取决于谁拥有 loop、是否只取模型 token（A 文本 + 事实判断） | **核心待定**：不能再用“旧论坛点名 DSH”直接定论，但也不能因为允许 ACP 就认为允许 |
| 导入本机已登录 CLI 登录态；写/更新凭据文件 | §6(a) 明文禁止在官方 runtime 外的第三方软件中直接使用凭据（A） | **高风险**：即使只是“导入”也可能命中 |
| 代理模式，无需 agy，浏览器授权 | 无逐字“代理模式”；推断命中 (a) 凭据外带 + (b) 绕过 runtime（推断） | **极高风险** |
| 工具桥注入 serialized tool definitions | 条款允许 MCP servers / supported customization；但若 DSH 外部 loop 只取模型输出，则回到 (b)（明文 + 事实判断） | **取决于实现**：MCP 工具本身允许，raw proxy 不允许 |
| worker 池/并发/队列/orchestrator | 自动化不是第 6 条的单独禁项；仍受运行时、裸模型代理和权益限制 | 不能仅凭是否并发下结论 |
| 默认 1.5.2，不跟随 registry 自动升级 | Registry 独立服务和 `agy acp` CLI 的版本线不同（非条款） | 按两者各自的发布说明和能力检查兼容性 |
| “官方未提供校验和” | ACP Registry 为每个平台压缩包提供 sha256 | 事实需限定来源；建议改用 registry sha256 |
| SDK 1.4.0 | 若指 `@agentclientprotocol/sdk`，npm 最新 2.12.0（非条款） | 版本落后；需确认包名/兼容策略 |
| 第三方模型/Opus/Sonnet | 非名单 ACP client 仅限 Gemini（可用性限制，非条款处罚） | 功能不可用；不是“合规风险” |
| 额度药丸/套餐额度 | 允许经受支持的 headless 接口运行原装 CLI，但不是公开配额 API | 不把观察到的输出视为字段契约，不做跨用户共享或池化 |
| MIT；非 Google 官方产品；不 redistributing | CLI 为 proprietary；registry 标 `license: proprietary` | 免责声明方向正确；仍需保留 Terms 链接 |

### 4.3 具体风险点（按严重度）

1. **model provider / 外部 loop（最高优先）**：是否命中 §6(b) 取决于数据流——DSH 是否拥有 system prompt/工具/循环、是否只从 `agy` 取模型 token。旧论坛的“点名 DSH”不再是有约束力的现行文本，但 (b) 的明文仍在。
2. **代理模式/回调中继**：无逐字条文，但推断同时命中 (a) 凭据外带与 (b) 绕过 runtime；风险高于普通 ACP 接入，且安全上也不应做。
3. **凭据文件读写/导入**：§6(a) 明文；README 自己承认凭据文件不是加密凭据库，安全与合规双重问题。
4. **工具桥 + system prompt + replay**：MCP 工具本身在允许句内；但若 DSH 外部 loop 驱动模型、只把 `agy` 当推理端点，仍回到 (b)。历史重放会强化 raw-proxy 事实。
5. **CLI 额度输出**：headless 模式已明确允许；本项目只对 `/usage` 有历史观察（1.5.17 上见到 `num_turns: 0`），不能外推到 `/credits` 或承诺配额/计费。
6. **`--dangerously-skip-permissions`**：条款未点名；官方文档只建议 sandbox/一次性环境。不要把“文档安全建议”写成“条款禁止”。
7. **版本/供应链**：默认 1.5.2 落后于 1.5.13+ 的 ACP 修复；不校验 registry sha256；下载器只检查 ZIP 路径/大小，不验证签名。
8. **模型承诺**：README 出现 Claude/GPT/Opus/Sonnet，但官方 ACP 文档说非第一方 IDE client 仅 Gemini；功能不可用，不是条款处罚。
9. **“官方”措辞**：README 说“接入 Google 官方 Antigravity ACP agent”，这是事实（agent 是官方的），但容易被理解为 Google 认可该插件；应持续强调“非官方产品/非 Google 背书”。

### 4.4 README 中值得保留/修正的技术声明

值得保留：
- 明确“不是直接 Gemini 模型 API”；角色消息、采样、计费与原生 API 不同。
- 明确“协议约束不是 OS 沙箱”；ACP fs/terminal 关闭不等于安全隔离。
- 明确不修改 DSH Core；官方程序不随包再分发。
- 明确额度/余额是上游快照，不是计费数据。
- 明确 MIT 只覆盖插件，Google 程序是独立第三方软件。

需要修正/补充：
- 把“官方未提供校验和”限定到具体来源；至少 ACP Registry 提供 sha256。
- 把“复用/导入 CLI 登录态”改为“让 `agy` 自己持有登录态；不读取/写入 CLI 凭据”；若使用 API key/ADC，则只作为认证方式，不宣称因此豁免 §6(b)。
- 把“代理模式”移除或标注为**不可用/已禁用**，而不是功能亮点。
- 不要把“Antigravity 订阅额度”说成 Gemini API 或可共享权益；consumer 权益按 Antigravity 条款处理，API key/ADC 是另一条计费路径。
- 把模型列表改为**只展示 agent 返回的 `configOptions`**，不要预设 Opus/Sonnet 可用。
- 加显著风险声明：**若把 `agy` 当 raw model proxy、外带凭据或共享权益，则违反 §6(a)/(b)/(c)**；thin ACP 客户端本身有明文允许句，不要把两者混为一谈。

---

## 5. 具体建议

### 5.1 本项目的产品边界

1. **保持 `agy` 是 agent，不注册 DSH provider**：ACP 提示词只含用户直接输入的内容与附件；会话、system prompt、工具、历史都由 `agy` 拥有。不要由 DSH 的外部 loop 只从 `agy` 取模型 token——这是 §6(b) 的核心风险。若需求就是 raw 模型/自定义 loop，改用 **Gemini API（Google AI Studio / Gemini Enterprise Agent Platform）直连**，不经 Antigravity。
2. **凭据留在官方 runtime**：不读 OAuth token/钥匙串/ACP 凭据文件；不导入 CLI 登录态；不做 OAuth 回调中继；让 `agy` 自己持有并使用登录态（§6(a)）。
3. **不做代理模式/回调中继**：不写 `agy` 凭据文件，不把浏览器授权回调转交给第三方进程；这类实现同时有安全与 (a)/(b) 风险。
4. **额度查询按观察值处理**：headless `agy -p` 已明确允许；只把 `agy -p /usage --output-format json` 的返回当作上游 CLI 的**观察文本/快照**（1.5.17 上见到 `num_turns: 0`），不是官方保证的 JSON quota schema，也不承诺配额/计费。不做多账号、共享、池化或转售。
5. **不要承诺特定模型**：官方 ACP 文档未把 DSH 列为提供第三方模型的客户端；只展示 agent 返回的 `configOptions`。模型是否可用还取决于账号与计划，不由条款更新决定。
6. **明确非官方**：README/设置页/包描述都写“Not affiliated with Google; Antigravity is a trademark of Google LLC”；不要用 Google/Antigravity logo 暗示 endorsement。
7. **API key/ADC 只是认证方式，不是 §6(b) 豁免**：`gemini-api-key`/`agent-platform` 可以避免 consumer entitlement 争议，但如果仍把原装 `agy` 当外部 loop 的模型端点，§6(b) 不会因换认证方式而消失；它也不扩大模型范围（非名单 client 仍只有 Gemini）。

### 5.2 认证与会话（技术）

1. `initialize` 发送 `protocolVersion: 1`；读取 agent 返回版本；不支持则关闭并提示。
2. 如实申报 `clientInfo` 和能力。侧栏不提供 ACP 文件、终端或宿主工具桥；审批选择不等于 OS 沙箱。上游许可的 MCP 或其他扩展不是本项目的接入能力。
3. `-32000 Authentication required` 作为原生登录提示显示，不代用户登录、不猜认证方式；若另行设计明确要求 API key 的路径，参照第 9 节做认证隔离和回退测试。
4. 按当次声明处理会话和 `session/set_config_option`；只投影 `model`、`thought_level`、`mode`，不硬编码选项。原生续接不重发历史。
5. 会话切换等待旧 ACP 子进程真正退出。并发限制是项目的稳定性措施，不是第 6 条对并发的统一禁令。

### 5.3 供应链/版本

1. 优先从 ACP Registry 获取 `antigravity-acp` 的版本与 `sha256`，下载后校验；不要依赖“官方未提供校验和”的旧结论。
2. 版本策略：固定已验证版本 + 显式升级提示；不要静默自动升级，也不要长期停在 1.5.2 而错过 1.5.13+ 的 ACP 修复。至少对 1.5.11/1.5.17 做兼容测试。
3. 区分 CLI 与 ACP server 版本：CLI 1.5.17、registry server 1.5.2、论坛支持口径 1.5.11 是三条线；在 UI/日志中分别显示。
4. SDK：确认 README 的 “SDK 1.4.0” 指哪个包；若是 `@agentclientprotocol/sdk`，评估升级到 2.x，但以 `protocolVersion: 1` 的 wire 兼容为准，不要用 SDK 版本推断协议版本。
5. 不要打包/再分发 Google 二进制；运行时下载需用户同意、显示来源/版本/校验和；保留 Google Terms 链接。

### 5.4 许可/商标

1. 插件代码 MIT 可以；保留版权声明；不要声称对 Google 二进制或 Antigravity 名称拥有许可。
2. Google 程序是 proprietary；遵守 Antigravity Terms，不修改/逆向/再分发；不把二进制放进 npm 包或仓库 release。
3. 使用 “Antigravity”“Gemini” 仅作**指示性使用**（说明兼容对象），不要用 logo、不要暗示赞助/认可；加 “Not affiliated with Google” 声明。
4. ACP 规范 Apache-2.0：实现/引用没问题；保留 NOTICE；遵守 ACP Brand 指南（名称/标志）。
5. 第 8 条说明选第三方或开源模型为主 agent 模型时还受对应模型条款约束；ACP 中哪些模型可用另见第 1.4 节。

---

## 6. 证据清单（原文摘录与链接）

### 6.1 官方文档

| 证据 | 链接 | 关键原文 |
|---|---|---|
| ACP 命令与定位 | https://antigravity.google/docs/cli/acp/ | “The `agy acp` command starts an Agent Client Protocol (ACP) server...” |
| 完整 ACP 指南 | https://antigravity.google/docs/ide/extensions/acp | “The server speaks ACP protocol version 1 over `stdio` and identifies itself as `Antigravity ACP Server`.”；“Any ACP client can launch Antigravity CLI.” |
| 认证表 | https://antigravity.google/docs/ide/extensions/acp#authentication | `oauth-personal`、`oauth-business`、`gemini-api-key`、`agent-platform`、`terminal-login`；`-32000` |
| 模型限制 | https://antigravity.google/docs/ide/extensions/acp#models-and-thinking-level | “Third-party models are only offered to JetBrains IDEs..., Android Studio..., Zed, and Xcode.” |
| 权限/会话 | https://antigravity.google/docs/ide/extensions/acp#permissions | “The server supports loading, resuming, listing, and closing sessions.”；`--dangerously-skip-permissions` 仅建议 sandbox |
| CLI flags | https://antigravity.google/docs/cli/reference | `-p` headless、`--sandbox`、`--dangerously-skip-permissions`、`--disable-telemetry` |
| CLI 仓库 | https://github.com/google-antigravity/antigravity-cli | 无 LICENSE 文件；Terms/Privacy 链接；latest 1.5.17 |
| Releases | https://github.com/google-antigravity/antigravity-cli/releases | 1.5.17（2026-11-25）；1.5.13–1.5.16 的 `agy acp` 修复 |
| Gemini API key 认证 | https://antigravity.google/docs/install#using-a-gemini-api-key | “the CLI never establishes an account session”；“Only setting a `GEMINI_API_KEY` environment variable on its own has no effect”；需 `modelProvider: "gemini"` |
| ACP server 配置路径 | https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/connect-enterprise-gateway | `~/.gemini/antigravity-acp/settings.json` 或 `$GEMINI_HOME/antigravity-acp/settings.json`；`auth.type` 决定认证方式 |

### 6.2 条款 / FAQ

| 证据 | 链接 | 关键原文 |
|---|---|---|
| Terms §6（现行，2026-12-01 核对） | https://antigravity.google/terms | 禁止 (a) 凭据外带、(b) 改/绕过 runtime 或 raw model proxy、(c) 共享/池化/转售；允许 ACP 第三方 UI、tool/subagent、headless、受支持扩展；只暂停 Antigravity access、可申诉、不影响 broader Google account |
| Terms §6（历史，已被替代） | https://web.archive.org/web/20261130074056/https://antigravity.google/terms | “Using third party software, tools, or services to access the Service ... is a breach of this Agreement.” |
| FAQ 第三方软件（现行） | https://antigravity.google/docs/faq#can-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-account | 先列 (a)(b)(c) 禁止，再明确 “Running the unmodified Antigravity harness through its supported interfaces is permitted—including wrapping it with a third-party UI (for example, via Agent Client Protocol), calling it as a tool or subagent from another harness...” |
| FAQ headless（现行） | https://antigravity.google/docs/faq#can-i-use-antigravity-cli-headless-mode-from-another-harness-or-share-accounts | “Yes, running the unmodified Antigravity CLI in headless mode (`agy -p`)—including calling it as a tool or subagent from another harness—is permitted...” |
| FAQ（历史，已被替代） | https://web.archive.org/web/20261130051620/https://antigravity.google/docs/faq | “Using third-party software... violation... suspension or termination of your account”；“Wrapping `agy` inside third-party coding agents... not supported under consumer plans.” |

### 6.3 官方论坛回复（2026-12-01 前历史，B 级）

> 以下均早于现行 Terms；保留用于记录口径演变。与现行条款冲突处，以 3.1/3.2 的 A 级文本为准。

| 日期 | 主题 | 链接 | 关键点 |
|---|---|---|---|
| 2026-10-26 | T3 Code permitted | https://discuss.ai.google.dev/t/tos-clarification-is-t3-code-official-antigravity-acp-agent-permitted-under-the-antigravity-terms-of-service/192027 | 单用户交互、官方 registry binary、native OAuth → 允许 |
| 2026-11-12 | OMP model provider | https://discuss.ai.google.dev/t/policy-question-omp-hosting-unmodified-antigravity-acp-for-one-user/199753/2 | “wrapping ... as a model provider ... is not permitted on consumer `oauth-personal` plans” |
| 2026-11-13 | ACP compliance（点名 DSH） | https://discuss.ai.google.dev/t/an-acp-service-compliance-question/200200 | “connecting `agy acp` as a model backend inside a third-party coding agent or autonomous harness such as **DeepSeek Harness** is not permitted...” |
| 2026-11-16 | Codex delegation | https://discuss.ai.google.dev/t/tos-clarification-is-human-supervised-codex-to-antigravity-acp-delegation-permitted/200697 | 限制取决于“which application initiates and orchestrates”；human-in-the-loop 也不允许 |
| 2026-11-16 | 商业插件 | https://discuss.ai.google.dev/t/is-a-desktop-plugin-allowed-to-launch-the-official-agy-acp-server-with-the-users-own-google-sign-in/200702 | 即使未修改二进制/token 不离开 `agy` 目录也不允许；改 Gemini API |
| 2026-11-18 | 没有 allowlist | https://discuss.ai.google.dev/t/whitelist-for-certain-third-party-harnesses/201903 | 无 allowlist；只支持 IDE extensions + ACP editor integrations + CLI 1.5.11 |
| 2026-11-19 | 使用限制 | https://discuss.ai.google.dev/t/a-question-regarding-the-usage-limitations-of-antigravity-acp/202556 | permitted = thin client where Antigravity is the agent；not permitted = outer harness injects system prompt/tool defs/history/loops |
| 2026-11-20 | OpenCode | https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970 | “thin client only”；wrapping in outer harness not permitted even without extracting tokens；API key/ADC 路径 |
| 2026-11-23 | 开发者质疑 | 同上 | 文档未写 thin client 边界；`agy acp` 提供 `systemPrompt.append`/MCP；官方未进一步回答 |
| 2026-11-04 | ACP 隔离作用域 | https://discuss.ai.google.dev/t/antigravity-acp-never-draws-on-ai-credits-when-the-plan-quota-is-exhausted-credits-work-in-the-app/197833 | `antigravity-acp` 的配置/凭据隔离在 `~/.gemini/antigravity-acp/` 或 `$GEMINI_HOME/antigravity-acp/`；只接受 `auth`/`gcp`；`auth.type=gemini-api-key` 走 `GEMINI_API_KEY` |

### 6.4 ACP 规范 / 仓库

| 证据 | 链接 | 关键原文 |
|---|---|---|
| ACP 仓库 README | https://github.com/agentclientprotocol/agent-client-protocol | “The current stable ACP protocol version is `1`.”；schema v1/v2 是工件版本；Apache-2.0 |
| Overview | https://agentclientprotocol.com/protocol/v1/overview | JSON-RPC 2.0；initialize → session → prompt；绝对路径；camelCase |
| Initialization | https://agentclientprotocol.com/protocol/v1/initialization | `protocolVersion` 整数；版本协商；capabilities 省略即不支持 |
| Authentication | https://agentclientprotocol.com/protocol/v1/authentication | authMethods；agent vs terminal；`authenticate` 不能用于 terminal；logout |
| Session Config Options | https://agentclientprotocol.com/protocol/v1/session-config-options | `configOptions`；model/thought_level；`session/set_config_option` |
| Security | https://agentclientprotocol.com/protocol/v1/security | ACP 不 sandbox；permission 是 advisory；intermediary 可读写 |
| ACP Registry | https://agentclientprotocol.com/get-started/registry | 官方 registry；Antigravity 在列 |
| Registry JSON | https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json | `antigravity-acp` 1.5.2；`license: proprietary`；sha256 |
| 官方 issue #1542 | https://github.com/google-antigravity/antigravity-cli/issues/1542 | “Exporting `GEMINI_API_KEY` ... alone will not override an existing cached `oauth-personal` sign-in”；须在 `session/new` 前显式 `authenticate` `gemini-api-key`，或 `modelProvider=gemini`，或 `agy logout` |

### 6.6 第三方实现参考（C 级，仅辅助理解）

| 证据 | 链接 | 关键原文 |
|---|---|---|
| acpx Antigravity 文档 | https://github.com/openclaw/acpx/blob/main/agents/Antigravity.md | “account profile is rooted at `GEMINI_HOME` (default `~/.gemini`), not `HOME`”；`AGY_ACP_FORCE_FILE_STORAGE=1` 选择 profile-local 凭据存储 |

### 6.5 插件 README（C 级，仅自我声明）

| 链接 | 关键原文 |
|---|---|
| https://github.com/KouzakiUmi/dsh-antigravity-acp | “在 DSH 里使用 Antigravity 模型，工具仍交给 DSH。”；“Host 注册模型 provider、管理官方进程和工具桥”；“插件可能读取 CLI 登录文件，并为官方 ACP 写入 / 更新本机凭据文件”；“代理模式…无需安装 agy CLI”；“默认 server 版本为 1.5.2，不跟随 registry 自动升级”；“官方未提供校验和”；“上游协议 ACP v1；SDK 1.4.0”；“本插件并非 Google 官方产品”；“MIT License” |

---

## 7. 未决问题 / 需要后续确认

1. **生效日期与官方公告**：条款页没有 “Last updated/effective date”；目前只有 Wayback 窗口（2026-11-30 07:40 – 2026-12-01 05:05 UTC）、响应头与 9to5Google 二手报道。Google 是否发布过带日期的官方公告？需继续找；在此之前不要把“2026-12-01”写成条款明示生效日。
2. **“supported interfaces” 的定义/清单**：条款只举例，没有清单。第三方 UI over ACP 有明文举例；其他接口（含未来的 ACP 版本、私有扩展）是否属于 supported，需要官方确认。
3. **“raw model proxy” 与 “tool/subagent” 的边界**：DSH 工具桥 + 外部 loop、只从 `agy` 取 token 的形态是否命中 (b)？需要按实际数据流做法务/架构判断，不能靠 README 措辞。
4. **“unmodified” 的范围**：插件自身代码显然不算修改 harness；但修改 `settings.json`、注入 env、包装/代理进程、改 ACP 请求是否属于“修改/绕过 runtime”，没有逐条定义。
5. **既有暂停是否复核**：条款写明有申诉路径，未说明既有暂停是否适用新版或自动复核。
6. **API key/ADC 模式与 §6(b) 的关系**：换认证方式不改变“是否把原装 harness 当 raw proxy”的事实；仍需确认 Google 是否认为 API key 模式下的 ACP server 仍受同一 (b) 限制（文本上受）。
7. **`agy -p /usage` 的输出契约**：只是观察文本（1.5.17 上 `num_turns: 0`），不是官方 JSON quota schema；不同版本/账户类型是否稳定、字段是否可依赖，未确认。
8. **模型可用性 vs 条款**：非名单 ACP client 仅 Gemini 是文档可用性限制；未来是否扩展、是否与条款许可联动，需持续监控。
9. **企业/商业条款叠加**：`agent-platform`/Gemini Enterprise/Google Cloud 合同可能另有约束；商业分发需企业侧与法务确认。

---

## 8. 给实现者的一句话

**把“ACP 允许”与“把 `agy` 当模型后端”分开：现行 Terms 明确允许未修改的 Antigravity 通过 ACP 第三方 UI、作为另一 harness 的 tool/subagent、以 headless 方式调用；不允许的是外带凭据、修改/绕过 runtime、把它降级为外部 loop 的 raw model proxy、共享/池化权益。thin ACP client 可以直接依据条款；若需求是 raw 模型/自定义 loop，请直接用 Gemini API，而不是换一种 Antigravity 认证方式硬套。**

---

## 9. 补充核对：Gemini API key 路径与“绝不回退个人登录”（2026-11-26）

> 本节记录 2026-11-26 的认证隔离调研，不是根验证包或侧栏的认证实现。只注入环境变量不一定覆盖缓存登录；`agy acp` 与 Registry 独立 ACP server 的配置作用域不同。明确要求 API key 的场景需要验证失败时不回退，不能把官方文档或离线测试当成运行时证明。

### 9.1 官方 install 文档：`modelProvider=gemini` + `GEMINI_API_KEY`

[Authenticate — Using a Gemini API key](https://antigravity.google/docs/install#using-a-gemini-api-key) 的原文要点：

> “Run Antigravity CLI with your own Gemini API key instead of a signed-in Google account. **Model requests go directly to the Gemini API, and the CLI never establishes an account session.** This suits headless and CI runs, where no browser is available to complete a sign-in.”

> “To use a Gemini API key, you have to set a provider and an environment variable with the API key. **Only setting a `GEMINI_API_KEY` environment variable on its own has no effect.**”

步骤（官方）：
1. 在 `~/.gemini/antigravity-cli/settings.json` 写：

```json
{
  "modelProvider": "gemini"
}
```

2. 导出 `GEMINI_API_KEY`（只读环境变量，不读 `.env`；`GOOGLE_API_KEY` 无效）。
3. 启动 `agy`。

效果（官方）：
- “The CLI skips the sign-in screen and opens the main interface directly. The header shows **Gemini API key** instead of your account email.”
- “When you use the authentication with a `GEMINI_API_KEY`, `/logout` has no effect because there is **no stored session to clear**.”
- “The CLI cannot start if you unset the `GEMINI_API_KEY` environment variable, but still have the `modelProvider` set to `gemini`.”
- 回退到账号登录：删除 `modelProvider`，重启 CLI。

**适用范围**：这是 **Antigravity CLI（`agy` / `agy acp`）** 的配置，不是独立 `agy-acp-server` 的配置。独立 ACP server 的配置路径与键不同（见 9.4）。

### 9.2 但 env 本身不会覆盖缓存 OAuth：官方 GitHub issue #1542

[google-antigravity/antigravity-cli#1542](https://github.com/google-antigravity/antigravity-cli/issues/1542)（2026-11-17，Google collaborator `manirajc` 回复；A/B 级）：

> “**Exporting `GEMINI_API_KEY` in the `agy acp` environment alone will not override an existing cached `oauth-personal` sign-in on startup.** Make sure your client also sends an explicit ACP `authenticate` request with `"methodId": "gemini-api-key"` before `session/new`, or set `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json` (or run `agy logout` first) so `agy acp` does not silently reuse your cached personal OAuth session.”

> “For Google Cloud / Vertex AI (`agent-platform`), likewise call `authenticate` with `"methodId": "agent-platform"` alongside `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`.”

这条非常关键，直接推翻“只要 env 有 key 就不会用账号”的假设：
- `agy acp` 启动时优先可能拿缓存 `oauth-personal`；
- 仅注入 env 不够；
- 需要 **显式 ACP `authenticate`（`gemini-api-key`）在 `session/new` 之前**，或改 `modelProvider=gemini`，或先 `agy logout`。

另有一条 CHANGELOG（v1.5.9）佐证 `agy acp` 存在回退行为：

> “Fixed several `agy acp` issues: a session no longer fails with "Authentication required" after `agy acp --login` when `settings.json` names an auth method that has no credential (such as `gemini-api-key` without `GEMINI_API_KEY`), **because the CLI now falls back to your saved login**...”

即：当 `settings.json` 指定了 `gemini-api-key` 但 `GEMINI_API_KEY` 缺失时，v1.5.9+ 会回退到 saved login。**所以 key 必须非空，且认证失败必须中止，不能让它进入回退分支。**

### 9.3 ACP `authenticate` 的 `gemini-api-key` 具体怎么做

官方 ACP 文档列出 `gemini-api-key` 认证方法（见 1.3），ACP 规范要求 `authenticate` 的 `params.methodId` 是 agent 在 `initialize` 返回的 `authMethods` 中的 ID（见 2.4）。结合 #1542，推荐顺序：

1. `initialize`（`protocolVersion: 1`）。
2. 检查 `authMethods` 是否包含 `gemini-api-key`；如果没有，**中止**，不要尝试 `oauth-personal` / `terminal-login`。
3. 检查 `GEMINI_API_KEY` 非空；为空则**中止**（否则可能触发 v1.5.9 的 saved-login 回退）。
4. 发送：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "authenticate",
  "params": { "methodId": "gemini-api-key" }
}
```

5. 只有 `authenticate` 返回成功（空 result）才 `session/new`；任何 error 都中止并提示“API key 认证失败，拒绝回退个人登录”。

注意：
- ACP 文档没有给出 `gemini-api-key` 的 `authenticate` 示例，但 ACP 的 `AuthMethod` 默认 `type: "agent"` 正是协议驱动流程；#1542 明确要求这个调用。
- 不要对 `terminal-login` 调 `authenticate`；不要声明 `auth.terminal=true`（除非真正实现终端登录）。
- 如果服务端在 `initialize` 时没有列出 `gemini-api-key`（例如被配置成只允许 oauth），不要“试一下”其他方法。

### 9.4 Registry 独立 ACP server 的认证作用域

外部 `KouzakiUmi/dsh-antigravity-acp` 的 README 所述默认 server 1.5.2 更像 Registry 的独立 `antigravity-acp`，不是 `agy acp` 子命令。两者的配置/凭据作用域不同：

官方论坛回复 [antigravity-acp never draws on AI credits...](https://discuss.ai.google.dev/t/antigravity-acp-never-draws-on-ai-credits-when-the-plan-quota-is-exhausted-credits-work-in-the-app/197833)（2026-11-04，B 级）：

> “`antigravity-acp` maintains an **isolated configuration and credential scope under `~/.gemini/antigravity-acp/` (or `$GEMINI_HOME/antigravity-acp/`)** and does not read `useAiCredits` from the Antigravity App's `config.json` or `useG1Credits` from the Antigravity CLI's `settings.json`.”

> “`antigravity-acp` supports: Gemini API (`"auth": { "type": "gemini-api-key" }`): Authenticates via `GEMINI_API_KEY` for standard Gemini API models ...; Agent Platform (Preview) (`"auth": { "type": "agent-platform" }`): Authenticates via Application Default Credentials or `GOOGLE_API_KEY` with `"gcp": { "project": "...", "location": "global" }` ...”

官方企业网关文档 [Connect Antigravity to an Enterprise Gateway](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/connect-enterprise-gateway)（A 级）也确认了路径与 `auth.type` 机制：

> “In `~/.gemini/antigravity-acp/settings.json` (or `$GEMINI_HOME/antigravity-acp/settings.json` if `GEMINI_HOME` is set), turn on gateway authentication: `{ "auth": { "type": "gateway" } }`.”

> “Note: Unlike the Antigravity CLI, setting `AGY_LLM_GATEWAY_URL` alone doesn't turn on gateway routing in the ACP server; setting `"auth": { "type": "gateway" }` is required.”

推论（有官方依据，但 `gemini-api-key` 的同类语句只在论坛回复里）：
- 独立 ACP server 的认证选择器是 **`auth.type`**，不是 `modelProvider`；`modelProvider` 属于 CLI 的 settings，独立 server 只接受 `auth` / `gcp` 块（论坛回复说其他键会警告/忽略）。
- 据论坛回复，独立 server 使用与 CLI 分开的文件配置与凭据目录。设置专用 `GEMINI_HOME` 可分开文件路径，但不足以证明系统钥匙串或真实认证回退也已隔离。

第三方 `acpx` 文档（C 级，仅作实现参考）补充：
> “Its account profile is rooted at `GEMINI_HOME` (default `~/.gemini`), not `HOME`.”
> “`AGY_ACP_FORCE_FILE_STORAGE=1` selects profile-local credential storage; let the runtime manage that file.”
> “A dedicated profile avoids sharing writable state with another ACP client.”

`AGY_ACP_FORCE_FILE_STORAGE` 不是 Google 官方文档，不能当作保证；但“专用 `GEMINI_HOME` + 独立 profile”与官方“isolated scope”说法一致。

### 9.5 需验证的个人登录回退路径

把回退向量逐项列出：

| 回退向量 | 证据 | 规避方式 | 是否可证 |
|---|---|---|---|
| `agy acp` 启动时优先用缓存 `oauth-personal`，env 被忽略 | #1542；v1.5.9 changelog | `session/new` 前显式 `authenticate(gemini-api-key)`；或 `modelProvider=gemini`；或 `agy logout` | 官方 collaborator 明确说可避免“silently reuse” |
| `settings.json` 指定 `gemini-api-key` 但 key 缺失 → 回退 saved login | v1.5.9 changelog | 启动前检查 key 非空；认证失败中止；不进入 session | 可证（条件明确） |
| 独立 ACP server 自己的 `~/.gemini/antigravity-acp/` 里有旧的 oauth 凭据 | 论坛 #197833 说该目录是独立 credential scope | 专用 `GEMINI_HOME` + 全新/空 profile；`auth.type=gemini-api-key`；显式 `authenticate` | 官方说 scope 隔离；空 profile 无旧凭据 |
| OS keyring 里的 Google token（CLI 路径） | install 文档说 CLI 会尝试系统 keyring；`modelProvider=gemini` 时“never establishes an account session” | 使用独立 ACP server + 专用 `GEMINI_HOME`，不走 CLI keyring；或独立 OS 用户/容器 | 文档层面强，运行时未验证 |
| 要求 API key 的客户端却触发个人登录 | ACP 认证方法说明 | 不自动尝试另一种认证；在所选方法缺失或失败时中止 | 可在测试中检查客户端行为，不能证明服务端计费 |
| 全局写 `modelProvider=gemini` 改变了用户交互式 `agy` 的行为 | install 文档“删除 modelProvider 才回到账号登录” | 不写全局 settings；用独立 `GEMINI_HOME` / 独立 server；或让用户显式选择 | 可证（不改文件） |

### 9.6 对当前交付的结论

- 根验证包保持离线；侧栏不接管原装 `agy` 的认证，不替用户登录、登出或重写全局设置，不承诺指定计费路径或绝不回退。
- 将来若单独评估明确要求 API key 的真实接入，需要针对所选版本隔离既有登录，验证缺失/无效 key 或方法不可用时请求确实失败。独立 ACP server 是否支持相同的显式 `authenticate` 流程、无效 key 是否回退、系统钥匙串是否隔离，本文未做真实验证。
- 直接调用 Gemini API 不经过 Antigravity；在 Antigravity 内换一种认证方式不是绕过第 6 条的办法，也不等于使用 Antigravity 订阅额度。
