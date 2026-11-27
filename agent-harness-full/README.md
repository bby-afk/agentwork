# honeydew chicken frame

> 界面品牌为 **honeydew chicken frame**；包名、仓库路径和命令仍是 `agent-harness`。

最小可运行的 agent harness：事件溯源会话、Agent、ReAct 循环、工具注册表与 DeepSeek 适配层，
外加一层声明式的能力集合（preset）和两个前端（命令行与全屏 TUI）。

从 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 core 包删减而来：模块划分、公开概念、事件词汇与不变量沿用上游，内部实现按“最小可运行”的目标重写，去掉了 Cordis、branded 类型等内部依赖。模块对应关系与参考 commit 记录在 [UPSTREAM.json](UPSTREAM.json)；上游与本项目同为 MIT。

## 核心不变量

1. **日志是唯一事实源**：模型历史由 `Session.deriveMessages()` 从事件日志投影，不存在第二份可变消息数组。
2. **请求头可重建**：每次请求前写入 `request/header`，任意历史请求都能由最近快照重建。
3. **调用与结果严格配对**：`tool/call` 和 `tool/result` 成对出现；工具失败也作为错误结果回灌给模型。
4. **轮次一定闭合**：正常结束、取消、异常退出、崩溃恢复和 fork 都会补写 `turn/end`，不留下开放尾部。

这里"事实源"指**权威记录，不等于绝对正确**：日志忠实记下系统当时的观测与决定，工具返回错数据、模型幻觉、写入方代码有 bug，都会原样保留。写入路径的校验只保证结构合法（可无损 JSON 化、`seq` 连续、消息面引用有效、调用与结果配对），不保证语义真实；快照也没有签名或哈希链，防不了外部篡改。它的价值是**可追溯**：出错时从 `/events` 定位错误从哪一步进来，用 `replace` 遮蔽错误消息或 fork 出新会话来修补，而不是偷偷改写历史。

## 目录

| 路径 | 职责 |
|---|---|
| [`src/core/agent`](src/core/agent/) | 系统提示词、模型配置、工具作用域的绑定 |
| [`src/core/agent-loop`](src/core/agent-loop/) | 一次 ReAct 轮次：模型调用、工具执行、事件写入 |
| [`src/core/llm`](src/core/llm/) | 消息/工具/调用配置类型、DeepSeek 非流式客户端、Mock 客户端 |
| [`src/core/scope`](src/core/scope/) | 每 Agent 的权限策略与工具作用域 |
| [`src/core/session`](src/core/session/) | 追加式事件日志、消息面投影、快照/恢复/fork、恢复收尾 |
| [`src/core/system-prompt`](src/core/system-prompt/) | 系统提示词分段组装与变量替换 |
| [`src/core/tools`](src/core/tools/) | 工具契约、注册表与单次执行 |
| [`src/plugins/preset`](src/plugins/preset/) | 能力集合的声明、装配、代际保留与会话绑定 |
| [`src/plugins/filesystem`](src/plugins/filesystem/) | `list_dir` / `read_file` / `write_file`，路径限制在工作目录内 |
| [`src/plugins/websearch`](src/plugins/websearch/) | `web-search` 与 `fetch_page`，调用 DeepSeek 官方 Search / Fetch 接口 |
| [`src/plugins/crawler`](src/plugins/crawler/) | `crawl_status` / `search_series`：只读抓取库里的短剧元数据 |
| [`src/app/setup.ts`](src/app/setup.ts) | 应用装配：取注册表、按 preset 造 Agent、切换与重开 |
| [`src/utils`](src/utils/) | 通用工具预留目录（当前为空） |
| [`src/cli.ts`](src/cli.ts) | 交互式命令行入口，可被管道驱动 |
| [`src/tui`](src/tui/) | 全屏 TUI 入口（raw mode 键盘、逐帧重绘、事件投影） |
| [`src/crawler`](src/crawler/) | 独立的受控元数据爬虫（M1），不依赖 core |
| [`share/sample.sqlite`](share/sample.sqlite) | 随仓库发布的示例元数据库（20 部剧），让 clone 后不爬也能查 |
| [`src/index.ts`](src/index.ts) | 统一出口 |

`src/` 下四块平级：`core/` 是内核，`plugins/` 是通过 core 公开 API 接入的能力包，
`app/` 只放装配与持久化（`setup.ts`、`persistence.ts`）；`utils/` 是预留目录，目前还是空的。
`core/` 不依赖 `plugins/`，把内核单独拷走仍然自包含。

各包的 README 说明公开 API 与简化边界；session 各模块的细节在 [`docs/session`](docs/session/)。

## 从零跑起来

```sh
npm install                   # 只有 typescript 与 @types/node，运行时零依赖
cp .env.example .env          # 填 DEEPSEEK_API_KEY；不填也能跑下面的 --mock
npm run typecheck && npm test # 218 个用例，全部离线
npm start -- --mock           # 无 Key、无网络，直接进 TUI 跑通整条链路
```

到这里主链路已经通了。想再看两块：

```sh
npm start                     # 默认入口：直接进 TUI，Key 从 .env 读
npm run chat                  # 同一内核的命令行版，供管道与非交互环境使用
```

### Node 版本不用自己操心

内核要求 Node ≥ 22.18（直接运行 `.ts` 源码 + 用到 `node:sqlite`）。`start` / `chat` /
`crawl` / `test` 都经 `scripts/run-with-node22.mjs` 启动：如果你的 Node 已经够新就直接跑，
不够新会自动用 `npx` 拉一份本地 Node 22.18，只首次需要联网。想提前准备好可以跑
`npm run setup`。离线或 CI 环境用 `NODE22_PATH=/path/to/node npm run chat` 指向现成的
Node 22+ 即可。

- **联网搜索**：`npm run chat -- --preset research`，问「最近有什么科技新闻」，
  它会先 `web-search` 再 `fetch_page`。两个工具都调用 DeepSeek 官方 Search / Fetch 接口，
  需要 `.env` 里的 `DEEPSEEK_WEB_API_KEY`（未设置时回退 `DEEPSEEK_API_KEY`）。
- **爬虫工具**：仓库带了一份示例库 `share/sample.sqlite`（20 部剧、3526 条集数清单），
  clone 下来不用先爬就能问「库里有多少部剧」。自己跑过 `npm run crawl` 生成
  `data/hongguo.sqlite` 后会自动改读它，示例库随即让位。全量约 2800 部、四十多分钟，
  只是为了体验工具的话不必等。

## 跑起来

```sh
npm start                       # 默认入口：TUI，Key 取自 .env 的 DEEPSEEK_API_KEY
npm start -- --mock             # 无 Key 时进 TUI，用脚本客户端跑通整条链路
npm start -- --preset minimal   # 只给只读文件工具，不给联网
npm start -- --preset research --theme light  # 联网调研 + 浅色主题
npm run chat                    # 命令行版，适合管道与非交互环境
npm run chat -- --mock          # 命令行版的离线冒烟
npm run chat -- --preset deepseek-web  # DeepSeek 服务端内置联网（强制 deepseek-flash）
npm run chat -- --model deepseek-reasoner --temperature 0.2 --max-tokens 4096
```

`--model` / `--temperature`（0–2）/ `--max-tokens` 对 `start`（TUI）与 `chat` 都有效，也可在 `.env` 里设
`DEEPSEEK_MODEL`；命令行参数优先。`--temperature` 缺省为 `0.3`（比服务端默认更稳，适合事实/代码问答）。
采样参数会写进 `request/header`，所以恢复会话后仍用同一套配置。

TUI 启动时先在备用屏里放一屏**街机厅启动页**（机器人、星空、远景楼群、HUD），
回车/ESC 进入工作区；工作区顶部是 18 行**指挥舱大卡**（左侧 7 行机器人场景，右侧 preset / 模型 /
工具 / 主题 / 会话 / 目录），**第一次提交后自动折叠成 6 行紧凑卡**。工作区问答纯追加，
可用终端原生回滚（滚轮 / Shift-PgUp）查看完整历史。CLI 仍用单栏完整卡，不做启动页。

- **字标**：5 行 `HONEYDEW` 方块字 + `CHICKEN FRAME` 薄荷副标；每 3 秒有一道 honeydew
  流光从左扫到右，启动页和指挥舱共用同一套字标。
- **指挥舱**（`src/tui/hero.ts` 的 `renderCockpitWelcome`）：宽 ≥ 80 且高 ≥ 24 时启用双栏；
  窄终端退回 CLI 同款单栏完整卡，再窄退回 6 行紧凑卡。
- **紧凑卡**（`src/tui/animation.ts` 的 `renderCompactWelcome`）：标题带 `LV N`，中间 3 行是
  机器人闯关，底下两行是 preset/模型/工具/主题与按键提示；发送消息时播放一次 `✦ CLEAR!`。
- **3 行输入框**（`src/tui/composer.ts` 的 `renderComposer`）：顶栏是 honeydew chicken frame 品牌、preset、模型、
  状态与 token 用量；中行是提示符和输入文本（长文本按光标横向滚动）；底栏是快捷键、待处理队列，
  思考中自动换成思考流摘要，回答生成时实时预览回答增量（定稿后正式回答进回滚）。输入框聚焦时品牌和提示符一起点亮。
- 回答只留一条 `── agent ──` 分界线（代码块仍有自己的框），末尾附 `耗时 · ↑输入 ↓输出 tok` 页脚；
  工具执行中在输入框状态显示「调用中 X」，完成后追加一行 `▶ 工具名 · 耗时`。
- ↑/↓ 翻阅最近 100 条输入（命令也记录），输入框底栏还会在模型输出推理时显示思考指示。
- **CLI 完整卡**（`renderDynamicWelcome`）保留给 `npm run chat` 与单栏回退；管道或 `NO_COLOR` 下
  只打印一次静态卡，没有任何 ANSI 转义或动画字形。CLI 没有 `--theme`，用默认深色主题。

### TUI 主题

用 `npm start -- --theme <名>` 在启动时指定，或进界面后用 `/theme <名>` 切换（下一帧生效，
不重开会话）；`/theme list` 查看名册。

| 主题 | 底色 | 说明 |
|---|---|---|
| `dark` | 深 | 默认，通用深底 |
| `light` | 浅 | 白底终端 |
| `mono` | 任意 | 无颜色，只有粗细/斜体/下划线/反白，适合 NO_COLOR 与打印 |
| `nord` | 深 | 冷蓝灰，低饱和 |
| `dracula` | 深 | 紫粉霓虹 |
| `solarized` | 深 | 暖色调经典配色 |
| `github` | 浅 | GitHub 风格浅底 |

主题只换颜色、不改布局，也不影响内容渲染的宽度。新增主题在 `src/tui/ansi.ts` 里按同一组
语义位定义即可，所有方案共用同一组键名。

会话内进行时的命令：`/preset`（名册、`show <id>` 看组成、`switch <id>` 换）、`/theme`（配色名册与切换）、`/history`（消息投影）、
`/events`（事件日志，`request/header` 上会标出用的是哪条 preset）、`/save [名]` / `/sessions` / `/load [名]`（会话存取）、
`/reset`（重开会话）、`exit`。

会话存档写在 `.agent-harness/sessions/`（已 gitignore），恢复时会闭合崩溃遗留的开放轮次，
并沿用日志里记录的 preset、模型与采样参数。长对话会在请求前自动压缩：用一条摘要遮蔽较早消息，
原始事件不删，`/events` 仍可查。

对话默认只显示你的问题和 agent 的回答，`web-search` / `fetch_page` / 抓取库查询等工具过程不出现在对话里；
工具照常执行、答案不受影响，过程被完整记录在事件日志中，排查时用 `/events` 查看。联网查证过的回答末尾会
附一行「来源」链接（放不下时折叠成「…等 N 个来源」），既不刷屏又能核对出处。

## 当库用

```ts
import { Agent, DeepSeekChatClient, runTurn, Scope, SystemPrompt } from './src/index.ts'

const scope = Scope.create({ allow: ['network'] })
scope.registerTool({
  name: 'fetch_page',
  description: '抓取一个网页并返回正文',
  parameters: {
    type: 'object',
    properties: { url: { type: 'string' } },
    required: ['url'],
  },
  permission: 'network',
  execute: async args => {
    const response = await fetch(String(args['url']))
    return await response.text()
  },
})

const agent = new Agent({
  systemPrompt: SystemPrompt.of('你是一个网页抓取助手。'),
  config: { provider: 'deepseek', model: 'deepseek-chat' },
  scope,
})

const result = await runTurn(agent, '抓取 https://example.com 并总结', new DeepSeekChatClient())
console.log(result.status, result.finalText)
console.log(agent.session.events())
```

需要 DeepSeek 凭据时设置 `DEEPSEEK_API_KEY`；没有 Key 时可以用 `MockChatClient` 跑通整条链路，测试就是这样做的。

## 能力集合（preset）

一个 preset = 若干行插件声明 + 展示元数据；声明里只写插件名和 `config`，真正的工具与提示词段落
由目录（`createCatalog`）装配出来，所以「这个 Agent 能看见什么」是数据而不是装配代码里的分支。
出厂五条：`standard`（读写 + 联网 + 抓取库查询）、`research`（只读 + 联网 + 抓取库查询）、
`minimal`（只读，无网络，也查询不到抓取库）、`delegation`（只读 + 子 Agent 委派）、
`deepseek-web`（DeepSeek 服务端内置搜索/读链接，模型 `deepseek-flash`，不挂本地联网工具）。
前两条联网 preset 的 persona 都要求**先 web-search / fetch_page 联网查证**，本地抓取库只作离线兜底或交叉核对，不再优先查。

`chat` 是一条「按需联网」的 preset（示例见 `.agent-harness/presets/chat.json`），能力与 `standard`
相同，但 persona 把联网从默认行为翻成例外：默认直接回答，只有用户明确要最新信息、问题涉及时效性、
或确实不知道答案时才查。两条规则让它兼顾快与准：

- **硬触发**：出现「今天、最新、现在、最近、实时、价格、版本、新闻、天气、比分、排名」等关键词时必须联网查证、不许直接答；
- **先答后标注**：可能过时但非时效的问题直接答，末尾补「如需最新数据我可以联网核实」，把联网与否交给用户。

`deepseek-web` 用 `npm run chat -- --preset deepseek-web` 启动：搜索与读网页都在 DeepSeek 服务端完成，
不需要本地搜索源或额外的联网 Key；使用这个 preset 时**强制模型 `deepseek-flash`**，`--model` /
`DEEPSEEK_MODEL` 对模型的覆盖会被忽略（温度、maxTokens 仍生效）。响应里的引用和读链接
`signature` 会随会话日志原样回传，下一轮才能继续用已读网页；但上下文压缩会遮蔽旧消息，
很长的对话仍可能丢掉较早的 `signature`。内置工具调用单独计费，且由服务端决定是否搜索。

把 JSON 声明放进 `.agent-harness/presets/*.json` 即可新增或按 id 覆盖 preset，
`share/example-preset.json` 是可复制的样例；坏文件会在启动时报出，装配失败的 preset
在名册里标 `broken`，都不会让进程起不来。

三条约束值得单独记住：

- 装配在 `register()` 时就发生，失败只让名册里那一条带上 `broken`，不影响进程启动；
- 每个 preset 一份 `Scope`，对话循环完全共享，换 preset 不动 `runTurn`；
- 只有还没开过轮的会话允许换 preset，preset 标识借用 `request/header` 落进日志（不新增事件类型，
  核心的事件词汇表是封闭集合），因此可以恢复与 fork。

细节见 [`src/plugins/README.md`](src/plugins/README.md)。

## 恢复会话

```ts
const store = new SessionStore()
const session = store.resume(snapshot) // 恢复并关闭崩溃遗留的开放轮次
const agent = new Agent({ /* ... */, session })
await runTurn(agent, '继续', llm)
```

`runTurn` 在开始前也会调用一次 `session.closeOpenTurn()` 兜底；对已经平衡的日志不写入任何事件。

流式回答中途断网/超时/Ctrl+C 时，已吐出的文本会落成一条 `partial` 回答，不会整段丢失；
压缩时被遮蔽的 DeepSeek 服务端工具回显（签名/引用）会挂在 `request/header` 上，请求前插回，
内置联网的页面内容可继续回传。两者都**不新增事件类型**。但持久化仍是显式 `/save` 快照：
`kill -9` 会丢掉上次保存以来的全部内容。

## 元数据爬虫（M1）

[`src/crawler`](src/crawler/) 是一个独立于 core 的受控抓取器：sitemap → `/detail` 详情页 → SQLite。
它只抓 robots.txt 允许的元数据页面，不访问播放页、不下载视频。集数清单也全部来自详情页这一次请求：
JSON-LD 只渲染前 3 集，剩下的从同一页面的 SSR 状态块 `vid_list` 补全，顺序对不上就整份放弃。

```sh
npm run crawl -- --dry-run      # 只抓 sitemap，统计详情页数量
npm run crawl -- --limit 50     # 抓 50 个详情页，写入 data/hongguo.sqlite
```

抓好的库通过 [`src/plugins/crawler`](src/plugins/crawler/) 开成两个只读工具
（`crawl_status`、`search_series`）挂进 `standard` 与 `research`，agent 因此能回答
「库里有多少部剧」「某部剧多少集」这类问题；数据库以 `readOnly` 打开，工具本身不写库也不联网。

`share/sample.sqlite` 是从一次 200 部的抓取里等距抽 20 部、`VACUUM` 压缩后随仓库发布的数据，
只含 robots.txt 允许抓取页面的元数据，不含播放内容。它在 `data/hongguo.sqlite` 不存在时才生效，
并且结果里会写明「这是示例库、不是全量」。

抓取边界、表结构与限制见 [`src/crawler/README.md`](src/crawler/README.md)。

## 有意省略的能力

这份实现的目的是把主流程压到可以完整读懂。以下能力**没有**实现，按需再接：

- Cordis 插件/依赖注入、Agent 注册表与 factory、生命周期 scope；
- 常驻驱动器和 inbox（`followup` / `steer` / `inject`）；
- 完整 JSON Schema 校验、审批与沙箱（工具已支持可选并发与单次超时）；
- 工具输出 spill（上下文已有基于消息面和 token 估算的压缩，工具输出仍按固定字符数截断）；
- 子 Agent 继承父会话事件日志（当前子 Agent 是独立新会话，结果以文本回灌）；
- 子 Agent 的可见性层级与挂载审计。

模型重试与退避、会话磁盘持久化、preset 磁盘加载、子 Agent 委派都已实现，见前文。

## 开发

需要 Node 22.18 及以上：测试与入口都直接执行 `.ts`（原生类型擦除）。`chat`/`tui`/`crawl` 三条命令都带
`--import ./src/preflight.mjs`，版本不够时先打印"需要 Node ≥ 22.18"再退出，不会丢一屏
`ERR_UNKNOWN_FILE_EXTENSION` 给你猜。

```sh
npm test        # node --test "test/*.test.ts"，覆盖 core 各模块、preset 装配、爬虫与 TUI 渲染
npm run typecheck
```

## 许可

MIT，见 [LICENSE](LICENSE)。上游 deepseek-harness 同为 MIT，其版权声明保留在 LICENSE 中。
