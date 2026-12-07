# Antigravity CLI/ACP 附件大小上限：官方口径与适用边界

- 检索时间：2026-12-06（UTC）。
- 范围：Google Antigravity CLI（`agy`）与 ACP（`agy acp`）的附件 payload 上限；同时划清与 Gemini API、App 聊天上传、文件引用（path/URI）之间的边界。
- 操作边界：只读官方文档、官方变更日志、ACP 规范、Google 官方博客与 Antigravity 团队公开帖；**未启动 `agy`**，未登录/读取任何凭据，未改动插件或 profile。
- 证据分级：**A** = 官方文档/变更日志/规范/官方博客；**B** = Google Antigravity 团队成员的公开帖（具体数值，但不是文档）；**C** = 第三方追踪站（仅用于定位 B 的原文，不单独作为依据）。

## 0. 结论先行

| 层 | 附件形态 | 已公布的大小上限（含团队帖） | 依据 |
|---|---|---|---|
| Antigravity App 聊天 | 拖入/粘贴/选择文件上传 | 文本/代码 **1 MB**；PDF/Office **10 MB**；视频/音频/zip/整条消息 **20 MB**；大截图自动缩放 | B（第一方员工引用帖）+ A（20 MB 变更日志） |
| Antigravity App v2.38+ | 超过上述上限的**非媒体**本地文件 | 不再拒绝，改为插入 `@` 路径提及，由 agent 从磁盘读取 | A（changelog v2.38.0） |
| Antigravity CLI 交互 | 剪贴板/拖拽图片、视频 | **未公布字节上限**；大图自动缩到每边 2000 px，大 PNG 转 JPEG | A（CLI 文档 + changelog） |
| Antigravity CLI headless | `agy -p` / stream-json | **没有附件通路**：只接受 `text` 块 | A（headless 文档） |
| ACP（`agy acp`） | `image` / `audio` / `resource` / `resource_link` | **规范与官方文档均未定义字节上限**；能力协商决定可用块 | A（ACP 规范 + Antigravity ACP 文档） |
| Gemini API（另一产品） | inline / File API / 外部 URL | inline **100 MB** payload（PDF 50 MB）；File API **2 GB/文件、20 GB/项目**；URL **15 MB** | A（Gemini API 文档/博客） |

一句话：**不要把 App 的 1/10/20 MB、也不要把 Gemini API 的 100 MB/2 GB 当成 `agy acp` 的附件上限。CLI/ACP 目前没有公开的字节上限；官方口径里只有 App 聊天给出了分类型数值（其中 1/10 MB 来自团队帖），CLI 只公布了图片自动缩放策略。**

### 0.1 “引用”与“内联”不是一回事

| 层 | 引用（不携带内容字节） | 内联（内容随请求走） |
|---|---|---|
| Antigravity App | `@` 路径提及；v2.38 起超限的非媒体文件自动转此 | 文件上传/粘贴，受 1/10/20 MB 分类型上限约束 |
| Antigravity CLI | `@` 路径提及，agent 按需读盘 | 剪贴板/拖拽图片、视频，受 2000 px/JPEG 缩放策略约束 |
| ACP | `resource_link`（URI + 可选 `size`，不含字节） | `image`/`audio` 的 base64；`resource` 的文本或 base64 `blob` |
| Gemini API | File API URI、GCS 注册、外部 URL | `inline_data`（100 MB payload） |

只有“内联”路径才直接受 payload 字节上限约束；“引用”路径的瓶颈是 agent 的文件读取权限、工具与工作区，而不是上传字节数。

## 1. App 聊天的 1/10/20 MB 与路径回退

Alex Astrum 在 2026-12-03 的公开帖给出了分类型数值（B；由 Google Antigravity 的 Staff DevRel Engineer Rody Davis 以 Antigravity Advent 名义引用）：

> “direct chat attachments have different limits depending on the file type: Text & code (.txt, .csv, .json, .md, code): 1 MB; PDFs & Office docs (.pdf, .docx, .xlsx, .pptx): 10 MB; Videos, audio, zips, and total message size: 20 MB; Large pasted screenshots: automatically resized down for speed.”
>
> — [Alex Astrum, 2026-12-03](https://x.com/alexastrum/status/2128288227429609945)；引用见 [Rody Davis 帖](https://x.com/rodydavis/status/2128290334128128326)

其中 **20 MB** 有官方变更日志的独立佐证（A）：

- “You can now attach files of any type … up to 20 MB.”（App v2.28.0，2026-10-27）
- “Added support for attaching audio files … up to 20MB.”（App v2.10.0）

**1 MB（文本/代码）与 10 MB（PDF/Office）没有在官方文档或 changelog 中逐项列出**，目前只有上述团队帖；引用时应标为 B，不要写成“官方文档规定”。

v2.38.0 之后，1 MB/10 MB 更像是“转成 `@path`”的阈值，而不是硬拒绝阈值。变更日志只确认**图片、音频、视频保留各自原有限制**，未在该条目重列具体数值，也未单独说明 ZIP 的阈值。

### 1.1 v2.38.0 的“大文件转路径”只属于 App

官方 changelog 的原文（A）：

> “Updated large-file attachments so dragging, pasting, or picking a local file larger than the attachment size limit inserts it as a path mention in your message for the agent to read directly from disk instead of rejecting it. **Images, audio, and video files keep their existing size limits.**”
>
> — [Antigravity changelog, App v2.38.0, 2026-12-03](https://antigravity.google/docs/changelog)

关键点：

1. 该条目位于 changelog 的 **`## Antigravity App`** 段，版本 **v2.38.0**；`## Antigravity CLI`、`## IDE extensions`、`## Antigravity SDK` 段没有对应的“大文件转路径提及”条目。
2. 回退对象是“超过附件大小限制的本地文件”，但 **图片/音频/视频例外**，仍按原有上限拒绝或缩放；按字面，文本、PDF/Office 等非媒体文件会转成 `@path`。
3. 走 `@path` 后不再有上传字节数问题，agent 通过文件工具按需读取；这与“把内容 base64 塞进 prompt”是两条完全不同的路径。

因此：**这是 App 客户端的上传策略，不是 CLI/ACP 协议能力，也不是服务端对 ACP payload 的放宽。** 第三方 ACP 客户端不会自动获得该回退；超限时仍要自己决定“报错 / 改发 `resource_link` / 提示用户用 `@` 路径”。

### 1.2 适用面速查

| 行为 | App | CLI | ACP |
|---|---|---|---|
| 超限非媒体文件 → `@path` | **v2.38.0+ 是** | 无对应条目；`@path` 本来就是 CLI 的常规引用方式 | **没有协议语义**；需客户端自行改发 `resource_link` 或提示用户 |
| 大图自动缩放 | 团队帖称“大截图自动缩放”，未给像素阈值 | **每边 2000 px，大 PNG 转 JPEG**（v1.4.10） | 官方未说明；不能假设与 CLI 相同 |
| 公开的字节上限 | 1/10/20 MB（B + A） | **无** | **无** |
| 公开的附件数量上限 | changelog 提到会因 count 报错，未给数字 | **无** | 规范无；实现未说明 |

这张表只回答“官方写了什么”，不推断运行时内部阈值；ACP 服务端仍可能在模型请求层拒绝过大的内联块。

## 2. CLI：交互可贴媒体，headless 只有文本

### 2.1 交互模式

官方 CLI 文档（A）：

> “Antigravity CLI supports pasting rich media formats directly from your system clipboard. Press `Ctrl` + `V` … to attach screenshot mockups or video recordings.”
>
> 支持格式：图片 PNG、JPEG、GIF、WebP、BMP、TIFF、SVG；视频 MP4、MOV、WebM、AVI。
>
> — [Prompting and interaction](https://antigravity.google/docs/cli/prompting)

但该页**没有给出任何字节上限**。CLI changelog 只公布了自动缩放策略（A）：

> “images are now capped at **2000 pixels per side** and large PNGs are sent as JPEGs when that is much smaller”
>
> — [changelog, CLI v1.4.10, 2026-10-29](https://antigravity.google/docs/changelog)

这说明 CLI 交互路径确实存在“模型请求过大”的失败模式，官方用**降分辨率/转码**缓解，而不是公布一个 `N MB` 的附件上限。

### 2.2 Headless / 程序化输入

官方 headless 文档（A）明确：

> “`text` is the only supported block type. Submitting any other block type ends the session with an error message rather than silently dropping the block.”
>
> — [Headless mode](https://antigravity.google/docs/cli/headless)

`agy -p` 的 flag 列表里也没有附件/图片参数；`--input-format stream-json` 只接受 `user.message.content` 的字符串或 `text` 块。因此：

- **headless CLI 没有官方的附件 payload 通路**；图片/PDF 只能通过 `@path` 让 agent 自己读，或由 agent 的工具读取。
- 不要把 Remote Control 浏览器的“attachments up to 20 MB now upload”当成 CLI prompt 附件上限——那是 Remote Control 网页端的文件上传，属于另一条链路（changelog CLI v1.5.11，2026-11-18）。

### 2.3 `@` 是路径引用，不是上传

官方文档（A）：

> “Mentioning a file or folder doesn’t paste its contents into your prompt … The agent receives its full path. The agent reads it when it needs to.”
>
> — [Mentions and quoting](https://antigravity.google/docs/at-mentions)

所以 CLI 里“发大文件”的正解是 `@path`，不是把字节塞进 prompt；这也解释了为什么 CLI 不需要公布与 App 相同的 1/10/20 MB 上传上限。

## 3. ACP：规范不设字节上限，引用与内联要分开

### 3.1 官方能力声明

Antigravity 官方 ACP 文档（A）：

> “**Images and embedded resources**: Paste images or attach files as context in your prompt.”
>
> — [Other editors (ACP)](https://antigravity.google/docs/ide/extensions/acp)

CLI changelog 也把 ACP 的附件能力写成（A）：

> “`agy acp` runs the CLI as an Agent Client Protocol (ACP) server over stdio, so editors can use it as their agent, **with images and embedded file context in prompts** …”
>
> — [changelog, CLI v1.5.0, 2026-11-04](https://antigravity.google/docs/changelog)

两处都只说明“支持”，**没有给出字节上限、附件数量上限或分类型上限**。

### 3.2 ACP 规范本身没有大小限制

ACP v1 的 `ContentBlock` 定义（A）：

| 块类型 | 内容 | 能力要求 |
|---|---|---|
| `text` | 文本/Markdown | 所有 Agent 必须支持 |
| `image` | base64 图片 + `mimeType`，可选 `uri` | `promptCapabilities.image` |
| `audio` | base64 音频 + `mimeType` | `promptCapabilities.audio` |
| `resource` | 内嵌资源：文本，或 base64 `blob` | `promptCapabilities.embeddedContext` |
| `resource_link` | URI + 名称，可选 `mimeType`/`size`，**不含内容字节** | 所有 Agent 必须支持 |

规范原文：

> “As a baseline, all Agents **MUST** support `text` and `resource_link` content blocks … Optionally, they **MAY** support richer types … `image` … `audio` … `resource`.”
>
> — [Initialization / Prompt capabilities](https://agentclientprotocol.com/protocol/v1/initialization)

> “This is the preferred way to include context in prompts, such as when using @-mentions to reference files … By embedding the content directly in the request …”
>
> — [Content / Embedded resource](https://agentclientprotocol.com/protocol/v1/content)

在 ACP v1 的 Content 与 Initialization 规范中没有定义任何 `max bytes` 或 `max blocks`；`resource_link.size` 只是可选的元数据，不构成限制。ACP 走 stdio JSON-RPC，也没有协议级的大小字段；实际限制来自实现/模型请求层，而不是协议。

### 3.3 对本插件的直接含义

- **图片**：`image` 块是 base64 内联；base64 会把原始字节放大约 4/3，ACP 没有官方阈值，客户端必须自定上限。
- **PDF/文本**：优先 `resource_link`（URI/路径引用），让 `agy` 自己读；这既避开 payload，也与 App/CLI 的 `@path` 思路一致。`resource` 内嵌 blob 在规范上可行，但官方 Antigravity 文档只承诺“embedded resources”，没有承诺 PDF 一定按内嵌 blob 处理。
- **失败面**：即使客户端放行，服务端/模型仍可能以“request size”拒绝。CLI changelog 证明这类失败真实存在（v1.4.10 的图片缩放修复），但**没有公开阈值**；ACP 路径是否也做同样缩放，官方未说明。
- **不要假设 App 的 v2.38 回退在 ACP 生效**：ACP 没有“自动把超限文件转成 `@path`”的协议语义；这是客户端 UI 行为。

## 4. Gemini API：数值是另一条产品线的，不可迁移

把 Gemini API 的限额当成 Antigravity CLI/ACP 的限额，是这类调研里最常见的错误。Gemini API 是直接面向模型的 API；`agy`/`agy acp` 走的是 Antigravity runtime，即使用 Gemini API key 认证，也不等于把 CLI 的附件当成 Gemini API 请求。

### 4.1 当前官方数值（A）

| 输入方式 | 上限 | 持久化 |
|---|---|---|
| Inline data | **100 MB / request 或 payload**；PDF **50 MB** | 无，每次请求重发 |
| File API 上传 | **2 GB / 文件**，**20 GB / 项目** | 48 小时 |
| File API GCS 注册 | **2 GB / 文件**，无总存储限制 | 每次请求拉取；注册最长 30 天 |
| 外部 URL（public/signed） | **15 MB / 文件** | 每次请求拉取 |

来源：[File input methods](https://ai.google.dev/gemini-api/docs/file-input-methods)、[Files API](https://ai.google.dev/gemini-api/docs/files)。

### 4.2 官方页面之间存在一处冲突

- [Image understanding](https://ai.google.dev/gemini-api/docs/image-understanding) 仍写着：“Inline image data limits your total request size (text prompts, system instructions, and inline bytes) to **20MB**.”
- [File input methods](https://ai.google.dev/gemini-api/docs/file-input-methods) 的对照表写的是 inline **100 MB**（PDF 50 MB）。
- Google 官方博客 2026-01-12 宣布：“maximum payload size for inline data increased **from 20MB to 100MB**.”（[blog](https://blog.google/innovation-and-ai/technology/developers-tools/gemini-api-new-file-limits/)）

结论：**现行 inline 上限应按 100 MB（PDF 50 MB）理解，image-understanding 页的 20 MB 是未同步的旧值。** 但无论取哪个值，都不是 ACP 的限额。

另外两个容易混淆的点（A）：

- “Gemini API CLI（`gemini-api`）”的 inline `-i` 输入被限制在 **~14 MB 原始数据 / 20 MB body**（base64 后）；这是 Google 的 `gemini-api` 命令行工具，**不是 `agy`**。
- 图片请求另有 **3,600 个文件/请求** 的上限；这是模型输入限制，不是附件上传字节数。

## 5. 对实现的建议（只基于官方口径）

1. **不要把 Gemini API 的 100 MB/2 GB 写进 ACP 客户端默认值**；也不要把 App 的 1/10/20 MB 当成 ACP 协议限制。ACP 没有官方字节上限，客户端必须自己定一个可解释的上限。
2. **大文件优先 `resource_link`**：文本、PDF、Office 文档用 URI/路径引用，避免 base64 膨胀和请求过大；只有确实需要“内容随请求走”时才用 `resource`/`image` 内联。
3. **图片单独设限**：ACP 没有官方阈值，但 base64 + 模型请求限制真实存在；参考 CLI 的 2000 px/边缩放策略，至少不要原样发送超大截图。
4. **明确失败语义**：ACP 没有 App v2.38 的自动路径回退；超限时应返回可读错误，或提示用户改用 `@path`/`resource_link`。
5. **本插件当前有独立限制**：[宿主配置](../.dsh-created-plugins/e7f3e888-c0cc-4218-8d23-485d67989bbc/host/config.js)限制单文件最多 4 MiB（4.194304 MB），[聊天宿主](../.dsh-created-plugins/e7f3e888-c0cc-4218-8d23-485d67989bbc/host/chat.js)限制每条消息最多 8 个附件，[路由](../.dsh-created-plugins/e7f3e888-c0cc-4218-8d23-485d67989bbc/host/routes.js)按配置值和 Base64 膨胀计算 JSON 请求预算。这些是插件限制，不代表 `agy acp` 能接受同样大小的请求。ZIP 等二进制可在会话声明 `embeddedContext` 时作为 blob 发送，未验证 `agy` 能否解包。

## 6. 尚未被官方回答的问题

- `agy acp` 对 `image`/`resource` 块是否有**未公开的**内部字节阈值？官方文档/规范没有；不能据“没有写”推断“没有限制”。
- App 的 1/10/20 MB 是否同样适用于 CLI 交互粘贴？CLI 文档没有列数值，changelog 只给缩放策略。
- “整条消息 20 MB”是否也适用于 ACP 的 `session/prompt`？没有官方说明。
- App 的附件**数量**上限：changelog 提到会因“attachment counts”报错，但未公布数字。
- IDE / IDE extensions 的附件上限是否与 App 相同？changelog 分段不同，未逐项核对。

## 7. 来源

| 来源 | 用途 | 级别 |
|---|---|---|
| [Antigravity changelog](https://antigravity.google/docs/changelog) | App v2.38.0 路径回退；v2.28.0 任意类型 20 MB；CLI v1.4.10 图片 2000 px/JPEG；CLI v1.5.0 ACP images/embedded context | A |
| [Antigravity CLI: Prompting and interaction](https://antigravity.google/docs/cli/prompting) | CLI 交互粘贴图片/视频及支持格式；无字节上限 | A |
| [Antigravity CLI: Headless mode](https://antigravity.google/docs/cli/headless) | 只支持 `text` 块；无非文本附件通路 | A |
| [Antigravity CLI: ACP](https://antigravity.google/docs/ide/extensions/acp) | `agy acp` 支持 images/embedded resources；无字节上限 | A |
| [Antigravity: Mentions and quoting](https://antigravity.google/docs/at-mentions) | `@` 是路径引用，不粘贴内容 | A |
| [ACP v1: Content](https://agentclientprotocol.com/protocol/v1/content) | 五种内容块；`resource_link` 与内嵌 `resource` 的区别 | A |
| [ACP v1: Initialization](https://agentclientprotocol.com/protocol/v1/initialization) | `text`/`resource_link` 必须支持；image/audio/embeddedContext 为可选能力 | A |
| [Gemini API: File input methods](https://ai.google.dev/gemini-api/docs/file-input-methods) | inline 100 MB/PDF 50 MB；File API 2 GB/20 GB；URL 15 MB | A |
| [Gemini API: Files API](https://ai.google.dev/gemini-api/docs/files) | 20 GB/项目、2 GB/文件、48 小时 | A |
| [Gemini API: Image understanding](https://ai.google.dev/gemini-api/docs/image-understanding) | 仍写 inline 20 MB（旧值，页面未同步） | A（与同站其他页冲突） |
| [Google blog: Increased file size limits](https://blog.google/innovation-and-ai/technology/developers-tools/gemini-api-new-file-limits/) | 2026-01-12 宣布 inline 20 MB → 100 MB | A |
| [Alex Astrum 帖](https://x.com/alexastrum/status/2128288227429609945) | App 聊天 1/10/20 MB 分类型数值 | B |
| [Rody Davis 引用帖](https://x.com/rodydavis/status/2128290334128128326) | 证明上述帖子属于 Antigravity Advent/团队语境 | B |
| [Agy Tracker](https://agytracker.com/events/evt_2128290334128128326) | 仅用于定位/转写 B 的原文 | C |

## 8. 一句话给调用方

**App 聊天有 1/10/20 MB 的客户端上传上限，v2.38 起超限的非媒体文件改走 `@path`；CLI 交互只对图片做 2000 px/JPEG 缩放、headless 只收文本；ACP 规范与 Antigravity 官方文档都没有规定附件字节上限。Gemini API 的 100 MB inline / 2 GB File API 是另一条产品线的限额，不能搬到 `agy acp`。**
