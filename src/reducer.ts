import { applyPatch } from 'fast-json-patch'
import { EventType } from './types.js'
import type {
  AGUIEvent,
  AGUIMessage,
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
 * 创建一次 run 的 reducer（AGUIEvent => AGUIMessage），规则见 reducer.md。
 * 所有不符合预期的情形直接抛异常，由 ChatEngine 的 onerror 置为 error 态并终止连接。
 * 每次 send() 创建新实例，run 级上下文（started/finished/toolCall 缓存）随之重置。
 */
export function createReducer(state: ChatState, onCustomEvent?: CustomEventHandler) {
  let started = false
  let finished = false
  /** toolCallId => 缓存的 ToolCall；End 后保留条目，供 Result 校验 id 并取 toolCallName */
  const toolCalls = new Map<
    string,
    { toolCall: ToolCall; parentMessageId: string; ended: boolean }
  >()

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

  const reduce = (event: AGUIEvent): void => {
    if (event.type === EventType.RUN_STARTED) {
      if (started) throw new Error('重复的 RUN_STARTED')
      if (!event.threadId) throw new Error('RUN_STARTED 缺少 threadId')
      state.threadId = event.threadId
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
        finished = true
        return
      }

      case EventType.RUN_ERROR:
        throw new Error(event.message)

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
        if (toolCalls.has(event.toolCallId)) {
          throw new Error(`toolCallId 重复: ${event.toolCallId}`)
        }
        if (!event.toolCallName) throw new Error('TOOL_CALL_START 缺少 toolCallName')
        if (!event.parentMessageId) throw new Error('TOOL_CALL_START 缺少 parentMessageId')
        const parent = state.messages.find((m) => m.id === event.parentMessageId)
        if (!parent) {
          // parentMessageId 是新值：创建一条新的 AssistantMessage
          pushMessage({
            id: event.parentMessageId,
            role: 'assistant',
            timestamp: event.timestamp,
            content: '',
          })
        } else if (parent.role !== 'assistant') {
          throw new Error(`parentMessageId 不是 AssistantMessage: ${event.parentMessageId}`)
        }
        // 先放缓存，End 时才挂到 AssistantMessage 上
        toolCalls.set(event.toolCallId, {
          toolCall: {
            id: event.toolCallId,
            type: 'function',
            function: { name: event.toolCallName, arguments: '' },
          },
          parentMessageId: event.parentMessageId,
          ended: false,
        })
        return
      }

      case EventType.TOOL_CALL_ARGS: {
        const entry = toolCalls.get(event.toolCallId)
        if (!entry || entry.ended) {
          throw new Error(`TOOL_CALL_ARGS ToolCall 不存在或已结束: ${event.toolCallId}`)
        }
        if (typeof event.delta !== 'string') throw new Error('TOOL_CALL_ARGS delta 缺失')
        entry.toolCall.function.arguments += event.delta
        return
      }

      case EventType.TOOL_CALL_END: {
        const entry = toolCalls.get(event.toolCallId)
        if (!entry || entry.ended) {
          throw new Error(`TOOL_CALL_END 找不到缓存 ToolCall: ${event.toolCallId}`)
        }
        const parent = state.messages.find((m) => m.id === entry.parentMessageId)
        if (!parent || parent.role !== 'assistant') {
          throw new Error(`TOOL_CALL_END 找不到 AssistantMessage: ${entry.parentMessageId}`)
        }
        if (!parent.toolCalls) parent.toolCalls = []
        parent.toolCalls.push(entry.toolCall)
        entry.ended = true
        return
      }

      case EventType.TOOL_CALL_RESULT: {
        requireNewMessageId(event.messageId)
        const entry = toolCalls.get(event.toolCallId)
        if (!entry) throw new Error(`TOOL_CALL_RESULT 未知 toolCallId: ${event.toolCallId}`)
        pushMessage({
          id: event.messageId,
          role: 'tool',
          timestamp: event.timestamp,
          content: event.content,
          toolCallId: event.toolCallId,
          toolCallName: entry.toolCall.function.name,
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
        // 根路径 replace 也能正确拿到新文档
        msg.content = applyPatch(msg.content, event.patch, true, false).newDocument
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
