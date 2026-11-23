/** `run-with-node22.mjs` 导出辅助函数的类型声明，供单测导入。 */

export declare const MINIMUM: readonly [number, number, number]
export declare const ROOT: string
export declare const CACHE: string

export declare function parseVersion(text: string): [number, number, number] | null
export declare function atLeast(
  version: readonly (number | undefined)[],
  minimum: readonly (number | undefined)[],
): boolean
export declare function isNewEnough(binary: string): boolean
export declare function provisionNode22(cachePath?: string): string
export declare function run(args: readonly string[]): number
