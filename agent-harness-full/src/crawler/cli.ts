#!/usr/bin/env node
/**
 * 元数据抓取命令行入口。
 *
 * 用法见 `--help`；默认只抓 50 个详情页、每秒 1 个请求。
 */

import { parseArgs, USAGE, type CliOptions } from './args.ts'
import { crawlMetadata } from './crawl.ts'

/** 命令行主流程。 */
async function main(): Promise<number> {
  let options: CliOptions
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error(USAGE)
    return 2
  }

  if (options.help) {
    console.log(USAGE)
    return 0
  }

  const summary = await crawlMetadata({
    ...options,
    log: line => console.log(line),
  })
  console.log(JSON.stringify(summary, null, 2))
  return 0
}

main()
  .then(code => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
