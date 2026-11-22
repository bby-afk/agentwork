/**
 * SQLite 抓取状态。
 *
 * 三张表对应三个阶段：
 * - `urls`：待抓取队列（pending / running / done / failed）；
 * - `series`：已入库的剧集元数据；
 * - `episodes`：从详情页链接里读到的集数清单。
 * `assets` 预留给 M3 的视频文件，本阶段只建表不写入。
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ExtractedEpisode, ExtractedSeries } from './extract.ts'

/** 队列状态。 */
export type UrlStatus = 'pending' | 'running' | 'done' | 'failed'

/** 从队列取出的一项。 */
export interface ClaimedUrl {
  readonly url: string
  readonly kind: string
  /** 取出时已经失败的次数。 */
  readonly attempts: number
}

/** 入库后的剧集。 */
export interface StoredSeries {
  readonly seriesId: string
  readonly title: string
  readonly description: string
  readonly coverUrl?: string
  readonly episodeCount?: number
  readonly actors: readonly string[]
  readonly genres: readonly string[]
  readonly canonicalUrl: string
  readonly sourceUrl: string
  readonly updatedAt: number
  readonly episodes: readonly ExtractedEpisode[]
}

/** 检索结果的一行摘要（不含集数清单，清单要另查）。 */
export interface SeriesSummary {
  readonly seriesId: string
  readonly title: string
  readonly episodeCount?: number
  readonly storedEpisodes: number
  readonly genres: readonly string[]
  readonly updatedAt: number
}

/** 抓取进度统计。 */
export interface CrawlStats {
  readonly urls: {
    readonly pending: number
    readonly running: number
    readonly done: number
    readonly failed: number
  }
  readonly series: number
  readonly episodes: number
}

/** 表结构与索引。 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS urls (
  url TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  priority INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  fetched_at INTEGER
);
CREATE INDEX IF NOT EXISTS urls_ready ON urls (status, next_at, priority DESC);

CREATE TABLE IF NOT EXISTS series (
  series_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  cover_url TEXT,
  episode_count INTEGER,
  actors_json TEXT NOT NULL,
  genres_json TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  source_url TEXT NOT NULL,
  raw_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS episodes (
  series_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  episode_id TEXT,
  url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'known',
  PRIMARY KEY (series_id, ordinal)
);

CREATE TABLE IF NOT EXISTS assets (
  url TEXT PRIMARY KEY,
  series_id TEXT,
  episode_id TEXT,
  path TEXT,
  bytes INTEGER,
  sha256 TEXT,
  status TEXT
);
`

/** 把 JSON 列解析为字符串数组，损坏时退回空数组。 */
function parseStringArray(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json)
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/** 把关键词变成 LIKE 模式，其中的通配符按字面处理。 */
function likePattern(keyword: string): string {
  return `%${keyword.replace(/[\\%_]/g, char => `\\${char}`)}%`
}

/** 剧集表的行。 */
interface SeriesRow {
  series_id: string
  title: string
  description: string
  cover_url: string | null
  episode_count: number | bigint | null
  actors_json: string
  genres_json: string
  canonical_url: string
  source_url: string
  updated_at: number | bigint
}

/** 剧集抓取队列与元数据存储。 */
export class CrawlStore {
  private readonly db: DatabaseSync

  /**
   * @param path - SQLite 文件路径；`:memory:` 用于测试。
   * @param options.readOnly - 只读打开：不建目录、不建表、文件不存在即报错。
   *   给只查询不写入的使用方（agent 工具）用，避免"读一下"却改动了数据目录。
   */
  constructor(path: string, options: { readonly readOnly?: boolean } = {}) {
    const readOnly = options.readOnly === true
    if (!readOnly && path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path)
    if (readOnly) return
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.db.exec(SCHEMA)
  }

  /**
   * 入队一个 URL；已存在时保持原状态。
   * @returns 是否新插入。
   */
  enqueue(url: string, kind: string, priority = 0): boolean {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO urls (url, kind, priority) VALUES (?, ?, ?)')
      .run(url, kind, priority)
    return Number(result.changes) > 0
  }

  /**
   * 取出一个到期的待抓 URL 并标记为 running。
   * @param now - 当前时间戳（毫秒）。
   */
  claimNext(now = Date.now()): ClaimedUrl | undefined {
    const row = this.db
      .prepare(
        `UPDATE urls SET status = 'running'
         WHERE url = (
           SELECT url FROM urls
           WHERE status = 'pending' AND next_at <= ?
           ORDER BY priority DESC, rowid ASC
           LIMIT 1
         )
         RETURNING url, kind, attempts`,
      )
      .get(now)
    if (row === undefined) return undefined
    return {
      url: String(row['url']),
      kind: String(row['kind']),
      attempts: Number(row['attempts']),
    }
  }

  /** 标记成功。 */
  markDone(url: string, now = Date.now()): void {
    this.db
      .prepare("UPDATE urls SET status = 'done', fetched_at = ?, last_error = NULL WHERE url = ?")
      .run(now, url)
  }

  /**
   * 标记一次失败；未达上限时按指数退避重新排队。
   * @param url - 失败的 URL。
   * @param error - 错误文本。
   * @param now - 当前时间戳（毫秒）。
   * @param maxAttempts - 达到该次数后转为终态 `failed`。
   */
  markFailed(url: string, error: string, now = Date.now(), maxAttempts = 3): void {
    const row = this.db.prepare('SELECT attempts, status FROM urls WHERE url = ?').get(url)
    if (row === undefined || row['status'] === 'done') return

    const attempts = Number(row['attempts']) + 1
    const terminal = attempts >= maxAttempts
    const backoff = Math.min(5 * 60_000, 5_000 * 2 ** (attempts - 1))
    this.db
      .prepare(
        `UPDATE urls
         SET status = ?, attempts = ?, next_at = ?, last_error = ?
         WHERE url = ?`,
      )
      .run(terminal ? 'failed' : 'pending', attempts, terminal ? now : now + backoff, error, url)
  }

  /** 把上次进程遗留的 running 项放回 pending。 */
  recoverRunning(): number {
    const result = this.db.prepare("UPDATE urls SET status = 'pending' WHERE status = 'running'").run()
    return Number(result.changes)
  }

  /**
   * 写入或更新一部剧及其集数清单。
   * @param record - 详情页抽取结果。
   * @param sourceUrl - 详情页地址。
   * @param now - 更新时间戳（毫秒）。
   */
  upsertSeries(record: ExtractedSeries, sourceUrl: string, now = Date.now()): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `INSERT INTO series (
             series_id, title, description, cover_url, episode_count,
             actors_json, genres_json, canonical_url, source_url, raw_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (series_id) DO UPDATE SET
             title = excluded.title,
             description = excluded.description,
             cover_url = excluded.cover_url,
             episode_count = excluded.episode_count,
             actors_json = excluded.actors_json,
             genres_json = excluded.genres_json,
             canonical_url = excluded.canonical_url,
             source_url = excluded.source_url,
             raw_json = excluded.raw_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          record.seriesId,
          record.title,
          record.description,
          record.coverUrl ?? null,
          record.episodeCount ?? null,
          JSON.stringify(record.actors),
          JSON.stringify(record.genres),
          record.canonicalUrl,
          sourceUrl,
          JSON.stringify(record),
          now,
        )

      const upsertEpisode = this.db.prepare(
        `INSERT INTO episodes (series_id, ordinal, episode_id, url) VALUES (?, ?, ?, ?)
         ON CONFLICT (series_id, ordinal) DO UPDATE SET
           episode_id = excluded.episode_id,
           url = excluded.url`,
      )
      for (const episode of record.episodes) {
        upsertEpisode.run(record.seriesId, episode.ordinal, episode.episodeId ?? null, episode.url)
      }

      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** 读取一部剧及其集数。 */
  getSeries(seriesId: string): StoredSeries | undefined {
    const row = this.db
      .prepare('SELECT * FROM series WHERE series_id = ?')
      .get(seriesId) as unknown as SeriesRow | undefined
    if (row === undefined) return undefined

    const episodes = this.db
      .prepare('SELECT ordinal, episode_id, url FROM episodes WHERE series_id = ? ORDER BY ordinal ASC')
      .all(seriesId)
      .map(item => ({
        ordinal: Number(item['ordinal']),
        ...(item['episode_id'] === null ? {} : { episodeId: String(item['episode_id']) }),
        url: String(item['url']),
      }))

    return {
      seriesId: row.series_id,
      title: row.title,
      description: row.description,
      ...(row.cover_url === null ? {} : { coverUrl: row.cover_url }),
      ...(row.episode_count === null ? {} : { episodeCount: Number(row.episode_count) }),
      actors: parseStringArray(row.actors_json),
      genres: parseStringArray(row.genres_json),
      canonicalUrl: row.canonical_url,
      sourceUrl: row.source_url,
      updatedAt: Number(row.updated_at),
      episodes,
    }
  }

  /**
   * 按标题模糊检索库里已有的剧，最近抓取的排在前面。
   * @param options.keyword - 标题子串；`%`、`_` 按字面匹配。留空即不过滤。
   * @param options.limit - 最多返回几部，默认 10。
   */
  searchSeries(options: { readonly keyword?: string; readonly limit?: number } = {}): SeriesSummary[] {
    const keyword = options.keyword ?? ''
    const limit = Math.max(1, Math.trunc(options.limit ?? 10))
    const rows = this.db
      .prepare(
        `SELECT s.series_id, s.title, s.episode_count, s.genres_json, s.updated_at,
                (SELECT COUNT(*) FROM episodes AS e WHERE e.series_id = s.series_id) AS stored_episodes
         FROM series AS s
         WHERE (? = '' OR s.title LIKE ? ESCAPE '\\')
         ORDER BY s.updated_at DESC
         LIMIT ?`,
      )
      .all(keyword, likePattern(keyword), limit) as unknown as readonly Record<string, unknown>[]

    return rows.map(row => ({
      seriesId: String(row['series_id']),
      title: String(row['title']),
      ...(row['episode_count'] === null || row['episode_count'] === undefined
        ? {}
        : { episodeCount: Number(row['episode_count']) }),
      storedEpisodes: Number(row['stored_episodes']),
      genres: parseStringArray(String(row['genres_json'] ?? '[]')),
      updatedAt: Number(row['updated_at']),
    }))
  }

  /** 当前队列与入库数量。 */
  stats(): CrawlStats {
    const counts: Record<string, number> = { pending: 0, running: 0, done: 0, failed: 0 }
    for (const row of this.db.prepare('SELECT status, COUNT(*) AS count FROM urls GROUP BY status').all()) {
      counts[String(row['status'])] = Number(row['count'])
    }
    const series = this.db.prepare('SELECT COUNT(*) AS count FROM series').get()
    const episodes = this.db.prepare('SELECT COUNT(*) AS count FROM episodes').get()
    return {
      urls: {
        pending: counts['pending'] ?? 0,
        running: counts['running'] ?? 0,
        done: counts['done'] ?? 0,
        failed: counts['failed'] ?? 0,
      },
      series: Number(series?.['count'] ?? 0),
      episodes: Number(episodes?.['count'] ?? 0),
    }
  }

  /** 关闭数据库连接。 */
  close(): void {
    this.db.close()
  }
}
