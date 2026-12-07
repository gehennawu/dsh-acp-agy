<div align="center">

# dsh-acp-agy

<p>
  <strong>DeepSeek Harness (DSH) Web 的 Antigravity 侧栏聊天插件</strong><br>
  <em>An unofficial Antigravity chat sidebar for DeepSeek Harness Web.</em>
</p>

[![Version](https://img.shields.io/badge/version-0.1.0-3b82f6.svg?style=flat-square)][plugin]
[![Platform](https://img.shields.io/badge/platform-DSH%20Web-ec4899.svg?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Protocol](https://img.shields.io/badge/protocol-ACP%20v1-6366f1.svg?style=flat-square)][acp]

[功能](#-功能) · [架构](#-架构) · [安装](#-安装) · [使用](#-使用) · [安全与使用边界](#-安全与使用边界) · [开发与验证](#-开发与验证)

---

</div>

在 DSH Web 里打开 Antigravity 聊天，同时保留原来的 DSH 对话。插件连接官方 CLI 的 `agy acp`，由 Antigravity 管理原生会话、上下文和工具；它不会把 Antigravity 加到 DSH 的模型选择器中。

![Antigravity 左侧栏聊天示意：离线回复、工具进度与权限请求](.dsh-created-plugins/e7f3e888-c0cc-4218-8d23-485d67989bbc/docs/preview.svg)

## 🚀 功能

- **双侧栏入口**：左侧打开独立聊天页，右侧并排保留 DSH 对话；两个入口共用同一 Antigravity 会话。打开面板不会启动 CLI。
- **工作区和附件**：从已登记的工作区开始聊天，支持添加文件、拖放和粘贴图片。多工作区、附件及会话选项以 agent 当次声明为准。
- **实时活动**：流式 Markdown、工具进度、文件差异、权限请求和受支持的结构化问题。可在运行时排队一条跟进消息。
- **历史和续聊**：断开后仍可查看 DSH 保存的历史，不启动 CLI。原生继续或分叉需要 agent 支持；空闲会话也可交还终端，由用户自行执行显示的命令。
- **运行状态和额度**：查看进程、上下文用量及 agent 报告的子会话活动。套餐快照需手动刷新，使用 CLI 1.5.22 起提供的 `agy usage --output-format json`，不等同于账单或上下文用量。

## 🏗️ 架构

| 目录 | 用途 |
| --- | --- |
| [侧栏插件][plugin] | 包名 `dsh-acp-agy`。浏览器负责界面；DSH Host 通过 stdio 连接真实 `agy acp` 或离线替身。 |
| 仓库根目录 | 包名 `@local/dsh-antigravity-acp-lab`。独立的 ACP 协议验证包，不是侧栏插件；仅在显式启用 `offlineDemo` 时注册连接到本地替身的测试模型。 |

两者无需一起安装。要在 Web 里聊天，请安装**子目录**，不要把仓库根目录或 GitHub 仓库地址直接作为侧栏插件安装源。

## ⚡ 安装

在运行 DSH Web 的 **Host** 上准备源码和依赖（开发与验证使用 Node.js 22.19 或更高版本）：

```sh
git clone https://github.com/gehennawu/dsh-acp-agy.git
cd dsh-acp-agy/.dsh-created-plugins/e7f3e888-c0cc-4218-8d23-485d67989bbc
npm ci
pwd
```

在 DSH Web 打开「插件 → + 添加插件」，填入 `pwd` 输出的**插件子目录绝对路径**，安装到当前 profile。也可使用 `dsh plugin --profile web add link:/absolute/path/to/plugin-directory`。安装后刷新 Web 页面查看入口。

## 💬 使用

1. **离线体验**：默认使用脚本化替身，不需要 Google 账号。打开左侧「Antigravity」，或从右侧栏的「+」菜单打开，选择工作区并启动会话。
2. **连接真实 CLI**：在 **Linux DSH Host** 上安装并登录[官方 Antigravity CLI][install]，然后打开「插件 → Antigravity Chat → Antigravity 连接」。检测或填写 `agy` 的绝对路径，再保存并启用 CLI。保存设置不会启动会话。
3. **开始聊天**：在侧栏显式启动会话后发送消息；用取消按钮停止当前回合，或从更多菜单结束会话。真实模式启动前会检查可见的 `agy` 进程；切换客户端前请先关闭已有会话。

更多设置（如空闲超时和附件上限）与历史行为见[插件说明][plugin]。

## 🔒 安全与使用边界

- 插件面向单用户，宿主路由仅限所有者。提示只包含用户输入和主动附加的内容，不注入系统提示，也不重放本地历史。
- 不读取登录凭据或私有配额接口，不把 DSH 工具、文件或终端能力暴露给 ACP 对端，也不替 Antigravity 执行工具。
- 真实模式同一时间只允许一个插件持有的 ACP 进程；进程检查不可用时不启动。项目与 Google 无关联，请遵守 [Antigravity 使用条款][terms]，不要把它用作外部 agent 的裸模型代理。

## 🧪 开发与验证

| 位置 | 命令 | 验证范围 |
| --- | --- | --- |
| 仓库根目录 | `npm ci --ignore-scripts && npm test` | ACP 握手、流式更新、取消、权限与离线测试路由。可用 `DSH_INSTALL_DIR` 指向兼容的 DSH 安装来验证测试路由。 |
| [侧栏插件目录][plugin] | `npm ci && npm run build && npm test` | 插件清单、路由、客户端分块，以及会话、审批、历史和额度解析。 |

测试只使用本地替身，不启动真实 `agy` 或调用 Google 服务。如果修改了 Markdown 渲染器，先在插件目录运行 `npm run build:markdown` 重新生成分块。

[plugin]: .dsh-created-plugins/e7f3e888-c0cc-4218-8d23-485d67989bbc/README.md
[acp]: https://agentclientprotocol.com/
[install]: https://antigravity.google/docs/getting-started/#download-and-install
[terms]: https://antigravity.google/terms
