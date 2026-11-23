/**
 * 尚未发布的会话的一次性封装。
 *
 * 提供方可能持有缓存或资源，需要在会话没有被发布时释放。
 * 发布后这些状态可能已经被消费，此时释放回调可以什么也不做。
 */

import type { Session } from './index.ts'

/** 准备阶段的选项。 */
export interface SessionPreparationOptions {
  /** 会话未发布时释放提供方状态；必须同步且可重复调用。 */
  readonly release?: () => void
}

/**
 * 一个尚未发布的会话及其提供方状态。
 * 释放是同步且幂等的。
 */
export class SessionPreparation implements Disposable {
  private released = false
  /** 用于设置和发布的那个会话。 */
  readonly session: Session
  private readonly options: SessionPreparationOptions

  private constructor(session: Session, options: SessionPreparationOptions) {
    this.session = session
    this.options = options
  }

  /**
   * 把尚未发布的会话包装成一次准备生命周期。
   * @param session - 尚未发布的会话。
   * @param options - 可选的释放行为。
   * @returns 在发布或回滚之后释放的准备对象。
   */
  static create(session: Session, options: SessionPreparationOptions = {}): SessionPreparation {
    return new SessionPreparation(session, options)
  }

  /** 离开调用方时释放一次提供方状态。 */
  [Symbol.dispose](): void {
    if (this.released) return
    this.released = true
    this.options.release?.()
  }
}
