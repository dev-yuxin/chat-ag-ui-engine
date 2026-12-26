## AG-UI 协议
[AG-UI](https://docs.ag-ui.com)（Agent-User Interaction Protocol）是一个开放的事件流协议，标准化 **AI Agent 后端与前端 UI 之间的实时通信**，由 CopilotKit 团队发起。

它与 MCP（Agent ↔ 工具）、A2A（Agent ↔ Agent）互补，补上「Agent ↔ 用户界面」这一层：后端输出统一格式的事件，任何兼容的前端都能渲染，无需为每个 Agent 框架单独适配。

Agent 每次运行（run）通过 HTTP + SSE 向前端推送一串带类型的 JSON 事件，前端按事件增量更新 UI。核心事件：

- **生命周期**：`RUN_STARTED` / `RUN_FINISHED` / `RUN_ERROR`
- **文本消息**：`TEXT_MESSAGE_CHUNK`（流式增量）
- **工具调用**：`TOOL_CALL_CHUNK`（流式增量工具入参） / `TOOL_CALL_RESULT`，工具可在前端执行，结果回传 Agent
- **进度展示**：`ACTIVITY_SNAPSHOT` / `ACTIVITY_DELTA`

由此支撑流式聊天、人机协作（用户确认后继续）等交互。

## chat-ag-ui-engine
[chat-ag-ui-engine](https://github.com/dev-yuxin/chat-ag-ui-engine) 实现了 AG-UI 协议的核心事件与消息，可覆盖绝大部分业务场景。完整实现请参考[官方 SDK](https://github.com/ag-ui-protocol/ag-ui) 。

- 基于 `@microsoft/fetch-event-source` 发送 SSE 请求。
- 严格的协议校验：任何不符合预期的事件流直接终止并置为 error 态。
- 把服务端 SSE 事件流归约为聊天消息列表，框架无关，可集成进 Vue / React 等任意前端框架。

### 事件和消息一览

|Event|说明|
|--|--|
|`RUN_STARTED`|run 开始，携带 threadId / runId|
|`RUN_FINISHED`|run 正常结束|
|`RUN_ERROR`|run 出错，携带错误信息|
|`TEXT_MESSAGE_CHUNK`|流式文本增量，追加到 assistant 消息|
|`TOOL_CALL_CHUNK`|流式工具调用增量，追加工具入参|
|`TOOL_CALL_RESULT`|工具执行结果，产生一条 tool 消息|
|`ACTIVITY_SNAPSHOT`|进度快照，新建或覆盖 activity 消息|
|`ACTIVITY_DELTA`|进度更新，按 JSON Patch 修改快照|
|`CUSTOM`|自定义事件，交给自定义 reducer 处理|

|Message|说明|
|--|--|
|`UserMessage`|用户消息，支持文本、图片、文件|
|`AssistantMessage`|助手消息，含文本内容与工具调用|
|`ToolMessage`|工具结果消息，由前端自定义组件渲染|
|`ActivityMessage`|进度消息，由前端自定义组件渲染|

### 快速开始

```bash
npm install chat-ag-ui-engine
```

```ts
import { ChatEngine } from 'chat-ag-ui-engine'

const engine = new ChatEngine()

// 状态变更时重渲染（框架无关的外部 store 接口）
engine.subscribe(() => render(engine.getState()))

engine.pushUserMessage({ id: 'u1', role: 'user', timestamp: Date.now(), content: '你好' })

// 发起一轮 run：POST SSE 请求，事件流自动归约为 messages
await engine.send('/api/chat', {
  threadId: engine.getState().threadId,
  messages: engine.getState().messages,
})
```

一条连接只允许一轮 run，多轮对话多次调用 `send`；`send` 期间重复调用会被忽略。

### API

`ChatEngine` 主要方法：

|方法|说明|
|--|--|
|`getState()` / `subscribe(listener)`|读取状态 / 订阅变更（返回取消订阅函数），适配 `useSyncExternalStore` 等|
|`send(url, payload?, method?, openWhenHidden?, credentials?, headers?)`|发起一轮 run，默认 `POST` + JSON body，返回 Promise|
|`stop()`|中断当前请求，置为 `stop` 态|
|`reset()`|中断请求并清空全部状态|
|`pushUserMessage(msg)`|追加一条用户消息|
|`setMessages(messages)` / `setThreadId(id)` / `setStatus(status)`|直接修改状态（如恢复历史会话）|
|`setArguments(messageId, toolCallId, argumentsStr)`|修改工具调用入参（Human-in-the-loop 表单提交）|
|`registerCustomReducer(name, reducer)`|注册 `CUSTOM` 事件的自定义规约|

状态 `ChatState`：`{ threadId, runId, messages, status }`，`status` 为 `idle / pending / streaming / stop / error`。

另导出纯函数 `reduce(state, event, customReducers?)`，可自行处理事件流。

### React 集成

```tsx
import { useSyncExternalStore } from 'react'
import { ChatEngine } from 'chat-ag-ui-engine'

const engine = new ChatEngine() // 模块级单例，或经 Context 提供

function useChat() {
  return useSyncExternalStore(engine.subscribe, engine.getState)
}

function Chat() {
  const { messages, status } = useChat()
  // 按 message.role 渲染：user / assistant / tool / activity
}
```

### Vue 集成

```vue
<script setup lang="ts">
import { shallowRef, onUnmounted } from 'vue'
import { ChatEngine } from 'chat-ag-ui-engine'

const engine = new ChatEngine()
const state = shallowRef(engine.getState())
const unsubscribe = engine.subscribe(() => { state.value = engine.getState() })
onUnmounted(unsubscribe)
</script>
```

## chat-ag-ui-vue
[chat-ag-ui-vue](https://github.com/dev-yuxin/chat-ag-ui-engine) 是 [chat-ag-ui-engine](https://github.com/dev-yuxin/chat-ag-ui-engine) 的 Vue 版组件库封装，包含常用聊天界面组件，且不依赖任何第三方组件库（文件上传等功能需要你用插槽自己实现）。 

其中 Markdown 流式渲染集成了 [markstream-vue](https://github.com/Simon-He95/markstream-vue) 。

### 快速开始

安装

```bash
npm install chat-ag-ui-vue
```

还需安装以下 peer 依赖（项目中已有则跳过）：

```bash
npm install vue pinia markstream-vue
```

组件样式不会自动注入，需在入口文件手动引入；`useChatStore` 基于 Pinia，需先注册：

```ts
// main.ts
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import 'chat-ag-ui-vue/style.css'
import App from './App.vue'

createApp(App).use(createPinia()).mount('#app')
```

组件使用请参见[文档站](https://dev-yuxin.github.io/chat-ag-ui-vue/)。