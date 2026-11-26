/**
 * 会话持久化：把 Session 的快照写成磁盘 JSON，并在恢复时闭合崩溃遗留的开放轮次。
 *
 * 命名会话放在 `.agent-harness/sessions/<name>.json`。日志本身仍是唯一事实源，
 * 这里只是它的一个文件投影；`Session.restore` 会校验事件序号与类型。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { SessionStore } from '../core/session/index.ts'
import type { Session, SessionSnapshot } from '../core/session/index.ts'

/** 默认会话名。 */
export const DEFAULT_SESSION_NAME = 'default'

/** 会话文件所在目录。 */
export const SESSIONS_DIR = path.join(process.cwd(), '.agent-harness', 'sessions')

/** 会话名只允许这些字符，避免路径穿越。 */
const SAFE_NAME = /^[A-Za-z0-9._-]+$/

/** 会话名对应的文件路径；`root` 可覆盖默认目录，便于测试隔离。 */
export function sessionFile(name: string, root: string = SESSIONS_DIR): string {
  if (!SAFE_NAME.test(name) || name === '.' || name === '..') {
    throw new Error(`会话名只能包含字母、数字、点、下划线和短横线，收到：${name}`)
  }
  return path.join(root, `${name}.json`)
}

/** 把会话快照写到磁盘，返回文件路径。 */
export function saveSession(
  session: Session,
  name: string = DEFAULT_SESSION_NAME,
  root: string = SESSIONS_DIR,
): string {
  mkdirSync(root, { recursive: true })
  const file = sessionFile(name, root)
  writeFileSync(file, `${JSON.stringify(session.snapshot(), null, 2)}\n`, 'utf8')
  return file
}

/** 列出已保存的会话名。 */
export function listSessions(root: string = SESSIONS_DIR): readonly string[] {
  if (!existsSync(root)) return []
  return readdirSync(root)
    .filter(file => file.endsWith('.json'))
    .map(file => file.slice(0, -'.json'.length))
    .sort()
}

/** 从磁盘恢复一个命名会话；开放轮次会被补闭合。 */
export function loadSession(name: string = DEFAULT_SESSION_NAME, root: string = SESSIONS_DIR): Session {
  const file = sessionFile(name, root)
  if (!existsSync(file)) throw new Error(`没有保存的会话 ${name}（用 /sessions 看名册）`)
  let snapshot: SessionSnapshot
  try {
    snapshot = JSON.parse(readFileSync(file, 'utf8')) as SessionSnapshot
  } catch (error) {
    throw new Error(`会话 ${name} 的文件已损坏：${error instanceof Error ? error.message : String(error)}`)
  }
  return new SessionStore().resume(snapshot)
}
