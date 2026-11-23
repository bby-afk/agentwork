import test from 'node:test'
import assert from 'node:assert/strict'

import { assertPublicHttpUrl, createFetchPageTool } from '../src/app/plugins/websearch/index.ts'

const context = { callId: 'c1', sessionId: 's1' }

test('assertPublicHttpUrl：拒绝内网 IP、回环地址与保留段', async () => {
  const blocked = [
    'http://127.0.0.1/',
    'http://localhost:8080',
    'http://10.1.2.3/',
    'http://172.16.0.1/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1/',
    'http://0.0.0.0/',
    'http://[::1]/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://host.local/',
    'http://host.internal/',
    'file:///etc/passwd',
    'ftp://example.com/',
  ]
  for (const raw of blocked) {
    await assert.rejects(assertPublicHttpUrl(raw), () => true, raw)
  }
})

test('assertPublicHttpUrl：公网地址通过校验', async () => {
  const url = await assertPublicHttpUrl('https://8.8.8.8/search?q=1')
  assert.equal(url.hostname, '8.8.8.8')
  assert.equal(url.protocol, 'https:')
})

test('fetch_page：内网目标在执行前就被拒绝，不发起请求', async () => {
  const tool = createFetchPageTool()
  await assert.rejects(
    async () => { await tool.execute({ url: 'http://127.0.0.1:8765/secret' }, context) },
    /不允许抓取本机或内网地址/,
  )
  await assert.rejects(
    async () => { await tool.execute({ url: 'http://169.254.169.254/' }, context) },
    /不允许抓取本机或内网地址/,
  )
})
