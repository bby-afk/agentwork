/**
 * 最小 ReAct 循环（对应生产仓库的 `packages/core/agent-loop`）。
 *
 * 一轮 = 一次模型调用 + 模型请求的全部工具执行：
 *   1. 把当前历史（从日志投影）和工具声明发给模型；
 *   2. 记录 assistant 消息；
 *   3. 模型不再请求工具 → 本轮完成；
 *   4. 否则逐个记录 `tool/call`、执行工具、记录 `tool/result`；
 *   5. 回到第 1 步，直到完成、达到最大轮次或被取消。
 *
 * 可恢复的工具问题（未注册、无权限、参数不是合法 JSON、工具抛错）都会变成
 * `isError: true` 的工具结果回灌给模型；只有模型请求本身失败或取消才会
 * 终止整个轮次。
 */

import type {
  
  ChatClient,
  ToolCallBlock,
  ToolResultMessage,
} from '../llm/index.ts'
import { messageText, newMessageId, textBlock } from '../llm/index.ts'
import type { UserMessage } from '../llm/index.ts'
import type { Agent } from '../agent/index.ts'
import { evaluateToolPermission } from '../scope/index.ts'
import type { EpochHeader, TurnEndReason } from '../session/index.ts'
import {
  canonicalHeader,
  headerEquals,
  ToolCallRecovery,
} from '../session/index.ts'
import type { Session } from '../session/index.ts'
import { invokeTool, type ToolOutcome } from '../tools/index.ts'

/** 单次运行的覆盖选项。 */
export interface RunTurnOptions {
  /** 覆盖 Agent 的 maxRounds。 */
  readonly maxRounds?: number
  /** 取消信号；会一路传给模型请求和工具。 */
  readonly signal?: AbortSignal
}

/** 一次轮次运行的最终状态。 */
export type RunTurnStatus = 'completed' | 'max-rounds' | 'aborted' | 'error'

/** 一次轮次运行的结果。 */
export interface RunTurnResult {
  readonly status: RunTurnStatus
  /** 模型最后一条消息的文本。 */
  readonly finalText: string
  /** 实际执行的轮数。 */
  readonly rounds: number
  /** status 为 error 时的诊断文本。 */
  readonly error?: string
}

/** 提取错误文本，兼容非 Error 抛出值。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 下一个轮次号。 */
function nextTurnNumber(session: Session): number {
  return session.events().filter(event => event.type === 'turn/start').length + 1
}

/**
 * 执行一次工具调用。
 * 所有可恢复问题都转成错误结果，让模型在下一轮自行修正。
 * @param agent - 当前 Agent，提供注册表与权限策略。
 * @param call - 模型给出的工具调用。
 * @param signal - 取消信号。
 * @returns 回灌给模型的文本、失败标记与失败身份。
 */
async function executeTool(
  agent: Agent,
  call: ToolCallBlock,
  signal?: AbortSignal,
): Promise<ToolOutcome> {
  const tool = agent.registry.getTool(call.name)
  if (tool === undefined) {
    return {
      content: `工具不存在：${call.name}`,
      isError: true,
      error: { name: 'ToolNotRegisteredError', code: 'TOOL_NOT_REGISTERED' },
    }
  }

  const decision = evaluateToolPermission(agent.registry, call.name, agent.policy)
  if (!decision.allowed) {
    return {
      content: `权限拒绝：${decision.reason}`,
      isError: true,
      error: { name: 'ToolPermissionDeniedError', code: 'TOOL_PERMISSION_DENIED' },
    }
  }

  return invokeTool(tool, { callId: call.id, arguments: call.arguments }, {
    sessionId: agent.session.id,
    ...(signal === undefined ? {} : { signal }),
  })
}

/**
 * 在步骤闭合前补齐未回答的工具结果。
 *
 * 正常完成的步骤没有待配对调用，不会写入任何事件；被取消或失败的步骤
 * 会用 `TOOL_NOT_STARTED` / `TOOL_OUTCOME_UNKNOWN` 结果关闭，避免日志里
 * 留下悬空的 assistant 工具请求。
 */
function closePendingCalls(session: Session, stepStartSeq: number): void {
  const recovery = new ToolCallRecovery()
  for (const event of session.snapshotEvents(stepStartSeq)) recovery.observe(event)
  for (const result of recovery.results()) {
    session.append('tool/result', result.data, {
      surfaceOp: 'append',
      ...(result.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: result.sourceEventSeqs }),
    })
  }
}

/**
 * 运行一个完整的 ReAct 轮次。
 * @param agent - 已配置系统提示词、模型与工具的 Agent。
 * @param input - 用户任务描述。
 * @param llm - 模型客户端（线上或 Mock）。
 * @param options - 最大轮次与取消信号。
 * @returns 运行结果；完整事件日志始终可用 `agent.session.events()` 读取。
 */
export async function runTurn(
  agent: Agent,
  input: string,
  llm: ChatClient,
  options: RunTurnOptions = {},
): Promise<RunTurnResult> {
  const session = agent.session
  if (session.isEnded) throw new Error(`会话 ${session.id} 已结束`)
  if (input.trim().length === 0) throw new Error('用户输入不能为空')

  // 直接 restore 的日志可能停在崩溃处；先补闭合事件，避免新轮次与旧轮次
  // 在日志里交叠。平衡的会话不会写入任何事件。
  session.closeOpenTurn()

  const maxRounds = options.maxRounds ?? agent.maxRounds
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new Error('maxRounds 必须是正整数')
  const signal = options.signal

  const turn = nextTurnNumber(session)
  session.append('turn/start', { turn })
  agent.ensureSystemPrompt(turn)

  const userMessage: UserMessage = {
    id: newMessageId('user'),
    role: 'user',
    content: [textBlock(input)],
    source: { kind: 'user' },
  }
  session.append('user/message', userMessage, { surfaceOp: 'append' })

  let rounds = 0
  let finalText = ''
  let status: RunTurnStatus = 'error'
  let errorText: string | undefined
  let lastHeader: EpochHeader | undefined

  try {
    while (true) {
      if (signal?.aborted === true) {
        status = 'aborted'
        break
      }
      if (rounds >= maxRounds) {
        status = 'max-rounds'
        break
      }

      rounds += 1
      const step = rounds
      session.append('step/start', { turn, step })
      const stepStartSeq = session.seq - 1
      let stepOutcome: 'continue' | 'completed' | 'aborted' = 'continue'

      try {
        // 请求头是日志的一部分：每个请求都能由最近的快照重建。
        const header = canonicalHeader({ config: agent.config, tools: agent.registry.schemas() })
        if (lastHeader === undefined) {
          session.append('request/header', { header, reason: 'initial' })
        } else if (!headerEquals(lastHeader, header)) {
          session.append('request/header', { header, reason: 'change' })
        }
        lastHeader = header

        const response = await llm.chat({
          config: agent.config,
          messages: session.deriveMessages(),
          ...(header.tools === undefined ? {} : { tools: header.tools }),
          ...(signal === undefined ? {} : { signal }),
        })

        session.append(
          'assistant/message',
          { turn, step, message: response.message },
          { surfaceOp: 'append' },
        )
        finalText = messageText(response.message)

        const toolCalls = response.message.content.filter(
          (block): block is ToolCallBlock => block.type === 'tool-call',
        )
        if (toolCalls.length === 0) {
          stepOutcome = 'completed'
        } else {
          for (const call of toolCalls) {
            if (signal?.aborted) {
              stepOutcome = 'aborted'
              break
            }
            // 先记录调用意图，再执行，最后记录结果；日志顺序即真实顺序。
            session.append('tool/call', {
              turn,
              step,
              callId: call.id,
              name: call.name,
              arguments: call.arguments,
            })
            const outcome = await executeTool(agent, call, signal)
            const message: ToolResultMessage = {
              id: newMessageId('tool'),
              role: 'tool',
              toolCallId: call.id,
              isError: outcome.isError,
              source: { kind: 'tool', callId: call.id },
              content: [textBlock(outcome.content)],
            }
            session.append(
              'tool/result',
              {
                turn,
                step,
                message,
                ...(outcome.error === undefined ? {} : { error: outcome.error }),
              },
              { surfaceOp: 'append' },
            )
          }
        }
      } finally {
        // 无论本步正常结束、取消还是抛错，都补齐未回答调用并闭合步骤边界。
        closePendingCalls(session, stepStartSeq)
        session.append('step/end', { turn, step })
      }

      if (stepOutcome === 'completed') {
        status = 'completed'
        break
      }
      if (stepOutcome === 'aborted') {
        status = 'aborted'
        break
      }
    }
  } catch (caught) {
    status = signal?.aborted === true ? 'aborted' : 'error'
    errorText = describeError(caught)
  }

  const reason: TurnEndReason = status === 'completed'
    ? { kind: 'completed' }
    : status === 'max-rounds'
      ? { kind: 'max-rounds' }
      : status === 'aborted'
        ? { kind: 'aborted', reason: 'user' }
        : {
            kind: 'error',
            error: {
              message: errorText ?? '未知错误',
              code: 'AGENT_LOOP_ERROR',
            },
          }

  session.append('turn/end', { turn, reason })

  return {
    status,
    finalText,
    rounds,
    ...(errorText === undefined ? {} : { error: errorText }),
  }
}
