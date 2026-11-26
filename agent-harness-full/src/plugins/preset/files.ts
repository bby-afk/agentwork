/**
 * 从磁盘加载 preset 声明。
 *
 * 放在 `<root>/.agent-harness/presets/*.json` 的声明会在启动时注册；与出厂 preset
 * 同 id 时覆盖出厂声明。结构错误的文件被跳过并记入 errors，不让整个程序起不来；
 * 插件名、配置等语义问题仍由 PresetRegistry 装配时标成 broken。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import type { PresetDefinition, PresetPluginRow } from './types.ts'

/** 默认目录名。 */
export const PRESETS_DIR = '.agent-harness/presets'

/** 一次加载的结果。 */
export interface LoadedPresets {
  readonly definitions: readonly PresetDefinition[]
  readonly errors: readonly string[]
}

function isRow(value: unknown): value is PresetPluginRow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return typeof row['name'] === 'string' && row['name'].length > 0
}

function isDefinition(value: unknown): value is PresetDefinition {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const definition = value as Record<string, unknown>
  if (typeof definition['id'] !== 'string' || definition['id'].trim().length === 0) return false
  if (!Array.isArray(definition['plugins'])) return false
  return definition['plugins'].every(isRow)
}

/**
 * 读取目录下的全部 `.json` preset 声明。
 * @param root - 工作目录。
 * @param dir - 可覆盖的目录路径，便于测试隔离。
 */
export function loadPresetFiles(root: string, dir: string = path.join(root, PRESETS_DIR)): LoadedPresets {
  const errors: string[] = []
  if (!existsSync(dir)) return { definitions: [], errors }

  let files: readonly string[]
  try {
    files = readdirSync(dir).filter(file => file.endsWith('.json')).sort()
  } catch (error) {
    return { definitions: [], errors: [`无法读取 ${dir}：${error instanceof Error ? error.message : String(error)}`] }
  }

  const definitions: PresetDefinition[] = []
  for (const file of files) {
    const full = path.join(dir, file)
    try {
      const parsed: unknown = JSON.parse(readFileSync(full, 'utf8'))
      if (!isDefinition(parsed)) throw new Error('声明缺少 id 或 plugins（每行必须有 name）')
      definitions.push(parsed)
    } catch (error) {
      errors.push(`${file}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { definitions, errors }
}
