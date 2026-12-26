import { fetchEventSource } from '@microsoft/fetch-event-source'
import type { EventSourceMessage } from '@microsoft/fetch-event-source'
import { reduce } from './reducer.js'
import type { CustomReducer } from './reducer.js'
import { EventType } from './types.js'
import type {
  AGUIEvent,
  AGUIMessage,
  ChatState,
  ChatStatus,
  UserMessage,
} from './types.js'

export class ChatEngine {
  private state: ChatState
  private abortController: AbortController | null
  private customReducers: Record<string, CustomReducer>
  private listeners: Set<() => void>

  constructor() {
    this.state = {
      threadId: '',
      runId: '',
      messages: [],
      status: 'idle',

    }
    this.abortController = null
    this.customReducers = {}
    this.listeners = new Set()
  }

  // 箭头函数字段：按引用传给 useSyncExternalStore 等时不丢 this
  getState = (): ChatState => this.state

  // 订阅状态变更，返回取消订阅函数
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private notify() {
    for (const listener of this.listeners) listener()
  }

  setStatus(status: ChatStatus) {
    this.state = { ...this.state, status }
    this.notify()
  }

  pushUserMessage(userMessage: UserMessage) {
    this.state = { ...this.state, messages: [...this.state.messages, userMessage] }
    this.notify()
  }

  // 修改指定 assistant 消息某个工具调用的入参（典型用于 Human-in-the-loop 表单提交）
  setArguments(messageId: string, toolCallId: string, argumentsStr: string) {
    const idx = this.state.messages.findIndex((m) => m.id === messageId)
    if (idx === -1) return
    const msg = this.state.messages[idx]
    if (msg.role !== 'assistant' || !msg.toolCalls) return
    const ti = msg.toolCalls.findIndex((t) => t.id === toolCallId)
    if (ti === -1) return
    const toolCalls = [...msg.toolCalls]
    toolCalls[ti] = { ...toolCalls[ti], function: { ...toolCalls[ti].function, arguments: argumentsStr } }
    const messages = [...this.state.messages]
    messages[idx] = { ...msg, toolCalls }
    this.state = { ...this.state, messages }
    this.notify()
  }

  setMessages(messages: AGUIMessage[]) {
    this.state = { ...this.state, messages }
    this.notify()
  }

  setThreadId(threadId: string) {
    this.state = { ...this.state, threadId }
    this.notify()
  }

  // 注册 CUSTOM 事件的自定义规约（按 event.name 分发）
  registerCustomReducer(name: string, reducer: CustomReducer) {
    this.customReducers[name] = reducer
  }

  reset() {
    this.abortController?.abort()
    this.abortController = null
    this.state = { threadId: '', runId: '', messages: [], status: 'idle' }
    this.notify()
  }

  async send(
    url: string,
    payload: Record<string, any> = {},
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' = 'POST',
    openWhenHidden = true,
    credentials: RequestCredentials = 'include',
    headers: Record<string, string> = { 'Content-Type': 'application/json' }

  ): Promise<void> {
    // guard 与 setStatus 在首个 await 前同步执行，重复调用 send 安全。
    // stop()/reset() 的 abort 使 fetchEventSource resolve（非 reject），
    // 在途请求静默退出、onclose 不触发，因此 await 之后不应再改 status。
    if (this.state.status === 'pending' || this.state.status === 'streaming') {
      return
    }
    if (!url) {
      return
    }

    // 先序列化：payload 循环引用等同步异常应在进入 pending 之前抛出，避免卡死
    const body = method === 'GET' ? undefined : JSON.stringify(payload)

    const controller = new AbortController()
    this.abortController = controller
    // 一条连接只允许一轮 run，多轮靠多次 send
    let runStarted = false

    this.setStatus('pending')
    // pending 通知里可能被同步 stop/reset：库不检查 signal 初始 aborted 状态，需自行拦截
    if (controller.signal.aborted) return

    // 注意：openWhenHidden=false 时库的 visibilitychange 处理存在竞态——
    // 旧请求的 catch 异步执行时 curRequestController 已指向新请求（未 aborted），
    // 旧请求的 AbortError 会误调 onerror 并终止新请求。库级缺陷，默认 true 规避。
    return fetchEventSource(url, {
      signal: controller.signal,
      method: method,
      openWhenHidden: openWhenHidden,
      credentials: credentials,
      headers: { ...headers },
      body,
      onopen: async (response) => {
        if (!response.ok) {
          throw new Error(`HTTP 错误: ${response.status}`)
        }
        const contentType = response.headers.get('content-type')
        if (!contentType?.startsWith('text/event-stream')) {
          throw new Error(`Expected content-type to be text/event-stream, Actual: ${contentType}`)
        }
      },
      onmessage: (ev: EventSourceMessage) => {
        // 连接已被新的 send/reset 取代，丢弃过期事件
        if (this.abortController !== controller) return
        // SSE 注释/心跳（如 ": ping"）也会派发空 data 消息，跳过
        if (!ev.data) return
        // JSON.parse 失败、未知事件类型、规约校验失败都会 throw，
        // 经 fetch-event-source 的 catch 统一汇入 onerror
        const event = JSON.parse(ev.data) as AGUIEvent
        if (event.type === EventType.RUN_STARTED) {
          if (runStarted) throw new Error('RUN_STARTED: 一条连接只允许一轮 run')
          runStarted = true
        }
        this.state = reduce(this.state, event, this.customReducers)
        this.notify()
        if (event.type === EventType.RUN_ERROR) {
          throw new Error(event.message)
        }
      },
      onerror: (error: unknown) => {
        // 监听器里可能已同步发起新 send，旧连接的错误不得覆盖新请求状态
        if (this.abortController === controller) {
          this.state = { ...this.state, status: 'error', runId: '' }
          this.notify()
        }
        // 抛出去让 fetch-event-source 终止重连，由用户自己处理错误
        throw error
      },
      onclose: () => {
        if (this.abortController !== controller) return
        // 必须以 RUN_FINISHED / RUN_ERROR 结束，提前断流视为协议错误
        if (this.state.status === 'pending' || this.state.status === 'streaming') {
          throw new Error('连接已关闭但未收到 RUN_FINISHED / RUN_ERROR')
        }
      }
    })
  }

  stop() {
    if (this.state.status === 'pending' || this.state.status === 'streaming') {
      this.abortController?.abort()
      this.state = { ...this.state, status: 'stop', runId: '' }
      this.notify()
    }
  }
}