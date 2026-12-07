# AGENTS.md

给在本仓库工作的 agent 的说明。本文件只写环境里看不出来、又容易做错的部分。

## 这是什么

仓库里有两个**互不相同**的交付物，改动前先确认自己在改哪一个：

- **仓库根**：离线验证包（`index.js`、`src/`、`test/`、根 `cordis.patch.yml`）。不上线、不注册可用模型，只用 ACP 替身跑协议与合规实验。说明见 [README.md](README.md) 与 [协议调研](docs/protocol-research.md)。
- **侧栏聊天插件**：`.dsh-created-plugins/e7f3e888-c0cc-4218-8d23-485d67989bbc/`。这是真正部署到 DSH Web 侧栏的那一个，有自己的 `README.md`、`host/`、`client.js`、`fixtures/`、`test/`。

用户说「插件」「侧栏」「agy 聊天」时，指的都是第二个。

## 硬边界

插件是**薄 ACP 客户端**：提示词只含用户键入的内容和附件，由 `agy` 管理原生会话、历史、工具与上下文。按[现行条款第 6 条](https://antigravity.google/terms)，未修改的 Antigravity 可以走受支持的 ACP 界面，也可作为工具或子代理调用，但不得用作外部 agent 循环的裸模型代理或推理后端。插件维持以下项目边界：

- 不注册 DSH 模型 provider，不加入 DSH 工具或子代理委派，也不替 `agy` 执行工具回调。
- 不读取 OAuth token、钥匙串或 ACP 凭据文件，不调用未公开接口。套餐额度只由官方 CLI 执行 `agy usage --output-format json` 读取快照（CLI 1.5.22 起，`num_turns: 0`）。
- 如实声明客户端身份；不注入请求头，不把历史重新拼进提示词。

模型、推理等级、权限档位等可选值一律来自 agent 当次会话声明（`configOptions` / `modes`），不要硬编码，也不要伪造缺省值。

## 常用命令

两个包各自独立，命令都在各自目录下执行：

```bash
npm test                                  # 根：离线协议测试
cd .dsh-created-plugins/e7f3e888-c0cc-4218-8d23-485d67989bbc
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

工作区副本**不会**自动生效。部署前解析当前 Web profile 中 `node_modules/dsh-acp-agy` 的本地链接，确认实际部署目标，不要根据源码目录推断。

1. 先 `pgrep -x agy`。只要有 `agy` 在跑，就不要重载——会打断用户正在进行的会话，且 1.5.17 对多进程恢复同一活跃会话有已知风险。
2. 只同步改过的文件，**永远不要覆盖已部署的 `cordis.patch.yml`**：里面是用户的真实配置（`mode: real`、`command`、`args`）。
3. `plugin_manager` 对该行先 `enabled: false` 再 `enabled: true` 完成重载；随后在已部署目录跑一次 `npm run build` 确认。
4. 部署完不自动启动 `agy`，也不代用户发消息或开终端。

## 改动纪律

- **一次只有一个 ACP 子进程**。任何新流程（列表、续接、预热、交接）都必须经过既有的 `exit` 屏障，超时按 fail-closed 返回 busy。
- **会话选项只保留 `model`、`thought_level`、`mode` 三类**，其余类别丢弃；切换统一走 `POST /config-option` 这一条路径。
- **打开历史 / 查看历史不得启动 `agy`**，也不得改写活动会话状态。
- 前端样式只用 `--dsw-alias-*` 等主题 token，不引入 DSH 内部客户端包；外观参照宿主组件时**复制标记与 CSS**，不 import。
- 所有路由保持 owner-only 的默认准入，不做文件、终端、凭据、额度直连之类的新能力面。
- 每完成一轮插件改动且 `npm run build` 与 `npm test` 验证通过后，及时将本轮改动提交到 git（仅暂存本轮相关文件，不 `git add` `KNOWLEDGE.md`，也不擅自 `git push`）。

## 记录与验证

- 可复用的坑与结论写进本地 `KNOWLEDGE.md`。该文件被 `.gitignore` 忽略，**不要 `git add`**；笔记里只写本仓库的事实，不搬运别的仓库的实现细节。
- 验证只用 `fixtures/` 里的离线替身。不要在测试或脚本里启动真实 `agy`、不要用用户账号发真实请求。
- 界面交给用户刷新后确认；没有浏览器控制时，不要用模拟 DOM 或截图脚本冒充真实验收。
