import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  MINIMUM,
  ROOT,
  atLeast,
  isNewEnough,
  parseVersion,
  provisionNode22,
} from '../scripts/run-with-node22.mjs'

test('parseVersion：识别带 v 前缀的版本，坏串返回 null', () => {
  assert.deepEqual(parseVersion('v22.18.0'), [22, 18, 0])
  assert.deepEqual(parseVersion(' 20.19.1'), [20, 19, 1])
  assert.equal(parseVersion('v23.1'), null, '必须三段齐全才解析')
  assert.equal(parseVersion('not a version'), null)
})

test('atLeast：按段比较最低版本', () => {
  assert.equal(atLeast([22, 18, 0], MINIMUM), true)
  assert.equal(atLeast([23, 0, 0], MINIMUM), true)
  assert.equal(atLeast([22, 17, 9], MINIMUM), false)
  assert.equal(atLeast([20, 20, 2], MINIMUM), false)
})

test('isNewEnough：探测真实 Node，拒绝不存在的路径', () => {
  assert.equal(isNewEnough(process.execPath), true)
  assert.equal(isNewEnough('/definitely/not/a/node'), false)
  assert.equal(isNewEnough(''), false)
})

test('provisionNode22：NODE22_PATH 优先，缓存次之', () => {
  const previous = process.env['NODE22_PATH']
  try {
    process.env['NODE22_PATH'] = process.execPath
    assert.equal(provisionNode22('/definitely/not/a/cache'), process.execPath)
  } finally {
    if (previous === undefined) delete process.env['NODE22_PATH']
    else process.env['NODE22_PATH'] = previous
  }

  const root = mkdtempSync(path.join(tmpdir(), 'agent-harness-boot-'))
  try {
    const cache = path.join(root, 'node22.txt')
    writeFileSync(cache, `${process.execPath}\n`, 'utf8')
    const saved = process.env['NODE22_PATH']
    try {
      delete process.env['NODE22_PATH']
      assert.equal(provisionNode22(cache), process.execPath)
    } finally {
      if (saved !== undefined) process.env['NODE22_PATH'] = saved
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('作为主模块执行时把参数透传给 Node', () => {
  const script = path.join(ROOT, 'scripts', 'run-with-node22.mjs')
  const result = spawnSync(process.execPath, [script, '-p', 'process.version'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout.trim(), /^v\d+\.\d+\.\d+/)
})
