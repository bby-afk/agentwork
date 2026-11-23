/**
 * 当前构建认识的事件词汇表。
 *
 * 读取持久化日志时，遇到不在集合里的事件类型，除非它带 `ignorable: true`，
 * 否则必须拒绝重建：一个不认识的必需事件可能改变整段日志的解释方式，
 * 静默跳过会得到一个错误的会话。
 */

/** 本实现声明的全部事件类型。 */
export const KNOWN_SESSION_EVENT_TYPES: ReadonlySet<string> = new Set([
  'assistant/message',
  'developer/message',
  'request/header',
  'session/end',
  'session/end-seed',
  'step/end',
  'step/start',
  'system/message',
  'tool/call',
  'tool/result',
  'turn/end',
  'turn/start',
  'user/message',
])

/** 会进入模型消息面的事件类型。 */
export const SURFACE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'assistant/message',
  'developer/message',
  'system/message',
  'tool/result',
  'user/message',
])
