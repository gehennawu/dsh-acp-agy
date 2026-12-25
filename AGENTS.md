# AGENTS.md

给在本仓库工作的 agent 的说明。本文件只写环境里看不出来、又容易做错的部分。

## 这是什么

仓库里有两个**互不相同**的交付物，改动前先确认自己在改哪一个：

- **仓库根**：离线验证包（`index.js`、`src/`、`test/`、根 `cordis.patch.yml`）。不上线、不注册可用模型，只用 ACP 替身跑协议与合规实验。说明见 [README.md](README.md) 与 [协议调研](docs/protocol-research.md)。
- **侧栏聊天插件**：`plugin/`。这是真正部署到 DSH Web 侧栏的那一个，有自己的 `README.md`、`host/`、`client.js`、`fixtures/`、`test/`。

用户说「插件」「侧栏」「agy 聊天」时，指的都是第二个。

## 硬边界

插件是**薄 ACP 客户端**：提示词只含用户键入的内容和附件，由 `agy` 管理原生会话、历史、工具与上下文。按[现行条款第 6 条](https://antigravity.google/terms)，未修改的 Antigravity 可以走受支持的 ACP 界面，也可作为工具或子代理调用，但不得用作外部 agent 循环的裸模型代理或推理后端。插件维持以下项目边界：

- 不注册 DSH 模型 provider，不加入 DSH 工具或子代理委派，也不替 `agy` 执行工具回调。
- 不读取 OAuth token、钥匙串或 ACP 凭据文件，不调用未公开接口。唯一例外是在设置页提交认证方式切换且确认无 `agy` 进程运行时，允许按严格校验将仅含上一档 `{"methodId":"gemini-api-key"|"gateway"}` 的 `~/.gemini/antigravity-cli/cache/acp-auth-state.json` 备份改名为 `.dsh-<uuid>.bak`（不触碰 OAuth/钥匙串或任何其他字段）。套餐额度只由官方 CLI 执行 `agy usage --output-format json` 读取快照（CLI 1.5.22 起，`num_turns: 0`）。
- 如实声明客户端身份；不注入请求头，不把历史重新拼进提示词。

模型、推理等级、权限档位等可选值一律来自 agent 当次会话声明（`configOptions` / `modes`），不要硬编码，也不要伪造缺省值。

## 常用命令

两个包各自独立，命令都在各自目录下执行：

```bash
npm test                                  # 根：离线协议测试
cd plugin
npm run build                             # manifest / 路由 / 分块 / 语法检查
npm test                                  # 宿主 + 客户端 + 文件系统替身测试
npm run build:markdown                    # 改了 src/markdown.js 之后必须重建分块
```

构建里的路由数量断言会随新增路由失败，这是有意为之：新增路由要同时更新 `test/plugin.test.mjs` 与 `test/routes.test.mjs`。

## 检索与读码

大文件先按符号或标题定位，再只读相关片段：

- 插件 `client.js`：界面逻辑先找 `ChatPage` 或目标组件；文案和样式分别搜 `EN`／`ZH` 的键与 `STYLE` 内的 CSS 类名。找函数时允许行首缩进，模块工厂内的声明不在行首。
- 插件 `host/chat.js`：会话状态机在 `AntigravityChat` 类里；搜索方法名时也检查带 `#` 的私有方法。
- 长篇 `docs/` 文档先搜标题；查 ACP 类型时在 SDK 的 `types.gen.d.ts` 搜目标类型名，再读定义和相关引用。

## 部署

本机 Web profile 直接链接上面的侧栏插件子目录，**无需复制或重新安装**。改动前用 `realpath -e "$DSH_PROFILE_DIR/node_modules/dsh-acp-agy"` 核对目标；若不是当前工作树的侧栏子目录，先报告差异，不向其他目录同步。切换分支也会改变线上可读的文件。

1. 真实配置由 Web profile 中 `dsh-acp-agy:antigravity-chat` 的覆盖项提供。包内 `cordis.patch.yml` 保持 `setup` 安全默认值，勿写入真实配置或用默认值覆盖 profile。
2. 无需常驻监听。改动完成后请用户在已登录的 Web 页面按 F5：页面启动时按需构建 Markdown、发布前端版本，并异步预检 `index.js` 和 `host/` 改动。ACP 活跃或无法确认空闲时跳过后端更新，等进程退出后再按 F5，不后台重试。
3. DSH 重载会检查整个 profile，并非单插件隔离。其他管理操作触发的重载不受本插件保护。仅在刷新失败或切换链接时手动重载：先执行 `pgrep -x agy`，确认无进程后用 `plugin_manager` 对 `include:dsh-acp-agy:antigravity-chat` 先停用再启用，核对两次 `application: applied`。匿名请求 `/dsh-antigravity-chat/state` 应从停用时的 404 恢复为 401。不要启动真实 `agy`、发消息或开 ACP 终端。

仅在用户要求回滚时使用原部署目录 `/workspace/projects/dsh-acp-agy`。按上面的空闲检查并备份 profile 中该插件配置后，用 `plugin_manager` 移除当前 bundle，再以 `link:/workspace/projects/dsh-acp-agy` 安装，复核配置、链接与路由。保留原目录，不向其写入日常修改。

## 版本发布

仅在用户明确要求发布时执行。**只改历史 Release 文案**时，直接按目标标签读取并原位更新标题和正文，沿用当时的功能、版本号和安装命令；回读核对内容，保持标签、附件、发布日期和 Latest 指向不变。无需发包、推送或回复 Issue。

1. **确认范围**：核实 `origin`（私有）和 `public`（公开）的远端地址、分支、上版标签及 npm 已发版本。检查上版以来的逐条提交和关联公开 Issue，确认可公开的内容及提议者。目标标签或版本已存在时先核实已完成哪些步骤，不覆盖、不重复发布。
2. **准备版本**：同步 `plugin/package.json`、`plugin/package-lock.json`、`plugin/host/config.js` 的 `PLUGIN_VERSION` 和两份 README 的安装示例，保留历史兼容性说明中的旧版本号。按上文在 `plugin/` 构建并跑完离线测试，检查 `npm pack --dry-run` 清单和最终差异，通过后单独提交版本变更。
3. **保留完整历史**：两个仓库的同名标签可能指向不同提交。分别核对远端标签解引用后的提交及文件树。以上一版相同文件树为基线，在独立工作树从 `public/main` 逐条重放本轮提交（含版本提交），保留顺序、作者、日期和说明。逐条比对文件树、提交数和最终差异；基线不符、存在未处理的合并或含私有内容时停下核实。禁止压成一次提交、直接推送私有祖先或强推。为两端各自的版本提交建附注标签，用独立本地引用分别推送对应分支和标签；核验远端标签落点及公开比较页。
4. **发布与验包**：从公开标签的 `plugin/` 打包，核对内容后将同一份 `.tgz` 发布到 npm 并附到 GitHub Release。核对 npm 指定版本、预期 dist-tag 和实际下载包与附件的 SHA-256。`npm publish` 成功或 HTTP 202 只表示受理；若仍是旧版本或 404，标明待生效并提供发行附件或源码安装方式，复查通过后再更新文案，不盲目重发。
5. **发布说明与反馈**：GitHub Release 标题和正文均用中英文，中文在前、英文在后。两版均写清主要变化、适用条件和锁定版本的安装命令，链接公开提交对比；有关联 Issue 时，两版均致谢提议者并链接原议题。发布后回读公开页面。用户要求回复 Issue 时，确认发布可用后再回复，附版本链接，询问 Host 系统、DSH Web/Desktop 与版本、`agy` 版本及原场景下的实际反馈；未要求关闭时保持开放。

## 改动纪律

- **插件只持有一个 ACP 路由子进程**：多会话走官方 `agy acp --process-per-session`（由 `agy` 按会话派生 worker，不跨进程复用同一原生会话 ID）。启用 `--process-per-session` 须满足 CLI 版本下限（≥ 1.5.28；容器 `PID 1` 时 ≥ 1.6.1），低于下限或版本未知时回退单会话。同一原生会话 ID 同时只能由一个进程/槽位独占；非最后会话关闭失败或超时时隔离该 ID，直到路由退出前不得继续。任何新流程（列表、续接、预热、交接、CLI 更新）都必须经过既有的退出屏障，超时按 fail-closed 返回 busy。
- **会话选项只保留 `model`、`thought_level`、`mode` 三类**，其余类别丢弃；切换统一走 `POST /config-option` 这一条路径。
- **打开历史 / 查看历史不得启动 `agy`**，也不得改写活动会话状态。
- 前端样式只用 `--dsw-alias-*` 等主题 token，不引入 DSH 内部客户端包；外观参照宿主组件时**复制标记与 CSS**，不 import。
- 所有路由保持 owner-only 的默认准入，不做文件、终端、凭据、额度直连之类的新能力面。
- 改动完成后先等待用户确认，再按指令执行测试（`npm run build` / `npm test`）或 `git commit`；不要自动跑测试，也不要自动提交或推送。用户确认提交时，仅暂存本轮相关文件，不 `git add` `KNOWLEDGE.md`。

## 记录与验证

- 可复用的坑与结论写进本地 `KNOWLEDGE.md`。该文件被 `.gitignore` 忽略，**不要 `git add`**；笔记里只写本仓库的事实，不搬运别的仓库的实现细节。
- 验证只用 `fixtures/` 里的离线替身。不要在测试或脚本里启动真实 `agy`、不要用用户账号发真实请求。
- 界面交给用户刷新后确认；没有浏览器控制时，不要用模拟 DOM 或截图脚本冒充真实验收。
