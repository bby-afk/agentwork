import test from 'node:test'
import assert from 'node:assert/strict'

import { extractSourceUrls, fetchPageUrl, formatSourceLine, urlsIn } from '../src/utils/sources.ts'
import type { SessionEvent } from '../src/index.ts'

function fakeEvent(type: string, seq: number, data: unknown): SessionEvent {
  return { type, seq, time: 0, data } as unknown as SessionEvent
}

test('urlsIn：只捞 http(s) 链接，并去掉末尾标点', () => {
  const text = '见 https://a.example/1) 和 (https://b.example/2)，还有 ftp://x.example/3'
  assert.deepEqual(urlsIn(text), ['https://a.example/1', 'https://b.example/2'])
})

test('fetchPageUrl：从参数 JSON 取 url，拒绝非 http 与坏 JSON', () => {
  assert.equal(fetchPageUrl('{"url":"https://a.example/p"}'), 'https://a.example/p')
  assert.equal(fetchPageUrl('{"url":"file:///etc/passwd"}'), undefined)
  assert.equal(fetchPageUrl('{"url":"localhost"}'), undefined)
  assert.equal(fetchPageUrl('not json'), undefined)
})

test('extractSourceUrls：收 fetch_page 目标与 web-search 结果，去重保序', () => {
  const events: SessionEvent[] = [
    fakeEvent('tool/call', 0, { turn: 1, step: 1, callId: 'c1', name: 'web-search', arguments: '{"query":"x"}' }),
    fakeEvent('tool/result', 1, {
      turn: 1,
      step: 1,
      message: {
        id: 't1',
        role: 'tool',
        toolCallId: 'c1',
        isError: false,
        source: { kind: 'tool', callId: 'c1' },
        content: [{ type: 'text', text: '1. 标题\n   https://a.example/1\n2. 标题\n   https://b.example/2' }],
      },
    }),
    fakeEvent('tool/call', 2, { turn: 1, step: 1, callId: 'c2', name: 'fetch_page', arguments: '{"url":"https://a.example/1"}' }),
    fakeEvent('tool/result', 3, {
      turn: 1,
      step: 1,
      message: {
        id: 't2',
        role: 'tool',
        toolCallId: 'c2',
        isError: false,
        source: { kind: 'tool', callId: 'c2' },
        // 抓取正文里的站内链接不算来源。
        content: [{ type: 'text', text: '正文提到 https://a.example/internal 和 https://cdn.example/x.js' }],
      },
    }),
  ]

  assert.deepEqual(extractSourceUrls(events), ['https://a.example/1', 'https://b.example/2'])
})

test('formatSourceLine：全放得下时列出全部，单行返回', () => {
  const urls = ['https://a.example/1', 'https://b.example/2']
  assert.equal(formatSourceLine(urls, 80), '来源 https://a.example/1 · https://b.example/2')
})

test('formatSourceLine：放不下时折叠成「…等 N 个来源」，仍是一行', () => {
  const urls = [
    'https://a.example/very/long/path/one',
    'https://a.example/very/long/path/two',
    'https://a.example/very/long/path/three',
    'https://a.example/very/long/path/four',
  ]
  const line = formatSourceLine(urls, 60)
  assert.ok(!line.includes('\n'), '必须是一行')
  assert.match(line, /…等 4 个来源$/)
  assert.ok(line.includes('https://a.example/very/long/path/one'))
  assert.ok(!line.includes('path/four'), '放不下的来源不应逐条列出')
})

test('formatSourceLine：空来源返回空串，极窄宽度也只出计数', () => {
  assert.equal(formatSourceLine([], 40), '')
  const line = formatSourceLine(['https://a.example/1'], 12)
  assert.match(line, /…等 1 个来源$/)
})
