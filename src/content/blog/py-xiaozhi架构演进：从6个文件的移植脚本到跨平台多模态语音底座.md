---
title: 'py-xiaozhi 架构演进复盘：从 6 个文件的移植脚本到跨平台多模态语音底座'
description: '回顾我维护 py-xiaozhi 从 v1.0.0 到 v2.2.2 这 810 次提交的架构演进，聊聊一个跟着 ESP32 固件抄作业起家的小脚本，是怎么踩着单体膨胀、音频卡顿、协议切换和插件隔离的坑，一步步改造成今天这套架构的。'
pubDate: 2026-11-29
tags:
  - py-xiaozhi
  - 架构演进
  - Python
  - MCP
  - 音频架构
  - PySide6
categories:
  - 架构设计
---

经常有来读 `py-xiaozhi` 源码的朋友问我：为什么这里要抽一层 `ViewPort`、为什么 `PluginManager` 不做动态拓扑排序、为什么连音乐播放都要狠心删掉做成子进程外挂？

如果你直接打开最新的 `main` 分支看，确实容易觉得抽象层有点多。但如果把时间拉回 2025 年 2 月 16 日我写下第一版代码的那天，顺着到 2026 年 11 月底 `v2.2.2` 这 810 次提交往回看，就会发现每一次架构改动都不是拍脑袋“过度设计”，基本全是被真实踩过的坑逼出来的。

趁着 `v2.2` 刚收尾，我把这两年的演进脉络、技术栈切换和背后的取舍完整复盘一遍。

---

## 先看全局：不到两年，代码长成什么样了？

2025 年初，虾哥（78）的 [xiaozhi-esp32](https://github.com/78/xiaozhi-esp32) 突然火了——一块几十块钱的 ESP32-S3 开发板，接个麦克风和喇叭，就能跟云端大模型做低延迟的流式语音对话，还能打断、有表情、能控设备。

当时我手头不想一直折腾硬件，也看到很多人想直接在电脑、树莓派或者地瓜派（D-Robotics RDK）上跑一套同款客户端，顺便接桌面摄像头、系统音量、本地软件。于是就顺手起了 `py-xiaozhi` 这个仓库。最早的想法非常朴素：**把 `xiaozhi-esp32` 的 C++ 固件逻辑用 Python 在桌面端和 Linux 板上重实现一遍**。

结果没想到社区越滚越大，需求越提越多。从 `v1.0.0` 到 `v2.2.2`，整个项目大概走了四个阶段，`src/` 目录从最初的 **6 个文件**长到了 **189 个文件**，中间还狠心干了一次把主控类彻底删掉的“推倒重写”：

![py-xiaozhi 四代架构演进全景](./images/py-xiaozhi-architecture-evolution/01-evolution-timeline.svg)

回头看图里那组数字挺感慨的，尤其是 `src/application.py` 的行数变化：`0 → 1046 → 1264 → 1530 → 直接删除`。它基本就是我踩坑再到动手拆架构的真实写照。

---

## 阶段一（v1.0.0 → v1.1.6）：跟着固件“抄作业”的草莽期

2025 年 2 月 16 日打下 `v1.0.0` 时，整个 `src/` 下面只有 6 个文件：`ota.py`、`mqtt_client.py`、`audio_transmission.py`、`gui.py`、`config.py`、`utils.py`。

那会儿 `requirements.txt` 就 7 行依赖：

- `requests`：启动时请求 OTA 接口拿设备配置和服务器信息；
- `paho-mqtt` + `cryptography`：走 MQTT 建控制连接，用 AES-CTR 给 UDP 语音包加密；
- `PyAudio` + `opuslib`：录音、放音和 Opus 编解码；
- `pynput` + `pycaw`：监听按键和调 Windows 音量；
- 界面图省事直接用了 Python 自带的 `Tkinter`，画了个 `300x200` 的极简窗口，状态栏和按钮全挤在一起。

两周后的 `v1.1.0`（2025 年 3 月），我照着 `xiaozhi-esp32` 1.1.2 固件的结构做了一次规整，引入了熟悉的 `Application` 主控类，把通信、显示、音频、设备控制拆进了 `protocols/`、`display/`、`audio_codecs/`、`iot/` 几个目录。到 4 月底 `v1.1.6` 时，第一代技术栈基本成型：

- **通信**：补齐了 **WebSocket（WSS）** 和 **MQTT + UDP** 两套协议；
- **唤醒词**：上了 `Vosk` + `pypinyin`，外加 `webrtcvad` 做语音活动检测；
- **界面**：从 `Tkinter` 换成了 `PyQt5`（用 `Tkinter` 塞流畅的 GIF 表情和聊天输入框实在太折磨人了），顺便给 Linux 嵌入式留了一个极简 `cli_display`；
- **设备控制**：沿用了当时小智固件的私有 IoT 协议（`type: "iot"`），靠 `Thing` / `ThingManager` 挂上了灯、摄像头视觉（`CameraVL`）、音乐播放器（`pygame`）、温湿度传感器。

### 顺带解释一下：为什么一直保留 WebSocket 和 MQTT+UDP 两套协议？

经常有人问我，WebSocket 明明啥都能传，为啥还要费劲维护一套 MQTT 加 UDP 加密通道？

这其实是跟着整个 `xiaozhi-esp32` 服务端生态走下来的，两套协议各有各的适用场景：

```mermaid
flowchart LR
    subgraph Client["py-xiaozhi 客户端"]
        PM["ProtocolManager"]
        WS["WebsocketProtocol<br/>单连接承载控制 JSON + 二进制 Opus 帧"]
        MQTT["MqttProtocol<br/>MQTT 控制面 (JSON / OTA / MCP / Hello)"]
        UDP["MqttUdpChannel<br/>UDP 音频面 + AES-CTR 帧加密"]
        PM --> WS
        PM --> MQTT
        MQTT -. "Hello 协商密钥/端口/Nonce" .-> UDP
    end

    subgraph Cloud["小智云端 / 自建服务端"]
        WSSrv["WebSocket Gateway<br/>(WSS 加密)"]
        MQTTSrv["MQTT Broker + UDP 媒体网关"]
    end

    WS <-->|"TCP / TLS 单通道"| WSSrv
    MQTT <-->|"TCP / TLS 长连接"| MQTTSrv
    UDP <-->|"UDP 低延迟音频流"| MQTTSrv
```

1. **WebSocket 胜在省事、好穿透**：一条 WSS 连接同时传控制 JSON 和二进制 Opus 语音帧，过公司代理、反向代理、防火墙都顺畅，大家自己搭后端时调试门槛最低，所以桌面端我把默认协议设成了它。
2. **MQTT + UDP 胜在弱网实时性和连接成本**：语音是强实时流，TCP 一旦丢包重传就会触发队头阻塞（Head-of-Line Blocking），卡顿感很明显。把控制信令（Hello、TTS 状态、MCP 调用）留在轻量的 MQTT 长连接上，真正对延迟敏感的 Opus 音频帧走独立的 **UDP 通道**，并用 MQTT 握手下发的密钥做 **AES-CTR** 加密——这也是后来 `v2.1` 我把 MQTT 里的 UDP 通道和加解密单独拆成 `mqtt_udp.py`、`mqtt_crypto.py` 的原因。

阶段一迭代飞快，但也埋下了第一颗雷：什么新逻辑我都顺手往 `src/application.py` 里塞。多线程、`PyAudio` 阻塞读写、各种回调缠在一起，到 `v1.1.6` 这个文件已经涨到了 1264 行。

---

## 阶段二（v1.1.7 → v1.1.8）：底层依赖大换血，单体正式触顶

2025 年 6 月到 8 月，是项目动静最大的三个月。用户越来越多之后，各种奇葩系统和声卡环境把 issue 区塞满了，逼着我把几个核心底层依赖全换了一遍。

### 1. 音频库：`PyAudio` → `sounddevice` + `soxr`

被 `PyAudio` 折磨过的人应该深有体会：Windows 和 macOS 上安装动不动报找不到 `portaudio.h`，阻塞读写在切状态时动不动抛出 `Stream not open` 或者重复拉起音频线程；更麻烦的是，服务端协议要求 `16kHz` 输入、`16kHz/24kHz` 输出，但真实用户的 USB 麦、蓝牙耳机、macOS 内置声卡大多只认 `44.1kHz` 或 `48kHz`。

6 月份我把底层切到了 **`sounddevice` + `soxr`**：
- `sounddevice` 底层一样是 PortAudio，但回调模式干净得多，而且直接吐 **NumPy 数组**，少了很多无意义的字节拆装；
- `soxr`（libsoxr 的 Python 封装）支持流式重采样（`ResampleStream`），能稳稳处理非整除采样率转换（比如 `16kHz ↔ 44.1kHz`），音频变调、爆音和卡顿基本都是靠它压下去的。

### 2. 唤醒词：`Vosk` → `Sherpa-ONNX`

早期的 `Vosk` 是通用离线语音识别模型，拿来做唤醒词太重了：模型体积大、CPU 占用高，靠转写文本再去碰拼音，误唤醒和叫不醒反复拉扯。

8 月份切到了新一代 Kaldi 团队的 **`sherpa-onnx`（KeywordSpotter）**：
- 纯端侧 ONNX 推理，轻量且跨平台（桌面和树莓派/ARM 板都能扛得住）；
- 原生就是为关键词检测（KWS）设计的。配合我自己写的 `pypinyin` / BPE 转换器，用户在设置页敲一句中文唤醒词，程序自动转成拼音或 token 写进 `keywords.txt`，不用重新训练模型就能自定义唤醒词。

### 3. 并发模型与工具生态：`asyncio` + 全面接入 MCP

7 月份我咬牙合了一次很猛的分支：`refactor/async_app`，把主流程从一团乱麻的 `threading` 全量切到了 `asyncio`。

几乎同一时间，**MCP（Model Context Protocol）**火起来了，`xiaozhi-esp32` 服务端也顺势推出基于 JSON-RPC 2.0 的设备端 MCP 协议，准备取代原先扩展性很差的私有 `type: "iot"`。

在端侧语音助手里，MCP 的角色是反过来的：**云端大模型/网关是 MCP Client，我的 `py-xiaozhi` 客户端是 MCP Server**。设备连上以后，云端发 `tools/list` 问你这台电脑能干嘛，客户端把本地工具报上去；你说一句“帮我截个屏看看报错”或者“把音量调到 50”，云端顺着现有的 WebSocket/MQTT 通道下发 `tools/call`。

这一步方向没错，但当时我有点上头，往主仓库里塞了一大堆工具：高德地图、12306 查票、菜谱、日历数据库，甚至还塞了一整套八字命理分析模块（9 个文件）；同时 `v1.1.8` 还合了第一版 `feature/aec`（PR #200，中间在 WebRTC APM 和 `pyaec` 之间还来回折腾了一轮）。

结果就是，到 `v1.1.8` 时，`src/` 涨到了 113 个文件，而 **`src/application.py` 膨胀到了 1530 行**：

- `Application` 是个全局单例，手里攥着协议、音频、显示、唤醒、IoT、MCP 所有对象；
- 各个子模块又反过来到处调 `Application.get_instance()` 和 `ConfigManager.get_instance()`；
- `PyQt5` 跑在自己的主线程事件循环里，`asyncio` 跑在另一套循环里，跨线程信号和锁交织成一团。

那阵子我自己改代码都发怵：改一处音频逻辑可能把 UI 冻住，退出程序时隔三差五残留子线程或 PortAudio 崩溃，单元测试更是完全没法下手。单体架构彻底走到头了。

---

## 阶段三（v2.0.0）：推倒重来，亲手删掉上帝对象

从 2025 年 11 月到 2026 年 5 月，我拉了个 `feature/new_architecture` 分支，断断续续花了半年，下定决心干了一件事：**直接把 1530 行的 `src/application.py` 删了**，整个骨架推倒重写。

![从 v1.1.8 上帝对象到 v2.2 微内核插件架构对比](./images/py-xiaozhi-architecture-evolution/02-monolith-vs-container.svg)

### 1. 内核瘦身：`ServiceContainer` + `EventBus` + 5 个内置插件

拆完之后，整个运行时变成了一层很薄的微内核（`src/core/` + `src/bootstrap/`）：

- **`ServiceContainer`**：唯一的组合根，负责把所有组件组装起来并接管启停生命周期；
- **`EventBus`**：纯异步事件总线，组件之间不再互相持有引用。我顺手加了 `_KNOWN_EVENTS` 白名单检查，事件名拼错直接打 warning，防住动态语言用字符串发事件静默丢失的坑；
- **`StateManager`**：设备状态和监听模式的单一真源，改状态时在 `asyncio.Lock` 里改字段，广播 `DEVICE_STATE_CHANGED` 放在**锁外**，防止订阅回调里再切状态导致死锁；
- **`TaskManager` & `ResourcePool`**：所有后台协程统一交给 `TaskManager` 管，所有原生资源（Opus C 指针、soxr 流、音频设备、子进程）都注册进 `ResourcePool`，退出时按顺序回收，总算把以前关软件随机崩溃的毛病治好了。

原来的核心业务全部拆成了 5 个平等的内置插件：`AudioPlugin`、`McpPlugin`、`WakeWordPlugin`、`UIPlugin`、`ShortcutsPlugin`。它们拿不到 `ServiceContainer` 本身，只能通过两份很窄的契约跟内核打交道：
- `PluginContext`：只读视图（查当前状态、读配置、订阅总线）；
- `PluginCommands`：受控指令（发起聆听、打断对话、派生受管任务、请求退出）。

### 2. UI 二次换血：为什么从 `PyQt5` 换到 `PySide6 + QML + qasync`？

2025 年 12 月底，我把整个视图层用 `PySide6 + QML` 重写了一遍。换栈不是图新鲜，主要是这三个现实问题躲不过去：

1. **许可协议与维护**：`PyQt5` 是 GPL/商业双许可，而 `PySide6` 是 Qt 官方维护的 LGPL 绑定，对开源和分发友好得多，也一直跟着 Qt 6 更新。
2. **Widgets 写现代桌面界面太累**：无边框透明窗口、macOS 交通灯自绘标题栏、平滑表情切换、一整套设置页，用 Qt Widgets 写样式表改到怀疑人生；换成声明式的 **QML** 加上统一的 `Theme.qml` Token 后，界面才像个正经桌面应用。
3. **最爽的一步：`qasync` 合一事件循环**。以前 `PyQt5` 和 `asyncio` 两套循环互相倒腾，跨线程竞态修完一个又冒一个。现在 `src/cli.py` 里用 `qasync.QEventLoop(qt_app)` 直接把 Qt 主循环和 Python `asyncio` 合成了**同一个单线程事件循环**——UI 按钮可以直接触发 `async` 协程，协议消息也能在同一个循环里直接推视图，少了一大半胶水代码。

当然跨平台 GUI 的坑一点没少踩，看我留在 `src/cli.py` 和 `pyproject.toml` 里的注释就知道：Windows 上用 OpenGL 配无边框透明窗口，高频拖拽时会触发 WGL/DWM 合成卡死，最后切回了 Qt 6 原生 `d3d11` 后端；Linux 下要专门检测 Wayland 设 `QT_QPA_PLATFORM=wayland;xcb`；最近还踩到了 PySide6 6.12 在 Python 3.10/3.11 上的 `PYSIDE-3509` 崩溃，专门在依赖里锁了 `<6.12`。

也是在这个阶段，我把依赖管理迁到了 **`uv` + `pyproject.toml`**，并把 `PySide6` 和 `qasync` 拆进了可选依赖（`uv sync --extra gui`）。因为很多朋友是把 `py-xiaozhi` 装在树莓派或无桌面 Linux 板子上跑的，以前装个无头版本还得拉几百兆 Qt；现在默认安装只带基础音频与 GPIO，而且 `src/cli.py` 严格延迟导入 Qt，不走 GUI 绝不碰 PySide6。

### 3. 给 MCP 做第一轮减法

v2.0 顺手把阶段二头脑发热塞进来的业务全砍了：八字命理、高德地图、12306 查票全部删除；`system` 工具拆成 `volume` 和 `app` 两个独立模块，并用 `psutil` 重写了进程操作，把早期拼 shell 命令带来的命令注入隐患清掉了。

---

## 阶段四（v2.1.0 → v2.2.2）：把“能用的新架构”打磨成平台化底座

v2.0 发完之后，架子是立住了，但真跑起来还有不少毛刺。2026 年 7 月到 11 月这半年，是我花精力最多、也是把模块边界收得最紧的一段时间。

### 1. 清零全局单例，以及一次主动“回退”的克制

v2.0 虽然删了 `Application`，但 `ConfigManager`、`Logging`、`ActivationService`、`McpServer` 这些地方还留着 `get_instance()` 懒单例。7 月份做 `v2.1.0` 时，我花了整整一周把仓库里所有全局单例全清零了——统一改由 `ServiceContainer` 创建并显式注入，之后跑测试终于可以同时起多个互不干扰的容器实例了。

`PluginManager` 这里我也走过一段弯路：
- 2025 年 11 月，给插件加了“优先级数字”；
- 2026 年 1 月，升级成了“依赖声明 + 动态拓扑排序”；
- 2026 年 10 月（PR #331），我**亲手把动态拓扑排序删了**，改成现在的写法：在 `src/bootstrap/plugin_wiring.py` 里按明确写死的顺序注册这 5 个内置插件（`Audio → MCP → WakeWord → UI → Shortcuts`），启动前做一次静态校验（`requires` 必须排在前面），运行中如果上游失败就沿 `requires` 向下传播跳过。

走了一圈退回“写死顺序”，想通的道理很简单：内置核心插件拢共就 5 个，动态拓扑排序除了把装配顺序藏起来、增加读代码的心智负担外，几乎没有实际收益。反倒是把顺序摊在明面上，再配上**非致命降级**（比如机器没插麦克风导致 `AudioPlugin` 失败，不会整个程序闪退，而是跳过 `WakeWordPlugin` 并通过 `EventBus` 弹出 `DEGRADED_AUDIO_NOTICE` 提示，文字聊天和 MCP 照常用），对用户实用得多。

### 2. 多端显示收口：`ViewPort` 协议 + Textual TUI + 免重启热切换三语

早期的 `cli_display` 其实就是不停在终端里打日志，交互很粗糙。v2.1 我先把 UI 层切成了三块：
- **`ViewPort`（40 行 Python Protocol）**：只管怎么画——`set_status`、`set_emotion`、`set_chat_text`、`set_media_line`、`set_button_text`、`set_auto_mode`；
- **`UiPresenter`**：把设备状态、媒体状态、语言文案翻译后推给 `ViewPort`；
- **`SessionActions`**：把用户的点击和按键意图转成会话指令。

界面和业务彻底拆开之后，接新端就顺手多了：
- 2026 年 7 月，我用 **Textual** 写了全屏终端 **TUI（`--mode tui`）**，设置页、快捷键、日志面板全塞进了终端里，10 月直接把老旧的 CLI 删了；
- 树莓派这类板子走 **`--mode gpio`**（`gpiozero` + `lgpio`）；
- 桌面走 **`--mode gui`**（PySide6 + QML）。

到了 v2.2.0（2026 年 11 月），社区一直呼声很高的多语言支持我也补上了——用纯标准库写了一套轻量 i18n 引擎（内置简体中文、English、Tiếng Việt）。因为展示逻辑已经收拢在 `UiPresenter` 和 QML 桥接层里，切语言时回调 `refresh_locale()` 重推一遍状态就行，**GUI 和 TUI 都不需要重启**。

### 3. 会话状态机：用“代际版本号”治好异步竞态

做语音交互最折磨人的往往不是算法，而是异步状态机的边界竞态。比如 AI 正在说话（`SPEAKING`），你突然打断进入新一轮聆听（`LISTENING`），结果上一轮 TTS 的播放排空回调（`_drain_tts_playback`）晚了半拍才回来——如果不做校验，它会把你新一轮对话直接重置回 `IDLE` 掐断。

后来我在 `src/bootstrap/session.py` 的 `ConversationSession` 里上了两道保险：
1. **代际版本号（Generation Counter）**：维护 `audio_generation`、`_tts_generation`、`_notification_generation`。每次打断、重置或新 TTS 启动就自增版本号；所有耗时异步操作 `await` 回来先对版本号，对不上直接丢弃，绝不污染新会话。
2. **AEC 实时探测与半双工自动降级**：只有底层 AEC 引擎真的处于 `active` 时，才允许全双工（`ListeningMode.REALTIME`，边播边听、随时插话）。如果驱动异常导致 AEC 失效，`sync_audio_state()` 会在 `await` 发网络包**之前**先把上行采集门闩关上，状态切回 `SPEAKING`、模式降级为 `AUTO_STOP`，防止把喇叭里的声音原封不动录回去让大模型跟自己聊天。

加上 v2.1.2 补上的服务端单向通知播报（`NOTIFYING`），现在整套状态流转已经非常清晰：

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> LISTENING: 唤醒词 / 按键，通道与 listen 就绪
    IDLE --> NOTIFYING: 收到服务端单向 notify 推送
    NOTIFYING --> IDLE: 通知播报排空完成 / 被取消
    NOTIFYING --> LISTENING: 用户唤醒或按键打断通知

    LISTENING --> SPEAKING: 收到 tts.start (半双工 AUTO_STOP / MANUAL)
    LISTENING --> LISTENING: 收到 tts.start 且 AEC 在位 (全双工 REALTIME)
    LISTENING --> IDLE: 手动停止 / 打断 / 网络异常复位

    SPEAKING --> LISTENING: tts.stop 播完排空 且 keep_listening=true
    SPEAKING --> IDLE: tts.stop 播完排空 且 不续听 / 打断
    SPEAKING --> SPEAKING: REALTIME 下 AEC 失效 → 立刻关门闩降级 AUTO_STOP
```

### 4. 音频解耦与系统级 AEC：v2.2 动得最爽的一刀

直到 v2.1，`py-xiaozhi` 里都内置了一整套酷我音乐播放逻辑——搜歌、换直链 API、拉歌词、本地缓存全绑在主仓库里。维护下来痛苦得要命：第三方音乐接口隔三差五挂一次，我得跟着发版修接口；而且播放逻辑和 `AudioCodec`、TTS 状态纠缠在一起，音乐和语音打架、卡死事件循环的 issue 没完没了。

v2.2.0 我干脆彻底做了“三层解耦 + 剥离音源”：

1. **`AudioMixer`（`src/audio_codecs/mixer.py`，零业务语义）**：输出端拆成三条独立的 `PcmFifo` 轨道——前景轨（`tts`、`notification`）和背景轨（`background`），对上层只给受限的 `AudioTrackHandle`（带 0.3s 水位背压，防 FFmpeg 解码狂飙吃爆内存）。只要前景轨有声音，背景轨自动乘以 `0.35` 增益做**闪避（Ducking）**，并在语音间隙保留 10 块（200ms）hangover，避免人声换气时背景音乐忽大忽小地抽搐。
2. **`AudioDecoder`（`src/audio_codecs/audio_decoder.py`）**：抽成通用的 FFmpeg 流式解码器，不管 MP3、FLAC 还是在线流，统一吐出 `float32` PCM。
3. **无音源 `MediaPlayer`（`src/media/media_player.py`）**：把内置酷我音乐彻底删掉！宿主只留一个不关心“歌从哪来”的通用播放器，校验 URL 合法后喂给 `AudioMixer` 背景轨，并自己监听 `EventBus`——TTS 开播时，如果 AEC 在位就混音闪避，如果没开 AEC 就自动暂停、等 TTS 播完再自动续播。

顺着这条线，我在 v2.2.0 把最后一块短板也补齐了：**三端系统级 AEC**。

之前基于本进程输出的 `SelfFarEndSource` 只能消掉 `py-xiaozhi` 自己发出的声音。只要你电脑同时开着网易云音乐、B 站或者会议外放，麦克风一样会把那些声音录进去，干扰唤醒词和识别。

于是我抽了 `FarEndSource` 协议，在 `libs/system_loopback/` 下手写了三端**零第三方依赖**的原生 C/C++/Objective-C 系统音频回环库，统一暴露一套 C ABI，内部用无锁 SPSC Ring Buffer 缓存整机扬声器输出：
- **macOS**：Core Audio Process Tap（`CATapDescription` + 私有聚合设备，macOS 14.2+ 直接能用，不用再折腾装 BlackHole 虚拟声卡）；
- **Windows**：WASAPI Shared-Mode Loopback（加了 10ms 静音保活，防止系统静音时回环流停转）；
- **Linux**：动态 `dlopen("libpulse.so.0")`，通过异步 `pa_threaded_mainloop` 录 `@DEFAULT_MONITOR@`，PulseAudio 和 PipeWire 通吃。

线程模型上我踩过几次锁竞争卡顿的坑，最后定了死规矩：**输出回调和输入回调之间严禁共享锁**。输出侧只做微秒级拷贝入队；所有的 `soxr` 重采样、远端排空（`drain_16k()`）、近端因果对齐 FIFO 和 WebRTC APM 10ms 帧交织处理，全收拢在采集线程里跑。如果用户没给系统录屏/音频权限或者拔了声卡，`SystemLoopbackFarEndSource` 会无感回退到 `SelfFarEndSource`；万一 APM 连续出错 5 次，直接旁路降级半双工——死保主通话链路不断。

![v2.2 实时音频架构：多轨混音、自动闪避与系统级 AEC 闭环](./images/py-xiaozhi-architecture-evolution/03-audio-pipeline-mixer-aec.svg)

### 5. MCP 外挂宿主：子进程隔离与双向 RPC

删掉内置酷我之后，大家还是想听歌、听播客、接 Home Assistant，怎么解决？靠的就是 v2.1 引入、v2.2 补齐的 **MCP 外挂插件宿主**（`src/mcp/plugins/`）。

如果只是拿 `importlib` 把第三方脚本直接加载进主进程，很快就会碰到两个大坑：一是依赖冲突（不同外挂带不同版本的第三方 SDK），二是稳定性与安全（外挂写个死循环或崩溃，直接把主进程音频和 UI 一起带走，甚至顺手把用户配置里的密钥读走）。

所以这套外挂机制我做成这样：

![从内置酷我到 MCP 外挂宿主：子进程隔离与双向 RPC 架构](./images/py-xiaozhi-architecture-evolution/04-mcp-plugin-host-rpc.svg)

1. **进程隔离（`python-subprocess`）**：外挂可以直接在设置页通过 ZIP 包或目录导入，运行时由 `PluginSubprocessSession` 拉起独立子进程（`subprocess_worker.py`；PyInstaller 打包版则复用主程序加 `--mcp-plugin-worker`），主进程完全不 `import` 插件代码。启动时 `bootstrap` 拉取工具 schema，之后通过 stdin/stdout 的 JSON 行协议代理工具调用。
2. **能力最小化暴露（`McpHost`）**：外挂拿不到全局 `ConfigManager`，只能按 `allow_get` 白名单申请能力；就算拿配置，给的也是 `ReadOnlyConfig`——用 `MappingProxyType` 冻结只读，同时把 URL 里的用户信息、查询参数和片段全脱敏剥掉。
3. **双向 RPC 接回宿主播放器**：进程隔离之后出现个新问题——外挂碰不到主进程声卡和 `AudioMixer`，音乐外挂怎么放歌？我在 v2.2 给子进程通道补上了**反向 RPC**，外面包了一层 `MediaPlayerFacade`，只暴露 `play_url`、`pause`、`resume`、`stop`、`seek`、`get_status`、`set_subtitle` 这 7 个动作，同时每个外挂实例绑定 `PluginLifecycle` 令牌和 `owner_id`。外挂只管搜歌拿直链，播歌、混音、TTS 闪避全交给宿主；你在设置页一点卸载，`PluginLifecycle.revoke()` 立刻作废句柄，宿主按 `owner_id` 精准停播这首歌，不会留任何脏状态。

同时，主进程的 `McpServer` 也跟进了最新的 **MCP `2026-07-28`** 规范（兼容 `2024-11-05`），工具注册改成了 `add_tools_atomic` 事务提交——一批工具里只要有一个重名冲突就整批回滚。

---

## 聊点实在的：这套架构的取舍与代价

写了这么多演进，也得诚实说说我自己维护下来觉得最痛的代价。

**第一，Python 做跨平台桌面分发的维护成本真的高。**
选 Python 是为了吃 AI 生态红利（`sherpa-onnx`、`openai`、`numpy`、`opencv`）和开发效率，同时能无缝覆盖树莓派、RDK 这类 ARM Linux 嵌入式板子。但代价翻一眼我的 `git log` 就全懂了：为了把 Python + PySide6 + FFmpeg + `libopus` + `webrtc_apm` + 三端原生 `system_loopback` 打进 Windows/macOS/Linux 安装包，我隔三差五就得跟 Windows UTF-8 manifest、macOS 签名与权限、PyInstaller/UnifyPy 路径、Linux ALSA 128 声道虚拟设备、PySide6 底层崩溃硬碰硬。

这也是为什么我后来又另起炉灶做了 Electron 版的 `xiaozhi-desktop`——如果只是面向普通桌面用户，想要 Live2D、悬浮窗和丝滑的安装体验，Web 技术栈省心太多；而 `py-xiaozhi` 演进到今天，定位其实已经非常明确了：**面向开发者、极客和边缘 ARM 硬件（比如地瓜派 `xiaozhi-in-rdk` 生态）的可编程多模态语音主控框架**。

**第二，抽象多了之后，二开上手门槛确实比 v1.0 高了不少。**
v1.0.0 时就 6 个文件，谁克隆下来半小时都能魔改；到 v2.2.2 拆成 189 个文件后，从启动到发出一句语音要经过 `cli` → `ServiceContainer` → `PluginWiring` → `EventBus` → `ConversationSession` → `ProtocolManager` → `AudioPlugin` → `AudioCodec`。为了不让老二开用户直接 `git pull` 炸掉，我专门在 README 最前面挂了提醒：基于旧版本二开的别强行合最新代码，参考新架构重新适配。这是小脚本长成长期维护底座几乎躲不开的代价。

---

## 最后的一点复盘体会

折腾这 810 次提交下来，有三件事我感受最深：

1. **6 个文件的时候千万别急着画微内核。** 当初如果一上来就想设计 `ServiceContainer` 和子进程 RPC，估计项目压根发不出来。先用 Tkinter + 6 个文件跑通，才有了后面的用户和反馈。重构是有明确信号的——当你发现主控类过千行、改音频怕崩 UI、关软件随机崩溃、单测完全写不动时，再动刀，每一刀都知道该往哪切。
2. **好的架构往往是“删”出来的。** 回看这两年，真正让代码质量上台阶的几乎都是减法：删掉 1530 行的 `Application`，删掉多余的动态拓扑排序，删掉旧 CLI 和私有 IoT，删掉塞在主仓的八字/高德/12306 和酷我音乐。主干越克制，后面迭代才越轻松。
3. **把“稳定的底座”和“易变的业务”物理隔开。** 混音、回声消除、状态机是相对稳定的基础设施；今天接酷我、明天换网易云、后天连 Home Assistant 是天天变的业务。用 `AudioMixer` + 无音源 `MediaPlayer` + 子进程隔离的 MCP 外挂把这两类东西划清界限之后，主仓库才算真正从无休止的第三方接口适配里解脱出来。
