---
title: "从一个按钮开始：AI 交互落地实践与架构演进"
description: "从云睿配网智能问答的单通道 <route> 协议说起，结合 Demo 1（Spring Boot 协议适配网关）与 Demo 2（NestJS + AI SDK 7 类型化消息与订单状态机），梳理 AI 交互中意图表达、流式传输、受控渲染与业务状态的边界。"
pubDate: "2026-11-15"
tags: ["AI", "AI 交互", "Generative UI", "Dify", "Vue", "SSE", "Spring Boot", "NestJS", "AI SDK", "AG-UI", "A2UI", "MCP Apps"]
categories: ["AI", "工程架构"]
---

前阵子用小荷 AI 医生时，对话流里漏出了一段没被前端解析掉的原始文本：

```text
<ask_user_question>
false
["清的/透明的", "白色黏稠的", "黄色或黄绿色的", "带点血丝/痂皮"]
你早上那坨鼻涕/黏液大概是什么颜色和质地呢?
鼻涕性状
</ask_user_question>
```

另一边，瑞幸的 AI 点单在聊天窗里能把商品推荐卡、订单确认卡、待支付倒计时和评价一路串下来。

![小荷露出的原始标签与瑞幸点单界面对比](./images/ai-interaction-evolution/01-小荷与瑞幸界面对比.jpg)

这两张截图只看可见界面表现，不猜各自内部实现。之所以多留意了一眼，是因为我们在云睿做配网智能问答时，也走过往正文流里塞 `<route>` 标签的路子。后来为了验证往后怎么把这套交互做得更干净，我又搭了两个原型：**Demo 1** 用 Spring Boot 2.7 + Vue 2.7 + Dify 把协议拆解挪到后端，**Demo 2** 用 NestJS + AI SDK 7 + Vue 3 改成了 Tool Calling 和服务端状态机。

下面按实际代码，把这三套实现的细节、踩到的边界和适用范围梳理一遍。

## 云睿现状：一条文本流里挤进了多少东西

云睿的配网智能问答主要查变电站、高压线路、中压配网现状、自动化开关覆盖率、中低压指标，也会做风险与问题推演。这类场景只回文字不够用，用户看完结论通常要带着筛选条件跳到对应台账或分析页，推演场景下还要把识别出的风险或问题清单写入业务库。

当时前端是 Vue 2 + Vuex，上游直连 Dify 原生 SSE。为了尽量不动后端主链路，最省事的办法就是复用同一条文本通道——而且请求和响应两头都在复用。

请求侧（`chatRequest.js` 的 `buildChatQuery`），前端会在用户问题末尾拼上业务数据载荷（`---DATA_PAYLOAD---`）、所属单位、当前时间和用户 ID（`user_org` / `current_time` / `user_id`）；上下文超限自动重开会话时，再追加一段上一轮有效问答（`---HISTORY_CONTEXT---`）。加载历史记录时，`readStoredChatQuery` 再把这些隐藏尾巴剥掉，只展示用户原本输入的内容。

响应侧，模型的 `agent_message` 文本流里依次混着前置思考、`---思考结束---` 分隔符、带公式和知识库溯源（`[citation:N]`）的正文、末尾的推荐追问列表，以及 `<route>` 协议块：

```xml
已完成该片区中压线路重过载分析，可前往台账页查看筛选明细。

<route>
{
  "routePath": "/dataManagement/feederLedger",
  "autoNavigate": false,
  "filter": {
    "type": "json",
    "content": { "feederId": "F001" }
  }
}
</route>
```

后面接入风险与问题推演时，同一个 `<route>` 标签又复用了一层语义：JSON 里没有 `routePath`，而是带 `is_risk: true` 或 `is_problem: true` 以及 `pushList` 时，代表推送入库决策。回复结束后由前端按 `businessContext` 串行调用 `executeAiPush` 入库。

![云睿配网问答现有架构：单通道文本协议复用](./images/ai-interaction-evolution/02-云睿正文协议架构.svg)

这套做法在初期上线很快，不改接口契约，也不依赖模型稳定的多工具调用。缺点同样明显：分辨哪些是正文、哪些是机器指令的工作全压在了前端。

## 前端流式解析踩到的边界

静态字符串里抠标签很简单，放到流式 SSE、打字机动画、中途停止生成和历史回放并存的环境里，边界会多出一大堆。对应到 `store/modules/chat.js`、`chatAnswerRoutes.js` 和 `MarkdownRender.vue`，主要补了五块防守：

![单通道流式解析链路：分片缓冲、语法树剥离与终态守卫](./images/ai-interaction-evolution/03-SSE流式协议解析.svg)

### 思考分隔符被分片截断

`---思考结束---`（有时模型只吐单独一行的 `思考结束`）随时会在网络分片里从中间劈开。`chatProcess.js` 里的 `hideThinkingEndTail` 会盯着缓冲区最后几行，遇到疑似半截分隔符或纯符号装饰线就先扣住不展示，等完整闭合后再结算思考耗时、把后面内容切进正文。流尾收到 Dify 的 `message` 全量快照时，还要核对偏移量，避免已经收进思考步骤的内容在正文里重复出现。

### 用 `markdown-it` 插件替代散装正则

如果正文或反引号代码段里恰好举例提到了 `<route>`，直接拿正则全局替换会误伤正常文字。

`chatAnswerRoutes.js` 把协议识别写成了 `markdown-it` 的块级与行内插件，挂在行内代码（code span）规则之后。代码段里的 `<route>` 先被当作普通代码节点保留，真正成块或位于段落末尾的协议才会被转成协议 token，并按语法树记录的行号区间从原文剥离。

### 流式尾部扣留与 `jsonrepair`

流式阶段可能刚收到 `<rou`，或者收到 `<route>{"routePath":"/planning/detail"` 还没闭合。插件只对流式最后一个段落开启 `bufferTail`：

- 尾巴是 `<route>` 的前缀子串时先暂藏，避免页面闪出尖括号；
- 开标签已出现但未闭合时，用跳过字符串内部引号和转义的 `extractJsonBlock` 配合闭合标签前缀判断继续扣留；
- 模型吐出的 JSON 偶发少引号或转义错误时，用 `jsonrepair` 兜底修复；
- 流式过程中绝不提前生成按钮。`AssistantMessage.vue` 卡死了 `message.status === 'done'` 且打字机播完（`!isTyping`）后，才挂载“立即跳转”入口。

### 其它流式毛刺与 Vue 2 性能

流末尾半截 `<a href="#...">` 溯源锚点需要单独用 inline rule 暂藏；刚收到 `- ` 还没出字的空列表项延迟渲染，避免闪烁孤立圆点；文末的“推荐追问”列表在流式阶段先整体剥离，等流结束后再拆成可点击按钮。

另外，每次分片都会重跑 `markdown-it` 生成节点树。为了避免 Vue 2 对大体积 AST 递归注入响应式 getter/setter，`MarkdownRender.vue` 每次解析后都调用 `freezeTree` 做深度 `Object.freeze`，并按单次渲染耗时动态拉长下一次重绘间隔。

### 路由校验的边界

`routeUtils.js` 的 `isNavigableRoute` 会拿 `routePath` 和 Vue Router 注册表核对，排除 `*` 通配和重定向到 `/404` 的无效路径。JSON 筛选拍平进 query，SQL 筛选只传 `sqlToken`（绑定回复 ID），同页面跳转自动区分 `push` 和带时间戳的 `replace`。

但这顶多是客户端防错，判断不了当前用户在业务上有没有权限看这组筛选数据。

## 问题拆解：四类职责混在了一条通道里

把上面的细节拆开，前端代码变重的原因不是解析写得不够巧，而是同一条文本通道同时背了四类职责：

![架构解耦视角：原本混在一条文本流里的四层职责](./images/ai-interaction-evolution/04-交互职责拆分.svg)

1. **意图表达**：模型这一轮准备输出什么正文，又要建议什么操作。
2. **消息传输**：思考状态、正文增量和交互指令怎么稳定传给客户端。
3. **界面渲染**：前端拿到数据后，按什么结构画文本、图表和按钮。
4. **可信执行**：点击之后，路由白名单、参数范围、金额计算和写库由谁校验。

顺着这四层拆，我写了两个 Demo 分别验证“后端收口协议”和“切到结构化工具调用”两条路。

## Demo 1：Spring Boot 做中间层，把解析和白名单挪回后端

Demo 1 沿用了云睿现实里的技术栈约束：Spring Boot 2.7 + Java 17 + Vue 2.7 + Dify 原生 SSE。目标是在不换 Vue 2、不动 Dify 工作流的前提下，加一层协议适配网关把前端解耦出来。

![Demo 1 架构：Spring Boot 协议适配网关与前端双时钟队列](./images/ai-interaction-evolution/05-后端归一化架构.svg)

后端主要收口了三件事：

- **入参与会话轮转**（`ChatService` + `ConversationStore` + `DifyRequestAdapter`）：前端只传 `{ query, inputs, conversationId }`，不再手拼隐藏尾巴。一个业务会话在服务端映射多个 Dify 会话 ID，遇到上下文溢出且尚未产生可见输出或工具调用时，服务端自动 `rotate()` 轮转重试。
- **增量状态机切分有序流**（`DifyEventAdapter` + `ContentStreamParser`）：直接丢弃 Dify 流尾重放整段回答的 `message` 快照，把 `agent_thought` 转成 `thinking` 和 `tool.status`。`ContentStreamParser` 做字符级扫描——Markdown 代码围栏（含 ```` ```echarts ````、```` ```mermaid ````）原样放进 `text.delta`，围栏里的 `<action>` 绝不误触发；围栏外的 `<route>` / `<action>` / `<ui>` 用 `suffixPrefixSize` 扣住分片前缀，闭合后按 `text-1 → part-1 → text-2 → part-2` 递增编号，保住正文与按钮的穿插顺序；超长（>64KB）或未闭合的控制块直接丢弃并发 `ui.warning`。
- **动作与文件白名单**（`UiNormalizer`）：模型不能直接给前端路由路径或下载 URL，只能传命中 `ALLOWED_PAGES` 的 `pageKey`、白名单参数键或命中 `ALLOWED_FILES` 的 `fileRef`。历史 `<route>` 也在这一层统一转成标准 `action` 事件：

```text
event: text.delta
data: {"partId":"text-1","text":"第一段区域分析结论……"}

event: action
data: {"partId":"part-1","type":"navigate","label":"查看 A 地区台账","target":{"pageKey":"transformer-ledger","params":{"regionCode":"A"}}}

event: text.delta
data: {"partId":"text-2","text":"第二段负荷对比……"}
```

前端这里顺带解决了一个很影响观感的问题：Dify 有时会一次吐出一大段 `text.delta` 紧跟着一个 `action`。如果前端在做打字动画时直接把 `action` 挂出来，正文才播了两行，底下的按钮就先蹦出来了；如果每来几个字就改 Vue 2 响应式状态，Markdown 和里面的图表又会高频重绘。

Demo 1 的前端（`orderedTypewriter.mjs` + `MarkdownContent.vue`）把网络接收和画面渲染拆成了两套时钟：SSE 回调只把事件压进**非响应式 FIFO 队列**，`requestAnimationFrame` 按积压字数自适应推进码点游标（`Array.from` 避免截断 emoji 代理对），每 70ms 批量提交一次文本；`action` 和 `done` 在队列里当顺序屏障，前面的文字打完才挂载按钮；已闭合的 ECharts / Mermaid 块按稳定 key 缓存，不再随追加正文反复重建。

Demo 1 的边界很清晰：前端彻底告别了标签语法，多端也能共用一套有序业务 SSE，白名单收回了服务端。但上游模型和 Spring Boot 之间依然在靠提示词拼 `<action>` 文本，解析状态机只是从浏览器搬到了 Java 服务端。

## Demo 2：切到 Tool Calling，再用点单链路验证状态归属

Demo 2 换成了 Vue 3 + `@nestjs/ai` + AI SDK 7，彻底去掉文本夹带标签，覆盖路由跳转、单选澄清、指标卡、ECharts、Mermaid，以及一条完整的点单链路（商品推荐 → 订单确认 → 微信支付演示 → 待付款倒计时 / 取消 → 满意度评价）。

### 类型化消息流替代文本拆包

![Demo 2 架构：NestJS + AI SDK 7 类型化消息流与服务端状态机](./images/ai-interaction-evolution/06-类型化消息架构.svg)

后端 `UiTools` 用 `@AgentFunction()` + `zod` 注册了 10 个强类型工具，通过 `pipeUIMessageStreamToResponse()` 输出标准 **AI SDK UI Message SSE 流**，并显式设置 `sendReasoning: false` 不把推理流发往客户端。

前端 `@ai-sdk/vue` 的 `useChat` 拿到的是拆好的 `message.parts` 数组，`MessagePart.vue` 直接按 `part.type` 和 `output.kind` 分发组件：

```vue
<template>
  <MarkdownContent v-if="part.type === 'text'" :text="part.text || ''" />
  <div v-else-if="isTool" class="part-wrapper">
    <div v-if="isStreaming" class="tool-loading">正在生成交互组件…</div>
    <div v-else-if="part.state === 'output-error'" class="part-error">
      工具调用失败：{{ part.errorText || '请重试' }}
    </div>
    <RouteCard v-else-if="output?.kind === 'route'" :payload="output" />
    <ChoiceCard v-else-if="output?.kind === 'single_select'" :payload="output" @followup="onFollowup" />
    <EChartCard v-else-if="output?.kind === 'chart'" :payload="output" />
    <ProductListCard v-else-if="output?.kind === 'product_list'" :payload="output" @followup="onFollowup" />
    <OrderCard v-else-if="output?.kind === 'order'" :payload="output" @followup="onFollowup" />
    <RatingCard v-else-if="output?.kind === 'rating'" :payload="output" @followup="onFollowup" />
    <NoticeCard v-else-if="output?.kind === 'notice'" :payload="output" />
  </div>
</template>
```

![Demo 2 工作台界面：不同工具输出直接映射为受控卡片与图表组件](./images/ai-interaction-evolution/11-AI-SDK实验界面.png)

用了 Tool Calling 之后，渲染层仍然不能直接执行模型吐出的代码。`show_chart` 只收最多 20 条 `{ name, value }` 数值，由前端 `EChartCard.vue` 转成固定的柱状图、折线图或饼图配置；`show_diagram` 在服务端拦截 `click` 和 `%%{init:}` 指令，前端开 Mermaid `strict` 模式并经 `DOMPurify` 清洗 SVG；`navigate_page` 只收路由枚举，必须由用户手动点击卡片按钮才执行 `router.push()`。

### 点单闭环与三层状态边界

静态展示卡片走到上面就够了，但真做到类似瑞幸那样的下单交互，难点会从“怎么画卡片”变成“点完之后状态归谁管”。

![瑞幸 AI 点单的可见交互阶段](./images/ai-interaction-evolution/10-瑞幸点单交互.jpg)

Demo 2 用 `OrdersService` 写了一个服务端内存订单状态机，把 `recommend_products → prepare_order → pay_order / cancel_order → ask_rating` 五个工具串起来：

- 下单工具只收枚举白名单里的 `productId` 和数量，单价、优惠和应付金额全部由服务端目录计算，入参里没有价格字段；
- 用户关闭支付演示抽屉未完成支付时，服务端调用 `markPending` 写入 `expiresAt = now + 5min`，下发带倒计时的待付款卡；
- 已支付订单拒绝取消（返回 `NoticeCard` 提示），超时订单在尝试支付时由服务端 `hasExpired()` 裁决并自动取消，`pay` 和 `cancel` 均做幂等。

![Demo 2 点单闭环：服务端订单状态机与三层状态边界](./images/ai-interaction-evolution/08-订单状态机.svg)

实际跑起来的录屏如下：

![Demo 2 实机录屏：推荐商品 → 确认订单 → 支付完成与评价](./images/ai-interaction-evolution/nexus-flow.gif)

点击卡片上的“去下单”或“立即支付”时，`ChatPanel.vue` 发出的是一条带 `metadata.hidden = true` 的隐藏用户消息（若上一轮流还在跑，先放进 `queued` 等 `ready` 后补发），渲染列表过滤掉隐藏气泡。服务端推进状态后，**推下来一张新卡片，旧卡片随即锁定变成历史快照**，不会原地把旧卡片上的“待支付”涂改成“已支付”。

按这个闭环拆，状态必须严格分成三层：

1. **纯视觉瞬时态**（`PaySheet.vue` 支付抽屉开关、按钮 loading）：只留在组件内部 `ref`，不发请求，不写进消息流。
2. **客户端派生态**（待付款 5 分钟倒计时、到期禁用按钮、取消前二次确认弹窗）：按服务端下发的 `expiresAt` 本地计算，只负责即时交互反馈，不作业务凭据。
3. **权威业务状态**（金额、超时裁决、支付与取消是否生效）：唯一真相源在服务端（Demo 里是 `OrdersService`，生产环境对应数据库与支付回调）。消息里的卡片只是某一刻的状态快照。

三套方案放在一张表里对照：

| 维度 | 云睿现状 | Demo 1（Spring Boot 网关） | Demo 2（NestJS + AI SDK 7） |
| --- | --- | --- | --- |
| 意图表达 | 提示词约定 `<route>` 与分隔符 | 上游仍用 `<action>` / `<route>` | `@AgentFunction` + Zod 工具调用 |
| 协议解析位置 | 前端 Vuex + `markdown-it` 插件 | 服务端 `ContentStreamParser` | 模型与 AI SDK 原生拆分 `parts` |
| 流式顺序控制 | 流结束且打字播完再挂按钮 | 后端编号 + 前端 FIFO 队列屏障 | 按 `UIMessage.parts` 原序与状态渲染 |
| 安全与状态 | 前端路由表校验 + 异步入库 | 服务端 `pageKey` / `fileRef` 白名单 | 服务端算价、状态机与幂等 |
| 适用场景 | 单端快速落地，问答和跳转为主 | 不改上游工作流，需多端复用与收口 | 多类业务卡片、表单与状态闭环 |

## 市面上的方案分别落在哪一层

带着上面三套代码再看社区里的协议和框架，它们其实不是谁淘汰谁的关系，而是各自落在四层职责的不同位置：

![主流 AI 交互技术栈分层地图](./images/ai-interaction-evolution/07-主流方案分层地图.svg)

- **意图表达层**：从正文约定 XML / Markdown 标签走向 JSON Schema / Tool Calling，解决的是让模型按强契约交出结构化参数。
- **消息与事件传输层**：Demo 1 自定义的有序业务 SSE、Vercel AI SDK 的 `UIMessage.parts` [5][6]，以及专门定义 Agent 运行进度、状态同步与人工中断协作的 **AG-UI** [7]，都在标准化服务端到客户端的事件管道。
- **界面渲染与宿主层**：卡片形态固定时，本地写受控组件映射最轻最稳。如果业务需要 Agent 动态拼装事先没写死版式的界面，Google 在 2026 年 11 月发布 1.0 稳定版的 **A2UI** [1][8]（以及生态里的 `@ant-design/x-card` [4]）让模型下发受限的组件描述 JSON，由客户端渲染可信原生组件。如果要在对话里直接嵌一个带完整交互逻辑的独立微应用，**MCP Apps** 允许工具声明 `ui://` 资源并在沙箱 iframe 中加载 [2]，也可以和 A2UI 组合使用 [3]。
- **可信执行与状态层**：白名单校验、接口鉴权、幂等控制和业务数据持久化始终归业务后端，上面任何一层前端协议都替代不了。

## 什么时候该演进，怎么改

单端 Web、以文本分析和页面跳转为主时，云睿现有的 `markdown-it` 插件加尾部守卫已经能稳住边界，没必要为了追新架构推倒重写。真正需要往上升级，通常看四个信号：

![回到业务现场：AI 交互架构渐进演进决策路径](./images/ai-interaction-evolution/09-选型决策图.svg)

1. **多端复用**：除了 Web，还要接小程序、移动端或外部嵌入，各端各自维护一套思考分隔符和 `<route>` 插件代价太高，此时先做 Demo 1 那种服务端事件归一化。
2. **交互进入业务闭环**：不再只是“跳去某个页面”，而是要在对话里做多步参数确认、审批、工单或下单流转，切到 Demo 2 的 Tool Calling + 类型化 `parts`，把状态收进服务端。
3. **涉及写库与数据权限**：像推演结果入库或带筛选条件查数据，不能把模型吐出的路径或过滤表达式当已授权凭据，必须收紧成服务端签发的受控标识和接口级鉴权。
4. **跨团队动态下发界面**：十几张以内固定卡片直接写本地受控组件最划算；确有平台化动态组装组件树或嵌入独立子应用的需求，再评估 A2UI 或 MCP Apps。

落到云睿的渐进改造，按三步走最稳妥：

1. **加固现有边界**：保留 `chatAnswerRoutes.js` 的 `markdown-it` 插件实现，把分片截断、反引号示例、未闭合标签、断流停止补成自动化单测；后端补齐跳转与入库接口的权限校验。
2. **抽后端流式适配层**：把请求侧手拼 `DATA_PAYLOAD` / `user_org` 尾巴、响应侧切分思考分隔符和剥离 `<route>` 迁到服务端，前端改接干净的有序业务 SSE。
3. **新交互走类型化工具**：存量问答不动，新加的复杂卡片和多步操作不再往 `<route>` 里塞新字段，直接走 Tool Calling + 类型化消息片段 + 服务端业务状态接口。

## 参考资料

1. [Google Developers Blog：A2UI 1.0（2026-11-11）](https://developers.googleblog.com/a2ui-10-build-delightful-fast-reliable-agentic-experiences/)
2. [MCP Apps：Overview](https://apps.extensions.modelcontextprotocol.io/)
3. [Google Developers Blog：A2UI + MCP Apps（2026-06-17）](https://developers.googleblog.com/en/a2ui-and-mcp-apps/)
4. [Ant Design X：@ant-design/x-card](https://x.ant.design/x-cards/introduce/)
5. [AI SDK UI：Chatbot](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot)
6. [AI SDK UI：Chatbot Tool Usage](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage)
7. [AG-UI：Events](https://github.com/ag-ui-protocol/ag-ui/blob/main/docs/concepts/events.mdx)
8. [A2UI 官方入口](https://a2ui.org/)
