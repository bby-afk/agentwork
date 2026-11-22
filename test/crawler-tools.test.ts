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

import { createCrawlerTools } from '../src/app/plugins/crawler/index.ts'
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
