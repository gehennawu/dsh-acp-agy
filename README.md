<div align="center">

<img src="plugin/icon.png" alt="Antigravity ACP" width="72" height="72" />

# dsh-acp-agy

<p>
  <strong>DeepSeek Harness (DSH) Web 的非官方 Antigravity ACP 侧栏聊天客户端</strong><br>
  <em>An unofficial ACP chat sidebar client for Antigravity in DeepSeek Harness Web.</em>
</p>

[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)
[![npm](https://img.shields.io/npm/v/dsh-acp-agy?style=flat-square&color=f59e0b)][npm]
[![npm downloads](https://img.shields.io/npm/dm/dsh-acp-agy?style=flat-square&color=0891b2)][npm]
[![GitHub Release](https://img.shields.io/github/v/release/gehennawu/dsh-acp-agy?style=flat-square&color=4f46e5)](https://github.com/gehennawu/dsh-acp-agy/releases)
[![GitHub Stars](https://img.shields.io/github/stars/gehennawu/dsh-acp-agy?style=flat-square&color=18181b)](https://github.com/gehennawu/dsh-acp-agy/stargazers)

[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.3-ec4899?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Platform](https://img.shields.io/badge/platform-DSH%20Web-ec4899.svg?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Protocol](https://img.shields.io/badge/protocol-ACP%20v1-6366f1.svg?style=flat-square)][acp]
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.19-339933?style=flat-square)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-10b981.svg?style=flat-square)](LICENSE)

[功能](#-功能) · [架构](#-架构) · [安装](#-安装) · [使用](#-使用) · [风险声明](#-风险声明) · [开发与验证](#-开发与验证) · [许可证](#-许可证)

[插件完整中文说明](plugin/README.zh.md) · [Plugin README (English)](plugin/README.md)

---

</div>

在 DSH Web 里打开 Antigravity 聊天，同时保留原来的 DSH 对话。插件连接官方 CLI 的 `agy acp`，由 Antigravity 管理原生会话、上下文和工具；它不会把 Antigravity 加到 DSH 的模型选择器中。

![Antigravity ACP 左侧栏主界面](plugin/screenshots/main-sidebar.jpg)

## 🚀 功能

- **双侧栏入口与布局**：左侧打开独立聊天页，右侧并排保留 DSH 对话；两个入口共用同一 Antigravity 会话。支持拖拽调整聊天区宽度、移动端布局适配与视口居中设置弹窗，打开面板不会启动 CLI。
- **工作区和附件**：从已登记的工作区开始聊天，支持添加文件、拖放和粘贴图片（单文件最高 20 MiB、单条消息总计最高 30 MiB，自动兼容 HEIC/HEIF 与超限图片压缩）；当前页面会话内支持预览已发送图片缩略图与滚轮缩放灯箱（仅存内存，不写入历史）。多工作区、附件及会话选项以 agent 当次声明为准。
- **实时活动与快捷交互**：流式 Markdown（严格双波浪线删除线、带一键 TSV 复制的圆角表格卡片、可复制并支持代码/沙箱 HTML 内联预览的本地 `file://` 文件胶囊）、Timeline 面板（计划、活动、按文件归组的变更）、计划栏悬停预览、结构化文件差异卡片、权限请求与结构化问题卡片（单题单选点选直发，多选/多题分标签勾选提交）。可在运行时排队跟进消息；Antigravity CLI 1.5.0 起还可把草稿直接插话发送到当前回合（授权或提问等待中除外）。
- **历史和续聊**：断开后仍可查看 DSH 保存的历史，不启动 CLI。原生续聊、普通分叉或按回复定点分叉（CLI 1.5.28+）需要 agent 支持；Linux、Windows 与 macOS（预览）下可在右上角「更多」菜单对空闲或已挂起会话生成终端交接命令（支持多工作区 `--add-dir`、一键复制并打开右侧终端、交接卡片快捷接回），仍由用户自行粘贴执行。
- **运行状态、额度与 CLI 更新**：查看进程、上下文用量与自动压缩阈值估算（CLI 1.5.30+）及子会话活动；支持手动刷新套餐快照（CLI 1.5.22+ `agy usage --output-format json`）及对话内 `/usage` 图形化配额卡片（CLI 1.5.31+）；Linux 与 macOS（预览）下支持在设置页查看实时进度与日志并执行带权限保持与版本后置校验的 CLI 更新。

<details>
<summary>查看插件设置界面截图</summary>

![Antigravity ACP 插件设置界面](plugin/screenshots/settings.png)

</details>

## 🏗️ 架构

| 目录 | 用途 |
| --- | --- |
| [侧栏插件][plugin] | 包名 `dsh-acp-agy`。浏览器负责界面；DSH Host 通过 stdio 连接真实 `agy acp` 或离线替身。 |
| 仓库根目录 | 包名 `@local/dsh-antigravity-acp-lab`。独立的 ACP 协议验证包，不是侧栏插件；仅在显式启用 `offlineDemo` 时注册连接到本地替身的测试模型。 |

两者无需一起安装。要在 Web 里聊天，推荐安装 [npm 上的 `dsh-acp-agy`][npm]；只有从源码安装时才需要指定插件子目录。

## ⚡ 安装

### 通过 npm 安装（推荐）

在 DSH Web 打开「**插件 → + 添加插件**」，填入 `dsh-acp-agy@0.5.9`（或直接填 `dsh-acp-agy`）。或者在 DSH Host 上执行：

```sh
dsh plugin --profile web add dsh-acp-agy@0.5.9
```

不用克隆仓库，也不用 `cd` 或自己运行 `npm ci`。安装后刷新页面，即可按下方说明在侧栏内完成首次 CLI 配置。

### 从本地源码安装（仅开发或调试时需要）

侧栏插件源码位于 `plugin/`。DSH 根据子目录中包清单的 `name` 和 `dsh.bundle` 识别插件：包名为 `dsh-acp-agy`，插件配置条目 ID 为 `dsh-acp-agy:antigravity-chat`。

在 **DSH Host** 上执行（开发与验证使用 Node.js 22.19 或更高版本）：

```sh
git clone https://github.com/gehennawu/dsh-acp-agy.git
plugin_dir="$PWD/dsh-acp-agy/plugin"
npm --prefix "$plugin_dir" ci
dsh plugin --profile web add "link:$plugin_dir"
```

也可以在「插件 → + 添加插件」中填入 `plugin_dir` 对应的**绝对路径**，替代最后一条命令。以前用 `cd` 进入子目录，是为了在正确的 npm 包里安装依赖；上面的 `--prefix` 做同一件事，不必切换目录。请勿直接填仓库根目录或 GitHub 仓库地址：仓库根是另一个离线验证包。

## 💬 使用

1. **首次配置**：从任一侧栏打开 **Antigravity ACP**。未配置时，插件会提示连接 CLI，不显示聊天输入。它会尝试在 **Linux、Windows 或 macOS DSH Host** 上检测 `agy`；找到后选「使用此路径」，也可以手动填写绝对路径并检查（Windows 填 `agy.exe` 的路径）。
2. **没有装 CLI？** 按[官方安装指南][install]在运行 DSH 的 **Host** 上安装并登录，不是在浏览器所在的机器上安装（除非两者是同一台）。返回面板重新检测，再点「保存并启用 CLI」。检测和保存都不会启动会话，也不会自动安装或登录。
3. **右侧栏跟随工作区**：进入右侧栏或切换 DSH 项目时，按项目文件夹定位上次选中的对话（包括已挂起的对话）。若本项目没有打开的对话，只读预览本项目最近的历史，供你继续或新建；没有历史则显示新建入口。其他项目的任务继续运行。进入侧栏不会启动 CLI 或发送消息。
4. **开始聊天**：点击「新建会话」连接后，可先选择模型与推理等级，再发送消息。用取消按钮停止当前回合，或从更多菜单结束会话。真实模式启动前会检查可见的 `agy` 进程；切换客户端前请先关闭已有会话。

5. **并行会话**：CLI ≥ 1.5.28（容器 PID 1 下 ≥ 1.6.1）时，同一工作区也可新开多个对话；低于版本下限或版本未知时自动回退为单会话（需先结束当前对话再新建或续接）。切换标签不会取消后台回合，排队消息也会在各自会话空闲后自动发送；请切回对应对话处理授权或提问。若结束非最后一个对话时 CLI 不支持关闭或关闭超时，该原生会话 ID 会被隔离（继续对话返回 busy），直到最后一个对话结束、路由进程退出后才可恢复。不同对话仍可能修改同一份文件，建议并行编辑使用不同工作树。前台选择由同一宿主的页面共享。

更多设置（如空闲超时和附件上限）与历史行为见[插件说明][plugin]。

### 平台支持说明

- **Linux（推荐）**：完整支持真实会话、插件内 CLI 检查与更新、空闲会话交还终端，以及进程指标展示。
- **Windows（DSH Desktop）**：`0.2.0` 起已内置原生 Windows `agy.exe` 支持（请填写本机 Windows 路径，不要填 WSL 路径），并支持生成 PowerShell 格式的「在终端继续」命令。Windows 下暂不提供插件内 CLI 自动更新与详细进程指标。
- **macOS（预览，未真机验证）**：支持 CLI 路径检测（优先 `~/.local/bin`、`~/.gemini/bin` 与 `PATH`，并兼容非登录桌面宿主的 `/opt/homebrew/bin`、`/usr/local/bin`）、基于 `/bin/ps` 占用检查的真实会话启动、POSIX 终端交接以及插件内 CLI 更新，暂不提供详细进程指标；离线测试已覆盖，尚待 macOS 真机反馈。

### 新版 CLI 注意事项

- **无头会话列表**：Antigravity CLI 1.6.4 起，新建且尚未交互续接的 `-p` / `--input-format stream-json` 会话即使开启 `Show Headless Sessions`，也不会出现在 ACP `session/list` 中；此前创建的会话不受影响。请在本地交互式 `agy` 中用 `/resume <id>` 恢复并发送一轮消息（或在 `agy acp` 会话中续接后发送一轮消息），再重新打开插件历史列表。
- **本地历史与原生续聊**：DSH 保存的副本仍可离线查看和删除，但原生会话重新可见前，插件的「继续聊天」无法验证并恢复它。删除本地记录不会删除 Antigravity 原生会话。
- **子会话交互**：子会话中的审批和提问与主会话的同类请求一起排队；未知会话的请求会被拒绝，不会显示为可批准的卡片。
- **积分与嵌套深度**：CLI 1.6.2 起 ACP 会遵循 `settings.json` 的 `useG1Credits`，启用时请留意 AI 积分消耗；CLI 1.6.4 起本地子代理默认最多嵌套 5 层（此前为 10 层），`--remote-agent` 保持原有上限。

## 🔒 安全与使用边界

- 插件面向单用户，宿主路由仅限所有者。提示只包含用户输入和主动附加的内容，不注入系统提示，也不重放本地历史。
- 不读取登录凭据或私有配额接口，不把 DSH 工具、文件或终端能力暴露给 ACP 对端，也不替 Antigravity 执行工具。
- 真实模式只启动一个插件持有的 ACP 入口进程；满足版本下限（CLI ≥ 1.5.28；容器 PID 1 下 ≥ 1.6.1）时自动启用 `--process-per-session`，由官方 CLI 为不同会话分配独立工作进程，低于下限或版本未知时回退单会话。进程检查不可用时不启动。请勿从其他客户端同时写入同一原生会话。项目与 Google 无关联，请遵守 [Antigravity 使用条款][terms]，不要把它用作外部 agent 的裸模型代理。

## ⚠️ 风险声明

- **账号与费用**：这是非官方插件，不代表 Google，也不保证账号资格、套餐额度或服务持续可用。启用真实模式前，请确认你的账号、组织政策和使用方式符合 [Antigravity 使用条款][terms]。真实会话可能消耗额度或产生费用；违规使用可能导致 Antigravity 访问被限制。
- **本机操作**：插件不是沙箱。原生 `agy` 能执行哪些命令、访问哪些文件，取决于 CLI 的权限与沙箱设置以及 DSH Host 的运行环境。只在可信工作区使用，逐项核对权限请求，并在处理重要文件前备份。
- **数据与隐私**：真实模式下，输入和附件会交给 `agy`，可能由 Google 服务处理；DSH Host 也可能保存消息文本和部分工具预览。不要发送密钥、敏感个人信息或无权共享的文件。本地删除聊天记录不会删除 Antigravity 原生记录或服务端数据。
- **兼容性与损失**：CLI、ACP 或 DSH 的更新可能影响连接、续聊和额度显示。建议先在非关键工作区试用。项目按现状提供，不提供保证；具体条款见 [MIT 许可证](LICENSE)。

## 🧪 开发与验证

| 位置 | 命令 | 验证范围 |
| --- | --- | --- |
| 仓库根目录 | `npm ci --ignore-scripts && npm test` | ACP 握手、流式更新、取消、权限与离线测试路由。可用 `DSH_INSTALL_DIR` 指向兼容的 DSH 安装来验证测试路由。 |
| [侧栏插件目录][plugin] | `npm ci && npm run build && npm test` | 插件清单、路由、客户端分块，以及会话、审批、历史和额度解析。 |

测试只使用本地替身，不启动真实 `agy` 或调用 Google 服务。如果修改了 Markdown 渲染器，先在插件目录运行 `npm run build:markdown` 重新生成分块。

## 📄 许可证

本项目的原创代码和文档采用 [MIT 许可证](LICENSE)。第三方依赖、随附的 [Marked 许可证声明](plugin/LICENSES/marked.txt)及 Google Antigravity 的名称、标识和素材仍适用各自的条款；MIT 不授予第三方商标或素材的使用权。

[plugin]: plugin/README.md
[npm]: https://www.npmjs.com/package/dsh-acp-agy
[acp]: https://agentclientprotocol.com/
[install]: https://antigravity.google/docs/getting-started/#download-and-install
[terms]: https://antigravity.google/terms
