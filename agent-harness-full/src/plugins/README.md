# `plugins`

能力插件的存放目录。插件是"往 agent 上挂新能力"的唯一入口：
`core/` 不依赖本目录，插件只通过 `core` 的公开 API 接入
（`Scope.registerTool`、`SystemPrompt`、`Agent`），保证把 `core` 单独拷走时仍然自包含。

## 现有插件

| 目录 | 出口 | 说明 |
| --- | --- | --- |
| `filesystem/` | `createFilesystemTools(config)` | `list_dir` / `read_file` / `write_file`。路径一律解析并限制在 `root` 内；`read`、`write` 两个开关决定给不给读、给不给写，`outputLimit` 限制单次输出字符数。 |
| `websearch/` | `createWebSearchTool(config)`、`createFetchPageTool(config)` | 联网搜索 `web-search` 与抓正文 `fetch_page`，权限都是 `network`。两者分别调用 DeepSeek 官方 `POST /v1/tools/search` 与 `POST /v1/tools/fetch`：搜索返回标题、链接与摘要，抓取返回 Markdown 正文。鉴权优先用 `DEEPSEEK_WEB_API_KEY`，未设置时回退 `DEEPSEEK_API_KEY`；基址可用 `DEEPSEEK_BASE_URL` 覆盖。`provider` 目前只支持 `deepseek`。 |
| `crawler/` | `createCrawlerTools(config)`、`resolveCrawlerDb(config, exists)` | `crawl_status` / `search_series`：读 `npm run crawl` 落库的短剧元数据。权限是 `filesystem-read`，以 `readOnly` 打开 SQLite（不建表、不写库、不联网）；库位置按 `dbPath` > `data/hongguo.sqlite` > `share/sample.sqlite` 决定，只有走默认位置且它不存在时才用示例库并在结果里标注「非全量」。清单里的 `/player/` 地址只当元数据展示，persona 明确禁止把它交给 `fetch_page`。 |
| `subagent/` | `createSubagentTool(config)`、`setSubagentFactory()` | `subagent`：把子任务交给入口层注入的子 Agent 工厂，权限是 `subagent`。子 Agent 固定用 `research`（不含本工具），不会递归委派。 |
| `preset/` | `createPresetRegistry()`、`PresetRegistry`、`loadPresetFiles()` | 能力集合的声明、装配与磁盘加载，见下节。 |

## preset：把"能看见什么"变成数据

一个 **preset** = 若干行插件声明 + 展示元数据；一行声明只写插件名和 `config`，
真正的工具由目录（`createCatalog`）按 config 装配出来。所以改能力集合改的是
数据，不是装配代码里的 `if`。数据可以写在 `presets.ts` 的 `SHIPPED_PRESETS`，
也可以放在 `.agent-harness/presets/*.json`（格式见 `share/example-preset.json`），
磁盘声明按 id 覆盖出厂声明。

三条语义对齐上游 `dsh-agent-preset-registry`：

1. **装配提前发生**：`register()` 立即构建作用域与提示词。失败不抛给启动流程，
   而是作为 `broken` 留在名册里——坏一条 preset 不该让整个程序起不来，但也不能静默。
2. **靠作用域隔离**：每个 preset 一份 `Scope`（工具注册表 + 权限策略），
   对话循环完全共享，换 preset 不动 `runTurn`。
3. **代际与引用计数**：定义被撤下时旧组合进入退役状态，已经绑定的会话照常可用，
   最后一个引用释放后才真正销毁。

另外两条是本项目自己的约束：

- 只有**还没开过轮**的会话允许换 preset，开过轮就固定下来（`bind` 会拒绝），
  否则"模型看到的"和"日志记录的"会对不上。
- preset 标识借用 `request/header` 落进日志（声明合并给 `LlmCallConfig` 加了
  `preset?: string`），不新增事件类型——核心的 `KNOWN_SESSION_EVENT_TYPES` 是封闭
  集合，凭空造类型会让 `Session.restore` / `fork` 拒绝重建会话。

`PresetDefinition` 还可以声明 `model` 与 `serverTools`（不产生本地工具）：`deepseek-web` 用它
强制 `deepseek-flash` 并开启 DeepSeek 服务端内置 `deepseek_web_search` / `deepseek_read_url`。
两项随 `PresetComposition` 进入 `Agent.config`，再进入每轮 `request/header`，因此恢复会话后
仍生效；preset 指定的模型优先级高于全局 `--model` / `DEEPSEEK_MODEL`。内置工具的调用与
签名由服务端处理，这一条 preset 不挂任何本地工具，避免服务端工具消息后跟 `tool` 角色导致 400。

## 约定

- 一个插件一个目录，入口文件为 `index.ts`，向外暴露 `createXxx(config)` 工厂而不是
  注册好的单例，这样宿主可以决定注册到哪个 `Scope`、何时注册。
- 纯函数（HTML 解析、结果渲染）与 I/O（`fetch`）分开导出，方便离线单测覆盖解析逻辑。
- 新增能力要做两件事：在 `preset/presets.ts` 的 `createCatalog()` 里加一个目录条目
  （吃 config，交出工具与提示词段落），再在需要它的 preset 的 `plugins` 里加一行声明。
  CLI 与 TUI 都从 `src/app/setup.ts` 的 `presets()` 取注册表，所以两边会同时生效；
  工具说明写在目录条目与 preset 的 persona 段落里，不要再往硬编码的 `SYSTEM_PROMPT` 里塞。
