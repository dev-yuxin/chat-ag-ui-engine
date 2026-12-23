# chat-ag-ui-engine

精简版 [AG-UI 协议](https://docs.ag-ui.com) SDK：把服务端 SSE 事件流归约为聊天消息列表，框架无关，可集成进 Vue / React 等任意前端框架。

- 基于 [@microsoft/fetch-event-source](https://www.npmjs.com/package/@microsoft/fetch-event-source) 发送 SSE 请求
- 基于 [fast-json-patch](https://www.npmjs.com/package/fast-json-patch) 应用 Activity 增量（RFC 6902）
- 严格的协议校验：任何不符合预期的事件流直接终止并置为 `error` 态
- 状态为同一引用的可变对象，订阅即可驱动任意框架的响应式更新

## 安装

```bash
npm install chat-ag-ui-engine
```

## 快速开始

```ts
import { ChatEngine } from 'chat-ag-ui-engine'

const engine = new ChatEngine()

// 订阅状态变化（驱动 UI 更新）
engine.subscribe((state) => {
  console.log(state.status, state.messages)
})

// 追加用户消息
engine.pushUserMessage({
  id: crypto.randomUUID(),
  role: 'user',
  timestamp: Date.now(),
  content: '你好',
})

// 发起对话（payload 结构由你的服务端定义，SDK 只负责 JSON 序列化发送）
try {
  await engine.send('/api/chat', {
    threadId: engine.getState().threadId, // 首轮为空，由 RUN_STARTED 事件回填
    messages: engine.getState().messages,
  })
} catch (err) {
  // 协议违规 / 网络错误：已置为 error 态并断开连接，在这里做 UI 提示
}

// 用户手动停止
engine.stop()
```

## 状态模型

```ts
interface ChatState {
  messages: AGUIMessage[] // user / assistant / tool / activity 四种消息
  status: ChatStatus
  threadId: string        // 由 RUN_STARTED 事件记录
}
```

| status | 含义 |
|---|---|
| `idle` | 初始 / 正常结束 |
| `pending` | 点击发送后，到产生第一条消息前 |
| `streaming` | 产生第一条消息后，到本轮结束 |
| `stop` | 用户手动停止（`stop()`） |
| `error` | 协议违规 / 网络错误 / RUN_ERROR |

流转：`idle/stop/error → pending → streaming → idle`；`pending/streaming → stop`（手动）或 `→ error`（出错）；`reset()` 回到 `idle` 并清空消息。

**注意**：`getState()` 返回同一引用的可变对象，引擎原地修改它。不要整体替换这个对象；需要换消息列表时用 `setMessages()`。

## API

### ChatEngine

| 方法 | 说明 |
|---|---|
| `getState()` | 获取当前状态（同一引用，可直接代理为响应式数据） |
| `subscribe(listener)` | 订阅状态变化，返回取消订阅函数。监听器异常会被隔离并上报（`reportError` / `console.error`），不会中断连接或其他监听器 |
| `onCustomEvent(handler)` | 注册 CUSTOM 事件处理器（自定义规约），返回取消注册函数；重复注册以最后一次为准 |
| `pushUserMessage(msg)` | 追加用户消息 |
| `setMessages(messages)` | 替换全部消息 |
| `setThreadId(threadId)` | 设置会话 id |
| `setStatus(status)` | 设置状态 |
| `setArguments(messageId, toolCallId, json)` | 修改 assistant 消息上某个工具调用的入参（典型用于 Human-in-the-loop 表单提交）；仅限已结束（streaming 非 true）的工具，流式中的静默跳过 |
| `send(url, payload, ...)` | 发起一次对话请求，见下 |
| `stop()` | 终止当前 SSE 连接，置为 `stop` 态（仅 pending/streaming 时生效） |
| `reset()` | 终止连接并清空消息、状态、threadId |

### send()

```ts
send(
  url: string,
  payload: Record<string, any>,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' = 'POST',
  openWhenHidden = true,
  credentials: RequestCredentials = 'include',
  headers: Record<string, string> = { 'Content-Type': 'application/json' },
): Promise<void>
```

- pending/streaming 期间重复调用、或 url 为空时静默返回。
- GET 请求不携带 body（fetch 规范限制），参数请拼在 url 上。
- **Promise 语义**：正常结束（收到 RUN_FINISHED 且连接关闭）resolve；`stop()`/`reset()` 中断也 resolve（通过 status 区分）；协议违规/网络错误 reject，**调用方必须 catch**。
- 不自动重连：任何错误都会终止连接。

## 框架集成

### Vue（composable）

引擎原地修改原始对象，`reactive()` 直接包裹感知不到变更；正确做法是 `shallowRef` + 订阅时 `triggerRef`：

```ts
import { shallowRef, triggerRef, onScopeDispose } from 'vue'
import { ChatEngine } from 'chat-ag-ui-engine'

export function useChat() {
  const engine = new ChatEngine()
  const state = shallowRef(engine.getState())
  const unsubscribe = engine.subscribe(() => triggerRef(state))
  onScopeDispose(() => {
    unsubscribe()
    engine.stop()
  })
  return { engine, state }
}
```

组件中 `const { engine, state } = useChat()`，模板直接读 `state.messages`、`state.status`。

### React（hook）

`useSyncExternalStore` 用 `Object.is` 比较快照，同引用状态永远相等，需要适配层自维护版本号：

```tsx
import { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import { ChatEngine } from 'chat-ag-ui-engine'

export function useChat() {
  const [engine] = useState(() => new ChatEngine())
  const version = useRef(0)
  const subscribe = useCallback(
    (onChange: () => void) =>
      engine.subscribe(() => {
        version.current += 1
        onChange()
      }),
    [engine],
  )
  useSyncExternalStore(subscribe, () => version.current, () => 0)
  return { engine, state: engine.getState() }
}
```

## 精简版 AGUI 协议

### 取舍

精简版 ag-ui 协议在原版基础上做了取舍，已可覆盖大部分业务场景。依赖更少，更适合集成进 Vue / React 中二次封装。

- TextMessageChunk 等价于 TextMessageStart → TextMessageContent → TextMessageEnd。
- StepStartedEvent / StepFinishedEvent / Subagent Events / Reasoning Events 等进度流程信息统一使用 Activity 实现。
- Activity Events 和 State Events 的区别在于 Activity 不进入上下文。一般流程类信息都不进入上下文。
- MessagesSnapshotEvent 一般后端会有专门接口获取全量历史记录，而非调用 SSE 接口来获取。
- Messages 仅保留 UserMessage、AssistantMessage、ToolMessage、ActivityMessage。

### 传输格式

标准 SSE：服务端响应 `Content-Type: text/event-stream`，每个事件一条 `data:` 消息，负载为 JSON（即 `AGUIEvent`）：

```
data: {"type":"RUN_STARTED","timestamp":1700000000000,"threadId":"t1","runId":"r1"}

data: {"type":"TEXT_MESSAGE_CONTENT","timestamp":1700000000001,"messageId":"m1","delta":"你好"}

```

SSE 注释/心跳（空 data 消息）会被跳过，不视为协议违规。

### 消息模型

| role | 类型 | 来源 |
|---|---|---|
| `user` | `UserMessage` | 前端 `pushUserMessage()` 追加，content 支持文本/图片/文件 |
| `assistant` | `AssistantMessage` | TEXT_MESSAGE_START 或 TOOL_CALL_START（新 parentMessageId）创建；content 增量拼接，ToolCall 在 TOOL_CALL_START 时挂载（streaming=true），END 时置 false |
| `tool` | `ToolMessage` | TOOL_CALL_RESULT 创建，携带 toolCallId / toolCallName / content |
| `activity` | `ActivityMessage` | ACTIVITY_SNAPSHOT 创建快照，ACTIVITY_DELTA 用 JSON Patch 增量更新 |

### 事件一览

所有事件都带 `type` 与 `timestamp`，下表省略。

| 事件 | 关键字段 | 行为 |
|---|---|---|
| `RUN_STARTED` | `threadId`、`runId` | 必须是首个事件；threadId、runId 必填，记录 threadId |
| `RUN_FINISHED` | `threadId`、`runId` | 正常结束；threadId、runId 必须与开始时一致；之后不允许再收到任何事件 |
| `RUN_ERROR` | `message` | 立即终止，置 error 态，`send()` reject |
| `TEXT_MESSAGE_START` | `messageId`、`role:"assistant"` | 创建 AssistantMessage |
| `TEXT_MESSAGE_CONTENT` | `messageId`、`delta` | 按 id 找到 assistant 消息，delta 增量拼接 content |
| `TEXT_MESSAGE_END` | `messageId` | 校验消息存在，文本结束 |
| `TOOL_CALL_START` | `toolCallId`、`toolCallName`、`parentMessageId` | ToolCall 挂到父 AssistantMessage 上（streaming=true）；parent 不存在则新建；toolCallId 全历史唯一 |
| `TOOL_CALL_ARGS` | `toolCallId`、`delta` | 全历史查找未结束的 ToolCall，增量拼接 arguments（JSON 字符串） |
| `TOOL_CALL_END` | `toolCallId` | ToolCall 的 streaming 置 false（已结束） |
| `TOOL_CALL_RESULT` | `messageId`、`toolCallId`、`content` | 创建 ToolMessage；toolCallId 必须全历史存在且已结束（streaming 非 true），同一 toolCallId 仅一条 |
| `ACTIVITY_SNAPSHOT` | `messageId`、`activityType`、`content` | 创建 ActivityMessage（快照） |
| `ACTIVITY_DELTA` | `messageId`、`activityType`、`patch` | activityType 必须与快照一致；按 RFC 6902 JSON Patch 更新 content |
| `CUSTOM` | `name`、`value` | 交给 `onCustomEvent` 处理器；未注册则忽略 |

### 流约束（违反任意一条即终止并置 error 态）

1. 必须以 `RUN_STARTED` 开始，且只出现一次；threadId、runId 必须有值。
2. 必须以 `RUN_FINISHED` / `RUN_ERROR` 结束；连接在未收到 RUN_FINISHED 前关闭视为违规。
3. `messageId` 必须有值且**全历史唯一**（跨轮次，对照消息列表）；`toolCallId` 必须有值且全历史不重复（对照消息列表）。
4. CONTENT / END / ARGS / RESULT / DELTA 必须能找到对应的消息或 ToolCall；找不到即违规。
5. TOOL_CALL_ARGS / END 只允许在 ToolCall 未结束（streaming=true）时到达；重复 END 违规；TOOL_CALL_RESULT 必须在 END 之后，且同一 toolCallId 只允许一条。
6. ACTIVITY_DELTA 的 patch 必须是数组且通过 fast-json-patch 校验（非法 op、test 失败等即违规）。
7. 未知事件类型、非法 JSON 即违规。

### 自定义规约（CUSTOM）

协议内置事件覆盖不了的业务语义，用 CUSTOM 扩展，由使用方自行归约：

```ts
engine.onCustomEvent((event, state) => {
  if (event.name === 'citation') {
    // event.value 为自定义负载；可直接修改 state（引擎随后统一通知订阅者）
    state.messages.push(/* ... */)
  }
})
```

注意：CUSTOM 处理器是规约管线的一部分，**处理器抛异常会终止连接并置 error 态**（与状态订阅者的隔离语义不同）。

### 完整事件流示例

```
data: {"type":"RUN_STARTED","timestamp":1,"threadId":"t1","runId":"r1"}

data: {"type":"TEXT_MESSAGE_START","timestamp":2,"messageId":"m1","role":"assistant"}

data: {"type":"TEXT_MESSAGE_CONTENT","timestamp":3,"messageId":"m1","delta":"正在查询"}

data: {"type":"TEXT_MESSAGE_END","timestamp":4,"messageId":"m1"}

data: {"type":"TOOL_CALL_START","timestamp":5,"toolCallId":"tc1","toolCallName":"search","parentMessageId":"m1"}

data: {"type":"TOOL_CALL_ARGS","timestamp":6,"toolCallId":"tc1","delta":"{\"q\":\"天气\"}"}

data: {"type":"TOOL_CALL_END","timestamp":7,"toolCallId":"tc1"}

data: {"type":"TOOL_CALL_RESULT","timestamp":8,"messageId":"m2","toolCallId":"tc1","content":"晴","role":"tool"}

data: {"type":"RUN_FINISHED","timestamp":9,"threadId":"t1","runId":"r1"}
```

## 注意事项

- **id 唯一性是跨轮次全历史的**：服务端若在不同轮次复用同一 messageId，第二轮会判违规。请保证 id 全局唯一（如 UUID）。
- **Text / Tool / Activity 均支持跨轮次续写**：新一轮可对历史文本消息续 CONTENT、对未结束 ToolCall 续 ARGS/END、对已结束 ToolCall 返回 RESULT、对历史 Activity 快照 DELTA；仅 RUN 事件约束每轮首尾。
- **ToolCall.streaming 为可选字段**：缺省视为已结束，`setMessages()` 灌入的历史消息无需携带；前端以 `streaming !== true` 作为入参完整的渲染/解析门槛。
- **`openWhenHidden` 保持默认 `true`**：设为 `false` 时底层库在切后台重连存在缺陷（旧请求的 AbortError 可能漏进 onerror，导致误报 error 态）。
- 服务端必须返回 `Content-Type: text/event-stream`，否则按错误处理。
- `error` 态仅表示协议/连接错误；UI 订阅者的异常被隔离上报，不影响流。
