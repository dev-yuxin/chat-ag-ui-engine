import { fetchEventSource } from '@microsoft/fetch-event-source'
import type { EventSourceMessage } from '@microsoft/fetch-event-source'
import { createReducer } from './reducer.js'
import type { CustomEventHandler } from './reducer.js'
import type {
  AGUIEvent,
  AGUIMessage,
  ChatState,
  ChatStatus,
  UserMessage,
} from './types.js'

/**
 * 状态订阅监听器
 */
export type ChatStateListener = (state: ChatState) => void

/**
 * 框架无关的 chat 引擎
 *
 * 典型用法：
 * const engine = new ChatEngine()
 * engine.subscribe(state => { ... })  // 任意框架内消费
 * engine.pushUserMessage(userMessage)
 * await engine.send(url, payload)
 * engine.stop()
 */
export class ChatEngine {
  private state: ChatState
  private abortController: AbortController | null
  private listeners: Set<ChatStateListener>
  private customEventHandler: CustomEventHandler | null

  constructor() {
    this.state = {
      messages: [],
      status: 'idle',
      threadId: '',
    }
    this.abortController = null
    this.listeners = new Set<ChatStateListener>()
    this.customEventHandler = null
  }

  /** 获取当前状态（同一引用，方便外部框架直接代理为响应式数据） */
  getState(): ChatState {
    return this.state
  }

  /**
   * 订阅状态变化，返回取消订阅函数。
   * 监听器抛出的异常会被隔离并上报（reportError / console.error），
   * 不会中断连接或其他监听器；error 态仅表示协议/连接错误。
   */
  subscribe(listener: ChatStateListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 注册 CUSTOM 事件处理器（自定义规约），返回取消注册函数；重复注册以最后一次为准 */
  onCustomEvent(handler: CustomEventHandler): () => void {
    this.customEventHandler = handler
    return () => {
      if (this.customEventHandler === handler) this.customEventHandler = null
    }
  }

  /** 主动通知所有订阅者 */
  private notify() {
    for (const fn of this.listeners) {
      try {
        fn(this.state)
      } catch (err) {
        // 与 EventTarget 派发语义一致：隔离消费者异常并上报，不进入 SDK 控制流
        if (typeof reportError === 'function') reportError(err)
        else console.error('[ChatEngine] 状态监听器异常（已隔离）', err)
      }
    }
  }

  /** 设置状态 */
  setStatus(status: ChatStatus) {
    this.state.status = status
    this.notify()
  }

  /** 追加用户消息 */
  pushUserMessage(userMessage: UserMessage) {
    this.state.messages.push(userMessage)
    this.notify()
  }

  /** 修改指定 assistant 消息上某个工具调用的入参（典型用于 Human-in-the-loop 表单提交）；
   * 仅限已结束（streaming 非 true）的工具，流式中的静默跳过 */
  setArguments(messageId: string, toolCallId: string, argumentsJsonStr: string) {
    const msg = this.state.messages.find((m) => m.id === messageId)
    if (!msg || msg.role !== 'assistant') return
    const tc = msg.toolCalls?.find((t) => t.id === toolCallId)
    if (!tc || tc.streaming) return
    tc.function.arguments = argumentsJsonStr
    this.notify()
  }

  /** 替换全部消息 */
  setMessages(messages: AGUIMessage[]) {
    this.state.messages = messages
    this.notify()
  }

  /** 设置 threadId */
  setThreadId(threadId: string) {
    this.state.threadId = threadId
    this.notify()
  }

  /** 重置 */
  reset() {
    this.abortController?.abort()
    this.abortController = null
    this.state.messages = []
    this.state.status = 'idle'
    this.state.threadId = ''
    this.notify()
  }

  /**
   * 发起一次对话请求
   */
  async send(
    url: string,
    payload: Record<string, any>,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' = 'POST',
    openWhenHidden = true,
    credentials: RequestCredentials = 'include',
    headers: Record<string, string> = { 'Content-Type': 'application/json' }

  ): Promise<void> {
    if (this.state.status === 'pending' || this.state.status === 'streaming') {
      return
    }
    if (!url) {
      return
    }
    // 捕获本次连接的 controller：stop()/reset() 后旧连接的尾部事件据此丢弃
    const controller = new AbortController()
    this.abortController = controller
    const reducer = createReducer(this.state, this.customEventHandler ?? undefined)
    // 先序列化再进入 pending：payload 非法（如循环引用）时抛异常，避免卡死在 pending 态
    // fetch 规范禁止 GET 带 body，否则直接 TypeError
    const body = method === 'GET' ? undefined : JSON.stringify(payload)
    this.setStatus('pending')
    // pending 通知期间监听器可能同步 stop()/reset()；库不检查已 aborted 的 signal，需自行挡回
    if (controller.signal.aborted) return

    // 注意：openWhenHidden=false 时库内部切后台重连存在缺陷（旧请求的 AbortError
    // 可能漏进 onerror），建议保持默认 true
    return fetchEventSource(url, {
      signal: controller.signal,
      method: method,
      openWhenHidden: openWhenHidden,
      credentials: credentials,
      headers: { ...headers },
      body,
      onmessage: (ev: EventSourceMessage) => {
        // abort 竞态守卫：在回调内调用 stop() 时，当前 chunk 剩余消息仍会同步派发
        if (controller.signal.aborted) return
        // SSE 注释/心跳会产生空 data 消息，跳过
        if (!ev.data) return
        // JSON 解析失败或 reducer 抛异常 => onerror => error 态并终止连接，send() reject
        reducer.reduce(JSON.parse(ev.data) as AGUIEvent)
        this.notify()
      },
      onerror: (error: unknown) => {
        this.setStatus('error')
        // 抛出去让 fetch-event-source 终止重连，由用户自己处理错误
        throw error
      },
      onclose: () => {
        // abort 竞态守卫：库在"关流→onclose"之间不检查 abort，stop()/reset() 后的尾部 onclose 丢弃
        if (controller.signal.aborted) return
        // 必须以 RunFinish/RunError 结束；未收到就断流属于协议违规
        if (!reducer.finished) {
          throw new Error('SSE 连接在 RUN_FINISHED 之前关闭')
        }
        this.setStatus('idle')
      }
    })

  }

  /** 终止当前 SSE 连接 */
  stop() {
    if (this.state.status === 'pending' || this.state.status === 'streaming') {
      this.abortController?.abort()
      this.setStatus('stop')
    }
  }
}