/**
 * 系统提示词组装（对应生产仓库的 `packages/core/system-prompt`）。
 *
 * 最小实现支持两件在上游里最常用的能力：按顺序组装段落、替换 `{{变量}}`。
 * 上游还包含固定身份、运行时事实、工具 schema 来源、全局/Agent 覆盖与
 * 无效组合校验；这些没有实现。
 *
 * 组装是同步的：`render()` 返回最终字符串，未定义变量会直接抛错，
 * 避免把 `{{...}}` 原样发给模型。
 */

/** 一段系统提示词。 */
export interface PromptSection {
  /** 可选的小标题；渲染为 `## 标题`。 */
  readonly title?: string
  /** 段落正文。 */
  readonly content: string
}

/** `add()` 的选项。 */
export interface AddSectionOptions {
  /** 可选的小标题。 */
  readonly title?: string
  /** 插到最前还是最后，默认最后。 */
  readonly position?: 'start' | 'end'
}

/** 可变数量的段落与变量。 */
export class SystemPrompt {
  private readonly sections: PromptSection[] = []
  private readonly variables = new Map<string, string>()

  /** 用一段正文创建。 */
  static of(content: string): SystemPrompt {
    return new SystemPrompt().add(content)
  }

  /**
   * 追加或前插一段。
   * @param content - 段落正文。
   * @param options - 标题与插入位置。
   * @returns this，便于链式调用。
   */
  add(content: string, options: AddSectionOptions = {}): this {
    const section: PromptSection = {
      ...(options.title === undefined ? {} : { title: options.title }),
      content,
    }
    if (options.position === 'start') this.sections.unshift(section)
    else this.sections.push(section)
    return this
  }

  /**
   * 定义一个变量。
   * @param name - 字母或下划线开头的标识符。
   * @param value - 替换值。
   * @returns this。
   */
  variable(name: string, value: string): this {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`系统提示词变量名不合法：${name}`)
    }
    this.variables.set(name, value)
    return this
  }

  /** 是否没有任何有效内容。 */
  get isEmpty(): boolean {
    return this.sections.every(section => section.content.trim().length === 0)
  }

  /**
   * 渲染最终提示词。
   * @returns 段落以空行连接；标题渲染为二级标题。
   * @throws {Error} 存在未定义变量或变量名为空时。
   */
  render(): string {
    const text = this.sections
      .map(section => section.title === undefined
        ? section.content
        : `## ${section.title}\n${section.content}`)
      .join('\n\n')

    return text.replace(
      /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g,
      (_match, name: string) => {
        const value = this.variables.get(name)
        if (value === undefined) throw new Error(`系统提示词变量未定义：${name}`)
        return value
      },
    )
  }
}

/** Agent 接受的系统提示词：字符串或组装器。 */
export type SystemPromptInput = string | SystemPrompt

/**
 * 把字符串或组装器统一成最终字符串。
 * @param input - 原始输入。
 */
export function resolveSystemPrompt(input: SystemPromptInput): string {
  return typeof input === 'string' ? input : input.render()
}
