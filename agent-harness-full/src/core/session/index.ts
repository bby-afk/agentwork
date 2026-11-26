/**
 * 追加式事件溯源会话。
 *
 * 设计原则只有一条：**模型能看到的内容，必须能从事件日志重建**。
 * 因此消息历史不以数组形式单独维护，而是先追加事件，再由消息面投影得到。
 *
 * 这个文件负责：
 * - `Session` 的创建、追加、校验、恢复与快照；
 * - `SessionStore` 的发布、查找与 fork；
 * - 组装其余 session 子模块的公开出口。
 */

import { randomUUID } from 'node:crypto'
import type { Message } from '../llm/index.ts'
import { deepFreeze, notJsonError, snapshotJsonValue } from './json.ts'
import { KNOWN_SESSION_EVENT_TYPES } from './known-event-types.ts'
import { SessionPreparation } from './preparation.ts'
import { buildForkSeed } from './fork.ts'
import { interruptedTurnClosers } from './repair.ts'
import { SurfaceManager } from './surface.ts'
import type {
  CreateSessionOptions,
  SessionEndReason,
  SessionEvent,
  SessionEventMap,
  SessionEventType,
  SessionHeader,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  SessionSnapshot,
  SurfaceEventType,
  SurfaceIntent,
} from './types.ts'
import { SESSION_FORMAT_VERSION } from './types.ts'

export * from './types.ts'
export { buildForkSeed } from './fork.ts'
export { SessionPreparation } from './preparation.ts'
export type { SessionPreparationOptions } from './preparation.ts'
export {
  interruptedTurnClosers,
  openTurnClosers,
  ToolCallRecovery,
  TOOL_NOT_STARTED,
  TOOL_OUTCOME_UNKNOWN,
} from './repair.ts'
export type { OpenTurnCloseCause } from './repair.ts'
export { canonicalHeader, foldRequestHeader, foldServerToolEcho, headerEquals } from './request-header.ts'
export { KNOWN_SESSION_EVENT_TYPES } from './known-event-types.ts'
export {
  deriveEventMessage,
  foldSurface,
  isSurfaceEligibleType,
  isSurfaceEvent,
  SurfaceManager,
} from './surface.ts'
export type { SessionSurface } from './surface.ts'
export { ToolHistoryProjection } from './tool-history.ts'
export type { ToolHistory, ToolHistoryUpdate } from './tool-history.ts'
export { deepFreeze, snapshotJsonValue } from './json.ts'
export { compactIfNeeded, estimateMessagesTokens, rehydrateServerToolEcho } from './compaction.ts'
export type { CompactionOptions, CompactionResult } from './compaction.ts'
export type { JsonValue } from './json.ts'

/** 校验并接管一条种子/恢复事件：序号连续、类型已知、值可无损 JSON。 */
function adoptSessionEvent(raw: SessionEvent, expectedSeq: number): SessionEvent {
  if (raw.seq !== expectedSeq) {
    throw new Error(`会话事件序号必须连续：期望 ${expectedSeq}，实际 ${raw.seq}`)
  }
  if (!Number.isSafeInteger(raw.time) || raw.time < 0) {
    throw new Error(`会话事件 ${expectedSeq} 的 time 必须是非负安全整数`)
  }
  if (!KNOWN_SESSION_EVENT_TYPES.has(raw.type) && raw.ignorable !== true) {
    throw new Error(`未知事件类型 "${raw.type}" 未标记为 ignorable，拒绝重建会话`)
  }
  const copy = snapshotJsonValue(raw)
  if (copy === undefined) throw notJsonError(`会话事件 ${expectedSeq}`)
  return deepFreeze(copy)
}

/**
 * 一条追加式会话日志。
 *
 * 事件序号从 0 连续递增；写入 `session/end` 之后拒绝继续追加。
 */
export class Session {
  /** 不可变的会话元数据。 */
  readonly header: SessionHeader
  /** fork 继承前缀的长度；非 fork 会话为 0。 */
  readonly inheritedEventCount: SessionLogOffset

  private readonly log: SessionEvent[] = []
  private readonly surfaceManager = new SurfaceManager()
  private ended = false

  private constructor(
    header: SessionHeader,
    events: readonly SessionEvent[],
    inheritedEventCount: SessionLogOffset,
  ) {
    this.header = header
    this.inheritedEventCount = inheritedEventCount
    for (const event of events) {
      this.surfaceManager.validate(event)
      this.surfaceManager.apply(event)
      this.log.push(event)
      if (event.type === 'session/end') this.ended = true
    }
  }

  /**
   * 创建一个会话，可选地载入重放或 fork 种子。
   * @param options - id、元数据与种子事件。
   * @returns 新会话。
   */
  static create(options: CreateSessionOptions = {}): Session {
    const id = options.id ?? randomUUID()
    if (id.length === 0) throw new Error('会话 id 不能为空')
    const createdAt = options.createdAt ?? Date.now()
    if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
      throw new Error('createdAt 必须是非负安全整数')
    }
    const inheritedEventCount = options.inheritedEventCount ?? 0
    const seed = options.seed ?? []
    if (!Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0 || inheritedEventCount > seed.length) {
      throw new Error('inheritedEventCount 必须是 [0, seed.length] 内的安全整数')
    }

    const header: SessionHeader = deepFreeze({
      version: SESSION_FORMAT_VERSION,
      id,
      createdAt,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.parentSession === undefined ? {} : { parentSession: options.parentSession }),
      isSeeded: inheritedEventCount > 0,
    })
    const events = seed.map((event, index) => adoptSessionEvent(event, index))
    return new Session(header, events, inheritedEventCount)
  }

  /**
   * 从快照恢复一个会话。
   * @param snapshot - `snapshot()` 产生的内容，通常来自一次 JSON 往返。
   * @returns 恢复后的会话。
   */
  static restore(snapshot: SessionSnapshot): Session {
    if (snapshot.version !== SESSION_FORMAT_VERSION) {
      throw new Error(`不支持的会话格式版本：${String(snapshot.version)}`)
    }
    if (!Number.isSafeInteger(snapshot.createdAt) || snapshot.createdAt < 0) {
      throw new Error('快照的 createdAt 必须是非负安全整数')
    }
    const header: SessionHeader = deepFreeze({
      version: SESSION_FORMAT_VERSION,
      id: snapshot.id,
      createdAt: snapshot.createdAt,
      ...(snapshot.cwd === undefined ? {} : { cwd: snapshot.cwd }),
      ...(snapshot.parentSession === undefined ? {} : { parentSession: snapshot.parentSession }),
      isSeeded: snapshot.isSeeded,
    })
    const events = snapshot.events.map((event, index) => adoptSessionEvent(event, index))
    return new Session(header, events, snapshot.inheritedEventCount)
  }

  /** 会话 id。 */
  get id(): SessionId {
    return this.header.id
  }

  /** 当前日志长度，也就是下一个事件的序号。 */
  get seq(): SessionSeq {
    return this.log.length
  }

  /** 会话是否已经结束。 */
  get isEnded(): boolean {
    return this.ended
  }

  /** 消息面的只读快照。 */
  get surface(): ReturnType<SurfaceManager['snapshot']> {
    return this.surfaceManager.snapshot()
  }

  /**
   * 只读事件视图。
   * @returns 按序号排列的不可变事件数组。
   */
  events(): readonly SessionEvent[] {
    return this.log
  }

  /**
   * 按序号读取一条事件。
   * @param seq - 已存在的事件序号。
   * @returns 对应事件；越界时为 undefined。
   */
  eventAt(seq: SessionSeq): SessionEvent | undefined {
    return this.log[seq]
  }

  /**
   * 读取一个左闭右开的事件区间。
   * @param fromSeq - 起始序号（含），默认 0。
   * @param toSeqExclusive - 结束序号（不含），默认当前日志长度。
   * @returns 该区间内的事件。
   */
  snapshotEvents(fromSeq: SessionSeq = 0, toSeqExclusive: SessionSeq = this.log.length): readonly SessionEvent[] {
    return this.log.slice(fromSeq, toSeqExclusive)
  }

  /**
   * 追加一个事件。
   *
   * 负载先做 JSON 往返校验，再校验消息面定位信息，最后冻结并提交。
   * 校验失败时日志、派生状态与会话结束标记都不会改变。
   *
   * @param type - 事件类型。
   * @param data - 与该类型一一对应的负载。
   * @param intent - 消息面事件必需的 surfaceOp（及可选来源引用）。
   * @returns 写入后的完整事件。
   */
  append<T extends SessionEventType>(
    type: T,
    data: SessionEventMap[T],
    intent?: T extends SurfaceEventType ? SurfaceIntent<T> : undefined,
  ): SessionEvent<T> {
    if (this.ended) throw new Error(`会话 ${this.header.id} 已结束，不能再追加事件`)

    const dataSnapshot = snapshotJsonValue(data)
    if (dataSnapshot === undefined) throw notJsonError(`事件 "${type}"`)

    const surfaceIntent = intent as SurfaceIntent | undefined
    const event = {
      type,
      seq: this.log.length,
      time: Date.now(),
      data: dataSnapshot,
      ...(surfaceIntent === undefined
        ? {}
        : {
            surfaceOp: surfaceIntent.surfaceOp,
            ...(surfaceIntent.sourceEventSeqs === undefined
              ? {}
              : { sourceEventSeqs: surfaceIntent.sourceEventSeqs }),
          }),
    } as SessionEvent<T>

    this.commit(event as SessionEvent)
    return event
  }

  /**
   * 提交一条已经带好 `seq` 与 `time` 的事件。
   *
   * 校验、冻结、入日志、更新消息面是一组原子操作；任何一步抛错都不会
   * 改变已提交状态。`append` 与恢复收尾共用这条路径。
   * @param event - 序号必须等于当前日志长度。
   */
  private commit(event: SessionEvent): void {
    if (event.seq !== this.log.length) {
      throw new Error(`会话事件序号必须连续：期望 ${this.log.length}，实际 ${event.seq}`)
    }
    this.surfaceManager.validate(event)
    this.validateDeveloperHeader(event)
    this.validateToolResult(event)
    deepFreeze(event)

    this.log.push(event)
    this.surfaceManager.apply(event)
    if (event.type === 'session/end') this.ended = true
  }

  /**
   * 关闭崩溃或异常退出留下的开放尾部轮次。
   *
   * 先为已记录但未回答的工具调用补错误结果，再补 `step/end` 与
   * `interrupted` 原因的 `turn/end`。日志已经平衡时不写任何事件，
   * 因此可以在每次运行前安全调用。
   *
   * 正常运行的循环会在 `finally` 和 `turn/end` 中闭合自己的轮次；
   * 这个方法只处理“进程在轮次中途退出后重新加载日志”的情况。
   * @returns 本次补写的事件；没有开放轮次时为空数组。
   */
  closeOpenTurn(): readonly SessionEvent[] {
    if (this.ended) return []
    const closers = interruptedTurnClosers(this.log)
    for (const closer of closers) this.commit(closer)
    return closers
  }

  /**
   * 从消息面派生模型历史。
   * @returns 每次调用都返回新数组；消息本身不可变。
   */
  deriveMessages(): Message[] {
    return this.surfaceManager.deriveMessages()
  }

  /**
   * 结束会话。
   * @param reason - 结束原因。
   * @returns 写入的 `session/end` 事件。
   */
  end(reason: SessionEndReason): SessionEvent<'session/end'> {
    if (this.ended) throw new Error(`会话 ${this.header.id} 已经结束`)
    return this.append('session/end', { reason })
  }

  /**
   * 导出可持久化的快照。
   * @returns 包含元数据与全部事件的不可变对象。
   */
  snapshot(): SessionSnapshot {
    return deepFreeze({
      version: this.header.version,
      id: this.header.id,
      createdAt: this.header.createdAt,
      ...(this.header.cwd === undefined ? {} : { cwd: this.header.cwd }),
      ...(this.header.parentSession === undefined ? {} : { parentSession: this.header.parentSession }),
      isSeeded: this.header.isSeeded,
      inheritedEventCount: this.inheritedEventCount,
      events: [...this.log],
    })
  }

  /** 工具新增必须引用一个更早的、包含完整定义的请求头。 */
  private validateDeveloperHeader(event: SessionEvent): void {
    if (event.type !== 'developer/message') return
    const { headerSeq } = event.data
    const additions = event.data.message.content.filter(block => block.type === 'tool-addition')
    if (additions.length === 0) {
      if (headerSeq !== undefined) {
        throw new Error('developer/message 没有新增工具时不应携带 headerSeq')
      }
      return
    }
    if (headerSeq === undefined) {
      throw new Error('developer/message 新增工具时必须携带 headerSeq')
    }
    const headerEvent = this.log[headerSeq]
    if (headerSeq >= event.seq || headerEvent?.type !== 'request/header') {
      throw new Error('developer/message 的 headerSeq 必须引用更早的 request/header')
    }
    for (const block of additions) {
      const matches = (headerEvent.data.header.tools ?? []).filter(tool => tool.name === block.toolName)
      if (matches.length !== 1) {
        throw new Error(`工具新增 "${block.toolName}" 必须在请求头 ${headerSeq} 中恰好定义一次`)
      }
    }
  }

  /** 失败身份只允许出现在失败结果上。 */
  private validateToolResult(event: SessionEvent): void {
    if (event.type !== 'tool/result') return
    if (event.data.error !== undefined && event.data.message.isError !== true) {
      throw new Error('tool/result 只有 isError 为 true 时才能携带 error')
    }
  }
}

/**
 * 会话注册表。
 *
 * 提供准备/发布、查找、列举与 fork。生产实现的存储服务还会承载持久化、
 * 生命周期通知与 flush；最小实现只保留内存中的所有权关系。
 */
export class SessionStore {
  private readonly sessions = new Map<SessionId, Session>()

  /**
   * 创建并发布一个会话。
   * @param options - 创建选项。
   * @returns 已发布的会话。
   */
  create(options: CreateSessionOptions = {}): Session {
    return this.publish(this.prepare(options))
  }

  /**
   * 恢复一个持久化快照并发布。
   *
   * 恢复路径比 `Session.restore` 多一步：先关闭日志尾部可能存在的开放
   * 轮次（崩溃或进程重启），再放进注册表。这样调用方拿到的会话从第一个
   * 新轮次开始就是平衡的，不需要自己记得调用收尾逻辑。
   *
   * @param snapshot - `Session.snapshot()` 产生的内容。
   * @returns 已发布、且尾部已闭合的会话。
   */
  resume(snapshot: SessionSnapshot): Session {
    const session = Session.restore(snapshot)
    if (this.sessions.has(session.id)) throw new Error(`会话 ${session.id} 已经发布`)
    session.closeOpenTurn()
    this.sessions.set(session.id, session)
    return session
  }

  /**
   * 创建一个尚未发布的会话。
   * @param options - 创建选项与可选的释放回调。
   * @returns 准备对象；未发布就释放时调用 release。
   */
  prepare(options: CreateSessionOptions & { release?: () => void } = {}): SessionPreparation {
    const { release, ...createOptions } = options
    return SessionPreparation.create(
      Session.create(createOptions),
      release === undefined ? {} : { release },
    )
  }

  /**
   * 把准备对象中的会话加入注册表。
   * @param preparation - 尚未发布的会话。
   * @returns 已发布的会话。
   */
  publish(preparation: SessionPreparation): Session {
    const { session } = preparation
    if (this.sessions.has(session.id)) throw new Error(`会话 ${session.id} 已经发布`)
    this.sessions.set(session.id, session)
    return session
  }

  /**
   * 按 id 查找会话。
   * @param id - 会话 id。
   * @returns 会话；不存在时为 undefined。
   */
  get(id: SessionId): Session | undefined {
    return this.sessions.get(id)
  }

  /**
   * 列出全部会话。
   * @returns 按发布顺序排列的会话数组。
   */
  list(): Session[] {
    return [...this.sessions.values()]
  }

  /**
   * 从源会话复制一个闭区间前缀，创建独立的子会话。
   * @param source - 源会话。
   * @param boundary - 继承到的源事件序号（含），默认最后一条事件。
   * @param id - 子会话 id，默认随机生成。
   * @returns 已发布的子会话。
   */
  fork(source: Session, boundary: SessionSeq = source.seq - 1, id: SessionId = randomUUID()): Session {
    if (source.seq === 0) throw new Error('空会话无法 fork')
    if (!Number.isSafeInteger(boundary) || boundary < 0 || boundary >= source.seq) {
      throw new Error(`fork 边界 ${boundary} 不在源日志范围内`)
    }
    const inheritedEventCount = boundary + 1
    const seed = buildForkSeed(source.snapshotEvents(0, inheritedEventCount), boundary)
    const child = Session.create({
      id,
      seed,
      inheritedEventCount,
      ...(source.header.cwd === undefined ? {} : { cwd: source.header.cwd }),
    })
    this.sessions.set(child.id, child)
    return child
  }
}
