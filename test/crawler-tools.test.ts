/**
 * 爬虫只读工具的测试。
 *
 * 全程离线：数据写进临时 SQLite 文件，断言工具只是把那份数据读出来，
 * 既不联网也不改库。
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createCrawlerTools, resolveCrawlerDb, SAMPLE_DB_PATH } from '../src/app/plugins/crawler/index.ts'
import { DEFAULT_DB_PATH } from '../src/crawler/crawl.ts'
import type { ExtractedSeries } from '../src/crawler/extract.ts'
import { CrawlStore } from '../src/crawler/state.ts'
import type { ToolDefinition } from '../src/app/core/tools/index.ts'

const HOST = 'hongguoduanju.com'
const CONTEXT = { callId: 'c1', sessionId: 's1' }

/** 造一部剧的抽取结果。 */
function makeSeries(episodeCount: number, storedCount = episodeCount): ExtractedSeries {
  return {
    seriesId: '77',
    title: '万妖图录传第一季',
    description: '以妖血为墨、百妖谱为卷。'.repeat(20),
    episodeCount,
    actors: [],
    genres: ['玄幻', '穿越'],
    canonicalUrl: `https://${HOST}/detail?series_id=77`,
    episodes: Array.from({ length: storedCount }, (_, index) => ({
      ordinal: index + 1,
      ...(index === 0 ? {} : { episodeId: `88${index}` }),
      url: index === 0 ? `https://${HOST}/player/77` : `https://${HOST}/player/77/88${index}`,
    })),
  }
}

/** 在临时目录里建一个有数据的库，用完即删。 */
async function withDb<T>(make: (file: string) => T, episodeCount = 81, storedCount = episodeCount): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-harness-crawler-'))
  const file = join(dir, 'crawl.sqlite')
  const store = new CrawlStore(file)
  try {
    store.enqueue(`https://${HOST}/detail?series_id=77`, 'detail')
    store.upsertSeries(makeSeries(episodeCount, storedCount), `https://${HOST}/detail?series_id=77`)
    return await make(file)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

/** 取工具。 */
function toolOf(dbPath: string, name: string): ToolDefinition {
  const found = createCrawlerTools({ dbPath }).find(tool => tool.name === name)
  assert.ok(found, `没有工具 ${name}`)
  return found
}

test('crawl_status：读出队列与入库量，只要读文件权限', async () => {
  const tools = createCrawlerTools({ dbPath: 'x.sqlite' })
  assert.deepEqual(
    tools.map(tool => `${tool.name}:${tool.permission}`),
    ['crawl_status:filesystem-read', 'search_series:filesystem-read'],
  )

  await withDb(async file => {
    const text = String(await toolOf(file, 'crawl_status').execute({}, CONTEXT))
    assert.ok(text.includes(file), text)
    assert.ok(text.includes('待抓 1 · 失败 0 · 已完成 0'), text)
    assert.ok(text.includes('剧集 1 部 · 集数清单 81 条'), text)
  })
})

test('search_series：按标题模糊命中，通配符按字面处理', async () => {
  await withDb(async file => {
    const tool = toolOf(file, 'search_series')
    const hit = String(await tool.execute({ query: '万妖' }, CONTEXT))
    assert.ok(hit.startsWith('匹配 1 部：'), hit)
    assert.ok(hit.includes('万妖图录传第一季 — 站点标称 81 集，清单 81 条 · series_id=77'), hit)

    // 留空 = 最近入库的顺序。
    assert.ok(String(await tool.execute({}, CONTEXT)).startsWith('匹配 1 部：'))

    assert.match(String(await tool.execute({ query: '没这部' }, CONTEXT)), /标题里没有匹配「没这部」的剧/)
    // `%` 是 LIKE 的通配符，转义后按字面匹配，所以不该命中任何标题。
    assert.match(String(await tool.execute({ query: '万妖%' }, CONTEXT)), /标题里没有匹配「万妖%」的剧/)
  })
})

test('search_series：按 series_id 取详情，集数清单按 limit 截断', async () => {
  await withDb(async file => {
    const tool = toolOf(file, 'search_series')
    const head = String(await tool.execute({ series_id: '77', limit: 3 }, CONTEXT))
    assert.ok(head.includes('series_id：77'), head)
    assert.ok(head.includes('标签：玄幻、穿越'), head)
    assert.ok(head.includes('第1集 https://hongguoduanju.com/player/77'), head)
    assert.ok(head.includes('第3集 '), head)
    assert.ok(!head.includes('第4集 '), head)
    assert.ok(head.includes('其余 78 集未列出'), head)
    assert.ok(head.includes('播放地址只是元数据，禁止抓取'), head)

    const full = String(await tool.execute({ series_id: '77' }, CONTEXT))
    assert.ok(full.includes('列出前 10 集'), full)
    assert.ok(full.includes('其余 71 集未列出'), full)

    assert.match(String(await tool.execute({ series_id: '999' }, CONTEXT)), /库里没有 series_id=999 的剧/)
  })
})

test('search_series：站点标称与已入库清单不一致时点出来', async () => {
  await withDb(
    async file => {
      const detail = String(await toolOf(file, 'search_series').execute({ series_id: '77' }, CONTEXT))
      assert.ok(detail.includes('注意：站点标称 81 集，清单只有 43 条。'), detail)
    },
    81,
    43,
  )
})

test('库还不存在时报错指向 npm run crawl，并且不会顺手建文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-harness-crawler-'))
  const missing = join(dir, 'nope.sqlite')
  try {
    await assert.rejects(
      () => Promise.resolve(toolOf(missing, 'crawl_status').execute({}, CONTEXT)),
      /读不到抓取数据库.*先跑一次 npm run crawl/,
    )
    assert.equal(existsSync(missing), false, '只读工具不该把数据文件建出来')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveCrawlerDb：显式指定的路径优先，读不到也不换文件', () => {
  // 只有示例库存在：显式给了 dbPath 就不该悄悄改用示例库，否则测试与排错都会被误导。
  const exists = (path: string) => path === SAMPLE_DB_PATH
  assert.deepEqual(
    resolveCrawlerDb({ dbPath: 'nope.sqlite' }, exists),
    { dbPath: 'nope.sqlite', usingSample: false },
  )
})

test('resolveCrawlerDb：默认库在就用默认库，不在才退示例库，两处都没有时报默认库', () => {
  const both = new Set([DEFAULT_DB_PATH, SAMPLE_DB_PATH])
  const onlySample = new Set([SAMPLE_DB_PATH])
  const neither = new Set<string>()
  const exists = (set: Set<string>) => (path: string) => set.has(path)

  assert.deepEqual(
    resolveCrawlerDb({}, exists(both)),
    { dbPath: DEFAULT_DB_PATH, usingSample: false },
    '自己爬出来的库优先',
  )
  assert.deepEqual(
    resolveCrawlerDb({}, exists(onlySample)),
    { dbPath: SAMPLE_DB_PATH, usingSample: true },
    '刚 clone 时用示例库',
  )
  assert.deepEqual(
    resolveCrawlerDb({}, exists(neither)),
    { dbPath: DEFAULT_DB_PATH, usingSample: false },
    '两处都没有就指向该爬出来的那个位置',
  )
})

test('示例库随仓库可用：读得开、有剧有集数，且不带着半截队列', async () => {
  const store = new CrawlStore(SAMPLE_DB_PATH, { readOnly: true })
  try {
    const stats = store.stats()
    assert.ok(stats.series > 0, `示例库里应该有剧，实际 ${stats.series}`)
    assert.ok(stats.episodes > 0, `示例库里应该有集数清单，实际 ${stats.episodes}`)
    assert.equal(stats.urls.pending, 0, '示例库不该带待抓队列')

    // 每部剧都该有集数清单，否则 agent 只会回答“有这部”却答不出多少集。
    for (const row of store.searchSeries({ limit: stats.series })) {
      assert.ok(row.storedEpisodes > 0, `${row.title} 没有集数清单`)
    }

    const first = store.searchSeries({ limit: 1 })[0]
    assert.ok(first !== undefined, '示例库查不出任何剧')
    const detail = store.getSeries(first.seriesId)
    assert.ok(detail !== undefined && detail.episodes.length === first.storedEpisodes, '清单条数与详情对不上')
    assert.ok(detail.episodes.every(episode => episode.url.startsWith('https://')), '集数地址应是完整链接')
  } finally {
    store.close()
  }
})

test('不带配置时工具总能读到某个库：clone 后第一次调用就有数据', async () => {
  const status = createCrawlerTools().find(tool => tool.name === 'crawl_status')
  assert.ok(status !== undefined)
  const text = String(await status.execute({}, CONTEXT))
  const expected = resolveCrawlerDb({}, existsSync)
  assert.ok(text.includes(expected.dbPath), text)
  if (expected.usingSample) assert.ok(text.includes('示例库'), text)
})
