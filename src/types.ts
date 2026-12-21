// =============================================================================
// 精简版agui 协议类型定义 
// =============================================================================

export enum EventType {
  RUN_STARTED = "RUN_STARTED",
  RUN_FINISHED = "RUN_FINISHED",
  RUN_ERROR = "RUN_ERROR",
  TEXT_MESSAGE_START = "TEXT_MESSAGE_START",
  TEXT_MESSAGE_CONTENT = "TEXT_MESSAGE_CONTENT",
  TEXT_MESSAGE_END = "TEXT_MESSAGE_END",
  TOOL_CALL_START = "TOOL_CALL_START",
  TOOL_CALL_ARGS = "TOOL_CALL_ARGS",
  TOOL_CALL_END = "TOOL_CALL_END",
  TOOL_CALL_RESULT = "TOOL_CALL_RESULT",
  ACTIVITY_SNAPSHOT = "ACTIVITY_SNAPSHOT",
  ACTIVITY_DELTA = "ACTIVITY_DELTA",
  CUSTOM = "CUSTOM"
}

export type RunStartedEvent = {
  type: EventType.RUN_STARTED
  timestamp: number
  threadId: string // 会话id
  runId: string // 一轮对话id
  [key: string]: any
}

export type RunFinishedEvent = {
  type: EventType.RUN_FINISHED
  timestamp: number
  threadId: string
  runId: string
  [key: string]: any
}

export type RunErrorEvent = {
  type: EventType.RUN_ERROR
  timestamp: number
  message: string
  [key: string]: any
}

export type TextMessageStartEvent = {
  type: EventType.TEXT_MESSAGE_START
  timestamp: number
  messageId: string
  role: "assistant"
  [key: string]: any
}

export type TextMessageContentEvent = {
  type: EventType.TEXT_MESSAGE_CONTENT
  timestamp: number
  messageId: string
  delta: string // 增量 md 文本字符串
  [key: string]: any
}

export type TextMessageEndEvent = {
  type: EventType.TEXT_MESSAGE_END
  timestamp: number
  messageId: string
  [key: string]: any
}

// ToolCallStartEvent, ToolCallArgsEvent, ToolCallEndEvent 通过 parentMessageId 挂载到 AssistantMessage 上
export type ToolCallStartEvent = {
  type: EventType.TOOL_CALL_START
  timestamp: number
  toolCallId: string
  toolCallName: string // 对应前端自定义组件
  parentMessageId: string
  [key: string]: any
}

export type ToolCallArgsEvent = {
  type: EventType.TOOL_CALL_ARGS
  timestamp: number
  toolCallId: string
  delta: string // 增量工具入参，json 字符串
  [key: string]: any
}

export type ToolCallEndEvent = {
  type: EventType.TOOL_CALL_END
  timestamp: number
  toolCallId: string
  [key: string]: any
}

export type ToolCallResultEvent = {
  type: EventType.TOOL_CALL_RESULT
  timestamp: number
  messageId: string
  toolCallId: string
  content: string // 工具结果，可以是普通文本也可以是 json 字符串
  role: "tool"
  [key: string]: any
}

export type ActivitySnapshotEvent = {
  type: EventType.ACTIVITY_SNAPSHOT
  timestamp: number
  messageId: string
  activityType: string // activity 标识，对应前端自定义组件
  content: Record<string, any> // 快照
  [key: string]: any
}

export type ActivityDeltaEvent = {
  type: EventType.ACTIVITY_DELTA
  timestamp: number
  messageId: string
  activityType: string
  patch: any[] // RFC 6902 JSON Patch operations 更新快照
  [key: string]: any
}

export type CustomEvent = {
  type: EventType.CUSTOM
  timestamp: number
  name: string
  value: any
  [key: string]: any
}

export type AGUIEvent =
  | RunStartedEvent
  | RunFinishedEvent
  | RunErrorEvent
  | TextMessageStartEvent
  | TextMessageContentEvent
  | TextMessageEndEvent
  | ToolCallStartEvent
  | ToolCallArgsEvent
  | ToolCallEndEvent
  | ToolCallResultEvent
  | ActivitySnapshotEvent
  | ActivityDeltaEvent
  | CustomEvent

export type UserMessage = {
  id: string
  role: "user"
  timestamp: number
  content: string | InputContent[] // 支持文本、图片、文件
  [key: string]: any
}

export type InputContent =
  | TextInputContent
  | ImageInputContent
  | DocumentInputContent

export type TextInputContent = {
  type: "text"
  text: string
}

export type ImageInputContent = {
  type: "image"
  source: {
    type: "url"
    value: string
  }
  metadata?: Record<string, any>
}

export type DocumentInputContent = {
  type: "document"
  source: {
    type: "url"
    value: string
  }
  metadata?: {
    mimeType?: string
    filename?: string
    size?: number
    [key: string]: any
  }
}

export type AssistantMessage = {
  id: string
  role: "assistant"
  timestamp: number
  content?: string
  toolCalls?: ToolCall[]
  [key: string]: any
}

export type ToolCall = {
  id: string
  type: "function"
  function: {
    name: string
    arguments: string
  }
}

export type ToolMessage = {
  id: string
  role: "tool"
  timestamp: number
  content: string // 工具执行结果
  toolCallId: string
  toolCallName: string
  [key: string]: any
}

export type ActivityMessage = {
  id: string
  role: "activity"
  timestamp: number
  activityType: string
  content: Record<string, any> // 快照
  [key: string]: any
}

export type AGUIMessage = UserMessage | AssistantMessage | ToolMessage | ActivityMessage

// =============================================================================
// ChatEngine SDK 运行时状态
// =============================================================================

/**
 * idle: 初始/正常结束
 * pending: 用户点击发送后到产生第一条消息
 * streaming: 产生第一条消息到结束
 * stop: 用户手动停止
 * error: 出错
 */
export type ChatStatus = 'idle' | 'pending' | 'streaming' | 'stop' | 'error'

export interface ChatState {
  messages: AGUIMessage[]
  status: ChatStatus
  threadId: string
}