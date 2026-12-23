import { applyPatch } from 'fast-json-patch'
import { EventType } from './types.js'
import type {
  AGUIEvent,
  AGUIMessage,
  AssistantMessage,
  ChatState,
  CustomEvent,
  ToolCall,
} from './types.js'

/**
 * CUSTOM 事件处理器：由使用方定义自定义规约，可直接修改 state。
 * 抛异常同样会终止连接并置为 error 态。
 */
export type CustomEventHandler = (event: CustomEvent, state: ChatState) => void

/**
 * 创建一次 run 的 reducer（AGUIEvent => AGUIMessage）。
 * 所有不符合预期的情形直接抛异常，由 ChatEngine 的 onerror 置为 error 态并终止连接。
 * 每次 send() 创建新实例，run 级上下文（started/finished/runId）随之重置。
 */
export function createReducer(state: ChatState, onCustomEvent?: CustomEventHandler) {
  let started = false
  let finished = false
  let runId = ''

  const pushMessage = (msg: AGUIMessage) => {
    state.messages.push(msg)
    // pending: 发送后到产生第一条消息；streaming: 产生第一条消息到结束
    if (state.status === 'pending') state.status = 'streaming'
  }

  /** messageId 必须有值且不重复（对照全部历史消息） */
  const requireNewMessageId = (messageId: string) => {
    if (!messageId) throw new Error('messageId 缺失')
    if (state.messages.some((m) => m.id === messageId)) {
      throw new Error(`messageId 重复: ${messageId}`)
    }
  }

  /** 按 id 在全历史 AssistantMessage 上查找已挂载的 ToolCall（Tool 事件全部经此查找，天然跨轮次） */
  const findToolCall = (toolCallId: string): ToolCall | undefined => {
    for (const m of state.messages) {
      if (m.role !== 'assistant') continue
      const tc = m.toolCalls?.find((t) => t.id === toolCallId)
      if (tc) return tc
    }
    return undefined
  }

  const reduce = (event: AGUIEvent): void => {
    if (event.type === EventType.RUN_STARTED) {
      if (started) throw new Error('重复的 RUN_STARTED')
      if (!event.threadId) throw new Error('RUN_STARTED 缺少 threadId')
      if (!event.runId) throw new Error('RUN_STARTED 缺少 runId')
      state.threadId = event.threadId
      runId = event.runId
      started = true
      return
    }
    if (!started) throw new Error(`事件流必须以 RUN_STARTED 开始，实际收到 ${event.type}`)
    if (finished) throw new Error(`RUN_FINISHED 之后又收到事件 ${event.type}`)

    switch (event.type) {
      case EventType.RUN_FINISHED: {
        if (event.threadId !== state.threadId) {
          throw new Error(`RUN_FINISHED threadId 不一致: ${event.threadId}`)
        }
        if (event.runId !== runId) {
          throw new Error(`RUN_FINISHED runId 不一致: ${event.runId}`)
        }
        finished = true
        return
      }

      case EventType.RUN_ERROR:
        throw new Error(event.message ?? '')

      case EventType.TEXT_MESSAGE_START: {
        requireNewMessageId(event.messageId)
        pushMessage({
          id: event.messageId,
          role: 'assistant',
          timestamp: event.timestamp,
          content: '',
        })
        return
      }

      case EventType.TEXT_MESSAGE_CONTENT: {
        const msg = state.messages.find((m) => m.id === event.messageId)
        if (!msg || msg.role !== 'assistant') {
          throw new Error(`TEXT_MESSAGE_CONTENT 找不到 AssistantMessage: ${event.messageId}`)
        }
        if (typeof event.delta !== 'string') throw new Error('TEXT_MESSAGE_CONTENT delta 缺失')
        msg.content = (msg.content ?? '') + event.delta
        return
      }

      case EventType.TEXT_MESSAGE_END: {
        const msg = state.messages.find((m) => m.id === event.messageId)
        if (!msg || msg.role !== 'assistant') {
          throw new Error(`TEXT_MESSAGE_END 找不到 AssistantMessage: ${event.messageId}`)
        }
        return
      }

      case EventType.TOOL_CALL_START: {
        if (!event.toolCallId) throw new Error('TOOL_CALL_START 缺少 toolCallId')
        if (findToolCall(event.toolCallId)) {
          throw new Error(`toolCallId 重复: ${event.toolCallId}`)
        }
        if (!event.toolCallName) throw new Error('TOOL_CALL_START 缺少 toolCallName')
        if (!event.parentMessageId) throw new Error('TOOL_CALL_START 缺少 parentMessageId')
        const existing = state.messages.find((m) => m.id === event.parentMessageId)
        let parent: AssistantMessage
        if (!existing) {
          // parentMessageId 是新值：创建一条新的 AssistantMessage
          parent = {
            id: event.parentMessageId,
            role: 'assistant',
            timestamp: event.timestamp,
            content: '',
          }
          pushMessage(parent)
        } else if (existing.role !== 'assistant') {
          throw new Error(`parentMessageId 不是 AssistantMessage: ${event.parentMessageId}`)
        } else {
          parent = existing
        }
        // START 即挂载（streaming=true），后续 ARGS/END/RESULT 全部查 state，天然跨轮次
        if (!parent.toolCalls) parent.toolCalls = []
        parent.toolCalls.push({
          id: event.toolCallId,
          type: 'function',
          streaming: true,
          function: { name: event.toolCallName, arguments: '' },
        })
        return
      }

      case EventType.TOOL_CALL_ARGS: {
        const tc = findToolCall(event.toolCallId)
        if (!tc || !tc.streaming) {
          throw new Error(`TOOL_CALL_ARGS ToolCall 不存在或已结束: ${event.toolCallId}`)
        }
        if (typeof event.delta !== 'string') throw new Error('TOOL_CALL_ARGS delta 缺失')
        tc.function.arguments += event.delta
        return
      }

      case EventType.TOOL_CALL_END: {
        const tc = findToolCall(event.toolCallId)
        if (!tc || !tc.streaming) {
          throw new Error(`TOOL_CALL_END ToolCall 不存在或已结束: ${event.toolCallId}`)
        }
        tc.streaming = false
        return
      }

      case EventType.TOOL_CALL_RESULT: {
        requireNewMessageId(event.messageId)
        const tc = findToolCall(event.toolCallId)
        if (!tc) throw new Error(`TOOL_CALL_RESULT 未知 toolCallId: ${event.toolCallId}`)
        if (tc.streaming) throw new Error(`TOOL_CALL_RESULT ToolCall 未结束: ${event.toolCallId}`)
        if (state.messages.some((m) => m.role === 'tool' && m.toolCallId === event.toolCallId)) {
          throw new Error(`TOOL_CALL_RESULT 重复: ${event.toolCallId}`)
        }
        pushMessage({
          id: event.messageId,
          role: 'tool',
          timestamp: event.timestamp,
          content: event.content,
          toolCallId: event.toolCallId,
          toolCallName: tc.function.name,
        })
        return
      }

      case EventType.ACTIVITY_SNAPSHOT: {
        requireNewMessageId(event.messageId)
        if (!event.activityType) throw new Error('ACTIVITY_SNAPSHOT 缺少 activityType')
        pushMessage({
          id: event.messageId,
          role: 'activity',
          timestamp: event.timestamp,
          activityType: event.activityType,
          content: event.content,
        })
        return
      }

      case EventType.ACTIVITY_DELTA: {
        const msg = state.messages.find((m) => m.id === event.messageId)
        if (!msg || msg.role !== 'activity') {
          throw new Error(`ACTIVITY_DELTA 找不到 ActivityMessage: ${event.messageId}`)
        }
        if (msg.activityType !== event.activityType) {
          throw new Error(`ACTIVITY_DELTA activityType 不一致: ${event.activityType}`)
        }
        if (!Array.isArray(event.patch)) throw new Error('ACTIVITY_DELTA patch 必须是数组')
        // validateOperation=true：非法 op 抛 JsonPatchError；mutateDocument=false：克隆后应用，
        // 根路径 replace 也能正确拿到新文档；banPrototypeModifications=true：禁止原型污染
        msg.content = applyPatch(msg.content, event.patch, true, false, true).newDocument
        return
      }

      case EventType.CUSTOM:
        // 自定义规约交给使用方；未注册处理器则忽略
        onCustomEvent?.(event, state)
        return

      default:
        throw new Error(`未知事件类型: ${JSON.stringify(event)}`)
    }
  }

  return {
    reduce,
    /** 是否已收到 RUN_FINISHED（供 onclose 校验"必须以 RunFinish/RunError 结束"） */
    get finished() {
      return finished
    },
  }
}
