# 红果短剧元数据爬虫（M1）

M1 只做**元数据**：读取 sitemap，抓取 `/detail` 详情页，写入 SQLite。

## 合规边界

站点的 `robots.txt` 明确禁止 `/player/*/*`、`/series/`、`/query/` 及若干分类查询参数。
因此本目录：

- 只访问 `/robots.txt`、sitemap 和 sitemap 中列出的 `/detail?series_id=...` 页面；
- **不访问 `/player/` 下的播放页**。集数清单全部来自详情页这一次请求的 HTML：
  JSON-LD 渲染出的前几集，加上同一页面里 SSR 状态块 `_ROUTER_DATA` 的 `vid_list`；
  库里存的 `https://.../player/<series_id>/<集数ID>` 是拼出来的元数据，从来不是请求过的地址；
- **不下载视频**，也没有任何绕过签名 URL、DRM、验证码或反爬逻辑；
- 使用诚实的 User-Agent，默认每秒 1 个请求，并遵守 `Crawl-delay`。

视频下载（M3）只有在获得站点授权或官方 API 后才考虑接入。

## 用法

```sh
npm run crawl -- --dry-run          # 只抓 robots 与 sitemap，统计详情页数量
npm run crawl -- --limit 50         # 抓 50 个详情页，写入 data/hongguo.sqlite
npm run crawl -- --limit 0 --rate 1 # 抓完 sitemap 中的全部详情页
```

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--db` | `data/hongguo.sqlite` | SQLite 文件 |
| `--sitemap` | `https://hongguoduanju.com/seo-important.xml` | 详情页清单 |
| `--limit` | `50` | 本次最多处理的详情页数，`0` 为不限 |
| `--rate` | `1` | 每秒请求数 |
| `--retries` | `2` | 单次请求失败后的重试次数 |
| `--max-attempts` | `3` | 单个 URL 的最大尝试次数 |
| `--dry-run` | 关 | 只抓 sitemap，不写数据库 |

## 模块

| 文件 | 职责 |
|---|---|
| [`policy.ts`](policy.ts) | 域名白名单、robots 解析、每主机限速 |
| [`fetch.ts`](fetch.ts) | 受控 HTTP：robots 检查、限速、重试、重定向、大小/类型/超时限制 |
| [`sitemap.ts`](sitemap.ts) | 解析 `<loc>`，只保留站内详情页 |
| [`extract.ts`](extract.ts) | 合并 JSON-LD `TVSeries`/`TVSeason`、播放链接与 SSR `vid_list`，抽取元数据 |
| [`state.ts`](state.ts) | SQLite 队列与剧集/集数存储，支持只读打开与标题检索 |
| [`crawl.ts`](crawl.ts) | 把上述模块串成一次抓取 |
| [`args.ts`](args.ts) / [`cli.ts`](cli.ts) | 命令行参数与入口 |
| [`errors.ts`](errors.ts) | 稳定错误码 |

## 队列状态

`urls.status`：`pending → running → done | failed`。

- 进程启动时把遗留的 `running` 放回 `pending`，崩溃后可以继续；
- 失败按指数退避重新排队（5s、10s、20s…，上限 5 分钟），第 3 次失败转为 `failed`；
- `priority` 越大越先处理，同优先级按入队顺序。

## 表结构

| 表 | 内容 |
|---|---|
| `urls` | 详情页队列：状态、尝试次数、下次可抓时间、最后错误 |
| `series` | 剧集：标题、简介、封面、演员、类型、规范 URL、原始抽取 JSON |
| `episodes` | 详情页给出的集数顺序、可选集数 ID 与播放页 URL（`known`，不表示可播放） |
| `assets` | M3 预留：视频地址、本地路径、大小、sha256 |

## 给 agent 用

抓取进程与 agent 内核分开：`src/app/plugins/crawler/` 把这份 SQLite 开成两个只读工具
（`crawl_status`、`search_series`），以 `readOnly` 方式打开数据库——不建表、不写入、不联网，
也绝不顺手建一个空库。工具通过 preset 目录挂进 `standard` 与 `research`。

读哪个库由 `resolveCrawlerDb` 决定，优先级是声明里的 `dbPath` > `data/hongguo.sqlite` >
`share/sample.sqlite`：显式给了 `dbPath` 就读不到就报错，不悄悄换文件；走默认位置而文件不存在
（刚 clone 下来还没爬过）时才退回仓库自带的示例库，并且结果末尾会写明「这是示例库、不是全量」。

示例库怎么来的：对一次 200 部的抓取结果 `VACUUM INTO` 出副本，按抓取顺序等距留 20 部
（65 集到 1000 集都有），删掉其余 `series` / `episodes` 与不属于这 20 部的 `detail` 队列行，
再 `VACUUM` 压到 1.1 MB。里面只有 robots.txt 允许的页面上的元数据，没有任何播放内容，
`urls` 表里也不留待抓项——免得别人以为克隆完还得接着爬。

## 测试

```sh
node --test test/crawler.test.ts test/crawler-tools.test.ts
npm run typecheck
```

测试全部离线：`fetchImpl`、时钟、`sleep` 和存储都可注入，覆盖 robots、限速、重试、
大小上限、重定向、sitemap 过滤、JSON-LD 与 `vid_list` 抽取、队列退避与端到端入库；
工具那组用临时 SQLite 文件喂数据，另有一条只读校验 `share/sample.sqlite` 本身
（读得开、每部剧都有集数清单、不带待抓项），免得示例库烂在仓库里没人发现；
都不碰 `data/` 下的真实库。

## 已知限制

- 不跟随 sitemap index（只读站点给出的单个详情页 sitemap）；
- 详情页的 JSON-LD 只渲染 `accessible_episode_cnt`（站点固定 3）集，完整集数清单来自同一页面
  的 SSR `vid_list`；两者顺序对不上或 `vid_list` 长度不等于 `episode_cnt` 时整体放弃补全，
  只留已渲染的那几集，宁少不错；
- 详情页有两种 JSON-LD 模板（`TVSeries` 直挂字段 / `TVSeason` 挂字段），抽取时按优先级合并；
- `_ROUTER_DATA` 是页面框架的内部结构，路由键名会随版本变，所以只按 `series_id` 认结构不认键名；
- 不做增量判断，重复抓取会覆盖 `series` 并保留已有集数状态；
- 单进程、串行抓取；`fetch.ts` 的限速器本身支持并发调用，但 M1 不需要。
