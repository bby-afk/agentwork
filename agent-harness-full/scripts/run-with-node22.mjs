/**
 * Node 版本自举启动器。
 *
 * 用法：node scripts/run-with-node22.mjs <原本要传给 node 的参数…>
 *
 * 当前 Node ≥ 22.18 时直接把参数透传给它；版本不够时，用 npx 拉一个本地的
 * Node 22.18（只首次需要联网），再把参数交给它。`chat` / `tui` / `crawl` /
 * `test` 四条 npm script 都从这里启动，用户不必自己升级系统 Node。
 *
 * 离线或 CI 环境可用 NODE22_PATH 指向已有的 Node 22+ 可执行文件，
 * 例如：NODE22_PATH=/opt/node/bin/node npm run chat
 *
 * 本文件要能在旧版 Node 上直接运行，所以只用 ES2020 语法与 node: 内置模块。
 * 辅助函数导出供单测使用；只有作为主模块执行时才真正启动子进程。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 项目要求的最低 Node 版本。 */
export const MINIMUM = [22, 18, 0]
/** 项目根目录。 */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** 默认缓存文件。 */
export const CACHE = path.join(ROOT, 'node_modules', '.cache', 'agent-harness-node22.txt')

/** 解析 `v22.18.0` 这样的版本串。 */
export function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text).trim())
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** 逐段比较版本号。 */
export function atLeast(version, minimum) {
  for (let index = 0; index < 3; index += 1) {
    const left = version[index] ?? 0
    const right = minimum[index] ?? 0
    if (left !== right) return left > right
  }
  return true
}

/** 该路径是否是一个足够新的 Node。 */
export function isNewEnough(binary) {
  if (binary.length === 0 || !existsSync(binary)) return false
  const probe = spawnSync(binary, ['-p', 'process.version'], { encoding: 'utf8' })
  if (probe.status !== 0) return false
  const version = parseVersion(probe.stdout)
  return version !== null && atLeast(version, MINIMUM)
}

/**
 * 取一个可用的 Node 22+ 路径：环境变量 → 缓存 → npx 拉取。
 * 失败时抛错，由调用方决定如何退出，便于测试。
 *
 * @param cachePath - 缓存文件路径，测试可传入临时路径。
 */
export function provisionNode22(cachePath = CACHE) {
  const override = process.env['NODE22_PATH']
  if (override !== undefined && override.length > 0 && isNewEnough(override)) return override

  if (existsSync(cachePath)) {
    const cached = readFileSync(cachePath, 'utf8').trim()
    if (isNewEnough(cached)) return cached
  }

  process.stderr.write('当前 Node 版本低于 22.18，正在准备本地 Node 22.18（仅首次需要联网）…\n')
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const fetched = spawnSync(
    npx,
    ['--yes', '--package=node@22.18.0', 'node', '-p', 'process.execPath'],
    { encoding: 'utf8', cwd: ROOT },
  )
  const binary = String(fetched.stdout ?? '').trim().split(/\r?\n/).pop()?.trim() ?? ''
  if (fetched.status !== 0 || !isNewEnough(binary)) {
    const detail = String(fetched.stderr ?? '').trim()
    throw new Error(
      '无法自动获取 Node 22.18。请手动安装 Node ≥22.18，或设置 NODE22_PATH 指向已安装的 Node 22+。'
        + (detail.length > 0 ? `\n${detail}` : ''),
    )
  }

  try {
    mkdirSync(path.dirname(cachePath), { recursive: true })
    writeFileSync(cachePath, `${binary}\n`, 'utf8')
  } catch {
    // 缓存写不进去只影响下次启动速度，不影响本次运行。
  }
  return binary
}

/** 选一个 Node 并把参数交给它，返回子进程退出码。 */
export function run(args) {
  const current = parseVersion(process.versions.node)
  const node = current !== null && atLeast(current, MINIMUM) ? process.execPath : provisionNode22()
  const child = spawnSync(node, args, { stdio: 'inherit', cwd: ROOT })
  if (child.error !== undefined) throw child.error
  return child.status ?? 1
}

/** 只在作为主模块执行时启动，import 时保持纯函数供测试使用。 */
const invoked = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) {
  try {
    process.exit(run(process.argv.slice(2)))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
