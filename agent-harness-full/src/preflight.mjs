/**
 * 启动前置检查：Node 版本不够时说人话。
 *
 * 本仓库不预编译，`node src/cli.ts` 靠 Node 22.18+ 的类型剥离；版本低了抛出来的是
 * 一屏 `ERR_UNKNOWN_FILE_EXTENSION` 或 TS 语法错，看不出来是版本问题。`--import`
 * 的模块在主入口之前执行，所以这里 exit 掉，那个难懂的错误根本不会出现。
 * 门槛从 package.json 的 engines.node 读，避免同一个版本号抄两处。
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

/** 从 `>=22.18.0` 这类范围里取第一个三段版本号；取不到就不做检查。 */
function parseMinimum(range) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(range)
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** 逐段比较版本号。 */
function atLeast(current, minimum) {
  for (let i = 0; i < 3; i++) {
    if ((current[i] ?? 0) !== (minimum[i] ?? 0)) return (current[i] ?? 0) > (minimum[i] ?? 0)
  }
  return true
}

const packageJson = path.join(here, '..', 'package.json')
const minimum = parseMinimum(JSON.parse(await readFile(packageJson, 'utf8'))?.engines?.node ?? '')

if (minimum !== null && !atLeast(process.versions.node.split('.').map(Number), minimum)) {
  console.error(
    [
      `需要 Node.js ≥ ${minimum.join('.')}，当前是 v${process.versions.node}。`,
      '本仓库直接运行 .ts 源文件，靠 Node 22.18 起内置的类型剥离，所以旧版本连源码都读不了。',
      '装 LTS：https://nodejs.org/en/download （Windows 选 Installer x64），装完重开终端，用 node -v 确认。',
    ].join('\n'),
  )
  process.exit(1)
}
