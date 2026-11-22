/**
 * 文件类工具插件（对应上游的 `@deepseek-ai/dsh-tool-fs`）。
 *
 * 上游把 read/write/edit 做成同一个插件里的配置开关，这里照搬这个做法：
 * preset 的一行 `filesystem` 声明用 config 决定这个插件交出哪几个工具，
 * 能力集合是数据，不在装配代码里写 if。
 *
 * 路径一律解析到 root 之内，越界读写直接拒绝。
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import type { ToolDefinition } from '../../core/tools/index.ts'

/** 一行 `filesystem` 声明可带的配置。 */
export interface FilesystemConfig {
  /** 允许访问的根目录，默认进程工作目录。 */
  readonly root?: string
  /** 单次输出的字符上限，默认 {@link DEFAULT_OUTPUT_LIMIT}。 */
  readonly outputLimit?: number
  /** 是否交出只读工具（list_dir、read_file），默认 true。 */
  readonly read?: boolean
  /** 是否交出 write_file，默认 false。 */
  readonly write?: boolean
}

/** 未指定时的输出上限。 */
export const DEFAULT_OUTPUT_LIMIT = 8000

/** 把路径解析到 root 内，阻止越界读写。 */
function resolveWithinRoot(root: string, raw: unknown, label: string): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length === 0) throw new Error(`缺少 ${label} 参数`)
  const abs = path.resolve(root, text)
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error(`路径超出工作目录：${text}`)
  }
  return abs
}

/** 截断过长的工具输出，避免把整个文件塞进模型上下文。 */
function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n…（共 ${text.length} 字，已截断）`
}

/**
 * 按配置构造文件类工具。
 * @param config - 读写开关与根目录。
 * @returns 该配置下应当注册的工具定义，顺序稳定。
 */
export function createFilesystemTools(config: FilesystemConfig = {}): ToolDefinition[] {
  const root = config.root ?? process.cwd()
  const limit = config.outputLimit ?? DEFAULT_OUTPUT_LIMIT
  const tools: ToolDefinition[] = []

  if (config.read !== false) {
    tools.push({
      name: 'list_dir',
      description: '列出目录下的文件与子目录',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '相对工作目录的路径，默认 .' } },
      },
      permission: 'filesystem-read',
      execute: async args => {
        const dir = resolveWithinRoot(root, args['path'] ?? '.', 'path')
        const entries = await fs.readdir(dir, { withFileTypes: true })
        if (entries.length === 0) return '(空目录)'
        return entries.map(e => `${e.isDirectory() ? 'd' : 'f'} ${e.name}`).join('\n')
      },
    })
    tools.push({
      name: 'read_file',
      description: '读取一个文本文件的内容',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '相对工作目录的文件路径' } },
        required: ['path'],
      },
      permission: 'filesystem-read',
      execute: async args => truncate(await fs.readFile(resolveWithinRoot(root, args['path'], 'path'), 'utf8'), limit),
    })
  }

  if (config.write === true) {
    tools.push({
      name: 'write_file',
      description: '在工作目录内写入一个文本文件（覆盖同名文件）',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对工作目录的文件路径' },
          content: { type: 'string', description: '要写入的完整内容' },
        },
        required: ['path', 'content'],
      },
      permission: 'filesystem-write',
      execute: async args => {
        const file = resolveWithinRoot(root, args['path'], 'path')
        const content = typeof args['content'] === 'string' ? args['content'] : ''
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, content, 'utf8')
        return `已写入 ${path.relative(root, file)}（${Buffer.byteLength(content)} 字节）`
      },
    })
  }

  return tools
}
