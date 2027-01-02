# Antigravity ACP（DSH Web）

[English](README.md) · **简体中文**

[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)
[![npm](https://img.shields.io/npm/v/dsh-acp-agy?style=flat-square&color=f59e0b)](https://www.npmjs.com/package/dsh-acp-agy)
[![npm downloads](https://img.shields.io/npm/dm/dsh-acp-agy?style=flat-square&color=0891b2)](https://www.npmjs.com/package/dsh-acp-agy)
[![GitHub Release](https://img.shields.io/github/v/release/gehennawu/dsh-acp-agy?style=flat-square&color=4f46e5)](https://github.com/gehennawu/dsh-acp-agy/releases)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.3-ec4899?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Protocol](https://img.shields.io/badge/protocol-ACP%20v1-6366f1?style=flat-square)][acp]
[![License: MIT](https://img.shields.io/badge/license-MIT-10b981?style=flat-square)](LICENSE)

适用于 DSH Web 的非官方单用户 Antigravity ACP 侧栏聊天客户端。插件通过 [Agent Client Protocol][acp] 连接本机未修改的 `agy acp` 进程，让你无需离开 DSH Web 即可与 Antigravity 对话、审阅工具执行与权限请求，或恢复原生会话。它**不会**将 Antigravity 注册为 DSH 的模型提供方。

![Antigravity ACP 左侧栏主界面](https://raw.githubusercontent.com/gehennawu/dsh-acp-agy/main/plugin/screenshots/main-sidebar.jpg)

## 安装

在 DSH Web 中打开 **插件 → 添加插件**，输入 `dsh-acp-agy@0.5.9`（或 `dsh-acp-agy`）；也可直接在 DSH Host 上执行：

```sh
dsh plugin --profile web add dsh-acp-agy@0.5.9
```

如果从源码目录安装，请选择本包目录（`plugin/`），不要选择仓库根目录。安装完成后刷新页面，即可在侧栏完成首次连接配置。

**平台支持：** Linux 完整支持真实会话、插件内 CLI 检查与更新、终端交接以及进程指标；Windows（DSH Desktop）支持原生 Windows `agy.exe`（不支持 WSL 路径）与 PowerShell 终端交接，暂不支持插件内 CLI 自更新与详细进程指标；macOS 提供预览支持（未真机验证），包含基于 `/bin/ps` 门禁的真实会话、POSIX 终端交接、插件内 CLI 更新与常见目录自动发现（`~/.local/bin`、`~/.gemini/bin`、`PATH`、`/opt/homebrew/bin`、`/usr/local/bin`），暂不支持详细进程指标。

## 开始聊天

1. 在左侧栏打开 **Antigravity ACP** 使用主区域聊天页，或在右侧栏点击 **+** 打开并排标签页，同时保留原有的 DSH 对话。两个入口共享同一组 Antigravity 会话；仅打开面板不会启动 CLI。
2. 首次使用时，确认自动检测到的 CLI 路径或手动填入绝对路径，再点击 **保存并启用 CLI**。若本机未安装，请先在 Linux、Windows 或 macOS 的 **DSH Host** 上按[官方安装指南][install]安装并登录（例如 `agy login`，无头/SSH Linux 可用 `agy login --no-browser`），然后回到面板重新检测。检测与保存均不会自动启动会话。
3. 新建会话默认跟随当前活跃的 DSH 工作区，其次是本浏览器中 Antigravity 最近实际使用的工作区，再其次是配置的默认目录。也可以在启动前手动切换工作区；若 agent 支持多根目录，可同时附加多个已登记工作区。若 agent 不支持多根目录，插件会停止启动而不会静默丢弃附加目录。
4. 选定项目后点击 **新对话** 启动 `agy`。连接后可在发送首条消息前选择 agent 提供的模型、推理等级与权限模式。按 **Enter** 发送，**Shift+Enter** 换行；可通过 **+ → 添加附件**、拖放文件或直接粘贴图片附加内容（需 agent 声明对应能力）。
5. 如需中止当前回复，点击 **取消本轮**；如需断开连接，使用 **更多 → 结束会话**。

未连接且无可继续会话时，左右侧栏均显示居中的启动卡片（含工作区选择与 **新对话**）。右侧栏在当前 DSH 工作区存在历史记录时自动只读预览最近一条对话。选择目录或点击 **新建项目…** 均不会启动 `agy`；新建会话也不会自动发送草稿。

左右侧栏共享运行中或已挂起的同一会话（切换工作区后依然保持）。消息输入框仅在 `agy` 连接就绪后出现，确保发送前可见实时模型、推理等级与权限档位。可使用 **恢复会话** / **继续会话** 重新打开当前展示的对话（恢复前保留未发送草稿），或在连接中点击顶栏 **+** 结束当前会话并开启新对话。

全新安装不会回退到离线替身。内置离线替身仅用于测试或在配置中显式指定 `mode: offline` 的高级场景。

## 配置

可在聊天顶栏点击 **更多 → 插件设置**（直接弹出视口居中的设置弹窗），或前往 **插件 → Antigravity ACP** 打开设置页，配置 CLI 可执行文件路径、默认权限模式、空闲超时时间、单附件大小上限及聊天偏好。保存配置前请先结束活跃会话并等待子进程退出。

![Antigravity ACP 插件设置界面](https://raw.githubusercontent.com/gehennawu/dsh-acp-agy/main/plugin/screenshots/settings.png)

将路径留空并点击 **检测** 会依次扫描官方默认安装目录（POSIX 为 `~/.local/bin`、`~/.gemini/bin`；Windows 为 `%LOCALAPPDATA%\agy\bin`）与 DSH Host 的 `PATH`（macOS 下还会兜底扫描 `/opt/homebrew/bin` 与 `/usr/local/bin`）。检测只检查文件是否存在，不校验签名或版本，也不会执行它。请在 **DSH Host** 终端完成登录（`agy login --status` 可查看登录状态）。

**第三方 API 与实验性 Gateway（GenAI）：** 可在设置中新增第三方 API 配置（仅支持 Gemini 原生 Direct API / Gateway 协议，不支持 OpenAI / Anthropic 端点）。切换连接方式且确认本机无 `agy` 进程运行时，插件仅会在 `~/.gemini/antigravity-cli/cache/acp-auth-state.json` 严格只包含上一档认证标识（`gemini-api-key` 或 `gateway`）时将其备份改名为 `.dsh-*.bak`，不触碰 OAuth token 或钥匙串。Gateway 模式需填受信 HTTPS 地址（仅回环地址允许 HTTP）、API Key 与主模型 ID（及可选的轻量模型 ID），失败时不自动回退至 Google 登录或直连 API；上游 CLI 对 Gateway 回合有固定的 60 秒响应头超时。

高级配置或无图形界面编辑时，可直接在 profile 中编辑 `dsh-acp-agy:antigravity-chat` 配置项（包内默认配置 [cordis.patch.yml](cordis.patch.yml) 保持关闭真实模式）：

```yaml
config:
  mode: real
  real:
    enabled: true
    command: /absolute/path/to/agy
    args: ['acp', '--process-per-session']
```

Linux 与 macOS（预览）下可在设置页 **Antigravity CLI → 检查更新** 实时查看下载进度与日志，并在确认无活跃会话后执行带 SHA-512 校验、保留文件权限与版本后置验证的 CLI 原子更新；Windows 请按官方说明手动更新。

| 配置项 | 作用 |
| --- | --- |
| `sessionWorkingDirectory` | 默认兜底工作区绝对路径；未配置时使用 DSH 进程目录。 |
| `real.workingDirectory` | 真实模式优先使用的工作区兜底路径。 |
| `real.env` | 传给 ACP 子进程与 CLI 探测的可选字符串环境变量。 |
| `defaultMode` | 新建或续聊时可选应用的默认原生权限模式（空闲自动挂起恢复时不覆盖）。 |
| `maxAttachmentBytes` | 单文件附件上限：默认 256 KiB，最高 20 MiB（单条消息总附件上限 30 MiB），最多 8 个文件。 |
| `idleTimeoutMs` | 各就绪会话独立空闲挂起时间，默认 30 分钟；设为 `0` 关闭。 |
| `teardownTimeoutMs` | 启动新连接前等待旧 ACP 子进程退出的超时时间，默认 5,000 ms。 |
| `offline.script`, `offline.args` | 可选替换内置离线协议替身的脚本路径与参数。 |

## 对话功能

- **多会话并行**：CLI 满足版本下限（≥ 1.5.28；容器 PID 1 下 ≥ 1.6.1）时自动启用 `--process-per-session`，同一工作区也可同时开启多个对话。切换标签不会取消后台回合；请切回对应会话处理审批或提问。若非最后会话关闭超时，该原生会话 ID 会被隔离直至路由退出。不同会话并行编辑同一仓库建议使用不同 worktree。
- **输入框与快捷操作**：输入框为空时按 **↑** 回填上一条用户输入；**Ctrl/⌘+K** 搜索项目历史；**Ctrl/⌘+;** 快捷新开会话；支持在设置中切换 **Enter** 与 **Ctrl/⌘+Enter** 发送行为。
- **文本复用与问题卡片**：悬停用户消息可重新编辑、引用整条或选中文本、或确认重发纯文本消息。单题单选卡片支持点选直发或自定义回复；多选与多题卡片提供统一复选框、题目标签、跳过与提交按钮。
- **会话选项与斜杠指令**：模型、推理等级、权限模式完全以 agent 当次会话声明为准，不硬编码；输入 `/` 或点击 **+** 查看 agent 发布的命令，选中仅回填不自动发送。
- **附件、HEIC/HEIF 与大图压缩**：支持粘贴、拖放与选择最多 8 个附件（单文件最高 20 MiB，单条消息总计最高 30 MiB）。自动推断浏览器省略的 `image/heic` / `image/heif` 类型；超限 PNG/JPEG/WebP/BMP 可在浏览器端可选自动缩放压缩为 JPEG；已发送图片在当前页面会话内支持缩略图与滚轮缩放灯箱预览（仅存内存，不写入历史）。
- **Markdown 排版、卡片表格与内置预览**：流式 Markdown 渲染（严格要求 `~~text~~` 才渲染删除线，避免 `~5K/d`、`~/config` 等单波浪线误判）；GFM 表格采用圆角卡片样式并附行列统计与一键 **复制表格**（TSV 格式）；本地 `file://` 路径渲染为可复制胶囊，支持点击预览工作区代码与 HTML 文件（支持二进制/Base64/分块文本回退的沙箱内联预览）。
- **时间线面板与审批队列**：支持拖拽调整聊天宽度。**Timeline** 含 **计划**、**活动**、**变更** 三栏；悬停计划条可查看实时清单弹窗。主会话与原生子会话的权限请求、结构化问题按类型排队，绝不自动批准，也不由插件代执行工具；审批卡片会将控制字符、裸回车、制表符与不可见 Unicode 格式字符渲染为可见转义，防止视觉欺骗（CLI 1.6.6+ 起符号链接与 Windows 目录联接工作区也能正确识别为工作区内）。
- **排队、插话与分叉**：运行中可按 FIFO 顺序排队多条跟进消息；Antigravity CLI 1.5.0+ 还支持将草稿直接插话发送到当前回合（等待审批/提问时不可插话）。支持 `session/fork` 分叉及按回复定点分叉（CLI 1.5.28+）。
- **桌面与声音提醒**：默认关闭，可在设置页开启浏览器桌面通知与轻柔提示音，后台回合完成或等待确认时自动提醒。

## 历史记录与终端交接

- **离线历史浏览**：历史面板仅在本地读取 DSH 保存的副本（持久化存储可用时保留最多 100 条会话、每条 500 条消息），**不启动 `agy`** 也不改写活动会话。支持当前项目 / 全部项目关键词检索、置顶与删除本地副本（不会删除 Antigravity 原生记录）。
- **原生续聊**：具备原生会话 ID 的历史记录可通过 **继续会话** 校验工作区并恢复原生上下文，无需重放历史文本。Antigravity CLI 1.6.4 起，未交互续接的 `-p` / `stream-json` 无头会话会从 ACP `session/list` 中省略，需先在本地交互式 `agy` 中 `/resume <id>` 发送一轮后恢复可见。
- **终端交接**：Linux、Windows 与 macOS（预览）下可在空闲或已挂起会话的 **更多 → 在终端继续** 生成带多工作区 `--add-dir` 的 POSIX / PowerShell 命令（CLI 1.6.0+ 自动带 `--no-server`），支持一键复制并打开 DSH 右侧终端（不自动执行），终端结束后可点击 **回到此处恢复**。

## 运行状态与套餐额度

- 顶栏连接状态入口可查看进程指标、上下文用量环（可在插件设置中配置 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 作为自动压缩阈值，悬停提示与详情面板保留原始 ACP 窗口值）及子会话活动。当 `agy acp` 静默压缩且未下发 `compaction_update` 时，对话流会按用量回落显示推算压缩卡片（手动 `/compact` 记录耗时并在下一轮补齐前后上下文变化，自动压缩在检测到大幅回落后显示 `压缩前 → 压缩后`；若服务端正式下发 `compaction_update` 则以协议事件为准，不重复显示）。
- 点击 **刷新** 通过官方只读命令 `agy usage --output-format json`（CLI 1.5.22+，`num_turns: 0`；CLI 1.6.5+ 切至无头后端，不再扫描会话或同步摘要库）获取套餐额度快照；CLI 1.5.31+ 也可在对话内直接发送 `/usage` 渲染图形化额度卡片。额度快照不构成账单凭证。

## 范围、条款与风险提示

- 提示词仅含用户输入与所选附件，不注入系统提示词、不重放历史、不注册 DSH 模型提供方、不向 Antigravity 暴露 DSH 工具或文件回调，所有宿主路由仅限所有者访问。
- 本项目与 Google 无关，亦未获其背书。请遵守 [Antigravity 使用条款第 6 条][terms] 与[官方 FAQ][faq]，勿将其用作外部 agent 的裸模型代理。插件不是沙箱，请审慎核对每条权限请求。
- 原创代码与文档按 [MIT 许可证](LICENSE)提供；第三方依赖（包括 [Marked](LICENSES/marked.txt)）及第三方商标仍适用各自条款。

## 开发与验证

在 `plugin/` 目录下运行：

```sh
npm ci
npm run build
npm test
```

所有测试仅使用本地离线替身，不启动真实 `agy` 或访问 Google 账号。修改 `src/markdown.js` 后请运行 `npm run build:markdown` 重新生成前端分块。

[acp]: https://agentclientprotocol.com/
[install]: https://antigravity.google/docs/getting-started/#download-and-install
[terms]: https://antigravity.google/terms
[faq]: https://antigravity.google/docs/faq#can-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-account
