import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createPresetRegistry, loadPresetFiles, PRESETS_DIR } from '../src/app/plugins/preset/presets.ts'

function setup(): { root: string; dir: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-harness-preset-'))
  const dir = path.join(root, PRESETS_DIR)
  mkdirSync(dir, { recursive: true })
  return { root, dir }
}

function write(dir: string, name: string, value: unknown): void {
  writeFileSync(path.join(dir, name), JSON.stringify(value), 'utf8')
}

test('loadPresetFiles：解析合法声明，跳过坏文件并收集错误', () => {
  const { root, dir } = setup()
  try {
    write(dir, 'a.json', {
      id: 'alpha',
      plugins: [{ name: 'filesystem', config: { read: true, write: false } }],
    })
    write(dir, 'b.json', { id: 'no-plugins' })
    writeFileSync(path.join(dir, 'c.json'), 'not json', 'utf8')
    write(dir, 'ignored.txt', { id: 'ignored', plugins: [] })

    const loaded = loadPresetFiles(root)
    assert.deepEqual(loaded.definitions.map(definition => definition.id), ['alpha'])
    assert.equal(loaded.errors.length, 2)
    assert.ok(loaded.errors[0]?.includes('b.json'))
    assert.ok(loaded.errors[1]?.includes('c.json'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('磁盘 preset 出现在名册并装配出工具与提示词', () => {
  const { root, dir } = setup()
  try {
    write(dir, 'custom.json', {
      id: 'custom',
      name: '自定义',
      description: '测试用',
      order: 1,
      plugins: [
        { name: 'persona', config: { prefix: '你是测试助手（{{model}}）' } },
        { name: 'filesystem', config: { read: true, write: false } },
      ],
    })
    const registry = createPresetRegistry({ root, model: 'deepseek-chat' })
    assert.ok(registry.list().some(row => row.id === 'custom'))
    const composition = registry.compose('custom')
    assert.ok(composition.systemPrompt.includes('测试助手'))
    assert.ok(composition.permissions.includes('filesystem-read'))
    assert.ok(composition.rows.some(row => row.tools.includes('read_file')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('磁盘声明按 id 覆盖出厂 preset；装配失败只标 broken', () => {
  const { root, dir } = setup()
  try {
    write(dir, 'minimal.json', {
      id: 'minimal',
      plugins: [
        { name: 'persona', config: { prefix: '这是覆盖后的精简提示词' } },
        { name: 'filesystem', config: { read: true } },
      ],
    })
    write(dir, 'broken.json', {
      id: 'broken-one',
      plugins: [{ name: 'not-a-plugin', config: {} }],
    })

    const registry = createPresetRegistry({ root, model: 'deepseek-chat' })
    assert.ok(registry.compose('minimal').systemPrompt.includes('覆盖后的精简提示词'))
    assert.equal(registry.resolve('broken-one').broken?.includes('not-a-plugin'), true)
    assert.deepEqual(registry.fileErrors, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('loadFiles:false 时不读磁盘', () => {
  const { root, dir } = setup()
  try {
    write(dir, 'custom.json', { id: 'custom', plugins: [] })
    const registry = createPresetRegistry({ root, model: 'deepseek-chat', loadFiles: false })
    assert.equal(registry.list().some(row => row.id === 'custom'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
