import { applyPatch } from 'fast-json-patch'
import { EventType } from './types.js'
import type { AGUIEvent, ChatState, CustomEvent } from './types.js'

/** 自定义规约：纯函数，返回新 state（与内置规约一样遵守不可变更新） */
export type CustomReducer = (state: ChatState, event: CustomEvent) => ChatState

/**
 * Event => Message 规约（纯函数，不可变更新，支持跨多轮 run 累积 messages）。
 * 不符合协议预期时直接 throw，由 ChatEngine.send 的 onerror 统一处理。
 * run 不变量：runId !== '' ⟺ 有进行中的 run（结束路径必须清 runId）。
 */
export function reduce(
  state: ChatState,
  event: AGUIEvent,
  customReducers: Record<string, CustomReducer> = {}
): ChatState {
  if (event.type !== EventType.RUN_STARTED && state.runId === '') {
    throw new Error(`${event.type}: 缺少 RUN_STARTED 或 run 已结束`)
  }

  let next: ChatState
  switch (event.type) {
    case EventType.RUN_STARTED: {
      if (state.runId !== '') {
        throw new Error('RUN_STARTED: 上一轮 run 尚未结束')
      }
      if (!event.threadId || !event.runId) {
        throw new Error('RUN_STARTED: threadId/runId 必须有值')
      }
      if (state.threadId !== '' && event.threadId !== state.threadId) {
        throw new Error(`RUN_STARTED: threadId 与当前会话不一致（${event.threadId} != ${state.threadId}）`)
      }
      return { ...state, threadId: event.threadId, runId: event.runId }
    }
    case EventType.RUN_FINISHED: {
      if (event.threadId !== state.threadId || event.runId !== state.runId) {
        throw new Error('RUN_FINISHED: threadId/runId 与 RUN_STARTED 不一致')
      }
      return { ...state, runId: '', status: 'idle' }
    }
    case EventType.RUN_ERROR: {
      // 先落 error 态并清 runId，send 随后 throw 进入 onerror
      return { ...state, runId: '', status: 'error' }
    }
    case EventType.TEXT_MESSAGE_CHUNK: {
      const { messageId, delta } = event
      if (!messageId) throw new Error('TEXT_MESSAGE_CHUNK: messageId 必须有值')
      if (typeof delta !== 'string') throw new Error('TEXT_MESSAGE_CHUNK: delta 必须是字符串')
      const messages = [...state.messages]
      const idx = messages.findIndex((m) => m.id === messageId)
      if (idx === -1) {
        messages.push({
          id: messageId,
          role: 'assistant',
          timestamp: event.timestamp ?? Date.now(),
          content: delta,
        })
      } else {
        const msg = messages[idx]
        if (msg.role !== 'assistant') {
          throw new Error(`TEXT_MESSAGE_CHUNK: messageId ${messageId} 对应的不是 assistant 消息`)
        }
        messages[idx] = { ...msg, content: (msg.content ?? '') + delta }
      }
      next = { ...state, messages }
      break
    }
    case EventType.TOOL_CALL_CHUNK: {
      const { parentMessageId, toolCallId, toolCallName, delta } = event
      if (!parentMessageId || !toolCallId || !toolCallName) {
        throw new Error('TOOL_CALL_CHUNK: parentMessageId/toolCallId/toolCallName 必须有值')
      }
      if (typeof delta !== 'string') throw new Error('TOOL_CALL_CHUNK: delta 必须是字符串')
      // 同一 toolCallId 只能属于一条 assistant 消息
      const owner = state.messages.find(
        (m) => m.role === 'assistant' && m.toolCalls?.some((t) => t.id === toolCallId)
      )
      if (owner && owner.id !== parentMessageId) {
        throw new Error(`TOOL_CALL_CHUNK: toolCallId ${toolCallId} 已属于消息 ${owner.id}`)
      }
      const messages = [...state.messages]
      const idx = messages.findIndex((m) => m.id === parentMessageId)
      if (idx === -1) {
        messages.push({
          id: parentMessageId,
          role: 'assistant',
          timestamp: event.timestamp ?? Date.now(),
          toolCalls: [{ id: toolCallId, type: 'function', function: { name: toolCallName, arguments: delta } }],
        })
      } else {
        const msg = messages[idx]
        if (msg.role !== 'assistant') {
          throw new Error(`TOOL_CALL_CHUNK: parentMessageId ${parentMessageId} 对应的不是 assistant 消息`)
        }
        const toolCalls = [...(msg.toolCalls ?? [])]
        const ti = toolCalls.findIndex((t) => t.id === toolCallId)
        if (ti === -1) {
          toolCalls.push({ id: toolCallId, type: 'function', function: { name: toolCallName, arguments: delta } })
        } else {
          const tc = toolCalls[ti]
          if (tc.function.name !== toolCallName) {
            throw new Error(`TOOL_CALL_CHUNK: toolCallId ${toolCallId} 的 toolCallName 不一致`)
          }
          toolCalls[ti] = { ...tc, function: { ...tc.function, arguments: tc.function.arguments + delta } }
        }
        messages[idx] = { ...msg, toolCalls }
      }
      next = { ...state, messages }
      break
    }
    case EventType.TOOL_CALL_RESULT: {
      const { messageId, toolCallId, content } = event
      if (!messageId || !toolCallId) throw new Error('TOOL_CALL_RESULT: messageId/toolCallId 必须有值')
      if (typeof content !== 'string') throw new Error('TOOL_CALL_RESULT: content 必须是字符串')
      if (state.messages.some((m) => m.id === messageId)) {
        throw new Error(`TOOL_CALL_RESULT: messageId ${messageId} 必须是新值`)
      }
      if (state.messages.some((m) => m.role === 'tool' && m.toolCallId === toolCallId)) {
        throw new Error(`TOOL_CALL_RESULT: toolCallId ${toolCallId} 已有结果`)
      }
      let toolCallName: string | undefined
      for (const m of state.messages) {
        if (m.role !== 'assistant') continue
        const tc = m.toolCalls?.find((t) => t.id === toolCallId)
        if (tc) {
          toolCallName = tc.function.name
          break
        }
      }
      if (toolCallName === undefined) {
        throw new Error(`TOOL_CALL_RESULT: toolCallId ${toolCallId} 不存在`)
      }
      next = {
        ...state,
        messages: [
          ...state.messages,
          {
            id: messageId,
            role: 'tool',
            timestamp: event.timestamp ?? Date.now(),
            content,
            toolCallId,
            toolCallName,
          },
        ],
      }
      break
    }
    case EventType.ACTIVITY_SNAPSHOT: {
      const { messageId, activityType, content } = event
      if (!messageId || !activityType) throw new Error('ACTIVITY_SNAPSHOT: messageId/activityType 必须有值')
      if (!content || typeof content !== 'object') throw new Error('ACTIVITY_SNAPSHOT: content 必须是对象')
      const messages = [...state.messages]
      const idx = messages.findIndex((m) => m.id === messageId)
      if (idx === -1) {
        messages.push({
          id: messageId,
          role: 'activity',
          timestamp: event.timestamp ?? Date.now(),
          activityType,
          content: structuredClone(content),
        })
      } else {
        const msg = messages[idx]
        if (msg.role !== 'activity' || msg.activityType !== activityType) {
          throw new Error(`ACTIVITY_SNAPSHOT: messageId ${messageId} 已存在，必须是相同 activityType 的 activity 消息`)
        }
        messages[idx] = { ...msg, content: structuredClone(content) }
      }
      next = { ...state, messages }
      break
    }
    case EventType.ACTIVITY_DELTA: {
      const { messageId, activityType, patch } = event
      if (!messageId || !activityType) throw new Error('ACTIVITY_DELTA: messageId/activityType 必须有值')
      if (!Array.isArray(patch)) throw new Error('ACTIVITY_DELTA: patch 必须是数组')
      const idx = state.messages.findIndex((m) => m.id === messageId)
      if (idx === -1) throw new Error(`ACTIVITY_DELTA: messageId ${messageId} 不存在`)
      const msg = state.messages[idx]
      if (msg.role !== 'activity' || msg.activityType !== activityType) {
        throw new Error(`ACTIVITY_DELTA: messageId ${messageId} 必须是相同 activityType 的 activity 消息`)
      }
      // 取 newDocument：根路径（path: ""）操作不会原地修改，只体现在返回值上
      const content = applyPatch(structuredClone(msg.content), patch, true).newDocument // 非法 patch 抛 JsonPatchError
      // 根操作可能把快照删成 undefined 或替换成标量，与 ACTIVITY_SNAPSHOT 同样校验
      if (!content || typeof content !== 'object') throw new Error('ACTIVITY_DELTA: patch 后的快照必须是对象')
      const messages = [...state.messages]
      messages[idx] = { ...msg, content }
      next = { ...state, messages }
      break
    }
    case EventType.CUSTOM: {
      if (!event.name) throw new Error('CUSTOM: name 必须有值')
      const custom = customReducers[event.name]
      if (!custom) throw new Error(`CUSTOM: 未注册 name 为 ${event.name} 的自定义规约`)
      next = custom(state, event)
      break
    }
    default:
      throw new Error(`未知事件类型: ${String((event as { type?: unknown }).type)}`)
  }
  // pending → streaming：run 内收到第一条输出事件（RUN_STARTED 本身不触发）
  return next.status === 'pending' ? { ...next, status: 'streaming' } : next
}
