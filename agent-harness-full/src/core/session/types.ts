/**
 * 会话日志的类型协议。
 *
 * 一个会话就是一条追加式、不可变的 `SessionEvent` 日志；消息历史、请求头、
 * 工具声明都从这里派生。这个文件只包含类型和常量，运行时代码在
 * `index.ts`、`surface.ts` 等模块中。
 */

import type {
  AssistantMessage,
  DeveloperMessage,
  LlmCallConfig,
  LlmFailure,
  MessageId,
  SystemMessage,
  TokenUsage,
  ToolCallId,
  ToolResultMessage,
  ToolSchema,
  UserMessage,
} from '../llm/index.ts'

/** 会话 id。 */
export type SessionId = string

/** 日志中一条已存在事件的序号。 */
export type SessionSeq = number

/** 日志缺口、前缀长度或读取偏移，可以等于事件总数。 */
export type SessionLogOffset = number

/** 当前日志格式版本；结构变化时递增，便于以后做迁移。 */
export const SESSION_FORMAT_VERSION = 1

/** 不可变的会话元数据，放在事件日志之外。 */
export interface SessionHeader {
  /** 日志格式版本。 */
  readonly version: typeof SESSION_FORMAT_VERSION
  /** 会话 id。 */
  readonly id: SessionId
  /** 创建时间（Unix 毫秒）。 */
  readonly createdAt: number
  /** 创建会话时的工作目录。 */
  readonly cwd?: string
  /** 直接创建者；普通 fork 不记录来源关系。 */
  readonly parentSession?: SessionId
  /** 是否包含 fork 继承的事件前缀。 */
  readonly isSeeded: boolean
}

/** 创建会话的选项；`seed` 用于重放或 fork 已有日志。 */
export interface CreateSessionOptions {
  readonly id?: SessionId
  readonly cwd?: string
  readonly parentSession?: SessionId
  readonly createdAt?: number
  /** 构造时直接载入的事件；用于重放与 fork。 */
  readonly seed?: readonly SessionEvent[]
  /** `seed` 中属于继承前缀的事件数量；提供时表示这是一个 fork 子会话。 */
  readonly inheritedEventCount?: SessionLogOffset
}

/** 整个会话结束的原因。 */
export type SessionEndReason = 'completed' | 'aborted' | 'error'

/** 一轮 ReAct 结束的原因；可通过声明合并扩展。 */
export interface TurnEndReasonMap {
  completed: { kind: 'completed' }
  aborted: { kind: 'aborted'; reason?: 'user' | 'parent' | 'disposed' }
  blocked: { kind: 'blocked' }
  error: { kind: 'error'; error: LlmFailure }
  /** 达到最大轮次；最小实现单独记录，便于调用方区分。 */
  'max-rounds': { kind: 'max-rounds' }
  /** 崩溃恢复为未闭合的轮次补写的结束标记。 */
  interrupted: { kind: 'interrupted' }
  /** fork 在源会话未闭合的轮次中切分时补写的结束标记。 */
  forked: { kind: 'forked' }
}

/** 一轮结束的原因。 */
export type TurnEndReason = TurnEndReasonMap[keyof TurnEndReasonMap]

/** 日志中记录的请求头：调用配置与工具声明。系统提示词属于消息面，不在这里。 */
export interface EpochHeader {
  /** 提供方、模型与采样参数。 */
  readonly config: LlmCallConfig
  /** 组装后的工具声明；无工具时缺省。 */
  readonly tools?: readonly ToolSchema[]
}

/** `request/header` 快照的写入原因。 */
export type RequestHeaderReason = 'initial' | 'resume' | 'change' | 'series' | 'compaction'

/**
 * 压缩时从被遮蔽的消息里抢救出来的服务端工具回显数据。
 * 完整保存原 assistant 消息，供下一轮请求前原样插回消息面；
 * 挂在 `request/header` 事件 payload 上（不是 header 内部，避免被 canonicalHeader stripping）。
 */
export interface ServerToolEcho {
  readonly messageId: MessageId
  /** 原消息在日志中的序号，用于稳定排序。 */
  readonly sourceSeq: SessionSeq
  /** 遮蔽它的压缩事件序号，仅作审计。 */
  readonly shadowSeq: SessionSeq
  readonly message: AssistantMessage
}

/**
 * 可追加的事件类型到负载的映射。这是会话日志的唯一协议。
 */
export interface SessionEventMap {
  /** 开始一轮处理。 */
  'turn/start': { turn: number }
  /** 结束一轮处理。 */
  'turn/end': { turn: number; reason: TurnEndReason }
  /** 开始一步：一次模型调用加它请求的工具执行。 */
  'step/start': { turn: number; step: number }
  /** 结束一步。 */
  'step/end': { turn: number; step: number }
  /** 系统提示词，是模型消息面的第一个节点。 */
  'system/message': { turn: number; step: number; message: SystemMessage }
  /** 运行期间的工具变更通知。 */
  'developer/message': {
    turn: number
    step: number
    message: DeveloperMessage
    /** 更早的 `request/header`，定义本次新增的工具；有新增时必须给出。 */
    headerSeq?: SessionSeq
  }
  /** 一条用户消息。 */
  'user/message': UserMessage
  /**
   * 模型输出：文本与工具调用。
   * `usage` 是本次响应实际消耗的 token；缺失表示客户端没有上报。
   */
  'assistant/message': {
    turn: number
    step: number
    message: AssistantMessage
    usage?: TokenUsage
    /** 流式中断后落下的部分回答；完整响应不标记。 */
    partial?: true
  }
  /** 模型请求一次工具调用；`arguments` 保留模型产出的原始字符串。 */
  'tool/call': {
    turn: number
    step: number
    callId: ToolCallId
    name: string
    arguments: string
  }
  /** 一次工具调用的结果；失败也记录。 */
  'tool/result': {
    turn: number
    step: number
    message: ToolResultMessage
    /** 可选的失败身份，仅当 `message.isError` 为 true 时允许。 */
    error?: { name: string; code: string }
  }
  /** 下一次请求的完整请求头快照。 */
  'request/header': {
    header: EpochHeader
    reason: RequestHeaderReason
    /** 本次请求开启一个新的消息序列。 */
    startsSeries?: true
    /** 压缩时被遮蔽的服务端工具回显；只在此处累积，不进入消息面。 */
    serverToolEcho?: readonly ServerToolEcho[]
  }
  /** fork 子会话中标记继承前缀结束位置。 */
  'session/end-seed': { inherited?: true }
  /** 会话终止标记。 */
  'session/end': { reason: SessionEndReason }
}

/** 所有可追加事件类型。 */
export type SessionEventType = keyof SessionEventMap

/** 会进入模型消息面的事件类型。 */
export type SurfaceEventType =
  | 'system/message'
  | 'developer/message'
  | 'user/message'
  | 'assistant/message'
  | 'tool/result'

/** 一条进入消息面的事件。 */
export type SurfaceEvent = SessionEvent<SurfaceEventType>

/**
 * 事件如何进入消息面。
 * - `'append'`：追加到末尾；
 * - `{ op: 'replace', startSeq, endSeq }`：用当前事件替换消息面上的一个闭区间。
 */
export type SurfaceOp =
  | 'append'
  | { readonly op: 'replace'; readonly startSeq: SessionSeq; readonly endSeq: SessionSeq }

/**
 * 消息面事件必须携带的定位信息。
 * assistant 消息不允许引用来源事件，其余消息面事件可以通过
 * `sourceEventSeqs` 记录自己覆盖了哪些历史节点。
 */
export type SurfaceIntent<T extends SurfaceEventType = SurfaceEventType> = {
  readonly surfaceOp: SurfaceOp
} & (T extends 'assistant/message'
  ? { readonly sourceEventSeqs?: never }
  : { readonly sourceEventSeqs?: readonly SessionSeq[] })

/**
 * 日志中一条不可变事件。
 *
 * 用 `type` 做判别联合，`switch (event.type)` 可以直接收窄 `event.data`。
 * 消息面事件带 `surfaceOp` / `sourceEventSeqs`，其余事件禁止携带。
 */
export type SessionEvent<T extends SessionEventType = SessionEventType> = {
  [K in SessionEventType]: {
    readonly type: K
    readonly seq: SessionSeq
    /** Unix 毫秒。 */
    readonly time: number
    readonly data: SessionEventMap[K]
    /**
     * 读取方可以安全跳过该事件时置 true。缺省表示必需：
     * 遇到不认识的必需事件，读取方必须拒绝重建会话。
     */
    readonly ignorable?: true
  } & (K extends SurfaceEventType
    ? SurfaceIntent<K>
    : {
        readonly surfaceOp?: never
        readonly sourceEventSeqs?: never
      })
}[T]

/** 一次会话的可持久化快照。 */
export interface SessionSnapshot {
  readonly version: typeof SESSION_FORMAT_VERSION
  readonly id: SessionId
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: SessionId
  readonly isSeeded: boolean
  readonly inheritedEventCount: SessionLogOffset
  readonly events: readonly SessionEvent[]
}
