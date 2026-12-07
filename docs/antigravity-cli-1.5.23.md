# Antigravity CLI 1.5.23 核对：1.5.22 → 1.5.23 的 ACP 变动、版本固定与可选增强

> 核对日期：2026-12-04（UTC）。**基线 1.5.22（已核验）→ 目标 1.5.23（已安装，与官方归档逐字节一致）**；
> 先前“安装版本待定 / 1.5.17”的假设已作废，1.5.18–1.5.22 的 ACP 差异只作为区间背景保留。
> 方法：核对 GitHub Releases（页面 / API / Atom feed）、antigravity.google 官方文档、ACP 官方规范
> （稳定版与草稿 schema、RFD），并下载官方 1.5.23 归档与本机二进制逐字节比对；静态阅读插件代码与 CLI 日志。
> 边界：只替换 CLI，不修改或重载插件及 profile；未执行 `agy` 或使用用户账号。
> 已部署包构建 11 项通过，离线测试 389 通过、2 跳过；仓库根离线测试 8 通过。真实 ACP 会话未验收。

标注约定（与 [1.5.21/1.5.22 评估](agy-release-compatibility.md)一致）：

| 标记 | 含义 |
| --- | --- |
| 【发布说明】 | 官方 GitHub release notes 原文直接支持 |
| 【官方文档】 | antigravity.google 文档 / ACP 官方规范 / 草稿 schema 直接支持 |
| 【本机】 | 本机文件或日志可复现，未启动真实模型会话 |
| 【代码】 | 阅读本仓库插件代码得出，属推断 |
| 【用户报告】 | 上游 issue 第三方陈述，非第一方确认、非我方复现 |

## 0. 结论摘要

1. **官方发布成立**：`1.5.23` 是当前最新正式版，`published_at` = 2026-12-03T07:31:12Z，
   tag 指向 `main` 的 `184beb3`；8 个平台安装包齐全，GitHub API 逐个提供 `sha256` 摘要。
   本机 1.5.23 已用官方归档独立复核：tarball 摘要与 API `digest` 一致，解包二进制与已安装文件逐字节相同（§1.2）。【发布说明】【本机】
2. **本轮 ACP 唯一新增能力是 `session/fork`**：`agy acp` 在 `initialize` 里用
   `agentCapabilities.sessionCapabilities.fork` 广告，客户端可把现有会话分叉成新会话并立刻发提示词，
   不重放历史。**但它在 ACP 侧仍是草稿（UNSTABLE）方法**：ACP 稳定版 v1 schema 里没有 `session/fork`，
   只在 `protocol/v1/draft/schema` 中，且标注可能随时改动；官方 Antigravity ACP 文档至今只写
   “loading, resuming, listing, and closing sessions”，未提 fork。
3. **1.5.23 的两个 ACP 错误码修复直接改善侧栏可诊断性**：
   未知 `sessionId` 现在统一返回 `-32002`（resource not found），而非 `-32602`（invalid params）；
   `session/set_config_option` 先校验会话再校验选项 ID。插件目前把所有 JSON-RPC 错误都折成
   `agent-error`，只特判 `-32000`，因此**看不到这层区别**（§5.2）。【发布说明】【代码】
4. **1.5.23 起 `Ask` 规则 / `force_ask` 钩子触发的审批不再写持久 allow 规则**，发布说明仍保留 `Ask` 的会话级允许。
   这对侧栏是“更不容易误批”的纯收益，不要求改代码；但卡片文案若暗示“永久允许”就会失真（§5.5）。【发布说明】
5. **“固定版本”没有官方安装器开关**：官方 `install.sh` / `install.ps1` 与 `agy update` 都只装
   **最新版**（读发布服务器 manifest），官方文档**唯一文档化**的“停更”手段是
   `AGY_CLI_DISABLE_AUTO_UPDATE=true`；要钉住某个版本，只能取该 tag 的第一方安装包 + 校验摘要 + 关停自更新
   （§4）。已部署 `cordis.patch.yml` 早就给插件拉起的 `agy` 传了这个环境变量。【官方文档】【本机】
6. **文档缺口**：官方站内 changelog 的 CLI 段只到 `v1.5.16`（2026-11-24），1.5.17–1.5.23 只在 GitHub
   releases 上；官方 ACP 文档未提 fork；`agy usage` 仍无官方文档页（承接上一篇评估）。【官方文档】
7. **未验证项**：1.5.23 已安装并逐字节核验，但**升级后尚未启动过任何会话**；fork 的线上行为
   （是否接受空闲/历史会话、可选参数 `configOptions`/`additionalDirectories`/`cursorId` 是否被 agy 支持）
   仍无实测依据，也没有真实 ACP 报文。

## 1. 版本事实（一手证据）

### 1.1 发布表（UTC）

| 版本 | API `published_at` | Feed `<updated>` | GitHub API 内部矛盾 |
| --- | --- | --- | --- |
| 1.5.23 | 2026-12-03T07:31:12Z | 2026-12-03T07:46:12Z | `created_at` = 07:46:05Z，**晚于** `published_at` |
| 1.5.22 | 2026-12-02T07:05:10Z | 2026-12-02T07:20:34Z | `created_at` 07:20:29Z，同样晚于 `published_at` |
| 1.5.21 | 2026-12-01T07:58:47Z | 2026-12-01T07:58:56Z | — |
| 1.5.20 | 2026-11-29T03:17:42Z | 2026-11-29T03:17:50Z | — |
| 1.5.19 | 2026-11-28T08:03:00Z | 2026-11-28T08:03:08Z | — |
| 1.5.18 | 2026-11-26T05:52:00Z | 2026-11-26T05:52:08Z | — |
| 1.5.17 | 2026-11-25T07:23:02Z | 2026-11-25T07:23:12Z | — |

口径说明：本文用 `published_at` 说“发布日期”；feed `<updated>` 只代表最后一次元数据变更，不能当首发时间。
1.5.22/1.5.23 的 `created_at` 晚于 `published_at`，不从这两个时间推断发布流程。
`1.5.23` 的 tag 提交为 `184beb31c46ed7c8c5865f99cf6c80c28a5c6208`，`target_commitish` = `main`。【发布说明】

1.5.23 资产（GitHub API `digest`，即**压缩包**的 SHA-256；无独立签名清单）：

| 资产 | 大小 (B) | sha256 |
| --- | --- | --- |
| `agy_cli_linux_x64.tar.gz` | 105384468 | `c393f8dbcfc97c1b240b7475500ae18779e84036169b388fabd13f19e29f955c` |
| `agy_cli_linux_x64_musl.tar.gz` | 97650655 | `93e0aed975269ceac5d413806ba5f9044e311324a534668a6d2961571cf08e39` |
| `agy_cli_linux_arm64.tar.gz` | 96008628 | `ddfafac9ff4370d5d47b62ce941c54489c2baa3d9dfce941807abe98102e9bd9` |
| `agy_cli_mac_arm64.tar.gz` | 87513136 | `98bd322ad95bb05f874082d401d6948ccc1cf653333b4c3e9e0235f4f51da407` |
| `agy_cli_mac_x64.tar.gz` | 93239524 | `c71caa59a73d76a3fe06062dfed8ed3772366f76716d70f3933aadc109a7650f` |
| `agy_cli_windows_x64.zip` | 87486780 | `f5980634f1ffcc7aa34866be57464ba2e5541a3540320b24d45175f869957b15` |

（另有 arm64 musl、windows arm64 两个包，未在本文引用其摘要。）

### 1.2 版本基线：1.5.22 → 1.5.23（已安装并逐字节核验）

**升级前的证据**：从 Web profile 的插件配置确认 `real.command` 指向的二进制。下载官方 1.5.22 Linux x64 glibc 归档，先核对 GitHub API 的资产摘要，
再比对归档内 `antigravity` 与旧二进制的 SHA-256 一致。初装清单仍记 1.5.17，不能据此识别实际文件。

**升级后复核（2026-12-04T03:10Z）**：

| 项 | 值 |
| --- | --- |
| mtime | 2026-12-04T03:09:45Z |
| 大小 | 286528488 B |
| 二进制 sha256 | `df8abb2cbdec63537fef6ff2dc4b9cc5791b5de73630dfcc0e6c83339d18d6c9` |
| 回滚备份 sha256 | `315ce537334df8812d7936b417e2e1adb6327fd4671b1826227b954b8163fb7f` |

独立校验链（本轮实际执行，见 §4.4 的命令）：

1. 官方 1.5.23 `agy_cli_linux_x64.tar.gz` 下载后 `sha256` =
   `c393f8dbcfc97c1b240b7475500ae18779e84036169b388fabd13f19e29f955c`，与 GitHub API 的 asset `digest` 完全一致；
2. 归档内成员 `antigravity` 解出后 `sha256` = `df8abb2c…d18d6c9`，**与已安装的 `agy` 逐字节相同**；
3. 在无活动 `agy` 时同目录暂存并原子替换，保留原文件的硬链接备份。上述核验确认的是已安装文件；未执行 `agy --version` 或真实会话。

## 2. 一手来源清单

| 用途 | 来源 |
| --- | --- |
| 1.5.23 变更原文 / 资产摘要 / tag 与时间 | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.23 · https://api.github.com/repos/google-antigravity/antigravity-cli/releases |
| 版本时间线交叉验证 | https://github.com/google-antigravity/antigravity-cli/releases.atom |
| 安装方式、`agy --version` 验证 | https://antigravity.google/docs/getting-started.md |
| 命令/子命令/flags（含 `agy update`、`agy install`、`agy changelog`） | https://antigravity.google/docs/cli/reference.md |
| 自动更新关停环境变量、updater 锁与 TTL | https://antigravity.google/docs/cli/troubleshooting.md |
| `agy acp` 定位、flags、认证错误码 `-32000`、会话能力现状 | https://antigravity.google/docs/cli/acp.md · https://antigravity.google/docs/ide/extensions/acp.md |
| `/changelog` 与 `agy changelog`（不耗额度的版本自查） | https://antigravity.google/docs/cli/commands/changelog.md |
| 站内 changelog（CLI 段只到 1.5.16） | https://antigravity.google/docs/changelog.md |
| ACP 稳定版 v1 schema（**无** `session/fork`） | https://agentclientprotocol.com/protocol/v1/schema.md |
| ACP 草稿 v1 schema（含 `session/fork`、`SessionForkCapabilities`） | https://agentclientprotocol.com/protocol/v1/draft/schema.md |
| fork 的方法语义、错误码、能力广告 | https://agentclientprotocol.com/rfds/session-fork.md |
| 本机安装产物与运行日志 | `~/.local/antigravity/`、`~/.local/bin/agy`、`~/.gemini/antigravity-cli/log/` |

**文档时效问题**：上述 antigravity.google 页面没有可见“最后更新”时间戳；站内 changelog 的 CLI 章节停在
`v1.5.16`（2026-11-24），比 GitHub releases 落后 7 个版本。因此“文档没写”只能说明文档滞后，
不能说明功能不存在（fork 就是典型例子）。

## 3. 1.5.17 → 1.5.23 的 ACP 相关变动

只列 1.5.18–1.5.23 中会改变 ACP 客户端可见行为的条目；1.5.17 及更早只作背景，TUI/Remote Control 类修复从略（与侧栏无关）。

| 版本 | 变更（原文摘要） | 作用面 | 与侧栏插件的关系 | 动作 |
| --- | --- | --- | --- | --- |
| 1.5.18 | 通过 `file:///` URI 读写的文件，权限规则与审批提示现在解析到真实文件后再判定 | CLI+ACP 审批 | 侧栏审批卡显示的 path 可能因此更接近真实路径 | 无 |
| 1.5.19 | `agy acp` 的成功 MCP 工具调用与文件读取输出重新进入 `tool_call_update`（实时与 session 重载都带上），时间戳头不再混入 MCP 输出 | ACP 工具更新 | 侧栏工具卡内容来自该更新；插件已按此实现并有用例覆盖 | 已适配 |
| 1.5.19 | 修复管理员策略删掉的“Always allow”规则在回合中复活并自动批准 | 权限（CLI 与 ACP 共用策略） | 上游安全修复，减少“没问就放行” | 无（受益） |
| 1.5.19 | 后台任务/子代理仍在跑时“静默卡住”的会话会自行恢复，不再无限停滞 | CLI 会话（ACP 共用运行时） | 侧栏长回合更少出现“永远转圈” | 无（受益） |
| 1.5.20 | `session/list` 不再列出别的应用（如 Antigravity 桌面端）保存的会话；`session/load` 与 `session/resume` 对这类会话**提前**以 `-32002` 拒绝 | ACP 会话发现 | 插件历史列表只列会 `resume` 的 id，错误更早、更明确 | 见 §5.2 |
| 1.5.21 | `conversation://` 链接改为终端纯文本 + 8 位短 ID，并明确 `agy acp` **unchanged** | TUI（ACP 未变） | 侧栏仍可能收到该 scheme，渲染为字面量（旧评估已记为 P2） | 维持旧结论 |
| 1.5.22 | `edit_file` 一次原子多编辑；`agy acp` 审批提示**按每个 hunk 预览 diff** | ACP 审批 | 卡片多段 diff 的预算/计数策略需要跟上（§5.3） | P2 |
| 1.5.22 | 新增 `agy usage`（`--output-format text/json/stream-json`、`--json`），不启会话即可查额度 | CLI/headless | 侧栏配额通道正是它；已按 1.5.22 形态实现 | 已适配 |
| 1.5.22 | 沙箱 shell 因 `read_file`/`write_file` 规则用相对路径/glob/symlink 无法启动的问题修复 | CLI+ACP 沙箱 | `auto` 模式下相对路径规则可正常生效 | 无（用户受益） |
| 1.5.23 | **新增 ACP `session/fork`**，经 `initialize` 的 `sessionCapabilities.fork` 广告；分叉出的会话立即可提示、不重放历史 | ACP 会话生命周期 | 插件未识别该能力，也没有任何分支入口 | **P1**，见 §5.1 |
| 1.5.23 | `session/prompt`/`set_model`/`set_mode`/`set_config_option` 遇未知 `sessionId` 由 `-32602` 改为 **`-32002`**；`set_config_option` 先校验会话再校验选项 ID | ACP 错误语义 | 插件可据此把“会话不存在”与“参数非法”分开 | P2，见 §5.2 |
| 1.5.23 | 无状态 HTTP MCP 服务器的交互式提问（elicitation）改为绑定到当前工具调用，服务器省略/更换 progress token 时不再丢失 | ACP elicitation | 侧栏 elicitation 卡片在该场景更可靠 | 无（受益） |
| 1.5.23 | `Ask` / `force_ask` 审批不再写持久 allow 规则；`Ask` 仍保留会话级允许；复合命令遵循受保护子命令的 `Ask` | 权限（CLI 与 ACP 共用） | 侧栏展示 agent 返回的选项，不实现自己的权限规则 | 见 §5.5 |
| 1.5.23 | 推理模型思考耗尽输出上限时的重试与提示改为覆盖“思考+输出”合计 | CLI+ACP 回合 | 长思考回合的报错更准确 | 无 |

非 ACP 但可能被问到：`adaptive` 配色（TUI）、`!` bash 模式（`--remote-agent`）、`agy plugin validate`
支持 Agent Plugins 1.1.0、`AGENTS.md`/`GEMINI.md` 读取 YAML frontmatter `description`（影响 agent 看到的规则摘要，
侧栏会话同样受益，但插件不解析规则文件）。【发布说明】

## 4. 官方安装、更新与“固定版本”的可用手段

先给结论：**官方没有任何“安装指定版本”的命令或安装器参数**。可核对的官方通路只有三条：
安装器（最新）、`agy update`（最新）、关停自更新（保持当前）。固定某个版本只能“手动放二进制 + 关停自更新”。

### 4.1 官方安装器：永远装最新

【官方文档】`https://antigravity.google/docs/getting-started.md`：

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash      # macOS/Linux/Googlebook
```

默认落点 `~/.local/bin/agy`；安装后可加 `--skip-aliases` / `--skip-path` 跳过 shell 别名与 PATH 改写
（见 [Authenticate/Installation flags](https://antigravity.google/docs/install.md)）。**没有 `--version`。**

【本机】脚本内容（`~/.local/antigravity/install.aGKhIl.sh` 副本）证实其行为：探测平台（含 musl 分支）→
读发布服务器 `manifests/<platform>.json` 的 `version/url/sha512` → 下载 → **SHA-512 校验** →
解包 `antigravity` → 写入 `$TARGET_DIR/agy` → 执行 `agy install` 写 PATH。因此安装器只能装 manifest 指向的版本；
安装器自己不做签名校验，只做同一服务器给出的摘要校验。

### 4.2 官方更新命令：同样只到最新

【官方文档】CLI reference 子命令表：`agy update` = “Update Antigravity CLI to the latest version.”
`agy install` 只“配置环境路径与 shell 设置”，与版本无关。`agy changelog` 只读发布说明，不改安装。

【官方文档·troubleshooting】后台自更新器是原生静态实现，`~/.gemini/antigravity-cli/updater/` 下有
15 分钟 TTL 去抖标记 `last_check.timestamp` 与建议锁 `update.lock`；卡住时先 `rm -f .../update.lock`。

### 4.3 官方文档化的“固定版本”开关：关掉自更新

【官方文档】troubleshooting 明写：

```bash
export AGY_CLI_DISABLE_AUTO_UPDATE=true     # 写进 ~/.bashrc 或 ~/.zshrc
```

这是官方文档里**唯一**与“停在某个版本”相关的机制。它不降级、不锁定校验和，只是让自更新器不跑。

在插件的 `real.env` 中设置 `AGY_CLI_DISABLE_AUTO_UPDATE: 'true'`，只影响插件启动的子进程；用户终端里手动运行 `agy` 不受影响。
本次基线从 1.5.22 到 1.5.23 是显式升级，不是自更新。

### 4.4 要真正钉住 1.5.23（或回退）时的可复现步骤

官方没有提供脚本，但 GitHub Releases 的资产就是第一方二进制；摘要来自 GitHub API 的 `digest`（`sha256:` 前缀）
**不是**独立签名文件，也不是 GPG 签名。
下载到本次独用的目录，按 §1.1 的摘要验证压缩包，再提取其中的 `antigravity`。先解析插件实际的
`real.command`；保持原权限，将新文件暂存到同目录，确认没有活动 `agy`、保留回滚备份，再原子替换。
回滚也先等活动进程退出，再将已核验的旧版本暂存到同目录并原子替换。

要点与坑：

1. **摘要要对着 API 取**，不要信任任何第三方页面复述；`gh api repos/google-antigravity/antigravity-cli/releases/tags/1.5.23 --jq '.assets[]|{name,digest}'` 同样可用。
2. **musl 平台**要用 `_musl` 包（`ldd /bin/ls | grep musl` 判断），否则运行期会因 libc 不匹配失败。
3. 归档成员名是 `antigravity`；官方安装器也是解出 `antigravity` 再复制为 `agy`。【本机·脚本内容】
4. 覆盖已有二进制前先确认没有 `agy` 在跑（本仓库硬边界：**一次只有一个 ACP 子进程**）；覆盖后若仍要“钉住”，
   必须保留 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，否则下次运行会在 15 分钟 TTL 后尝试自更新。
5. 回退优先使用已核验的本地旧二进制；缺少备份时才重新取旧 tag 的官方归档并校验。
6. 本轮已下载并校验 1.5.22 与 1.5.23 linux x64 资产，安装和备份见 §1.2。

### 4.5 版本验证方法（四种，互相独立）

| 方法 | 命令/位置 | 说明 |
| --- | --- | --- |
| CLI 自报 | `agy --version` | 官方 quickstart 的验证步骤；不启会话 |
| 发布说明自查 | `agy changelog` / `agy -p "/changelog"` | 官方文档标注“不启动交互、不消耗模型额度”；离线回退到缓存或二进制内嵌说明 |
| 运行日志 | `~/.gemini/antigravity-cli/log/cli-*.log` 的 `Language server version:` | 事后审计“当时跑的是哪一版”，本轮就是这样定位到 1.5.22 的 |
| 摘要比对 | `sha256sum` vs GitHub API `digest` | 只能证明“这个压缩包没被改”，不能证明“正在跑的就是这个包” |

侧栏侧还有第五个只读来源：插件运行状态面板通过 `host/cli-info.js` 调用 `agy --version` 并缓存
（按二进制 mtime 失效），同时显示安装时间（mtime）。它不经过 ACP 子进程、不启动会话。【代码】

### 4.6 明确不存在的东西（避免写进文档/配置）

- 没有 `agy install --version`、`agy update --version`、`agy update --to`。【官方文档】
- 没有官方已发布的 `.sha256` 附属文件或签名清单；只有 GitHub API 的 `digest` 与发布服务器 manifest 的 `sha512`。
- CLI 没有发行版仓库或版本归档：站内 releases 页只有 App/IDE 的旧版 APT/RPM 段落，且标注 **Legacy v1.x、已停止更新**。
- 官方安装器不支持“先装旧版再让它自己升级到指定版本”；自更新目标只有一个（最新）。

## 5. 可用增强（按优先级）

### 5.1 P1 支持 `session/fork`：给侧栏加“从当前会话分叉”

**证据**

- 【发布说明】1.5.23：“Added support for the standard ACP `session/fork` method in `agy acp`
  (advertised via `sessionCapabilities.fork` in `initialize`), letting clients branch an existing
  conversation into a new active session that is immediately ready for prompts without replaying
  inherited history.”
- 【官方文档·草稿 schema】请求 `{sessionId (required), cwd (required), mcpServers?,
  additionalDirectories?, configOptions?, cursorId?, _meta?}`，响应
  `{sessionId (required), configOptions?, modes?, _meta?}`；分叉会话在响应返回时即已激活，可直接
  `session/prompt`，无需 `session/load`/`session/resume`。**它与发布说明里的“standard”不是同一层意思，
  见 §5.1.1。**
- 【代码】插件 `#initialize()` 只归一化 `list/resume/additionalDirectories/load/close`
  （`host/chat.js:2260`–`2278`），没有 `fork`；`PROTOCOL_VERSION = 1`（`:32`）；路由与 `/connect`
  只覆盖 `session/new`、`session/list`、`session/resume`、`session/close`，没有任何分支入口。

#### 5.1.1 `sessionCapabilities.fork`（已发布的能力位）≠ ACP RFD 的 Draft 状态

两者指同一个方法，但证据强度不同，文档里不能互相替代：

| 维度 | agy 1.5.23 发布说明 | ACP 规范侧 |
| --- | --- | --- |
| 措辞 | “standard ACP `session/fork` method”，"advertised via `sessionCapabilities.fork` in `initialize`" | RFD《Forking of existing sessions》，在 RFD 列表的 **Draft** 组（不是 Completed） |
| 线上字段 | `initialize` 响应 `agentCapabilities.sessionCapabilities.fork` | 草稿 schema：`SessionCapabilities.fork: SessionForkCapabilities \| null`；`{}` = 支持，缺省或 `null` = 不支持 |
| 稳定性 | 随 1.5.23 实际发布、可被客户端探测 | 草稿 schema 每一条都标 **UNSTABLE**（“may be removed or changed at any point”）；**稳定版 v1 schema 没有该方法**；cursor fork 明确在 `unstable_session_fork` / `unstable_session_cursors` 后 |
| 错误语义 | 未知会话 → `-32002` | 不支持的 `cursorId` → `-32602`，且不得回退成“分叉整段会话” |
| 对插件的含义 | 可以“按能力广告决定是否提供入口” | 必须“能力探测 + 失败即降级”，且不要把 fork 写进用户文档当稳定功能 |

一句话：`sessionCapabilities.fork` 是这一版**真实广告的字段**；RFD Draft 是它**尚未稳定**的出处。
“已随 CLI 发布”与“ACP 已标准化”是两件事，不能互相证明。

**影响**

没有 fork 时，“想基于当前对话另开一条”只能新建会话（丢上下文）或让 agent 先把摘要写进正文（污染历史）。
1.5.23 后可以做到：侧栏一键“分叉”，新会话继承上下文、独立推进，原会话历史不变。

**落地要点（建议顺序）**

1. 先只做能力探测：`#initialize()` 增加 `fork: advertised(sessions?.fork)`，作为只读事实进
   `#state`/诊断；不改任何现有流程。这样在 1.5.22 与 1.5.23 上的行为完全一致。
2. 加一条 owner-only 路由（如 `POST /fork`），仅对空闲且仍连接的会话开放；宿主绑定源会话、工作区和连接标识。
   首版只支持整个单工作区会话；多工作区在能保留全部根目录前不开放，不能静默缩减范围。
3. 采纳响应时复用 `#adoptResumedSession()` 的思路：设置新 `sessionId`、替换 `options`/`commands`、
   进入 `ready`。区别是 **fork 不重放历史**，所以插件的本地视图要显式“复制”或“置空”，
   必须写清楚是“继承上下文但视图从分叉点开始”，否则会显示成空对话而让用户以为丢了内容。
4. 成功返回不同的新 session ID 后才切换，拒绝时保留源会话，超时不自动重试。插件自有历史以新 ID 隔离，
   删除/清理仍只影响插件副本。分支是否立即出现在 `session/list` 尚待验证。
5. 单进程硬边界不变：fork 复用当前活动连接；对**历史会话**分叉是否可行未验证
   （草稿 schema 允许对非活动会话 fork，但 agy 是否会先自行载入未知）。不要为此新开第二个子进程；
   理由与 1.5.17 无关，见 §5.6。

### 5.2 P2 针对明确的会话请求提示“会话已不可用”

**证据**

- 【发布说明】1.5.23：未知 `sessionId` 时 `session/prompt`、`set_model`、`set_mode`、`set_config_option`
  统一返回 `-32002`（resource not found），并在 `set_config_option` 里先校验会话。
- 【发布说明】1.5.20：别的应用保存的会话不再出现在 `session/list`；`session/load`/`session/resume`
  对它们提前返回 `-32002`。
- 【代码】`AcpConnection` 把所有 JSON-RPC error 折成 `AcpError('agent-error')`，数字码只留在
  `error.cause.code`（`host/acp-connection.js:341`）；插件**只**特判 `-32000`（认证）
  （`host/chat.js:2306`），其它数字码走 `#operationFailure()` 的通用 `resume-failed`/`sessions-failed`，
  界面看到的是上游英文消息或泛化文案。

**建议**

1. 仅在明确以会话为目标的方法（如 `session/prompt` 和 `session/set_config_option`）识别 `cause.code === -32002`，
   返回本地化提示（“该会话已不可用，请重新连接”）。不要断定会话归属，也不要直接转发原始错误载荷。
2. 不改“一次原始审批/一次原始错误”的语义，不新增自动重试；`session/close` 的 `-32002`（已关闭）
   继续按 `host/chat.js:2105` 的注释静默处理。
3. 保持 fail-closed：分不清 `-32602` 与 `-32002` 的旧版本（≤1.5.22）继续走现有通用路径。

### 5.3 P2 审批卡：1.5.22 起是“每 hunk 一段”，预算与总数要说清

**证据**

- 【发布说明】1.5.22：“updated `agy acp` permission prompts to preview one diff per edit hunk”。
- 【代码】预算仍是单侧 2000 字符（`host/chat.js:107`）、每卡最多 4 段（`:110`）、合计 6000 字符（`:113`）、
  最多扫描 64 条（`:116`）；超限只置 `diffsTruncated`。
- 【代码】前端已经给多段编号并默认展开第一段：`permission.diffPosition` = “预览 {index}/{count}”
  （`client.js:5779`、`:1663`），`initiallyOpen: index === 0`（`:5780`）；但 `count` 是**已显示**的段数
  （`permission.diffCount` = “已显示 {count} 段差异预览”，`:5776`、`:1662`），被截掉的部分只有一句
  “部分差异预览已省略”（`:1820`）。

**建议**：在 `permissionDiffs()` 里把截断前的候选总数一并返回（例如 `diffsTotal`），卡片显示
“已显示 4/7 段（本文件 3 段）”；预算按路径分配，保证每个受影响文件至少出现一行摘要。
保持“一个审批、一个原始 `optionId`”，不做按 hunk 的部分批准。

### 5.4 P3 审批/提问应标明来自子代理

**证据**

- 【发布说明】1.5.16（早于本文区间，但决定当前行为）：子代理/工作流在 `default`、`accept-edits` 下请求工具审批或提问时，
  不再卡 60 秒，而是**转发给编辑器**并回填答案。
- 【代码】插件权限状态只有 `{id, turnId, toolCall, options}`（`host/chat.js:4793`–`4801`），
  没有来源会话字段；而子代理映射是现成的（`#onSubagentUpdate`，`:4450` 起）。
- 【代码】1.5.23 又把 elicitation 绑定到活动工具调用，来自 MCP 服务器/子代理的提问会更常见。

**建议**：若 ACP 侧在请求里带了来源信息（`_meta` 或 envelope 的 sessionId），在卡片上标一行
“来自子代理 `xxx`”；没有可靠来源就不猜，宁可不显示。不改变审批选项本身。

### 5.5 明确不需要动作的项

- `Ask` 规则/`force_ask` 不再保存持久允许规则（1.5.23），`Ask` 保留会话级允许。插件不持久化规则，
  审批按钮展示 agent 的 `option.name`，不自行许诺“永久允许”。
- MCP 弹窗修复发生在 CLI 内部；插件已经协商 ACP `elicitation` 的表单和 URL 模式，不用直接对接 MCP 服务端。
- MCP 工具输出（1.5.19）：已按 `tool_call_update` 的 content 实现并有 fixture 覆盖，`KNOWLEDGE.md` 有记录。
- `session/list` 过滤别的应用会话（1.5.20）：插件只 `resume` 自己列出的 id，无需额外过滤。
- `conversation://` 链接（1.5.21）：ACP 明确未变，沿用旧评估的 P2 结论。
- 配额 `agy usage`（1.5.22）：已是当前实现形态；1.5.23 没有改它。
- 协议版本：`agy` 1.5.23 没有提到 v2；插件继续只协商 ACP v1（`PROTOCOL_VERSION = 1`），
  遇到非 1 仍按原文报 `initialize-invalid`。
- 认证：仍由 `agy` 自己登录；`-32000` 已有处理，不因本轮变化增加凭据读取或自动重试。

### 5.6 单进程屏障在 1.5.23 下仍需保留（与 1.5.17 无关）

- **保留理由不是版本回归**，而是插件形态：一个 ACP 子进程、一个活动会话；`exit` 屏障让重载、交接、
  配额查询与版本探针不会与活动子进程并存（`host/chat.js` 的 retire / whenExited 路径）。
- **1.5.23 不改变这一点**：`session/fork` 复用当前活动连接，不要求第二个进程；对历史会话分叉是否可行仍未验证。
- 所以“已升到 1.5.23”不是放宽占用门的理由：占用门与屏障保护的是插件的单会话契约，不是某个旧 bug 的规避。
- 上游风险仍按【用户报告】记录：1.5.22 周期内有 macOS 上跨进程启动 resume 串会话的复现评论（issue #1872），
  未获第一方确认；本轮没有复测 1.5.23 是否仍存在，也没有在本机制造并发进程。

## 6. 不确定项与风险

1. **fork 的线上行为未实测**：1.5.23 已安装并逐字节核验（§1.2），但**升级后尚未启动任何会话**，
   因此没有真实 ACP 报文。未知项包括：agy 是否接受对**空闲/历史**会话 fork、是否真的忽略
   `configOptions`/`additionalDirectories`、`cursorId` 是否被支持（草稿 schema 要求能力广告，
   agy 是否广告 cursor fork 完全未知）、fork 后 `session/list` 与磁盘布局如何呈现。
   这些都不该写进用户文档，直到有一次真实会话验证。
2. **协议稳定性**：`session/fork` 只在 ACP **草稿** schema 里、标注可能随时改；发布说明称其“standard”，
   但稳定版 v1 schema 尚无该方法。若要实现，建议以“能力探测 + 失败即降级”为底线，
   不把 fork 当作唯一路径。
3. **文档滞后**：官方 ACP 页仍写“loading, resuming, listing, and closing sessions”，未提 fork；
   站内 changelog 的 CLI 段停在 1.5.16；`agy usage` 仍无文档页。任何“文档没写所以没有”的推断都不成立。
4. **元数据小矛盾**：1.5.22/1.5.23 的 `created_at` 晚于 `published_at` 十几分钟；只影响“首发时间”的口径，
   不影响版本内容判断。
5. **下载可信度边界**：GitHub 只提供压缩包 SHA-256 摘要，无签名、无附属校验文件；发布服务器 manifest 用
   SHA-512。两者都是“同一来源自证”，不构成供应链签名。本项目不分发二进制。
6. **渐进放量**：官方 changelog 页声明“新版本逐步推送，可能几天才覆盖全部用户”；`agy update` 拉到的
   “最新”在个别时刻可能仍不是 GitHub 上的最新 tag。
7. **上游 ACP 资源类报告（未复现）**：issue #2178（macOS 上 `agy acp` RSS 暴涨）、#2164（并发 ACP 进程
   争用 MCP schema 临时文件）等为用户报告，未确认适用版本，也未在本机复现；本插件靠“单子进程 + 占用门”
   规避并发场景，不因此新增能力或改动。
8. **行号漂移**：本文代码引用基于工作区插件目录当前快照，部署副本 `host/chat.js` 与其一致（`diff` 无差异）；
   后续修改可能使行号变化。

## 7. 引用链接汇总

- 1.5.23：https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.23
- Releases API：https://api.github.com/repos/google-antigravity/antigravity-cli/releases
- Releases Atom：https://github.com/google-antigravity/antigravity-cli/releases.atom
- 安装与 `agy --version`：https://antigravity.google/docs/getting-started.md
- 命令/子命令/flags：https://antigravity.google/docs/cli/reference.md
- 自更新锁与 `AGY_CLI_DISABLE_AUTO_UPDATE`：https://antigravity.google/docs/cli/troubleshooting.md
- `agy acp` 文档：https://antigravity.google/docs/cli/acp.md · 编辑器接入与 flags：https://antigravity.google/docs/ide/extensions/acp.md
- `/changelog` 与 `agy changelog`：https://antigravity.google/docs/cli/commands/changelog.md
- 站内 changelog（CLI 段止于 1.5.16）：https://antigravity.google/docs/changelog.md
- ACP 稳定版 v1 schema：https://agentclientprotocol.com/protocol/v1/schema.md
- ACP 草稿 v1 schema（`session/fork`）：https://agentclientprotocol.com/protocol/v1/draft/schema.md
- fork RFD：https://agentclientprotocol.com/rfds/session-fork.md
- 上游资源类报告：https://github.com/google-antigravity/antigravity-cli/issues/2178 · https://github.com/google-antigravity/antigravity-cli/issues/2164
- 仓库内相关笔记：[1.5.21/1.5.22 评估](agy-release-compatibility.md)、[协议调研](protocol-research.md)、
  [会话历史与配额](agy-session-history-quota-research.md)、[执行权限](agy-cli-execution-permissions.md)、
  [KNOWLEDGE.md](../KNOWLEDGE.md)
