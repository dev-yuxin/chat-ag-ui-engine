// ==================================================
// AGUIEvent 
// ==================================================

export enum EventType {
  RUN_STARTED = "RUN_STARTED",
  RUN_FINISHED = "RUN_FINISHED",
  RUN_ERROR = "RUN_ERROR",
  TEXT_MESSAGE_CHUNK = "TEXT_MESSAGE_CHUNK",
  TOOL_CALL_CHUNK = "TOOL_CALL_CHUNK",
  TOOL_CALL_RESULT = "TOOL_CALL_RESULT",
  ACTIVITY_SNAPSHOT = "ACTIVITY_SNAPSHOT",
  ACTIVITY_DELTA = "ACTIVITY_DELTA",
  CUSTOM = "CUSTOM"
}

// 必须以 RUN_STARTED 开始；一条连接只允许一轮 run，多轮靠多次 send
// 所有非预期行为抛异常，进入 error 态
export type RunStartedEvent = {
  type: EventType.RUN_STARTED
  timestamp: number
  threadId: string // 会话id，必须有值
  runId: string // 本轮对话id，必须有值
  [key: string]: any
}

// 必须以 RUN_FINISHED / RUN_ERROR 结束
export type RunFinishedEvent = {
  type: EventType.RUN_FINISHED
  timestamp: number
  threadId: string // 必须和 RUN_STARTED 一致
  runId: string // 必须和 RUN_STARTED 一致
  [key: string]: any
}

export type RunErrorEvent = {
  type: EventType.RUN_ERROR
  timestamp: number
  message: string
  [key: string]: any
}

// 流式文本
export type TextMessageChunkEvent = {
  type: EventType.TEXT_MESSAGE_CHUNK
  timestamp: number // 以首次产生的消息为准（没有就用当前时间戳），后续不再更新
  messageId: string // 必须有值，新值产生一条新 AssistantMessage 否则找到原来的 AssistantMessage 挂载到 content 上
  role: "assistant"
  delta: string // 流式追加 content
  [key: string]: any
}

// 工具调用
export type ToolCallChunkEvent = {
  type: EventType.TOOL_CALL_CHUNK
  timestamp: number // 以首次产生的消息为准（没有就用当前时间戳），后续不再更新
  parentMessageId: string // 必须有值，新值产生一条新 AssistantMessage 否则找到原来的 AssistantMessage 挂载到 toolCalls 上
  toolCallId: string // 必须有值
  toolCallName: string // 必须有值，且相同 toolCallId 的 toolCallName 必须相同
  delta: string // 流式追加工具入参，一般是 json 字符串
  [key: string]: any
}

// 工具结果
export type ToolCallResultEvent = {
  type: EventType.TOOL_CALL_RESULT
  timestamp: number // 以首次产生的消息为准（没有就用当前时间戳），后续不再更新
  messageId: string // 必须是新值，产生一条新的 ToolMessage
  toolCallId: string // 必须是已有工具
  content: string // 工具结果，可以是普通文本也可以是 json 字符串
  role: "tool"
  [key: string]: any
}

// 进度信息
export type ActivitySnapshotEvent = {
  type: EventType.ACTIVITY_SNAPSHOT
  timestamp: number // 以首次产生的消息为准（没有就用当前时间戳），后续不再更新
  messageId: string // 必须有值，新值产生一条新的 ActivityMessage ，已存在时 activityType 必须和原来相同覆盖原 ActivityMessage 的快照
  activityType: string // activity 标识，必须有值
  content: Record<string, any> // 快照
  [key: string]: any
}

// 进度更新
export type ActivityDeltaEvent = {
  type: EventType.ACTIVITY_DELTA
  timestamp: number // 以首次产生的消息为准（没有就用当前时间戳），后续不再更新
  messageId: string // 必须是已有 ActivityMessage 的 messageId
  activityType: string // 必须和原来相同
  patch: any[] // RFC 6902 JSON Patch operations 更新快照
  [key: string]: any
}

// 自定义事件（使用自定义规约，用于拓展）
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
  | TextMessageChunkEvent
  | ToolCallChunkEvent
  | ToolCallResultEvent
  | ActivitySnapshotEvent
  | ActivityDeltaEvent
  | CustomEvent

// ==================================================
// AGUIMessage 
// ==================================================

export type UserMessage = {
  id: string
  role: "user"
  timestamp: number
  content: string | ContentPart[] // 支持文本、图片、文件
  [key: string]: any
}

export type ContentPart =
  | TextPart
  | ImagePart
  | DocumentPart

export type PartSource = DataSource | UrlSource

export type DataSource = {
  type: "data"
  value: string // base64 编码字节流（适合小文件）
  mimeType: string
}

export type UrlSource = {
  type: "url"
  value: string // url 适合大文件
  mimeType?: string
}

export type TextPart = {
  type: "text"
  text: string
  id?: string
  metadata?: Record<string, any>
}

export type ImagePart = {
  type: "image"
  source: PartSource
  id?: string
  metadata?: Record<string, any>
}

export type DocumentPart = {
  type: "document"
  source: PartSource
  id?: string
  metadata?: {
    filename?: string
    mimeType?: string
    size?: number
    lastModified?: number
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
    name: string // 工具名对应前端自定义组件
    arguments: string
  }
}

export type ToolMessage = {
  id: string
  role: "tool"
  timestamp: number
  content: string // 工具执行结果，任意字符串，由前端自定义组件渲染
  toolCallId: string
  toolCallName: string // {工具名}-result 对应前端自定义组件
  [key: string]: any
}

export type ActivityMessage = {
  id: string
  role: "activity"
  timestamp: number
  activityType: string // activityType 对应前端自定义组件
  content: Record<string, any> // 快照，由前端自定义组件渲染
  [key: string]: any
}

export type AGUIMessage = UserMessage | AssistantMessage | ToolMessage | ActivityMessage

// ==================================================
// ChatEngine SDK 运行时状态
// ==================================================

/**
 * idle: 初始/正常结束
 * pending: 用户点击发送后到产生第一条消息
 * streaming: 产生第一条消息到结束
 * stop: 用户手动停止
 * error: 出错
 */
export type ChatStatus = 'idle' | 'pending' | 'streaming' | 'stop' | 'error'

export interface ChatState {
  threadId: string
  runId: string
  messages: AGUIMessage[]
  status: ChatStatus
}