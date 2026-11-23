import test from 'node:test'
import assert from 'node:assert/strict'

import { parseArgs } from '../src/crawler/args.ts'
import { crawlMetadata } from '../src/crawler/crawl.ts'
import { extractSeries } from '../src/crawler/extract.ts'
import { HttpClient, type FetchLike } from '../src/crawler/fetch.ts'
import { parseAllowedUrl, parseRobots, RateLimiter } from '../src/crawler/policy.ts'
import { filterDetailUrls, parseSitemapLocs } from '../src/crawler/sitemap.ts'
import { CrawlStore } from '../src/crawler/state.ts'

const HOST = 'hongguoduanju.com'
const UA = 'agent-harness-crawler/0.1 (+metadata-only)'

/** 构造一个带 Content-Type 的响应。 */
function response(
  body: string,
  options: { status?: number; contentType?: string } = {},
): Response {
  return new Response(body, {
    status: options.status ?? 200,
    headers: { 'content-type': options.contentType ?? 'text/html; charset=utf-8' },
  })
}

/** 按 pathname + search 路由的假 fetch；每个路由返回全新 Response。 */
function routeFetch(
  routes: ReadonlyMap<string, () => Response>,
  seen: string[] = [],
): FetchLike {
  return async input => {
    const key = `${input.pathname}${input.search}`
    seen.push(key)
    const route = routes.get(key)
    if (route === undefined) {
      return response('missing', { status: 404, contentType: 'text/plain' })
    }
    return route()
  }
}

/** 测试用详情页 HTML。 */
function detailPage(seriesId: string, title: string, episodeId: string): string {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'TVSeries',
    name: title,
    description: `${title}的简介`,
    image: `https://${HOST}/cover/${seriesId}.jpg`,
    numberOfEpisodes: 1,
    actor: ['演员甲'],
    genre: ['短剧'],
  }
  return `<!doctype html><html><head>
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
</head><body>
<a href="/player/${seriesId}/${episodeId}">第1集</a>
</body></html>`
}

test('robots：允许详情页，拒绝播放页与受限路径', () => {
  const robots = parseRobots(`
User-agent: *
Disallow: /player/*/*
Disallow: /series/
Disallow: /query/
Allow: /detail
Crawl-delay: 2
`)
  assert.equal(robots.isAllowed('/detail?series_id=1', UA), true)
  assert.equal(robots.isAllowed('/player/1/2', UA), false)
  assert.equal(robots.isAllowed('/series/123', UA), false)
  assert.equal(robots.isAllowed('/query/abc', UA), false)
  assert.equal(robots.crawlDelayMs(UA), 2000)
})

test('robots：最长匹配优先，同长度 Allow 优先', () => {
  const robots = parseRobots(`
User-agent: *
Disallow: /player/
Allow: /player/public/
Disallow: /tie
Allow: /tie
`)
  assert.equal(robots.isAllowed('/player/1/2', UA), false)
  assert.equal(robots.isAllowed('/player/public/1', UA), true)
  assert.equal(robots.isAllowed('/tie', UA), true)
  assert.equal(robots.isAllowed('/detail?series_id=1', UA), true)
})

test('robots：使用最具体的 User-Agent 组，缺少时退回 *', () => {
  const robots = parseRobots(`
User-agent: agent-harness-crawler
Disallow: /detail

User-agent: *
Allow: /
`)
  assert.equal(robots.isAllowed('/detail?series_id=1', UA), false)
  assert.equal(robots.isAllowed('/detail?series_id=1', 'other-bot/1.0'), true)
  assert.equal(robots.isAllowed('/player/1/2', UA), true)
})

test('RateLimiter：同一主机按间隔排队，不同主机互不影响', async () => {
  let now = 0
  const sleeps: number[] = []
  const limiter = new RateLimiter({
    intervalMs: 1000,
    now: () => now,
    sleep: async ms => {
      sleeps.push(ms)
      now += ms
    },
  })

  await limiter.wait('a.example')
  await limiter.wait('a.example')
  assert.deepEqual(sleeps, [1000])

  await limiter.wait('b.example')
  assert.deepEqual(sleeps, [1000])

  await limiter.wait('a.example', 5000)
  assert.deepEqual(sleeps, [1000, 1000])
})

test('parseAllowedUrl：只接受白名单主机上的 https 默认端口', () => {
  assert.equal(
    parseAllowedUrl(`https://${HOST}/detail?series_id=1`, [HOST]).href,
    `https://${HOST}/detail?series_id=1`,
  )
  for (const raw of [
    `http://${HOST}/detail?series_id=1`,
    'https://evil.example/detail?series_id=1',
    `https://user:pass@${HOST}/detail?series_id=1`,
    `https://${HOST}:8443/detail?series_id=1`,
  ]) {
    assert.throws(() => parseAllowedUrl(raw, [HOST]), { code: 'URL_NOT_ALLOWED' })
  }
})

test('sitemap：解析 loc、解码实体、只保留详情页', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://${HOST}/detail?series_id=1&amp;from=sitemap</loc></url>
  <url><loc>https://${HOST}/detail?series_id=1&amp;from=sitemap</loc></url>
  <url><loc>https://${HOST}/player/1/2</loc></url>
  <url><loc>https://evil.example/detail?series_id=2</loc></url>
</urlset>`

  const locs = parseSitemapLocs(xml)
  assert.equal(locs.length, 3)
  assert.deepEqual(filterDetailUrls(locs), [`https://${HOST}/detail?series_id=1&from=sitemap`])
})

test('extractSeries：读取 JSON-LD 与播放链接，忽略其他剧集', () => {
  const html = `<!doctype html><html><head>
<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebSite', name: '红果短剧' },
      {
        '@type': 'TVSeries',
        '@id': `https://${HOST}/detail?series_id=42`,
        name: '测试剧',
        description: '简介',
        image: [{ '@type': 'ImageObject', url: 'https://img.example/cover.jpg' }],
        numberOfEpisodes: '2',
        actor: [{ '@type': 'Person', name: '演员甲' }, '演员乙'],
        genre: ['短剧', '都市'],
        datePublished: '2025-01-01',
      },
    ],
  })}</script>
</head><body>
<a href="/player/42/1001">第1集</a>
<a href="/player/42/1002">第2集</a>
<a href="/player/42/1001">重复</a>
<a href="/player/99/2001">别的剧</a>
</body></html>`

  const record = extractSeries(html, `https://${HOST}/detail?series_id=42`)
  assert.ok(record)
  assert.equal(record.seriesId, '42')
  assert.equal(record.title, '测试剧')
  assert.equal(record.coverUrl, 'https://img.example/cover.jpg')
  assert.equal(record.episodeCount, 2)
  assert.deepEqual(record.actors, ['演员甲', '演员乙'])
  assert.deepEqual(record.genres, ['短剧', '都市'])
  assert.deepEqual(record.episodes, [
    { ordinal: 1, episodeId: '1001', url: `https://${HOST}/player/42/1001` },
    { ordinal: 2, episodeId: '1002', url: `https://${HOST}/player/42/1002` },
  ])
  assert.equal(record.canonicalUrl, `https://${HOST}/detail?series_id=42`)

  assert.equal(extractSeries('<html><body>没有结构化数据</body></html>', `https://${HOST}/detail?series_id=1`), undefined)
})

test('extractSeries：多季模板从 TVSeason 取字段，第 1 集可以没有独立 ID', () => {
  const pageUrl = `https://${HOST}/detail?series_id=77`
  const html = `<!doctype html><html><head>
<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'TVSeries',
        '@id': `https://${HOST}/#series-group-77`,
        containsSeason: [{ '@id': `${pageUrl}#season` }],
      },
      {
        '@type': 'TVSeason',
        '@id': `${pageUrl}#season`,
        url: pageUrl,
        name: '多季剧第一季',
        description: '多季模板简介',
        numberOfEpisodes: 81,
        episode: [
          { '@type': 'TVEpisode', episodeNumber: 1, url: `https://${HOST}/player/77` },
          { '@type': 'TVEpisode', episodeNumber: 2, url: `https://${HOST}/player/77/8802` },
        ],
      },
      { '@type': 'WebPage', name: '多季剧第一季' },
    ],
  })}</script>
</head><body>
<a href="/player/77">第1集</a>
<a href="/player/77/8802">第2集</a>
<a href="/player/77/8803">第3集</a>
</body></html>`

  const record = extractSeries(html, pageUrl)
  assert.ok(record)
  assert.equal(record.title, '多季剧第一季')
  assert.equal(record.description, '多季模板简介')
  assert.equal(record.episodeCount, 81)
  assert.deepEqual(record.episodes, [
    { ordinal: 1, url: `https://${HOST}/player/77` },
    { ordinal: 2, episodeId: '8802', url: `https://${HOST}/player/77/8802` },
    { ordinal: 3, episodeId: '8803', url: `https://${HOST}/player/77/8803` },
  ])
})

/**
 * 造一页真实形态的详情页：JSON-LD 只渲染前 3 集，SSR 状态块里挂着全集数清单。
 * @param vidList - 写进 `seriesDetail.vid_list` 的集数 ID。
 * @param episodeCnt - 写进 `seriesDetail.episode_cnt` 的全集数。
 */
function pageWithSsr(seriesId: string, vidList: readonly string[], episodeCnt: number): string {
  const ssr = {
    loaderData: {
      detail_page: {
        seriesDetail: { series_id: seriesId, episode_cnt: episodeCnt, accessible_episode_cnt: 3, vid_list: vidList },
      },
      // 推荐位上的另一部剧，用来验证不会误取别人的 vid_list。
      recommendation_page: {
        seriesDetail: { series_id: '9999', episode_cnt: 200, vid_list: ['1', '2', '3'] },
      },
    },
  }
  return `<!doctype html><html><head>
<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'TVSeason',
        url: `https://${HOST}/detail?series_id=${seriesId}`,
        name: '只渲染三集',
        numberOfEpisodes: episodeCnt,
        episode: [
          { '@type': 'TVEpisode', episodeNumber: 1, url: `https://${HOST}/player/${seriesId}` },
          { '@type': 'TVEpisode', episodeNumber: 2, url: `https://${HOST}/player/${seriesId}/8802` },
          { '@type': 'TVEpisode', episodeNumber: 3, url: `https://${HOST}/player/${seriesId}/8803` },
        ],
      },
    ],
  })}</script>
<script async data-script-src="modern-inline">_ROUTER_DATA = ${JSON.stringify(ssr)};</script>
</head><body><a href="/player/${seriesId}">第1集</a></body></html>`
}

test('extractSeries：用 SSR 的 vid_list 补全详情页没渲染的集数', () => {
  const vids = ['8801', '8802', '8803', '8804', '8805']
  const record = extractSeries(pageWithSsr('77', vids, 5), `https://${HOST}/detail?series_id=77`)
  assert.ok(record)
  assert.equal(record.episodeCount, 5)
  assert.deepEqual(record.episodes, [
    { ordinal: 1, url: `https://${HOST}/player/77` },
    { ordinal: 2, episodeId: '8802', url: `https://${HOST}/player/77/8802` },
    { ordinal: 3, episodeId: '8803', url: `https://${HOST}/player/77/8803` },
    { ordinal: 4, episodeId: '8804', url: `https://${HOST}/player/77/8804` },
    { ordinal: 5, episodeId: '8805', url: `https://${HOST}/player/77/8805` },
  ])
})

test('extractSeries：vid_list 的顺序或集数对不上时宁可不补', () => {
  // 第 2 集的 ID 与 JSON-LD 不符：位置映射不可信，整份 vid_list 作废。
  const skewed = extractSeries(
    pageWithSsr('77', ['8801', '8902', '8803', '8804'], 4),
    `https://${HOST}/detail?series_id=77`,
  )
  assert.ok(skewed)
  assert.deepEqual(skewed.episodes.map(episode => episode.ordinal), [1, 2, 3])

  // vid_list 长度与 episode_cnt 不符：同样不用。
  const short = extractSeries(pageWithSsr('77', ['8801', '8802', '8803'], 99), `https://${HOST}/detail?series_id=77`)
  assert.ok(short)
  assert.deepEqual(short.episodes.map(episode => episode.ordinal), [1, 2, 3])
})

test('CrawlStore：入队去重、认领、完成与统计', () => {
  const store = new CrawlStore(':memory:')
  try {
    const url = `https://${HOST}/detail?series_id=1`
    assert.equal(store.enqueue(url, 'detail'), true)
    assert.equal(store.enqueue(url, 'detail'), false)

    const claimed = store.claimNext(0)
    assert.deepEqual(claimed, { url, kind: 'detail', attempts: 0 })
    assert.equal(store.claimNext(0), undefined)

    store.markDone(url, 0)
    assert.deepEqual(store.stats().urls, { pending: 0, running: 0, done: 1, failed: 0 })
  } finally {
    store.close()
  }
})

test('CrawlStore：失败按指数退避重试，达到上限转为 failed', () => {
  const store = new CrawlStore(':memory:')
  try {
    const url = `https://${HOST}/detail?series_id=2`
    store.enqueue(url, 'detail')

    assert.ok(store.claimNext(0))
    store.markFailed(url, 'TIMEOUT', 0, 3)
    assert.equal(store.stats().urls.pending, 1)
    assert.equal(store.claimNext(4_999), undefined)

    const second = store.claimNext(5_000)
    assert.equal(second?.attempts, 1)
    store.markFailed(url, 'TIMEOUT', 5_000, 3)
    assert.equal(store.claimNext(14_999), undefined)

    const third = store.claimNext(15_000)
    assert.equal(third?.attempts, 2)
    store.markFailed(url, 'TIMEOUT', 15_000, 3)

    assert.deepEqual(store.stats().urls, { pending: 0, running: 0, done: 0, failed: 1 })
    assert.equal(store.claimNext(10 * 60_000), undefined)
  } finally {
    store.close()
  }
})

test('CrawlStore：写入剧集与集数，重复抓取保留旧集数', () => {
  const store = new CrawlStore(':memory:')
  try {
    const record = {
      seriesId: '42',
      title: '测试剧',
      description: '简介',
      coverUrl: 'https://img.example/cover.jpg',
      episodeCount: 2,
      actors: ['演员甲'],
      genres: ['短剧'],
      episodes: [
        { ordinal: 1, episodeId: '1001', url: `https://${HOST}/player/42/1001` },
        { ordinal: 2, episodeId: '1002', url: `https://${HOST}/player/42/1002` },
      ],
      canonicalUrl: `https://${HOST}/detail?series_id=42`,
    }
    store.upsertSeries(record, `${record.canonicalUrl}&from=sitemap`, 123)

    const stored = store.getSeries('42')
    assert.ok(stored)
    assert.equal(stored.title, '测试剧')
    assert.equal(stored.updatedAt, 123)
    assert.deepEqual(stored.episodes, record.episodes)
    assert.equal(store.stats().series, 1)
    assert.equal(store.stats().episodes, 2)

    store.upsertSeries({ ...record, title: '新标题', episodes: [record.episodes[0]!] }, record.canonicalUrl, 456)
    assert.equal(store.getSeries('42')?.title, '新标题')
    assert.equal(store.getSeries('42')?.updatedAt, 456)
    assert.equal(store.stats().episodes, 2)
  } finally {
    store.close()
  }
})

test('HttpClient：robots 禁止的路径不会发出请求', async () => {
  const seen: string[] = []
  const routes = new Map<string, () => Response>([
    ['/robots.txt', () => response('User-agent: *\nDisallow: /detail\n', { contentType: 'text/plain' })],
  ])
  const client = new HttpClient({
    fetchImpl: routeFetch(routes, seen),
    rateLimiter: new RateLimiter({ intervalMs: 0, sleep: async () => {} }),
  })

  await assert.rejects(client.fetchText(`https://${HOST}/detail?series_id=1`, 'html'), {
    code: 'ROBOTS_DISALLOWED',
  })
  assert.deepEqual(seen, ['/robots.txt'])
})

test('HttpClient：robots.txt 只抓一次，404 时允许抓取', async () => {
  const seen: string[] = []
  const routes = new Map<string, () => Response>([
    ['/robots.txt', () => response('', { status: 404, contentType: 'text/plain' })],
    ['/a', () => response('a', { contentType: 'text/html' })],
    ['/b', () => response('b', { contentType: 'text/html' })],
  ])
  const client = new HttpClient({
    fetchImpl: routeFetch(routes, seen),
    rateLimiter: new RateLimiter({ intervalMs: 0, sleep: async () => {} }),
  })

  assert.equal((await client.fetchText(`https://${HOST}/a`, 'html')).text, 'a')
  assert.equal((await client.fetchText(`https://${HOST}/b`, 'html')).text, 'b')
  assert.deepEqual(seen, ['/robots.txt', '/a', '/b'])
})

test('HttpClient：5xx 按退避重试，成功后返回', async () => {
  let attempts = 0
  const client = new HttpClient({
    robots: false,
    retries: 1,
    sleep: async () => {},
    rateLimiter: new RateLimiter({ intervalMs: 0, sleep: async () => {} }),
    fetchImpl: async () => {
      attempts += 1
      return attempts === 1
        ? response('boom', { status: 500, contentType: 'text/plain' })
        : response('ok', { contentType: 'text/plain' })
    },
  })

  const result = await client.fetchText(`https://${HOST}/seo-important.xml`, 'xml')
  assert.equal(result.text, 'ok')
  assert.equal(attempts, 2)
})

test('HttpClient：超过响应体上限时中断', async () => {
  const client = new HttpClient({
    robots: false,
    maxBytes: 4,
    rateLimiter: new RateLimiter({ intervalMs: 0, sleep: async () => {} }),
    fetchImpl: async () => response('hello world', { contentType: 'text/plain' }),
  })

  await assert.rejects(client.fetchText(`https://${HOST}/robots.txt`, 'text'), {
    code: 'RESPONSE_TOO_LARGE',
  })
})

test('HttpClient：拒绝白名单外主机与不符合预期的 Content-Type', async () => {
  const client = new HttpClient({
    robots: false,
    rateLimiter: new RateLimiter({ intervalMs: 0, sleep: async () => {} }),
    fetchImpl: async () => response('<html></html>', { contentType: 'text/html' }),
  })

  await assert.rejects(client.fetchText('https://evil.example/detail?series_id=1', 'html'), {
    code: 'URL_NOT_ALLOWED',
  })
  await assert.rejects(client.fetchText(`https://${HOST}/seo-important.xml`, 'xml'), {
    code: 'UNEXPECTED_CONTENT_TYPE',
  })
})

test('HttpClient：跟随重定向并返回最终地址', async () => {
  const routes = new Map<string, () => Response>([
    [
      '/old',
      () => new Response(null, { status: 301, headers: { location: '/detail?series_id=1' } }),
    ],
    ['/detail?series_id=1', () => response('ok', { contentType: 'text/html' })],
  ])
  const client = new HttpClient({
    robots: false,
    rateLimiter: new RateLimiter({ intervalMs: 0, sleep: async () => {} }),
    fetchImpl: routeFetch(routes),
  })

  const result = await client.fetchText(`https://${HOST}/old`, 'html')
  assert.equal(result.text, 'ok')
  assert.equal(result.url, `https://${HOST}/detail?series_id=1`)
})

test('crawlMetadata：从 sitemap 抓详情页并入库，不访问播放页', async () => {
  const seen: string[] = []
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://${HOST}/detail?series_id=1</loc></url>
  <url><loc>https://${HOST}/detail?series_id=2</loc></url>
  <url><loc>https://${HOST}/player/1/9001</loc></url>
</urlset>`

  const routes = new Map<string, () => Response>([
    ['/robots.txt', () => response('User-agent: *\nAllow: /\n', { contentType: 'text/plain' })],
    ['/seo-important.xml', () => response(sitemap, { contentType: 'application/xml' })],
    ['/detail?series_id=1', () => response(detailPage('1', '第一剧', '9001'), { contentType: 'text/html' })],
    ['/detail?series_id=2', () => response(detailPage('2', '第二剧', '9002'), { contentType: 'text/html' })],
  ])
  const client = new HttpClient({
    fetchImpl: routeFetch(routes, seen),
    rateLimiter: new RateLimiter({ intervalMs: 0, sleep: async () => {} }),
    retries: 0,
  })
  const store = new CrawlStore(':memory:')
  const lines: string[] = []

  try {
    const summary = await crawlMetadata({
      store,
      client,
      limit: 10,
      log: line => lines.push(line),
    })

    assert.equal(summary.enqueued, 2)
    assert.equal(summary.processed, 2)
    assert.equal(summary.saved, 2)
    assert.equal(summary.failed, 0)
    assert.deepEqual(summary.stats?.urls, { pending: 0, running: 0, done: 2, failed: 0 })
    assert.equal(summary.stats?.series, 2)
    assert.equal(summary.stats?.episodes, 2)

    assert.equal(store.getSeries('2')?.title, '第二剧')
    assert.equal(store.getSeries('1')?.sourceUrl, `https://${HOST}/detail?series_id=1`)
    assert.ok(!seen.some(path => path.startsWith('/player/')))
    assert.equal(lines.filter(line => line.startsWith('saved ')).length, 2)
  } finally {
    store.close()
  }
})

test('crawlMetadata：dry-run 只读 sitemap，不抓详情页', async () => {
  const seen: string[] = []
  const sitemap = `<urlset><url><loc>https://${HOST}/detail?series_id=1</loc></url></urlset>`
  const routes = new Map<string, () => Response>([
    ['/robots.txt', () => response('User-agent: *\nAllow: /\n', { contentType: 'text/plain' })],
    ['/seo-important.xml', () => response(sitemap, { contentType: 'application/xml' })],
  ])
  const client = new HttpClient({
    fetchImpl: routeFetch(routes, seen),
    rateLimiter: new RateLimiter({ intervalMs: 0, sleep: async () => {} }),
  })

  const summary = await crawlMetadata({ client, dryRun: true })
  assert.deepEqual(
    { enqueued: summary.enqueued, processed: summary.processed, saved: summary.saved, failed: summary.failed },
    { enqueued: 1, processed: 0, saved: 0, failed: 0 },
  )
  assert.equal(summary.stats, undefined)
  assert.deepEqual(seen, ['/robots.txt', '/seo-important.xml'])
})

test('parseArgs：解析参数并拒绝非法输入', () => {
  const options = parseArgs(['--limit', '5', '--rate', '2', '--dry-run', '--db', ':memory:'])
  assert.equal(options.limit, 5)
  assert.equal(options.ratePerSecond, 2)
  assert.equal(options.dryRun, true)
  assert.equal(options.dbPath, ':memory:')
  assert.equal(options.help, false)

  assert.throws(() => parseArgs(['--limit']), /缺少 --limit 的值/)
  assert.throws(() => parseArgs(['--bogus']), /未知参数/)
  assert.throws(() => parseArgs(['--rate', '0']), /正整数/)
})
