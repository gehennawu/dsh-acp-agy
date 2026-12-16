# Antigravity CLI 1.5.21 / 1.5.22 更新与侧栏插件兼容性评估

> 评估日期：2026-12-02（UTC）。修复前代码快照：本仓库基点 `73222ee`（2026-12-01）及当时的工作区插件目录（现为 `plugin/`）。
> 方法：只读核对官方 release 元数据、官方 CLI/ACP 文档与 ACP 规范，并静态阅读本仓库代码；
> 未运行真实 `agy`、未使用任何账号、未改动部署文件与 profile。凡未实测处均标注。
> 后续按用户要求修复了 §5.1–§5.3 的侧栏问题：多段预览编号并标明缺失；只答复当前请求；无法识别的额度输出保留旧快照。下文保留修复前的对照与依据。

标注约定：

| 标记 | 含义 |
| --- | --- |
| 【发布说明】 | 官方 release notes 原文直接支持 |
| 【官方文档】 | antigravity.google 文档或 ACP 规范直接支持 |
| 【代码】 | 阅读本仓库/插件代码得出，属推断 |
| 【离线验证】 | 用离线替身 / 注入式假 runner 验证，未接触真实 CLI 或账号 |
| 【用户报告】 | 上游 issue 中的第三方用户陈述，非第一方确认、非我方复现 |

## 0. 结论摘要

1. **版本确认**：`最近两版` = **1.5.21（2026-12-01T07:58:47Z 发布）** 与
   **1.5.22（2026-12-02T07:05:10Z 发布，即本会话当天）**。1.5.22 确为当前最新，仓库已安装的
   1.5.22 不存在「还有一版没看到」的情况。
2. **已适配、无需再改**：配额读取用的 `agy usage --output-format json` 正是 1.5.22 新增形态
   （`host/quota.js:26`）；ZWJ/ZWNJ 原文保留已有测试覆盖；模型中途切换的 compaction 修复由上游完成。
3. **P1（建议本轮处理）**：
   - **多 hunk 审批预览**：1.5.22 起 `agy acp` 审批提示按 hunk 给 diff，插件审批卡仍是 4 条 / 单侧 2000
     字符 / 合计 6000 字符预算，超出只给一句「部分预览已省略」，且多 hunk 默认全部折叠。
   - **审批 `requestId` 作用域**：请求 ID 是每个 chat 实例自增的 `approval-N`，HTTP 允许省略，
      宿主重载后可出现同 ID；离线替身已复现旧 ID 可答复新卡片。
   - **配额空结果当成功**：识别不出任何行时返回空数组，仍以 `ok: true, stale: false` 覆盖上次成功快照
      （用注入式假 runner 验证），且无「需要 CLI ≥ 1.5.22」的提示。
4. **P2/P3（可选增强）**：中断回合的停止原因未入 DSH 历史；`conversation://` 链接在 ACP 未变、侧栏渲染成
   字面量；图片维度上限 32768 px/轴；配额缓存不随账号切换失效；`usage/cost` 统计开始计入 workflow 子会话。
5. **上游风险**：1.5.22 macOS arm64 有【用户报告】的跨进程启动 resume 串会话问题；本插件 real 模式靠
   单进程 + Linux `/proc` 占用门规避，但该门在非 Linux 平台 fail-closed，属平台限制而非 1.5.22 回归。
6. **文档缺口**：`agy usage` 子命令目前**只出现在 release notes**；官方 `/usage` 文档与 CLI reference
   仍只讲 TUI 面板，`--output-format` 也被文档限定为 print mode 参数。

## 1. 版本与时间线（一手证据）

来源：官方仓库 releases（第一方）、其 Atom feed 与 GitHub Releases API。时间全部 UTC。

| 版本 | API `published_at` | Feed `<updated>` | 链接 |
| --- | --- | --- | --- |
| 1.5.22 | 2026-12-02T07:05:10Z | 2026-12-02T07:20:34Z | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.22 |
| 1.5.21 | 2026-12-01T07:58:47Z | 2026-12-01T07:58:56Z | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.21 |
| 1.5.20 | 2026-11-29T03:17:42Z | 2026-11-29T03:17:50Z | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.20 |
| 1.5.19 | 2026-11-28T08:03:08Z | — | https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.19 |

**日期歧义（必须写清）**：

- 1.5.22 的 `published_at`（07:05:10Z）比 feed `updated`（07:20:34Z）早约 15 分钟，不据此推断改了哪些内容。
  feed 时间只能当「最后变更」，不能当「首次发布」。本笔记统一用 `published_at` 说「发布日期」。
- 1.5.22 发布距本会话（2026-12-02T13:49:31Z）不足 7 小时。若用户当天自更新到 1.5.22，
  「最近两版」在用户感知里就是 1.5.21→1.5.22；若用户仍在 1.5.21，则差异同上。
- 官方 release 提供各平台安装包（Linux/macOS 为 tar.gz，Windows 为 zip）。没有看到独立签名清单；GitHub API 提供安装包的 SHA-256 摘要，摘要并不是签名。

## 2. 一手来源清单

| 用途 | 来源 |
| --- | --- |
| 两版变更原文 | release 页面 / Atom feed / Releases API（上表） |
| `/usage` 命令文档（仅 TUI 面板） | https://antigravity.google/docs/cli/commands/usage/ ，原始 Markdown：https://antigravity.google/docs/cli/commands/usage.md |
| CLI flag 与命令表（无 `usage` 子命令） | https://antigravity.google/docs/cli/reference.md |
| headless JSON 信封字段、计数语义、slash 命令行为 | https://antigravity.google/docs/cli/headless.md |
| `agy acp` 官方说明 | https://antigravity.google/docs/cli/acp.md |
| ACP diff 内容块结构（数组内多条 diff） | https://agentclientprotocol.com/protocol/v1/tool-calls |
| 跨会话 resume 用户报告 | https://github.com/google-antigravity/antigravity-cli/issues/1872#issuecomment-7338636673 （评论 2026-12-02T07:48:37Z，作者 `sf8193`，另见 #1884 的 workaround 评论） |

**文档日期问题**：上述 antigravity.google 文档页没有可见的「最后更新」时间戳（`.md` 原文也没有），
因此文档只能证明「此刻这么写」，不能证明「1.5.22 之后更新过」。文档滞后于发布说明是本文多处结论的前提。

## 3. 1.5.22 变更 → 作用面 → 插件影响

| # | 变更（原文摘要） | 作用面 | 与侧栏插件的关系 | 动作 |
| --- | --- | --- | --- | --- |
| 1 | 新增 `agy usage` 子命令，不启动会话即可查额度，等价于 `agy -p "/usage"`，支持 `--output-format text/json/stream-json` 与 `--json` 【发布说明】 | CLI/headless | 插件配额通道正是它（`host/quota.js:26`） | 已适配；见 §5.3 的失败语义与版本提示 |
| 2 | `edit_file` 支持一次原子多编辑；**`agy acp` 审批提示按每个 hunk 预览 diff** 【发布说明】 | CLI+ACP | 已支持同文件多段，审批卡的计数、折叠和上限需要明确 | **P1-A**，见 §5.1 |
| 3 | Windows PowerShell 5.1 下命令执行改进 | CLI | 本机 Linux | 无 |
| 4 | 长会话把被淘汰 step 尺寸缓存在内存，不再每步回读磁盘 | CLI | 长会话更顺 | 无 |
| 5 | kitty/Ghostty 在 SSH 下恢复 24-bit 真彩 | TUI | 无 | 无 |
| 6 | 修复 altscreen 下滚轮/滑动变成翻提示历史 | TUI | 无 | 无 |
| 7 | 修复 `/permissions` 删除底部规则后列表空白 | TUI | 无 | 无 |
| 8 | 修复 `agy mcp add` 对 `--` 分隔符与服务器参数的处理 | CLI 子命令 | 插件不管理 MCP | 无 |
| 9 | 修复 headless `/model` 对仅设 label 的自定义模型输出空列/空 `id` | headless | 插件模型列表走 ACP `configOptions`，不解析 headless | 无（若将来做 CLI 侧枚举才会用到） |
| 10 | 修复 Vim 计数文本对象在相邻兄弟对下选中不平衡范围 | TUI | 无 | 无 |
| 11 | 修复 `/agents` 在 16–17 列窄终端崩溃、截断多字节路径 | TUI | 无 | 无 |
| 12 | 修复 `/skills` 打开时光标不在首个技能、描述换行溢出 | TUI | 无 | 无 |
| 13 | 修复显式 `/<skill>` 调用漏掉 `SKILL.md` 路径，导致技能内相对文件无法解析 | CLI+ACP | 用户在侧栏键入 `/技能名` 属同一路径；修复后行为更正确 | 无（受益） |
| 14 | 修复 `-p --output-format json/stream-json` 时 `result.error` 被更早的会话错误覆盖（如 `--print-timeout`） | headless | 插件只在配额处用 headless，且读 `response` 与计数，不读 `error` 做等额判断 | 无 |
| 15 | 修复沙箱 shell 因 `read_file`/`write_file` 权限规则用相对路径、glob、symlink 而无法启动；改为按 workspace root 解析并过滤不支持项 【发布说明】 | CLI+ACP | 与 1.5.20 起 `auto` 模式沙箱 EPERM（见 KNOWLEDGE）同类问题；用户若写相对路径规则会直接受益 | 无（建议观察真实会话是否仍有 EPERM） |
| 16 | 修复 ADC 凭据缺 token source 时崩溃 | CLI 认证 | 插件不读凭据 | 无 |
| 17 | 修复 `hooks.json` 命令钩子缺 `rootConversationId`（含子代理）与 `PostToolUse result` 字段 | hooks | 插件不执行钩子；用户钩子可依据更完整输入 | 无 |
| 18 | 修复子代理向子/兄弟代理发消息后静默空闲、不回父会话 | 代理运行时 | 侧栏子代理表会因此少一次「无响应」 | 无（受益） |
| 19 | 修复动态子代理忽略 stop-hook 续跑上限、无限循环 | 代理运行时 | 同上 | 无 |
| 20 | 修复 Orchestrator 会话内 `run_workflow` 子代理死锁/只读/初始化失败 | 代理运行时 | 无关 | 无 |
| 21 | 修复 headless 与会话 usage/cost 统计漏算活跃 `run_workflow` 子代理（把 workflow worker 会话链回父会话） | headless + 会话统计 | 若 ACP 的 `usage_update` 走同一统计，侧栏上下文用量可能变大 【发布说明·推断】 | 无需改代码；见 §5.8 的解释边界 |
| 22 | 修复已完成 shell 命令及其完整输出常驻内存导致长会话无界增长（只留摘要） | CLI | 长会话内存更稳 | 无 |
| 23 | 修复被取消/中断的 step 从 `transcript.jsonl` / `transcript_full.jsonl` 丢失 | CLI 本地日志 | 插件**不读**原生 transcript（历史是自有 storage domain） | 无；若用户直接看日志，会看到更完整的记录 |
| 24 | 语音听写、Remote Control 浏览器视图、403 封禁申诉页、归档返回历史等一批修复 | Remote Control（Web） | 与侧栏无关 | 无 |

## 4. 1.5.21 变更 → 作用面 → 插件影响

| # | 变更（原文摘要） | 作用面 | 与侧栏插件的关系 | 动作 |
| --- | --- | --- | --- | --- |
| 1 | `/diff` 与编辑确认的全屏 diff 支持鼠标（点标签/文件/行/折叠、滚轮、拖选复制） | TUI | 无 | 无 |
| 2 | `PostToolUse` 钩子可返回 `overwriteResult` 覆盖/脱敏工具输出，`additional_context` 不再被丢弃 | hooks | 插件展示 ACP 上报的工具内容；钩子改写后模型与界面看到的是改写版 | 无；可作「用钩子减少入界面内容」的可选项，见 §6.4 |
| 3 | 并发拉取用户资料/模型配置/账号状态，复用缓存，缩短启动与登录 | CLI 认证 | 登录/启动更快 | 无（受益） |
| 4 | OAuth 完成后的瞬时网络错误自动重试，并发账号状态检查共享单一请求 | CLI 认证 | 减少「请重新登录」 | 无（受益） |
| 5 | 版本化技能目录（`<package>/<version>/SKILL.md`）只加载 `stable` 或最高 SemVer 一个版本 | CLI+ACP | 若用户安装版本化技能包，侧栏里显式 `/技能` 只会命中一个版本 | 无（行为更可预期） |
| 6 | 修复发给 agent 的用户提示被过滤掉 U+200C/U+200D | CLI+ACP | 插件构造文本块只 `trim()` 判空、保留原文（`chat.test.mjs` 覆盖） | **已适配**，无 |
| 7 | 修复 macOS/Linux 上跨祖先 symlink 的悬空路径误报 `symlink loop detected` | CLI 文件解析 | 可能改善代理对相关工作区路径的处理；不是插件部署链接问题 | 无 |
| 8 | 修复 `conversation://` 链接在终端渲染成死链；改为纯文本 + 8 位短 ID，"keeping code blocks、`/copy`、print mode、**`agy acp`**、Remote Control unchanged" 【发布说明】 | TUI（ACP 明确未变） | 侧栏因此仍可能收到 `conversation://` Markdown 链接，而 UI 只放行 http(s)/mailto | **P2-B**，见 §5.5 |
| 9 | 修复 CLI 回复引用桌面专属链接/控件 | CLI 提示词 | 侧栏回复可能同样受益 | 无 |
| 10 | 修复 altscreen 暂停自动滚动时视口漂移 | TUI | 无 | 无 |
| 11 | 修复 Vim 模式拆分多码位字素簇（ZWJ/旗帜/肤色/组合符） | TUI | 无 | 无 |
| 12 | 修复会话中途切换模型后 compaction 报 400 `Invalid signature in thinking block` 或丢 prompt cache；改为按 checkpoint 目标模型序列化历史 | CLI+ACP | 插件 `model` 切换走 `POST /config-option`，正是该路径 | 无（上游修复，直接受益） |
| 13 | 修复 `GEMINI_API_KEY` 直连时安全/策略空内容不报 finish reason、反复空输出重试 | API key 模式 | 用 key 的用户少一类空回复 | 无 |
| 14 | 修复 `GEMINI_API_KEY` 多跳续写时把 prompt 与 cache-read token 累加，虚高上下文并提前压缩 | API key 模式 | 影响侧栏上下文百分比与压缩时机 【发布说明】 | 无；见 §5.8 |
| 15 | 解码图片按每轴 32768 像素封顶、限制并发全帧解码，防内存爆炸 【发布说明】 | CLI+ACP 附件 | 侧栏粘贴大图/超长截图会触及此上限 | **P2-C**，见 §5.6 |
| 16 | 修复 Agent Swarm `read_board` 读游标越过 10 KB 截断导致漏消息 | 代理工具 | 无关 | 无 |
| 17 | 修复企业代理 407 / 强制门户 HTML 清空 OAuth token；out-of-band 登录走配置的代理 | CLI 认证 | 企业网络下更稳 | 无 |
| 18 | 修复切换账号或强制登出后旧凭据作用域与账号缓存残留（可能让 MCP/插件凭据短暂回落到旧账号） | CLI 认证（磁盘） | 插件不读凭据；但这是「换账号后旧状态残留」的上游同类问题 | 无；配额侧另见 §5.7 |
| 19 | 修复 Gemini Enterprise 自动分配许可遇到后端新增字段失败 | CLI 认证 | 无关 | 无 |
| 20 | 修复 `--remote-agent` 实时回放总步数变小时丢尾步/分页错乱 | Remote Agents | 插件不使用远程代理 | 无 |
| 21 | 修复单数 `.agent/` 目录内清单的相对路径按 `.agent/` 而非仓库根解析 | 定制清单 | 本仓库用 `.agents/`（复数）；若用户项目用 `.agent/` 则受益 | 无 |
| 22 | 修复 Remote Control 在 Android 宿主上的 WebRTC、语音听写截断 | Remote Control（Web） | 无关 | 无 |

## 5. 需要插件适配或可增强的项

### 5.1 P1-A 审批卡片：按 hunk 预览后，预算与折叠策略要跟上

**证据**

- 【发布说明】1.5.22："updated `agy acp` permission prompts to preview one diff per edit hunk"。
- 【官方文档·ACP 规范】工具调用内容是数组，`diff` 块字段为 `path`/`oldText`/`newText`，
  同一 `path` 出现多条属合法载荷。
- 【代码】`permissionDiffs()`（`host/chat.js:363`）已支持同一路径的多段 diff（注释 `:394`
  "Genuine repeated edits of one path ... describe different spans of the same approval"），
  但预算为：单侧 2000 字符（`:107`）、每卡 4 条（`:110`）、合计 6000 字符（`:113`）、最多扫描 64 条（`:116`）；
  超出只置 `diffsTruncated`，前端显示一句 `tools.diff.omitted`（英文 `client.js:1307`、中文 `:1803`）。
- 【代码】前端审批卡把所有 diff 平铺成 `ToolDiff`，只有 `diffs.length === 1` 时默认展开
  （`client.js:5727` 卡片，`:5744` 处 `initiallyOpen: diffs.length === 1`）；而工具活动区的文件条只跳
  `targets.at(-1)` 并显示该版本的增删行数（`client.js:5711`）。

**影响**

一次 `edit_file` 多编辑若产生 5 个以上 hunk，或 hunk 文本合计超 6000 字符，用户点「批准」时看到的是
4 条预览 + 一句笼统的「部分预览已省略」，没有「共 N 个 hunk、现在第几个」的信息；多 hunk 时默认全部折叠，
更容易直接批准。这属于**审批可见性**问题，不是协议错误：插件始终只发一个原始 `optionId`，不做部分批准。

**建议**

1. 卡片头部给「hunk N/M（+a/−b）」编号与总数，折叠状态也保留该摘要。
2. 截断信息从一句话改成分级：显式「已显示 4/7 个 hunk」，并允许逐条展开；预算按路径分配，
   至少让每个文件出现一行摘要。
3. 默认展开前 N 条（例如 2 条）而不是仅 1 条；单条仍保持独立折叠。
4. 保持「一次原始审批、单一 `optionId`」，不引入按 hunk 的部分批准。

### 5.2 P1-B 审批 `requestId` 必须绑定当前会话/连接

**证据**

- 【代码】审批条目 ID 为 `approval-${++this.#entrySeed}`（`host/chat.js:4729`），`#entrySeed` 每个
  `AntigravityChat` 实例从 0 起（`:1691`）。
- 【代码】`/permission` 路由允许缺省 `requestId`（`host/routes.js:319`），`choosePermission(optionId, requestId = null)`
  仅在提供时才校验（`host/chat.js:3364` 起）。
- 【离线验证】用两个相继创建的离线 `AntigravityChat` 实例复现：首张卡 ID 与第二张卡 ID 相同；
  带着旧 ID 发送 advertise 为 reject-once 的选项，**新卡片被接受**。未使用真实工具或 CLI，未在真实 Web 上复现。

**影响**

宿主重载、连接换代或历史视图残留时，旧页面可能带着过期 `requestId` 提交，把用户看到的卡片与实际被批准的
请求错配——即「批准了另一件事」。这是静态可复现的风险，不是已发生的线上事故。

**建议**

1. 改为不可预测、全局唯一且**跨实例不重复**的请求 ID（随机 UUID 或带连接代次的前缀）。
2. HTTP 侧把 `requestId` 设为必填，并与当前会话/连接栅栏绑定；不匹配立即以明确错误拒绝，而不是落到「当前待批」。
3. 同一规则适用于 elicitation（`host/chat.js:4687` 同样用 `#entrySeed`）。
4. 保持「一次原始审批」不变，不因 ID 校验引入重放或自动重试。

### 5.3 P1-C 配额：命令形态已对，失败语义与版本提示不对

**证据**

- 【发布说明】1.5.22 新增 `agy usage`，可与 `agy -p "/usage"` 等价，支持 `--output-format`
  （`text`/`json`/`stream-json`）与 `--json`。
- 【代码】插件固定 `USAGE_ARGS = ['usage', '--output-format', 'json']`（`host/quota.js:26`），与发布说明一致。
- 【官方文档】`commands/usage.md` 仍只描述 TUI `/usage`（别名 `/quota`）与交互面板；`reference.md` 的
  flag 表把 `--output-format` 定义为「print mode」参数，命令表里没有 `usage` 子命令。
  **即 `agy usage` 目前只有发布说明这一处一手依据，文档尚未覆盖。**
- 【代码】`parseUsageResponse()` 对无效 JSON、缺 `response`、非零 turn/token 计数直接抛错（`host/quota.js:129`、`:132`、`:136`），
  但对「格式变了、一行都认不出」只是返回空 `groups`（`:138`–`:153`）；成功路径无条件把该结果写入缓存
  （`:551`），不保留上次成功快照。
- 【离线验证】注入假 runner：先得到 `{ok:true, groups:1, stale:false}`；再喂合法 JSON 但 `response` 内容
  无法识别时得到 `{ok:true, groups:0, stale:false}`——上次成功快照被空结果覆盖，且界面没有失败原因。
- 【代码】版本信息已有只读来源：`host/cli-info.js` 用 `--version` 解析并缓存版本（`VERSION_ARGS`）。

**影响**

用户会看到额度环「成功刷新后变空」，而不是「读取失败/版本不满足」。这在 `usage` 输出措辞随版本变化时必然误报；
对仍在 1.5.21 的用户（`agy usage` 不存在）也只会得到通用失败文案，没有「需要 1.5.22+」的明确提示。

**建议**

1. 把「0 组」当**格式不匹配**处理（在文档明确写出「无额度」语义之前），保留上次成功快照并标 stale，附原因。
2. 失败原因里带上「需要 Antigravity CLI ≥ 1.5.22」（可复用 `cli-info` 的已装版本），不新增探针、不读凭据。
3. 保持现有硬约束：只调用官方 `agy usage --output-format json`、要求显式真实模式与绝对路径、非零 token 拒绝、
   并发合并与冷却不变；不退回 `-p` 提示词。
4. 文档缺口应作为上游文档 issue 记录（本笔记只登记事实，不代上游改文档）。

### 5.4 P2-A 中断回合的停止原因没有进入 DSH 历史

**证据**

- 【代码】`#persistAssistantTurn()`（`host/chat.js:3646`–`:3672`）只持久化 `text`、`thought`、`tools`、
  `plans`、`resources`、`usage`、`durationMs`，不含 `stopReason`；且当这些内容全空时直接 return。
- 【代码】空输出的中断回合实时可见，但按上述持久化判断不会留下单独的助手记录。

**建议**

在 DSH 历史里只加有界的取消/中断/错误元数据（例如 `stopReason` 子集 + 时间），不读原生 transcript、
不落审批记录。可选；不影响实时链路。

### 5.5 P2-B `conversation://` 链接：CLI 改了，ACP 明确没改

**证据**

- 【发布说明】1.5.21 只改终端呈现，且明确 "keeping ... `agy acp` ... unchanged"。
- 【代码】侧栏 Markdown 只放行 `http(s)`/`mailto`（`src/markdown.js:29`），其余渲染成「标签 (原 href)」字面量
  （`:289`–`:296`）。

**影响**：agent 若在回复里引用另一段会话，侧栏显示的是 `conversation://…` 原样文本，不能点也不会误导，
但可读性差于 CLI。

**建议**：识别 `conversation://` 并把标签 + 8 位短 ID 渲染成纯文本（不可导航），与 CLI 行为对齐；
不扩大链接 scheme 白名单。

### 5.6 P2-C 图片：上游有 32768 px/轴 上限，插件不做维度检查

**证据**

- 【发布说明】1.5.21 解码图片按每轴 32768 像素封顶并限制并发全帧解码。
- 【代码】插件只校验 MIME 与字节数（`maxAttachmentBytes`），随后把 base64 作为 ACP `image` 块发送
  （`host/chat.js:1476`–`:1486`），不检查像素尺寸。

**建议**：客户端粘贴时对超限图片预缩放或明确拒绝并说明原因；顺带降低 base64 体积。
上游是「拒绝」还是「缩放到上限」发布说明未写明，标为待实测。

### 5.7 P2-D 配额缓存不随账号切换失效

- 【代码】浏览器 `sessionStorage` 里的配额键不带账号作用域；在外部切换账号后，
  侧栏可能继续显示旧账号的额度快照。
- **建议**：提供显式的「清除配额快照」入口，或在连接重建/账号态变化时本地清空；不探测账号标识、
  不读凭据、不因打开面板而启动 CLI。

### 5.8 P3 `usage/cost` 统计开始计入 workflow 子会话（推断）

【发布说明】1.5.22 修复「headless 与会话 usage/cost 统计漏算活跃 `run_workflow` 子代理」。若 ACP 的
`usage_update` 与「会话 usage/cost」同源，侧栏上下文百分比会出现一次**上游口径变化**（同会话变大）。
本项**未验证**，不建议据此改插件数值逻辑；仅在用户质疑「怎么突然变高」时作为解释。
同理，1.5.21 对 `GEMINI_API_KEY` 路径 token 累加的修复会让 key 用户的百分比回落，也属口径修正。

### 5.9 明确不需要动作的项

- ZWJ/ZWNJ：1.5.21 修的是上游过滤；插件已按「只 `trim()` 判空、不改写正文」实现并有测试（`chat.test.mjs:145` 附近）。
- 模型中途切换 compaction：上游已按 checkpoint 模型序列化，插件只需继续走 `/config-option`。
- 会话配置项：仍然只来自当次 ACP `configOptions`/`modes`，不从 headless 解析。
- 认证：仍保持外部交互式登录；不因 403/代理类修复增加自动重试或凭据读取。
- 原生 `transcript.jsonl` 与 `agy conversations list/clean`：维持「不接入插件」的既有决定；
  1.5.22 让日志更完整不构成接入理由。

## 6. 其他可选增强（低优先，均为建议）

1. **错误分类**：prompt 失败目前是泛化且脱敏的消息；如需细分，只用可公开验证的 ACP/OS 证据
   （如文档化的 `-32000` 启动认证错误），不把裸 403 直接等同封禁，不自动重试。
2. **技能版本目录**：1.5.21 起版本化技能只加载一个版本；若用户装的是版本化技能包，界面上可提示生效版本
   （只读展示，不扫描执行）。
3. **`.agent/` 单数清单**：1.5.21 修了其相对路径；仓库继续用 `.agents/`，不必迁移。
4. **钩子脱敏**：1.5.21 起 `PostToolUse.overwriteResult` 可在模型看到前改写输出；插件历史只存有界展示事实，
   若用户希望进一步减少入界面内容，可建议其用钩子，而不是新增插件能力。
5. **审批可见性统计**：把「本回合改了几个文件/几条 hunk」做成卡片摘要，与 §5.1 一并实现。

## 7. 上游已知问题：跨进程启动 resume 串会话（用户报告）

- 【用户报告】issue #1872 评论（`sf8193`，2026-12-02T07:48:37Z）：1.5.22 / macOS arm64 上，第二个 `agy`
  在第一个正处回合中启动时，经启动 resume 采纳了第一个的会话，导致该会话的定时任务在第二个进程里跑，
  MCP 工具调用走了第二个进程的 stdio server；给出最小复现与 workaround（每进程独立 `HOME`；
  `--project`/`--new-project` 无效），另见 #1884 的 workaround 评论。
- **不是第一方确认**：issue 状态与修复版本未在本文核实，只作为「1.5.22 仍被用户报告存在」记录。
- **本插件的关系**：硬边界要求「一次只有一个 ACP 子进程、所有 CLI 子进程都过 exit 屏障」，
  real 模式启动前还会做**宿主级占用检查**：Linux 上扫描 `/proc/*/stat` 的 `agy`/`antigravity` 进程，
  非僵尸即 busy（`host/process-gate.js:4`–`:38`）；`tryAcquire()` 在 busy 时拒绝，在无法判定时返回
  `process-check-unavailable` 而**不**放行（`:47`–`:53`），启动（`host/chat.js:2207`）与配额只读命令（`:1922`）
  都走这条门。
- 【代码·推断】该扫描仅实现 Linux；其他平台返回 `unavailable` 并按 fail-closed 拒绝。
  因此在该报告的平台（macOS）上，插件不会「静默撞车」，而是拒绝开始真实会话——这是平台限制，
   不是 1.5.22 回归，也未被本机（Linux）验证。结论仍是：**不要同时手动再起一个 `agy`**。
- **2026-12-07 补注**：以上记录的是调研时的实现。`0.1.1-win.0` 预览版增加 Windows 系统进程表检查；检查失败仍拒绝启动。macOS 未增加真实会话支持。Windows 真机尚待验证。

## 8. 未验证事项与来源日期歧义（汇总）

1. 全部结论基于官方 release 元数据、官方文档、ACP 规范与静态代码；**未运行真实 `agy`、未用账号、未部署**。
2. 1.5.22 于本会话当天发布：`published_at` 07:05:10Z，feed `updated` 07:20:34Z；正文可能仍在微调。
3. 官方 CLI 文档无「最后更新」时间戳；`agy usage` 未被文档覆盖，只有发布说明。
4. 未发现独立签名清单；发布 API 提供每个安装包的 SHA-256 摘要。
5. 行号基于工作区基点 `73222ee` 和当时的插件工作树；后续修改可能使行号漂移。
6. §5.2 / §5.3 的复现来自离线替身与注入式假 runner：
   针对审批/聊天/配额/模式/子代理的 52 个定向离线测试、全工作区 383/383 离线测试，以及两处合成复现；
   **不是**真实 CLI/真实 Web 的线上事故。
7. §5.8、§5.6 的上游具体行为（统计口径、缩放 vs 拒绝）未实测，已按推断标注。
8. 1.5.20 及更早的内容不在本文范围；只在解释背景时引用。

## 9. 引用链接汇总

- 1.5.22：https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.22
- 1.5.21：https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.21
- Releases feed：https://github.com/google-antigravity/antigravity-cli/releases.atom
- Releases API：https://api.github.com/repos/google-antigravity/antigravity-cli/releases
- `/usage` 文档：https://antigravity.google/docs/cli/commands/usage/ ·
  https://antigravity.google/docs/cli/commands/usage.md
- CLI reference：https://antigravity.google/docs/cli/reference.md
- Headless（JSON 信封/计数语义）：https://antigravity.google/docs/cli/headless.md
- ACP（`agy acp`）：https://antigravity.google/docs/cli/acp.md
- ACP 规范·工具调用与 diff 块：https://agentclientprotocol.com/protocol/v1/tool-calls
- 用户报告评论：https://github.com/google-antigravity/antigravity-cli/issues/1872#issuecomment-7338636673
- 上述报告引用的 workaround 评论：https://github.com/google-antigravity/antigravity-cli/issues/1884#issuecomment-7338525187
- 仓库内相关笔记：`docs/agy-session-history-quota-research.md`、`docs/agy-cli-execution-permissions.md`、
  `docs/protocol-research.md`、`KNOWLEDGE.md`
