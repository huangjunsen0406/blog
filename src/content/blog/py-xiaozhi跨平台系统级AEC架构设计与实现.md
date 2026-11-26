---
title: "py-xiaozhi 跨平台系统级 AEC 架构设计与实现"
description: "介绍 py-xiaozhi v2.2.0 音频子系统的四层解耦架构，以及基于 macOS Core Audio Process Tap、Windows WASAPI Loopback 和 Linux PulseAudio/PipeWire Monitor 实现跨平台系统级回声消除（AEC）的完整方案，涵盖无锁 SPSC 环缓、非因果负延迟补偿、10ms 子帧交织与真机 ERLE 测试。"
pubDate: "2026-11-26"
tags: ["py-xiaozhi", "AEC", "WebRTC", "Core Audio", "WASAPI", "PulseAudio", "音频架构"]
categories: ["工程架构", "音频处理"]
---

在 `py-xiaozhi` v2.2.0 中，我们对桌面端音频与媒体子系统进行了分层解耦，并在此基础上实现了跨 macOS、Windows、Linux 三端的**系统级回声消除（System-Level AEC）**。本文完整记录这套方案的架构设计、三端原生回环采集实现、实时 DSP 时序对齐细节以及真机测试结果。

## 问题背景：应用级 AEC 的局限

`py-xiaozhi` 底层使用 `libs/webrtc_apm`（WebRTC Audio Processing Module）进行回声消除与前端降噪。默认模式采用**应用级远端参考（`SelfFarEndSource`）**：在 PortAudio 输出回调中，将本进程写入声卡的混合 PCM（TTS 语音 + 内置媒体播放器）拷贝一份送入 WebRTC APM 的远端参考通道（`ProcessReverseStream`）。

在仅运行 `py-xiaozhi` 发声的场景下，应用级参考能够有效支持全双工打断与边播音乐边对话。但在桌面实际使用中，一旦浏览器视频、外部音乐播放器或会议软件同时外放，这些第三方应用的音频会直接进入操作系统混音器，绕过 `py-xiaozhi` 的参考队列：

![图 1：应用级参考（self）与系统级回环参考（system）的信号拓扑对比](./images/system-aec-practice/01-应用级与系统级参考源对比.svg)

扬声器播出的外部声音经空气耦合进入麦克风后，由于 WebRTC APM 缺少对应的远端参考信号，无法将其抵消，残余人声会直接进入本地 `Sherpa-ONNX` 唤醒词检测器与服务端 VAD，造成误唤醒或对话自激。

要覆盖整机所有外放音源，需要将远端参考信号的采集点从“本进程输出回调”下沉至“操作系统混音器出口”。

## 架构选型与四层解耦设计

### 为什么不直接使用系统内置 VPIO

在方案选型阶段，我们评估过直接启用操作系统内置的语音处理单元（例如 macOS 的 `VoiceProcessingIO` Audio Unit），最终未采用，主要基于以下工程约束：

1. **系统音量与音质干扰**：macOS 启用 `VoiceProcessingIO` 会强制切换音频会话为通信模式，导致其他应用的媒体音量被系统自动压低（Ducking），外放与蓝牙音频也会降质为窄带通话音质。
2. **三端行为不一致**：macOS、Windows 与 Linux（PipeWire / PulseAudio / ALSA）的内置语音处理能力差异较大，难以统一适配 `16kHz` 唤醒词流以及 `20/40/60ms` Opus 协议帧。
3. **异常回退不可控**：当权限受限或音频外设热拔插时，黑盒采集流难以做到不断流降级。

因此，我们确定了明确的职责边界：**原生层只负责采集整机系统回环作为远端参考（Far-end），回声消除算法统一由跨平台一致的 WebRTC APM（AEC3）执行。**

### 四层音频与媒体架构

结合 v2.2.0 的解耦重构，整套音频与媒体子系统自顶向下划分为四层：

![图 2：py-xiaozhi v2.2.0 四层解耦音频子系统全景架构](./images/system-aec-practice/02-音频与媒体四层解耦架构.svg)

- **Layer 3（外挂 MCP 插件层）**：第三方音源解析插件运行在独立子进程中，通过 `MediaPlayerFacade` 的权限门控与 JSON-RPC 接口调用播控能力。
- **Layer 2（通用媒体层）**：`MediaPlayer` 仅接收 URL 或本地文件路径，通过订阅 `EventBus` 的 `TTS_STATE` 事件，结合 `AudioCodec.aec_active` 状态自主决策 TTS 播报期间背景媒体的行为——AEC 在位且启用并行模式时由混音器自动闪避（Ducking），否则自动暂停并在 TTS 结束后恢复。
- **Layer 1（纯音频实时引擎）**：包含 FFmpeg 流式解码器、`AudioMixer` 双轨混音器、PortAudio 物理流管理、`AecEngine` 与 `WakeWordDetector`，不包含任何业务逻辑。
- **Layer 0（可插拔远端参考源）**：通过 `FarEndSource` 协议隔离应用级与系统级参考源实现。

`AecEngine` 仅依赖如下窄协议，不感知底层参考源的具体来源：

```python
class FarEndSource(Protocol):
    """AEC 远端参考源协议."""

    def feed_self_output(self, outdata: np.ndarray) -> None: ...
    def drain_16k(self) -> np.ndarray: ...
    def close(self) -> None: ...
```

## 三端原生系统回环实现（`libs/system_loopback`）

PortAudio（`sounddevice`）在 macOS 上没有原生的系统内录支持，传统方案需要用户安装 BlackHole 等虚拟声卡并手动配置多输出设备，且会导致系统物理音量键失效。为此，我们在 `libs/system_loopback/` 中基于三大平台的系统原生 API 编写了零第三方驱动依赖的采集动态库。

![图 3：libs/system_loopback 统一 C ABI 与三端原生采集架构](./images/system-aec-practice/03-三端原生回环统一ABI架构.svg)

### 统一 C ABI 与无锁 SPSC 环形缓冲

三端共享同一个头文件 `libs/system_loopback/native/system_loopback.h`，仅导出 6 个 C 函数：

- `slb_create(target_device_name, &sample_rate, &channels, &handle)`
- `slb_start(handle)`
- `slb_read_f32(handle, out_buf, max_frames)`
- `slb_last_error(handle)`
- `slb_stop(handle)`
- `slb_destroy(handle)`

为了避免 OS 实时音频线程与 Python 消费线程之间发生锁竞争，内部使用一个容量为 `32768` 个 `float32` 采样点（`48kHz` 下约 `682ms`）的**无锁单生产者单消费者（Lock-Free SPSC）环形缓冲区**（基于 C11 `stdatomic` / C++17 `std::atomic` 的 `acquire/release` 内存序）。

在读取端，`slb_ring_read_latest` 遇到缓冲区积压超过 `max_frames` 时会主动跳过最旧帧，只交付最新时间窗口内的样本，防止 Python 侧偶发调度抖动导致远端延迟持续累积：

```c
static inline uint32_t slb_ring_read_latest(slb_ring_t* r, float* dst, uint32_t max_frames) {
    if (!max_frames || !dst) return 0u;
    uint64_t rd = SLB_LOAD_RELX(r->read_pos);
    uint64_t w  = SLB_LOAD_ACQ(r->write_pos);
    uint64_t avail = w - rd;
    if (avail == 0u) return 0u;

    uint64_t start = (avail > (uint64_t)max_frames) ? (w - (uint64_t)max_frames) : rd;
    uint32_t n     = (avail > (uint64_t)max_frames) ? max_frames : (uint32_t)avail;
    uint32_t idx   = (uint32_t)(start & SLB_RING_MASK);
    uint32_t first = SLB_RING_CAPACITY - idx;

    if (first >= n) {
        memcpy(dst, &r->data[idx], (size_t)n * sizeof(float));
    } else {
        memcpy(dst, &r->data[idx], (size_t)first * sizeof(float));
        memcpy(dst + first, &r->data[0], (size_t)(n - first) * sizeof(float));
    }
    SLB_STORE_REL(r->read_pos, w);
    return n;
}
```

### 三端后端技术细节对比

| 平台 | 源文件与产物 | 底层接口 | 最低版本 | 关键实现细节 |
| --- | --- | --- | --- | --- |
| **macOS** | `macos_tap.m` → `libsystem_loopback.dylib` | Core Audio Process Tap (`CATapDescription` + 私有聚合设备) | macOS 14.2+ | 使用 `-mmacosx-version-min=11.0` 弱链接编译，旧系统安全返回 `SLB_ERR_UNSUPPORTED`；`privateTap = YES` 不污染系统设备列表，不影响系统音量键 |
| **Windows** | `windows_wasapi.cpp` → `system_loopback.dll` | WASAPI 共享模式 `AUDCLNT_STREAMFLAGS_LOOPBACK` | Windows 10+ | 独立 `MTA` 工作线程隔离 PySide6 主线程的 `STA` COM 套间；仅链接系统库 `ole32 / avrt / uuid` |
| **Linux** | `linux_pulse.c` → `libsystem_loopback.so` | PulseAudio / PipeWire-Pulse `pa_threaded_mainloop` | PipeWire 或 PulseAudio | 运行时 `dlopen("libpulse.so.0")`，无编译期硬依赖，纯 ALSA 无头环境安全降级；直接按 `16kHz / mono / float32`（`10ms fragsize`）录制 `@DEFAULT_MONITOR@` |

## 实时时序对齐与 DSP 调优

完成三端回环采集后，直接将回环数据重采样并喂入 WebRTC APM，在真机（MacBook Air, macOS 15.6）上测得的纯 AEC 回声损耗增强比（ERLE）只有 `2.00 dB`。通过录制双路波形做互相关（Cross-Correlation）分析并逐段排查，定位并解决了以下四个核心问题。

### 1. macOS 静音期 0 帧问题（`TapAutoStart = @NO`）

创建私有聚合设备时，若 `kAudioAggregateDeviceTapAutoStartKey` 设为 `@YES`，Core Audio 在系统当前无音频播放时会延迟启动 `IOProc` 回调，导致回环端在静音期返回 `0` 帧，远端参考时钟停摆。

将其显式设为 `@NO`，并将聚合设备主时钟锚定到默认输出设备，同时关闭子 Tap 的二次漂移重采样（`kAudioSubTapDriftCompensationKey: @NO`，避免与 Python 侧 `soxr` 重采样叠加引入相位微扰）：

```objc
NSMutableDictionary* agg_dict = [NSMutableDictionary dictionaryWithDictionary:@{
    @kAudioAggregateDeviceNameKey: @"py-xiaozhi-aec-agg",
    @kAudioAggregateDeviceUIDKey: agg_uid,
    @kAudioAggregateDeviceIsPrivateKey: @YES,
    @kAudioAggregateDeviceIsStackedKey: @NO,
    @kAudioAggregateDeviceTapAutoStartKey: @NO,
    @kAudioAggregateDeviceTapListKey: @[
        @{
            @kAudioSubTapUIDKey: tap_uid,
            @kAudioSubTapDriftCompensationKey: @NO,
        }
    ],
}];
```

调整后，`IOProc` 启动即以 `48kHz` 稳定输出连续帧（静音期为精确 `0.0f`），实测 `0.36s` 采集 `26,112` 帧，幅度 `0.08` 的测试音回环峰值精确匹配 `0.0800`。

### 2. 系统回环的非因果负延迟与近端 FIFO 对齐

对真机同步录制的 `near`（麦克风）与 `far`（系统回环）做互相关计算，得到如下延迟偏移：

- `20ms` 协议帧：互相关峰值位于 **`-19.25 ms`**；
- `60ms` 协议帧（MQTT 默认配置）：互相关峰值位于 **`-63.20 ms`**。

在 `self` 模式下，参考信号在音频送往声卡前即写入队列，因此远端参考天然早于麦克风回声（正延迟）。而在 `system` 模式下，OS 回环探针位于系统混音器后端，叠加聚合设备缓冲后，同一音频帧的回环回调反而**晚于** PortAudio 麦克风回调到达。

线性自适应 FIR 回声消除器通过远端参考的历史抽头 $x[n-k]$ 估计近端回声：

$$\hat{d}[n] = \sum_{k=0}^{L-1} h[k] \cdot x[n - k] \quad (k \ge 0)$$

由于滤波器满足因果性约束（$k \ge 0$），当远端参考晚于近端到达（$\Delta t < 0$）时，AEC3 延迟估计器无法锁定，滤波器彻底发散。

![图 4：系统回环的非因果负延迟成因与近端 FIFO 时序对齐分析](./images/system-aec-practice/04-非因果负延迟与FIFO对齐原理.svg)

解决方法是在 `system` 模式下，在 `AecEngine` 近端输入侧串联一个定长因果对齐 FIFO（`_near_delay_fifo`），将近端流延迟：

$$T_{\text{near\_delay}} = \max(80\text{ ms},\; T_{\text{frame}} + 40\text{ ms})$$

- `20ms` / `40ms` 协议帧：`near_delay_ms = 80ms`；
- `60ms` 协议帧：`near_delay_ms = 100ms`（将 `-63.2ms` 负延迟平移为 `+36.8ms` 正因果裕量，落入 AEC3 有效搜索窗）；
- `self` 模式：`near_delay_ms = 0ms`，不增加任何额外延迟。

### 3. `60ms` 大帧的 `10ms` 1:1 交织与 Pre-roll 裁剪

WebRTC APM 内部固定按 `10ms`（`16kHz` 下 `160` 采样点）处理一帧，而 MQTT 通道默认使用 `60ms`（`6 × 10ms`）协议帧。若在一次采集回调内先批量执行 6 次 `ProcessReverseStream`、再批量执行 6 次 `ProcessStream`，APM 内部观测到的远近端相对缓冲会在每个 `60ms` 周期内产生 `0 → 60ms` 的阶梯锯齿跳变；同时，回环流在输入流就绪前启动会在环缓中积压约 `200ms` 的启动 pre-roll 样本。

![图 5：60ms 帧下批量突发喂入与 10ms 1:1 严格交织的内部缓冲动态对比](./images/system-aec-practice/05-60ms突发锯齿与10ms交织对比.svg)

在 `src/audio_processing/aec_engine.py` 的 `process_near` 中，我们做了三项处理：

1. 首次进入采集回调时裁剪超出单个块长度的陈旧启动积压；
2. 循环内按 `10ms` 粒度严格 `1:1` 交替执行 `far -> near`；
3. 当跨硬件时钟微漂移导致远端缓冲富余 $\ge 40\text{ ms}$ 且超过当前块长时，单次平滑多消费 `1` 帧（`10ms`）追平。

```python
with self._lock:
    # 1. 拉取远端参考；首次进入采集回调时裁掉启动前积压的陈旧 pre-roll
    self._pull_far_locked(block_samples=n)

    # 2. system 模式下经近端因果 FIFO 补偿 OS 回环滞后
    near_block = block
    if self._near_delay_fifo is not None:
        combined = np.concatenate((self._near_delay_fifo, block))
        near_block = combined[:n]
        self._near_delay_fifo = combined[n:]

    i16 = self._float_to_i16(near_block)
    out = np.empty(n, dtype=np.float32)

    # 3. 逐 10ms 子帧 1:1 交替喂入 far -> near
    self._apm.set_stream_delay_ms(self._delay_ms)
    for off in range(0, n, self._frame):
        self._feed_one_far_frame_locked()
        ctypes.memmove(
            self._near_in,
            i16[off : off + self._frame].ctypes.data,
            self._frame * 2,
        )
        ret = self._apm.process_stream(
            self._near_in, self._stream_cfg, self._stream_cfg, self._near_out
        )
        if ret != 0:
            raise RuntimeError(f"process_stream 返回 {ret}")
        out[off : off + self._frame] = (
            np.frombuffer(self._near_out, dtype=np.int16).astype(np.float32)
            / 32768.0
        )

    # 4. 跨硬件时钟微漂移平滑追帧
    if len(self._far_buffer) >= max(n, self._frame * 4):
        self._feed_one_far_frame_locked()
```

### 4. Windows 与 Linux 平台适配要点

- **Windows WASAPI 静音保活与轮询**：部分声卡驱动在共享模式 Loopback 下启用 `AUDCLNT_STREAMFLAGS_EVENTCALLBACK` 时，系统静音期不会触发事件句柄。因此改用 `WaitForSingleObject(stop_event, 10)` 配合 `GetNextPacketSize` 轮询，空闲超时自动写入 `10ms` 零值样本维持参考时钟连续，并在捕获 `AUDCLNT_E_DEVICE_INVALIDATED` 时标记 `device_lost`。此外，MSVC 下需确保 `<initguid.h>`、`<mmdeviceapi.h>`、`<propkeydef.h>` 位于 `<functiondiscoverykeys_devpkey.h>` 之前。
- **Linux 设备名校验**：PortAudio 暴露的设备名为人类可读名称（如 `HDA Intel PCH: ALC269VC Analog`），并非合法的 PulseAudio Monitor 源名。`linux_pulse.c` 通过 `is_valid_pulse_monitor_hint` 仅放行 `@` 开头或 `.monitor` 结尾的名称，其余自动回落至 `@DEFAULT_MONITOR@`。

## 真机测试数据（ERLE）

为避免降噪模块（NS）对测试结果造成干扰，基准测试在 MacBook Air（macOS 15.6）上**显式关闭高通与降噪（`enable_preprocess=False`）**，通过内置扬声器外放连续测试音频并由内置麦克风真实拾音，测量纯 AEC3 的回声损耗增强比（ERLE）：

$$\text{ERLE (dB)} = 10 \log_{10} \frac{\mathbb{E}\left[y_{\text{near}}^2[n]\right]}{\mathbb{E}\left[e_{\text{out}}^2[n]\right]}$$

![图 6：MacBook Air (macOS 15.6) 纯系统级 AEC 在 20ms / 40ms / 60ms 下的 ERLE 实测对比](./images/system-aec-practice/06-真机实测ERLE对比图.svg)

| 测试工况（`preprocess=False`） | 协议帧长 | `near_delay_ms` | 实测纯 AEC ERLE | 对应回声功率衰减率 |
| --- | --- | --- | --- | --- |
| 修复前基线（无因果 FIFO + 批量喂入） | `60 ms` | `0 ms` | `2.00 dB` | ~36.9% |
| 修复后 · 短帧配置 | `20 ms` | `80 ms` | `18.03 dB` | 98.4% |
| 修复后 · 中等帧长配置 | `40 ms` | `80 ms` | `18.19 dB` | 98.5% |
| 修复后 · MQTT 默认长帧配置 | `60 ms` | `100 ms` | `18.50 ~ 23.57 dB` | 98.6% ~ 99.6% |

在生产配置（开启 `ENABLE_PREPROCESS = true`，叠加高通与 `MODERATE` 噪声抑制）下运行 `uv run main.py --protocol mqtt`，外部视频外放与 TTS 播报期间均无误唤醒和自激现象。

## 线程模型、异常降级与热重载

### 实时线程零共享锁

输出回调线程与原生回环线程仅执行微秒级的无锁入队操作（`deque.append` / `slb_ring_write`）。所有 `soxr` 重采样、FIFO 拼接与 WebRTC APM 处理统一在单一输入采集线程内串行执行，避免 GIL 或互斥锁反向阻塞音频输出。

### 四态可观测与自动回退（`self_fallback`）

`AudioCodec.aec_reference_mode` 暴露 `off`、`self`、`system`、`self_fallback` 四种实时状态。无论在初始化阶段遇到权限拒绝（`SLB_ERR_PERMISSION_DENIED`）、旧版 OS 不支持（`SLB_ERR_UNSUPPORTED`），还是运行期遇到外设热拔插（`SLB_ERR_DEVICE_LOST`），`SystemLoopbackFarEndSource` 都会立即关闭失效句柄并切入内置的 `SelfFarEndSource`：

![图 7：系统级回环免重启热重载、稳态因果交织与设备失效无感回退（self_fallback）时序](./images/system-aec-practice/07-系统回环热重载与无感回退时序.svg)

配置层面，`AEC_OPTIONS.REFERENCE_MODE` 默认为 `"self"`（零权限打扰），GUI（PySide6/QML）与 TUI（Textual）设置页均已接入 `AudioPlugin` 的免重启热重载机制。构建层面，通过单文件脚本 `scripts/build_system_loopback.py` 并在 GitHub Actions 中配置 macOS `clang`（`arm64`/`x64`）、Windows `MSVC` 与 Ubuntu `gcc` 矩阵，自动完成三端动态库编译与单元测试回归。

## 参考资料

1. [py-xiaozhi 仓库源码](https://github.com/huangjunsen0406/py-xiaozhi)
   - 三端原生回环：`libs/system_loopback/native/{system_loopback.h, macos_tap.m, windows_wasapi.cpp, linux_pulse.c}`
   - AEC 引擎与参考源：`src/audio_processing/{aec_engine.py, system_loopback_source.py}`
2. [Apple Core Audio Documentation — CATapDescription](https://developer.apple.com/documentation/coreaudio/catapdescription)
3. [Microsoft Win32 Audio — WASAPI Loopback Recording](https://learn.microsoft.com/en-us/windows/win32/coreaudio/loopback-recording)
4. [PulseAudio Asynchronous API Documentation](https://freedesktop.org/software/pulseaudio/doxygen/async.html)
