---
title: "爱加密企业版加固机制拆解：从 AppComponentFactory 入口接管、内存脱壳到 VMP 函数还原"
description: "一份从零开始的爱加密（iJiami）企业版加固学习记录，时间从 2026-12-14 到 12-15，前后不到两天：记录 s.h.e.l.l.* 壳入口与 AppComponentFactory 双路接管、真实 ABI 识别、启动期反 Root/反调试，通过 /proc/pid/mem 提取内存 DEX，再用 Frida 黑盒 Oracle + JNIEnv 函数表旁路还原 VMP 签名算法的过程。"
pubDate: "2026-12-15 20:15:00"
tags: ["安全", "Android逆向", "爱加密", "加固与脱壳", "Frida", "VMP", "JNI"]
categories: ["安全"]
hidden: true
---

> **免责声明**：本文仅用于移动安全研究、加固架构学习与客户端防护强度评估。文中所有演示包名、类名与测试密钥均已替换为通用占位符（`com.example.app`），不涉及任何具体商业项目或线上业务接口。

> **学习时间**：昨天（2026-12-14）才开始接触爱加密企业版，写到这里是 2026-12-15 晚上。此前我没有拆过同类型的商业壳，下面的流程是边查资料、边动手试出来的，不保证适用于爱加密的所有版本。

我昨天最开始打开这个样本时，对 Android 加固的理解还停留在“DEX 整体加密 + `Application.attachBaseContext` 替换”这一层。手上没有现成的脱壳机或定制 ROM，只能先解包看入口，再一步步补知识。

真正上手后，事情的走向和预想的不太一样：入口被提前到了 `AppComponentFactory`，启动期还叠着反 Root、反调试和签名校验；好不容易把内存里的 DEX 拉出来，又发现关键方法被 Native VMP 接管了。这篇文章按我实际动手的顺序写——从静态入口和启动链路开始，到 `/proc/<pid>/mem` 提取内存 DEX，再到 VMP 签名的黑盒旁路还原——也把中间试错和最后没弄明白的地方一起记下来。

---

## 一、静态特征与壳组件分工

我拿到样本后做的第一件事不是上动态工具，而是先解包看目录和 `AndroidManifest.xml`。没有现成的分析报告，至少先把入口、组件分工和文件布局看清楚，后面动态调试时才不容易乱撞。解出来的结构能明显看出加固壳的路子：

```text
apk_root/
├── AndroidManifest.xml                  # application 与 appComponentFactory 均被壳接管
├── classes.dex                          # 仅含 s.h.e.l.l.* 壳引导代码与少量公共依赖，业务类数量为 0
├── assets/
│   ├── ijiami.dat                       # 加密后的原始多 DEX 代码主体
│   ├── ijiami.ajm                       # 壳元数据、VMP 字节码与方法路由信息
│   ├── IJMDal.Data                      # 爱加密数据与策略配置
│   ├── libijmDataEncryption_arm64.so    # 数据安全模块（按需释放）
│   └── ijm_lib/
│       ├── arm64-v8a/
│       │   ├── libexec.so               # 核心引擎：DEX 解密加载、环境检测、签名校验、VMP 解释器
│       │   └── libexecmain.so           # 壳次级入口与桥接库
│       └── armeabi/ ...
```

可以看到，APK 顶层的明文 `classes.dex` 里已经彻底找不到任何业务包名下的类——原始业务代码被整体抽空加密塞进了 `assets/ijiami.dat`，而壳自身的各个二进制组件分工非常明确：

| 组件 / 类名 | 所在位置 | 核心职责 |
| :--- | :--- | :--- |
| `s.h.e.l.l.A` | 明文 `classes.dex` | 继承 `AppComponentFactory`，在 Android 9/10+ 实现超早期 `ClassLoader` 注入与组件实例化代理 |
| `s.h.e.l.l.S` | 明文 `classes.dex` | 继承 `Application`，负责低版本兜底入口、架构探测、`libexec*.so` 释放与 CRC32 校验 |
| `s.h.e.l.l.N` | 明文 `classes.dex` | 壳的 JNI 桥接类，加载 `libexec.so` / `libexecmain.so` 并声明 `al`、`l`、`r`、`ra` 等核心 Native 接口 |
| `s.h.e.l.l.C` | 明文 `classes.dex` | 只有一个 `public static native void i(int idx)`，供被 VMP 保护的业务类在 `<clinit>` 中动态注册虚拟化方法 |
| `com.ijm.dataencryption.DETool` | 解密后 DEX | 负责按 ABI 释放并加载 `libijmDataEncryption*.so`，调用 `dowork(...)` 初始化数据层保护 |
| `libexec.so` | `assets/ijm_lib/<abi>/` | 整个壳的 Native 大脑：解密并挂载内存 DEX、执行反 Root / 反调试 / 签名校验、解释执行 VMP 方法 |

---

## 二、壳启动链路拆解：双路径接管与防伪 ABI 识别

我一开始只盯着 `Application.attachBaseContext`，直到在 Manifest 里发现 `android:appComponentFactory` 也被壳替换，才意识到入口时机已经被推到了更前面。把明文 `classes.dex` 里的 `s.h.e.l.l.{A, C, N, S}` 丢进 `jadx`，一边补 Android 9/10 的 `AppComponentFactory` 生命周期，一边对着代码看，才把壳的双路接管和兼容性处理拼起来。

### 2.1 Java 层虚假异常块花指令

打开 `s.h.e.l.l.*` 下的任意方法，映入眼帘的第一段代码几乎全都长这样：

```java
Object obj;
Object obj2;
Object obj3 = null;
try {
    obj2 = new Object();
    try {
        Object obj4 = new Object();
        if (obj2 != null) { obj2.hashCode(); }
        if (obj4 != null) { obj4.hashCode(); }
    } catch (Exception e) {
        if (0 != 0) { obj3.hashCode(); }
    } catch (Throwable th) {
        if (0 == 0) { throw th; }
        obj3.hashCode();
        throw th;
    }
} catch (Exception e2) {
    obj2 = null;
}
```

这是典型的字节码层**虚假异常表混淆（花指令）**：在方法头部插入多层嵌套的 `try-catch` 块、无意义的 `new Object().hashCode()` 和永假分支 `if (0 != 0)`，专门用来干扰老版本 `dex2jar` 或早期反编译器的控制流图（CFG）重建。现代 `jadx` 虽然能把它硬解出来，但阅读时需要先过滤掉这层噪音，看下半段的真实逻辑。

### 2.2 `AppComponentFactory` 与 `Application` 双路接管

早期加固壳普遍把脱壳点放在 `Application.attachBaseContext`。但从 Android 9（API 28）引入 `AppComponentFactory`、尤其是 Android 10（API 29）新增 `instantiateClassLoader` 之后，系统创建主 `ClassLoader` 的时机被大幅提前到了 `Application` 构造之前（甚至早于 `ContentProvider` 初始化）。如果目标应用本身用了 AndroidX 的 `CoreComponentFactory`，只接管 `Application` 就会撞上类加载时序问题。

爱加密企业版通过 `s.h.e.l.l.A` + `s.h.e.l.l.S` 做了高低版本双路径协同：

```mermaid
sequenceDiagram
    participant System as Android ActivityThread
    participant ACF as s.h.e.l.l.A<br/>(AppComponentFactory)
    participant App as s.h.e.l.l.S<br/>(Shell Application)
    participant JNI as s.h.e.l.l.N<br/>(libexec.so)
    participant Orig as 原始业务 Application

    alt Android 10+ (API >= 29)
        System->>ACF: instantiateClassLoader(cl, appInfo)
        ACF->>App: S.l() 探测真实 ABI 并释放 libexec*.so
        ACF->>JNI: N.al(cl, appInfo, pkg, origAppName)
        Note over JNI: 校验签名/环境 → 解密 ijiami.dat<br/>将原始 DEX 注入 ClassLoader
        ACF->>ACF: 恢复 appInfo.className = origAppName
        ACF->>System: 委托原始 CoreComponentFactory
        System->>ACF: instantiateApplication(cl, origAppName)
        ACF->>Orig: 直接实例化业务 Application
    else Android 9 及以下兜底路径
        System->>App: attachBaseContext(ctx)
        App->>App: S.l(ctx) 释放 libexec*.so
        App->>JNI: N.l(this, pkg) & N.r(this, origAppName)
        System->>App: onCreate()
        App->>JNI: N.ra(this, origAppName) 替换上下文引用
        App->>Orig: origApp.onCreate()
    end
```

剔除花指令后，`s.h.e.l.l.A.instantiateClassLoader` 的核心骨架非常清晰：

```java
@Override
@TargetApi(29)
public ClassLoader instantiateClassLoader(ClassLoader cl, ApplicationInfo appInfo) {
    if (!this.supportInstantiateClassLoader) {
        S.gST();
        ls(appInfo); // 设置 files 目录与 sourceDir，调用 S.l() 释放壳 so
        cl = N.al(cl, appInfo, this.packageName, this.orignAppName);
        appInfo.className = this.orignAppName;
        this.supportInstantiateClassLoader = true;
        S.gET();
    }
    if (S.l) {
        this.acf = getACF(cl); // 反射加载原厂 CoreComponentFactory
        if (this.acf != null) {
            return this.acf.instantiateClassLoader(cl, appInfo);
        }
    }
    return super.instantiateClassLoader(cl, appInfo);
}
```

一旦在 API 29+ 走通了 `instantiateClassLoader`，`supportInstantiateClassLoader` 置为 `true`，后续 `Activity`、`Service`、`BroadcastReceiver`、`ContentProvider` 和 `Application` 的实例化全部无缝转交给应用原本的 `AppComponentFactory`，壳本身退居幕后。

### 2.3 直读 ELF 头与 `/proc/self/maps` 的真实架构识别

在搭载 ARM 转译层（如 Houdini / libndk_translation）的 x86 模拟器或云手机上，`Build.SUPPORTED_ABIS` 等系统属性很容易被伪造或返回兼容列表。如果壳选错了 ABI 的 `libexec.so`，要么直接加载崩溃，要么落入转译器被轻松插桩。

翻看 `S.ld()`、`S.il()` 和 `DETool.getRuntimeAbi()` 可以发现，爱加密没有轻信 Java 层系统属性，而是直接去读系统底层的二进制文件头与内存映射表：

1. **解析 `/system/bin/linker`（或 `/proc/self/exe`）的 ELF Header**：直接读取前 20 个字节，检查偏移 `0x12`（即 `bArr[18]`，ELF 标准头中的 `e_machine` 字段）来锁定真实指令集：
   - `-73`（无符号 `0xB7` = `183`，`EM_AARCH64`）→ `arm64-v8a`
   - `40`（`0x28`，`EM_ARM`）→ `armeabi`
   - `3`（`0x03`，`EM_386`）→ `x86`
   - `62`（`0x3E`，`EM_X86_64`）→ `x86_64`
2. **扫描 `/proc/self/maps` 确认 64 位运行时与兼容环境**：逐行检索当前进程映射中是否包含 `/lib64/libart.so`、`/bin/linker64` 或 `/lib64/libaoc.so`（顺带兼容了鸿蒙卓易通 / OpenHarmony 容器环境，`DETool` 中甚至预留了 `enable_ohos_magic` 标志位）。
3. **CRC32 校验与只读权限锁死**：`S.c()` 从 APK 的 `assets/ijm_lib/<abi>/` 释放 `libexec.so` 和 `libexecmain.so` 到私有目录 `/data/data/<pkg>/files/` 时，每次启动都会比对磁盘文件与 APK 内 `ZipEntry` 的 CRC32，防止有人手动替换私有目录里的 `.so`；释放完成后立刻调用 `file.setWritable(false, false)` 锁成只读再 `System.load()`——既防篡改，又刚好满足 Android 14+ 对动态加载代码（DCL）必须只读的安全强制要求。

---

## 三、五层运行时防线的观测与逐层突破

静态结构只能解释壳准备怎么干。真正把样本装进 Android 11（API 30，`arm64-v8a`）模拟器后，我遇到的不是脱壳，而是它先把我拦在了启动阶段。下面按实际碰到的顺序，先给一张总表，再分别写排查过程：

| 防护维度 | 实测触发表现 | 突破思路 |
| :--- | :--- | :--- |
| **反 Root 检测** | 存在 `su` 文件时启动 150~400ms 内暴毙，仅留一行 `exited due to signal 9 (Killed)`，无 Java 栈与 tombstone 符号 | 仅做路径存在性检查；启动前在 Root 环境下临时移走常见 `su` 路径即可常驻 |
| **整体 DEX 加密** | APK 内无业务类；解密后的字节码在 ART 内存中以 `[anon:dalvik-DEX data]` 匿名区映射 | 不挂任何注入框架，直接按页读取 `/proc/<pid>/mem`，按 Magic + `file_size` 切分并按序修复 SHA-1 与 Adler-32 |
| **重打包签名校验** | 改动 APK 任意字节并重签名后启动，`libexec.so` 触发 `System.exit called, status: 0` 直接退出 | **坚持不改包原则**；保留原厂签名，所有代码执行与采样均通过动态注入完成 |
| **反调试保护** | 正常启动无碍，一旦 Frida `attach` 约 1 秒内进程自杀退出 | Hook `Debug.isDebuggerConnected` / `waitingForDebugger` 恒返 `false`，并接管 `exit` / `killProcess` 兜底 |
| **关键方法 VMP** | 核心签名/加解密方法被抽成 `native`，由 `C.i(idx)` 动态绑定到 `libexec.so` 内的跳转表解释器 | 放弃静态逆向虚拟机；用 **Frida 黑盒 Oracle + `JNIEnv` 函数表卡槽拦截**直接还原算法 |

下面按实际排障顺序记录每一步的关键细节和踩到的坑。

### 3.1 过反 Root：定位主线程自发 `SIGKILL`

在带 Root 的模拟器（`adb root` 可用）上首次点开应用，进程在 150~400ms 内立刻闪退并无限重启，`logcat` 干净得异乎寻常：

```text
I ActivityManager: Process com.example.app (pid 28905) has died: fg TOP
I Zygote: Process 28905 exited due to signal 9 (Killed)
```

没有任何 `AndroidRuntime` 异常栈，也没有 `SIGABRT` 留下的有效调用栈。挂上内核 `ftrace` 观察 `signal_generate` 事件（同时结合 Frida 早期 `spawn` 拦截 `kill` / `tgkill` / `syscall`），很快确认：**`SIGKILL` 的发送者就是应用自身的主线程**。

进一步做单变量排查发现，这套反 Root 并没有去查 `ro.debuggable`、QEMU 硬件特征属性或挂载表，纯粹是在启动早期检查常见路径下是否存在 `su` 文件。因此绕过成本极低——在开启了 `-writable-system` 的测试环境里，开机先拿 `adb root` 把常见路径下的 `su` 挪到临时隐藏目录：

```bash
adb root
mkdir -p /data/local/tmp/hidden
for p in /system/xbin/su /system/bin/su /vendor/bin/su /sbin/su; do
  [ -e "$p" ] && mv "$p" "/data/local/tmp/hidden/su._$(echo $p | tr '/' '_')"
done
```

挪走之后再启动应用，进程稳稳常驻，不再自杀。

> **环境避坑提醒**：在开启了 `-writable-system` 的 Android 11（API 30）AVD 上，**千万不要顺手执行 `adb remount`**。实测一旦 `remount`，overlay 文件系统的 SELinux 上下文会被破坏，导致后续所有 App 启动都在 Zygote 阶段报 `selinux_android_setcontext: Operation not permitted` 崩溃，只能重启模拟器恢复。需要改 `/system` 下的证书或文件时，一律优先用 `chcon` + `mount --bind`。

### 3.2 零注入脱壳：从 `/proc/<pid>/mem` 手撕原始 DEX

我一开始能想到的也是找现成的定制脱壳 ROM、FART，或者挂 Frida 脚本去 Hook `libart.so` / `libdexfile.so` 的 `OpenCommon` / `OpenMemory`。但真正动手时我先确认了这个样本还没做“函数级指令抽取（如运行期动态回填 `CodeItem`）”那种保护——既然业务代码最终要交给 ART 执行，解密后的完整 DEX 必然会映射到目标进程的虚拟地址空间里，**这一步不需要任何 Hook 框架介入**。

不挂 Frida、让应用完全自然启动到主界面后，拿到 PID 查看 `/proc/<pid>/maps`：

```bash
PID=$(adb shell pidof com.example.app)
adb shell "grep 'dalvik-DEX data' /proc/$PID/maps"
```

输出里会出现上百段连续或分段映射的 `[anon:dalvik-DEX data]` 匿名内存区（包含 `r--p` 与 `rw-p` 页，合计约二十多 MB）。直接按 4KB 页对齐，通过 `/proc/<pid>/mem` 把这些匿名段完整拉回宿主机即可。

这里有两个实操时十有八九会踩的坑：

1. **Android `toybox` 的 32 位算术溢出坑**：64 位进程中匿名映射的起始地址通常在 `0x747ede3000` 这个量级。千万不要在设备端的 `adb shell` 里写 `$((0x747ede3000 >> 12))` 传给 `dd` 的 `skip`——部分系统内置 `toybox sh` 的算术扩展按 32 位有符号整数处理，高地址移位或相乘后会直接溢出成负数，报错 `dd: <negative> < 0`。正确做法是**在宿主机 Python 里先把 `skip = start >> 12` 和 `count = size >> 12` 算成纯十进制整数**，再拼进 `adb shell dd if=/proc/$PID/mem bs=4096 skip=... count=...`。
2. **DEX Header 双重校验和的修复顺序绝对不能反**：从内存里切出来的 DEX，头部的 `checksum`（Adler-32）和 `signature`（SHA-1）往往被壳抹零或篡改过，直接丢给 `jadx` 会校验失败拒绝加载。查看 DEX 文件头结构可知：

```text
Offset  Size  Field
0x00    8     magic ("dex\n035\0")
0x08    4     checksum  --> 覆盖范围：0x0C (12) 到文件末尾（包含 signature！）
0x0C    20    signature --> 覆盖范围：0x20 (32) 到文件末尾
0x20    4     file_size
```

因为 `Adler-32` 的计算范围包含了 `0x0C..0x1F` 的 `SHA-1 signature`，所以**必须先算 `SHA-1` 写回 `[12:32]`，再算 `Adler-32` 写回 `[8:12]`**。一旦顺序写反，先算好的 `Adler-32` 就会被后写入的 `SHA-1` 破坏掉。

下面给出完整的宿主机内存切分与 Header 修复脚本：

```python
#!/usr/bin/env python3
"""从连续 dump 出的 [anon:dalvik-DEX data] 内存块中切分 DEX 并修复双校验和"""
import hashlib
import struct
import zlib
from pathlib import Path

MAGIC = b"dex\n035\x00"  # 若高版本 DEX 可同时匹配 b"dex\n038\x00" / b"dex\n039\x00"

def carve_and_fix(blob: bytes, base_vaddr: int, out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    pos = 0
    while True:
        idx = blob.find(MAGIC, pos)
        if idx == -1 or idx + 0x70 > len(blob):
            break
        (file_size,) = struct.unpack_from("<I", blob, idx + 0x20)
        if file_size < 0x70 or idx + file_size > len(blob):
            pos = idx + 8
            continue

        dex = bytearray(blob[idx : idx + file_size])
        # 1. 先修复 offset 12..32 的 SHA-1 signature（覆盖 32..end）
        dex[12:32] = hashlib.sha1(dex[32:]).digest()
        # 2. 后修复 offset 8..12 的 Adler-32 checksum（覆盖 12..end）
        checksum = zlib.adler32(dex[12:]) & 0xFFFFFFFF
        struct.pack_into("<I", dex, 8, checksum)

        vaddr = base_vaddr + idx
        out_path = out_dir / f"{file_size}_{vaddr:x}.dex"
        out_path.write_bytes(dex)
        print(f"[+] Carved {out_path.name} ({file_size:,} bytes)")
        pos = idx + file_size
```

把修复后的多个 `.dex` 一次性喂给 `jadx -d jadx_out dexfix/*.dex`，业务层的类结构、网络协议封装、数据库模型全部恢复可读，只剩下被抽成 `native` 的少量 VMP 方法。

### 3.3 反重打包与反调试：放弃改包，走 Frida 保活注入

拿到反编译代码后，我原本做过一次对比实验：尝试往原 APK 里塞一个空文件，走 `zipalign` + 自签证书 `apksigner sign` 重打包安装，想看看能不能在包里直接塞一个自定义类做签名调用台。结果启动瞬间进程直接退出，`logcat` 留下明确痕迹：

```text
I System.out: System.exit called, status: 0
```

显然 `libexec.so` 在 Native 层校验了 APK 的签名证书指纹。要去改掉 Native 校验点就得修改 `.so` 并重打包，而重打包又必然破坏原签名，陷入没必要的死循环。因此策略非常明确：**绝对不碰原 APK 的任何字节，保留原厂合法签名，一律在运行时靠 Frida 动态注入**。

紧接着就是过壳的反调试：默认情况下，即使把 `frida-server` 改名并监听在非默认端口（如 `127.0.0.1:31337`），一旦 `attach` 上去，应用还是会在约 1 秒后暴毙。经过排查，壳在 Java 层高频轮询了 `android.os.Debug.isDebuggerConnected()`，并在检测到异常时触发退出调用。

写一份精简的 `bypass.js` 作为所有后续探测脚本的前置保活底座：

```javascript
// bypass.js：屏蔽调试器状态检测，并兜底拦截退出与自杀调用
Java.perform(function () {
  function forceReturn(clsName, methodName, retVal) {
    try {
      const Cls = Java.use(clsName);
      Cls[methodName].overloads.forEach(function (ov) {
        ov.implementation = function () {
          return retVal;
        };
      });
    } catch (e) {}
  }

  // 1. 屏蔽 Java 层调试器连接状态检测
  forceReturn('android.os.Debug', 'isDebuggerConnected', false);
  forceReturn('android.os.Debug', 'waitingForDebugger', false);

  // 2. 兜底接管主动退出路径，仅上报事件不真正退出
  Java.use('java.lang.System').exit.overloads.forEach(function (ov) {
    ov.implementation = function (code) {
      send({ event: 'BLOCKED_SYSTEM_EXIT', code: code });
    };
  });
  const Runtime = Java.use('java.lang.Runtime');
  ['exit', 'halt'].forEach(function (fn) {
    Runtime[fn].overloads.forEach(function (ov) {
      ov.implementation = function (code) {
        send({ event: 'BLOCKED_RUNTIME_' + fn.toUpperCase(), code: code });
      };
    });
  });
  Java.use('android.os.Process').killProcess.overloads.forEach(function (ov) {
    ov.implementation = function (pid) {
      send({ event: 'BLOCKED_KILL_PROCESS', pid: pid });
    };
  });
});
```

实测挂上这份保活脚本后，原本 1 秒必死的进程可以长时间稳定运行，任意反射或主动调用 Java 方法都不再掉线。另外在宿主机用 Python 编排任务时，建议固定采用 **`am force-stop` → `am start` → 轮询 `pidof` 拿新 PID → `attach` 注入** 的启动序列，避免连接上正在重启销毁中的旧进程句柄导致 `ProcessNotFoundError`。

---

## 四、重点攻坚：爱加密企业版 Native VMP 的形态与旁路还原

所有静态分析做完后，最卡我的一段是它对关键业务函数的 **Java 方法 Native VMP 化**。如果只看到内存脱壳，我其实已经能拿到大部分业务代码；但签名、加解密这些关键方法还是进不去，得继续往下拆。

### 4.1 被 VMP 接管后的类长什么样

在前面内存脱壳反编译出的源码里，凡是被配置了高强度保护的核心类（比如请求签名类、字段加解密类），都会呈现一模一样的改造痕迹：

```java
package com.example.app.security;

import java.util.Map;
import s.h.e.l.l.C;

public class SignBridge {
    static {
        // 类初始化时向壳注册当前类的 VMP 方法表，参数为壳分配的类索引号
        C.i(17);
    }

    // 原本的 Java 实现被彻底抽空，改写为 native 声明
    public static native String generateSign(Map<String, String> params, String secret);

    public static native String transformText(String input, String secret);

    public static native byte[] transformBytes(byte[] data, String key, String iv);
}
```

与此同时，应用自带的日志工具类（如 `com.example.app.util.Log`）旗下的 `d`、`i`、`w`、`e` 等所有静态方法也全部被改成了 `native` 方法——相当于在打包期一键切断了所有业务日志输出，`logcat` 里连半句调试上下文都捞不到。

当 `SignBridge` 首次被加载时，静态代码块执行 `s.h.e.l.l.C.i(17)`，由 `libexec.so` 在底层通过 `JNIEnv->RegisterNatives` 把 `generateSign` 等方法动态绑定到壳的 VMP 调度桩上。

### 4.2 为什么要放弃“静态 Dump + 硬逆 VMP 解释器”

遇到 `native` 方法，我最先想到的也是去 `libexec.so`（或者它运行期释放出的匿名可执行内存段）里找对应的加密算法汇编。但在正式决定怎么打之前，我先做了一轮运行时内存核查，结果直接打消了静态硬啃的念头：

1. **代码段无原地自解密变化**：把运行时内存中 `libexec.so` 的 `r-x` 可执行段（前 `0x46000` 字节，约 286 KB）完整 Dump 出来和磁盘原文件逐页比对，**0 字节差异**；在触发签名计算前后再次按 4KB 页做快照对比，依然是 **0 页变化**。
2. **相邻匿名可执行区无明文算法实现**：在 `/proc/<pid>/maps` 里，`libexec.so` 和 `libijmDataEncryption.so` 紧后方确实各跟着一块几百 KB 的匿名 `r-x` 区域（约 745 KB 与 622 KB）。把它们全量 Dump 出来做特征扫描，里面既没有 MD5 标准魔数（`0123456789abcdeffedcba9876543210`），也没有 AES 的 `S-Box` 常量表，排除了“把明文加密库释放到匿名内存跑”的侥幸可能。
3. **畸形 ELF 节头与间接跳转桩（VMP Stub）**：静态解析 `libexec.so` 时，它的 `.symtab` 节大小被故意篡改过，用 `pyelftools` 打开会直接抛异常（需改用容错度更高的 `LIEF` + `Capstone`）。在 `libexec.so` 偏移 `0x299c0` 附近确实能扫到一处 MD5 常量，但它周围根本不是常规的线性函数序言，而是典型的**跳转表分发桩**：

```asm
0x29930:  adrp  x17, #0x29000
0x29934:  str   x8,  [x17]
0x29938:  ldr   x17, #0x29940
0x2993c:  br    x17
```

对整个可执行段线性解码 76,564 条 ARM64 指令后，指向 `0x29000` 页的静态交叉引用（xref）寥寥无几，周围全是数据与跳板表，控制流完全由虚拟字节码解释器在运行期动态计算跳转目标。

到这里账就很好算了：去静态逆向爱加密的 VMP 字节码解释器，可能要耗掉一两周时间；但我们的目标往往只是**还原那几个被保护方法的输入输出等价逻辑**。只要换个视角，把整个 VMP 解释器当成一个黑盒，卡死它**上下游两个绕不开的窄口**，问题就能瞬间降维。

### 4.3 降维还原：「黑盒 Oracle 差分采样 + `JNIEnv` 函数表旁路拦截」

不管 `libexec.so` 内部的虚拟机把控制流搅得多碎，它只要还得替 Java 方法干活，就永远绕不开两道边界：
- **上边界（Java 调用口）**：它暴露了标准的 `public static native` 方法签名，我们在 Frida 里用 `Java.use(...)` 就能喂任意受控输入、拿精确输出，把它变成一台随叫随到的**黑盒预言机（Oracle）**；
- **下边界（ART `JNIEnv` 接口表）**：C++ 层的 VMP 解释器拿到的入参是 `jobject`（`java.util.Map`）和 `jstring`。虚拟机自己没法凭空读取 JVM 堆里的字符串和键值对，它**必须回调 `libart.so` 提供的 `JNIEnv` 函数表**（`GetMethodID`、`GetStringUTFChars`、`GetStringChars`、`GetStringCritical`、`NewStringUTF` 等）来跨越语言边界！

整套旁路观测架构如下：

```mermaid
flowchart LR
    subgraph Frida["Frida 受控采样层"]
        Oracle["黑盒 Oracle 探针<br/>构造差分 Map 与密钥长度边界"]
    end

    subgraph VMP["libexec.so (VMP 黑盒)"]
        Stub["C.i(idx) 动态注册入口<br/>跳转表虚拟解释器"]
    end

    subgraph ART["libart.so (JNIEnv 窄口)"]
        Slot["JNINativeInterface 函数表<br/>Slot 165/167/169/198"]
    end

    Oracle -->|"1. Java.use 主动调用<br/>打开 armed 采样开关"| Stub
    Stub -->|"2. 被迫回调读取<br/>Map 键值与拼接串"| Slot
    Slot -.->|"3. 校验 returnAddress 属于 libexec.so<br/>截获明文中间态"| Frida
    Stub -->|"4. 返回计算结果"| Oracle
```

我最后实际采用的流程分三步：

#### 第一步：黑盒 Oracle 差分探测，摸清边界契约

直接用 Frida 主动调用 `SignBridge.generateSign(map, secret)`，精心设计一组带有控制变量的差分输入样本：

```javascript
Java.perform(function () {
  // 前置注入 bypass 逻辑（略）
  const SignBridge = Java.use('com.example.app.security.SignBridge');
  const HashMap = Java.use('java.util.HashMap');

  function callSign(pairs, secret) {
    const map = HashMap.$new();
    pairs.forEach(function (kv) { map.put(kv[0], kv[1]); });
    return String(SignBridge.generateSign(map, secret));
  }

  const KEY32 = '0123456789abcdef0123456789abcdef';
  const probes = [
    ['empty',      [],                           KEY32],
    ['order_ab',   [['a', '1'], ['b', '2']],     KEY32],
    ['order_ba',   [['b', '2'], ['a', '1']],     KEY32], // 验证是否按 key 字典序排列
    ['inject_amp', [['a', '1&b=2']],             KEY32], // 与 order_ab 比对：验证是否做 URL 转义！
    ['pct_raw',    [['a', '1/']],                KEY32],
    ['pct_enc',    [['a', '1%2F']],              KEY32],
    ['key_len_16', [['a', '1']], '0'.repeat(16)],        // 16 字节密钥
    ['key_len_31', [['a', '1']], '0'.repeat(31)],        // 31 字节非法长度
    ['key_len_32', [['a', '1']], '0'.repeat(32)],        // 32 字节密钥
    ['key_len_33', [['a', '1']], '0'.repeat(33)],        // 33 字节非法长度
  ];

  const results = probes.map(function (p) {
    return { case: p[0], out: callSign(p[1], p[2]) };
  });
  send({ type: 'oracle_matrix', results: results });
});
```

光靠这一轮不到 50 行的差分探针，连一行汇编都不用看，就能直接钉死三条核心结论：
1. `order_ab` 与 `order_ba` 输出完全一致 → 内部必然对 `Map` 的键做了**字典序排序**；
2. **最妙的分隔符注入测试**：单键值对 `{ "a": "1&b=2" }` 算出来的签名，竟然和双键值对 `{ "a": "1", "b": "2" }` **一字不差**！这直接证明基础待签串就是裸的 `k1=v1&k2=v2` 拼接，**中间没有任何 URL 编码或转义**；
3. **密钥长度敏感性测试**：当 `secret` 长度为 `16` 或 `32` 时正常产出 32 位十六进制摘要，一旦变成 `31`、`33` 或空串就立刻返回空字符串 `""` → 瞬间暴露内部包含了一层**分组密码（AES-128 / AES-256）**，最后再套一层 128-bit 哈希（如 MD5）输出固定 32 位 hex！

#### 第二步：直挂 `JNIEnv` 虚函数表卡槽，抓捕 VMP 明文交互

为了进一步确认 VMP 解释器在底层拿到的确切字符串形态、排除前后缀盐值干扰，我们可以直接拦截当前线程 `JNIEnv*` 指向的 `JNINativeInterface` 函数指针表。

按照 Android AOSP `jni.h` 的标准结构体布局，`env.handle.readPointer()` 拿到的就是函数表基址，乘上指针宽度 `Process.pointerSize` 就能精确命中各个字符串读取接口的槽位（Slot）：

| 槽位索引 (Slot) | JNI 函数名 | 拦截用途 |
| :--- | :--- | :--- |
| `33` | `GetMethodID` | 观察 VMP 反射回调了哪些 Java 方法（如 `Map.entrySet`、`Iterator.next`） |
| `164` | `GetStringLength` | 观察传入 `jstring` 的长度校验 |
| `165` | `GetStringChars` | 拦截 UTF-16 字符串读取（`onLeave` 读返回值 `readUtf16String`） |
| `167` | `NewStringUTF` | 拦截 Native 层构造返回给 Java 的结果串（`onEnter` 读 `args[1]`） |
| `169` | `GetStringUTFChars` | 拦截 UTF-8 字符串读取（`onLeave` 读返回值 `readCString`） |
| `198` | `GetStringCritical` | 拦截零拷贝临界区字符串读取（不少壳为了躲常规 Hook 会改走 `Critical`） |

实际写脚本时，由于整个 Android 进程每秒钟都在海量调用 `GetStringUTFChars`，全量打印会瞬间卡死进程。诀窍是加两道过滤闸门：**一是设一个 `state.armed` 布尔开关，只在主动调用目标 VMP 方法的那一瞬间打开；二是在 `onEnter` 里检查 `this.returnAddress` 是否落在 `libexec.so` 的内存地址区间内**：

```javascript
Java.perform(function () {
  // 前置屏蔽 Debug.isDebuggerConnected（略）
  const mod = Process.findModuleByName('libexec.so');
  const base = mod.base;
  const end = base.add(mod.size);
  const state = { armed: false };
  const logs = [];

  function fromShell(addr) {
    return addr.compare(base) >= 0 && addr.compare(end) < 0;
  }

  // 读取 JNIEnv* 指向的 JNINativeInterface 函数指针表
  const env = Java.vm.getEnv();
  const vtable = env.handle.readPointer();
  function slot(idx) {
    return vtable.add(idx * Process.pointerSize).readPointer();
  }

  // 拦截 Slot 169: GetStringUTFChars
  Interceptor.attach(slot(169), {
    onEnter: function () {
      this.capture = state.armed && fromShell(this.returnAddress);
      if (this.capture) {
        this.callerOffset = this.returnAddress.sub(base).toString();
      }
    },
    onLeave: function (retval) {
      if (!this.capture || retval.isNull()) return;
      logs.push({
        fn: 'GetStringUTFChars',
        off: this.callerOffset,
        str: retval.readCString(1024),
      });
    },
  });

  // 拦截 Slot 165 (GetStringChars) 与 Slot 198 (GetStringCritical)
  [
    [165, 'GetStringChars'],
    [198, 'GetStringCritical'],
  ].forEach(function (item) {
    Interceptor.attach(slot(item[0]), {
      onEnter: function () {
        this.capture = state.armed && fromShell(this.returnAddress);
      },
      onLeave: function (retval) {
        if (!this.capture || retval.isNull()) return;
        logs.push({ fn: item[1], str: retval.readUtf16String(512) });
      },
    });
  });

  // 拦截 Slot 167: NewStringUTF
  Interceptor.attach(slot(167), {
    onEnter: function (args) {
      if (!state.armed || !fromShell(this.returnAddress)) return;
      logs.push({ fn: 'NewStringUTF', str: args[1].readCString(1024) });
    },
  });

  setTimeout(function () {
    const SignBridge = Java.use('com.example.app.security.SignBridge');
    const HashMap = Java.use('java.util.HashMap');
    const h = HashMap.$new();
    h.put('a', '1');
    h.put('b', '2');

    // 仅在目标 VMP 调用窗口期内开启采集闸门
    state.armed = true;
    const out = String(SignBridge.generateSign(h, '0123456789abcdef0123456789abcdef'));
    state.armed = false;

    send({ result: out, captured: logs });
  }, 1500);
});
```

跑一遍这段脚本，VMP 解释器从 `HashMap` 里取出了哪些键值、用哪一个 `JNIEnv` 槽位读了密钥、最终通过 `NewStringUTF` 吐出了什么字符串，包括每次调用发生在 `libexec.so` 内部哪个偏移位置，全都清清楚楚地摊在日志里。

#### 第三步：离线算法拟合与交叉验证

有了前两步锁定的确切拼串规则、分组密码密钥长度特征（16/32 字节）以及进程内存/未加壳辅助库里提取出的固定 IV 常量，剩下的工作就是写一个几十行的 Python 离线拟合脚本，对常见组合（`AES-CBC-PKCS7` + `Base64 / Hex` + `MD5 / SHA`）跑一遍刚刚采集到的十几个 Oracle 向量。

实测不到几秒钟就能命中唯一解（例如经典的 `MD5(Base64(AES-CBC-PKCS7(key, iv, sorted_kv_str)))` 组合），用生成的离线函数回测全部 Oracle 边界样本与真实请求样本，命中率 **15/15（100%）**。至此，一个被爱加密企业版 Native VMP 深度虚拟化保护的核心签名与加解密模块，在完全没有反编译任何一条 VMP 虚拟字节码的前提下被彻底等价还原。

---

## 五、学习复盘：这个壳给我的启发和还没弄明白的地方

下面不是给爱加密做完整的安全评估，只是从一个刚接触商业壳的初学者视角，复盘这两天让我印象深的几处设计，以及我还没想通或没做完的部分。

### 我看到的扎实设计

1. **生命周期接管够早且兼容性成熟**：利用 `AppComponentFactory.instantiateClassLoader`（`s.h.e.l.l.A`）配合 `Application`（`s.h.e.l.l.S`）双路兜底，把解密和注入时机卡在了所有业务组件与 `ContentProvider` 之前，同时平滑兼容 AndroidX 原生工厂类。
2. **底层环境探测不盲信系统 API**：直接解析 `/system/bin/linker` 与 `/proc/self/exe` 的 ELF Header `e_machine` 字段，配合 `/proc/self/maps` 判定 64 位与运行容器环境，并对落盘 `.so` 做每次启动的 CRC32 校验与只读锁死（`setWritable(false, false)`），工程细节相当老练。
3. **Native VMP 静态抗分析能力达标**：畸形 ELF 节头叠加上跳转表虚拟解释器，确实把传统静态 IDA / Ghidra 逆向的投入产出比压到了极低水平；顺手把业务 `Log` 类全部 Native 置空，也替不少粗心的开发团队堵上了生产包日志泄密的口子。

### 我遇到的薄弱点和疑问

1. **反 Root 与反调试停留在表层 API / 路径检查**：
   - 反 Root 仅检查常见 `su` 路径是否存在，既没有用内联汇编 `svc` 直调系统调用防 libc Hook，也没有结合挂载命名空间（Mount Namespace）、Magisk/KernelSU 特征做纵深识别；
   - 反调试过度依赖 Java 层的 `Debug.isDebuggerConnected()`，缺少 Native 层 `/proc/self/status`（`TracerPid`）、Frida 特征线程（`gum-js-loop` / `gmain`）、匿名可执行内存扫描以及周期性完整性自检。
2. **整体 DEX 解密后在内存中连续裸奔**：
   - 虽然 APK 里看不到业务 DEX，但运行期解密后直接以完整连续的 `[anon:dalvik-DEX data]` 驻留内存，使得分析者无需挂任何脱壳机，仅靠 `dd` 读 `/proc/<pid>/mem` 再补一遍 SHA-1 和 Adler-32 就能恢复出 99% 的业务 Java 代码。要真正对抗内存直读，需要往**函数级指令抽取（CodeItem 置空 + 运行时按需恢复 / VMP 化）**演进。
3. **VMP 保护粒度过窄，留下了完美的 Oracle 与 `JNIEnv` 观测面**：
   - 从防护设计的角度看，这里可能有一个值得注意的取舍——以为给 `generateSign(Map, secret)` 勾上“VMP 虚拟化保护”就万事大吉了。
   - 实际上，当一个纯函数同时满足**“无设备状态绑定、允许外部任意构造入参反复调用（Oracle）、且必须频繁通过 `JNIEnv` 读取明文字符串”**三个条件时，VMP 内部哪怕套十层虚拟机也挡不住黑盒差分测试。
   - **更硬核的防守姿势**：应当把参数收集、排序序列化、时间戳/单次 Nonce 生成、设备环境指纹混入以及密钥白盒化（White-Box Cryptography）全部下沉收敛到 Native 层一气呵成，避免在 Java 与 Native 边界上传输裸密钥和半成品明文串，从根源上掐断“黑盒 Oracle + `JNIEnv` 旁路偷窥”的捷径。

### 这次没做完的部分

这篇记录停在“行为层面能还原”，但还有几块没有继续往下挖：

- VMP 方法的字节码本身没有逐条还原，只有签名相关方法的黑盒等价结果；
- APK 签名校验在 `libexec.so` 中的具体位置还没有继续定位；
- 只在 Android 11 / arm64 的这一个模拟器样本上验证过，其他系统版本、真机和不同加固版本都没做横向测试；
- VMP 的注册表、调用边界以及匿名可执行内存的完整布局还只是现象级认识，解释器本身就是个黑盒。

如果后面继续学这块，我希望先把 VMP 的方法注册表和调用边界补完整，再回头看启动期那些检测还有没有 Native 层的检查。这篇就先作为不到两天的学习记录，留待以后对照。
