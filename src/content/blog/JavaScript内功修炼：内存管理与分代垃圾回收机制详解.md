---
title: 'JavaScript内功修炼：内存管理与分代垃圾回收机制详解'
description: '前端笔记'
pubDate: '2024-08-18 02:16:00'
tags: ["前端", "JavaScript"]
categories: ["前端"]
---

写 JavaScript 平时很少直接和内存打交道，变量随用随声明，用完引擎自己会收。但真遇到页面越跑越卡、Node 进程 OOM 崩溃时，不搞清楚 V8 到底怎么分配和回收内存，连 Memory 面板里的快照都看不明白。这篇笔记从 JS 引擎与 V8 的基本结构出发，把垃圾回收的核心算法、V8 的分代回收与 Orinoco 优化，以及平时最容易踩的内存泄漏坑串一遍。

## 一、JS 引擎与 V8 概览

1995 年 Brendan Eich 在 Netscape 写了第一代 JS 引擎 **SpiderMonkey**，早期的引擎基本都是纯解释执行，跑点表单校验还行，碰到复杂交互就吃不消。2008 年 Google 随 Chrome 推出 **V8**，把即时编译（JIT）引入前端，直接把热点 JS 编译成本地机器码，后来又被搬进了 Node.js。如今主流引擎（V8、Safari 的 JavaScriptCore、Firefox 的 SpiderMonkey）基本都走「字节码解释 + JIT 优化 + 多线程 GC」的路线，并原生支持 WebAssembly。

### Node.js 里的 V8 位置

先看一眼 Node.js 的整体分层，明白 V8 在运行时里负责哪一块：

![image-20240817220034250](./images/js-memory-gc/10e311p-2.png)

- **Node Standard Lib**：平时直接用的 `fs`、`http`、`stream`、`buffer` 等 JS 层标准库。
- **Node Bindings**：胶水层，把上层 JS 调用桥接到底层 C/C++ 实现。
- **V8**：负责解析、编译、执行 JS 代码，并管理堆内存与垃圾回收。
- **libuv**：跨平台异步 I/O 与事件循环的核心，管理线程池、文件读写和网络 I/O。
- **c-ares / OpenSSL**：分别处理异步 DNS 解析和 TLS/HTTPS 加密通信。

### V8 内部结构与执行流水线

把 V8 拆开看，核心就这几块：

![1723905317795](./images/js-memory-gc/10ysp1i-2.png)

- **Heap Memory（堆内存）**：存放所有对象和引用类型数据。
- **Call Stack（调用栈）**：维护函数执行上下文与调用顺序。
- **Ignition（解释器）**：把 AST 转成字节码并立即执行，保证启动速度。
- **TurboFan（优化编译器）**：盯着字节码执行时收集到的类型反馈，把频繁执行的热点函数编译成高度优化的机器码。如果后续运行中类型假设失效（比如本来一直传数字，突然传了个对象），会触发**去优化（Deoptimization）**退回字节码。
- **Liftoff**：专门针对 WebAssembly 的基线编译器，追求快速编译启动。
- **Orinoco**：V8 的垃圾回收器，后面会重点拆解它。

一段 JS 代码进入 V8 后，大致沿着「源码 → Parser 解析成 AST → Ignition 生成并执行字节码 → TurboFan 编译热点代码（假设失效则去优化）」的流水线往下走：

![1723903849717](./images/js-memory-gc/10k3doc-2.png)

因为 JS 不像 C/C++ 那样手动 `malloc`/`free`，堆内存的申请和回收全部托管给了 V8。既要及时把死对象清掉防止 OOM，又不能因为 GC 停顿太久把主线程卡死，这就是垃圾回收要解决的核心矛盾。

## 二、可达性（Reachability）

垃圾回收器判断一个对象「还活没活着」，标准不是「以后代码还会不会用到它」，而是**可达性**——从一组称为 **GC Roots（根对象）** 的起点出发，沿着引用链能不能访问到这个对象。

常见的 GC Roots 包括：全局变量、当前调用栈上的局部变量和函数参数、闭包捕获的变量、以及挂在页面上的 DOM 节点等。只要从根对象能一路顺着引用摸过去，对象就是「可达」的，不会被回收；一旦所有路径都断了，就变成不可达的垃圾。

看几个具体例子：

```javascript
// 1. 全局变量本身就在根集合里，只要不手动置空，一直可达
let globalObj = { name: "Global Object" };

// 2. 函数局部变量被 return 并赋给外部变量，函数出栈后依然通过 obj 可达
function createObject() {
  let localObj = { name: "Local Object" };
  return localObj;
}
let obj = createObject();

// 3. 间接引用：只要 obj2 可达，它属性引用的 obj1 也保持可达
let obj1 = { name: "Object 1" };
let obj2 = { name: "Object 2", ref: obj1 };

// 4. 闭包引用：innerFunction 持有着对 closureObj 的引用，func 在，closureObj 就在
function outerFunction() {
  let closureObj = { name: "Closure Object" };
  return function innerFunction() {
    console.log(closureObj.name);
  };
}
let func = outerFunction();

// 5. DOM 引用：只要 obj 可达，即便节点从页面删了，内存里的 DOM 对象也收不掉
let element = document.getElementById("myElement");
let domHolder = { elementRef: element };
```

把上面几种情况揉到一个函数里看生命周期变化：

```javascript
function exampleFunction() {
  let obj1 = { name: "Object 1" };
  let obj2 = { name: "Object 2", ref: obj1 };
  let obj3 = { name: "Object 3" };

  obj1 = null; // 局部变量断开，但 obj2.ref 依然指着它，所以原 obj1 仍可达
  return obj2;
}

let rootObj = exampleFunction();
```

`exampleFunction()` 执行完出栈后，`obj3` 彻底失去所有引用，变成不可达，等待回收；而 `obj2` 被 `rootObj` 接住了，`obj2.ref` 又拽着原来的 `obj1`，所以这两个对象都活了下来。

## 三、几种经典 GC 算法

垃圾回收器干的事就两件：**找出垃圾**、**释放空间**。历史上主流的 GC 算法主要有三种。

### 1. 引用计数（Reference Counting）

思路很直白：每个对象自带一个计数器，多一个引用就 `+1`，少一个引用就 `-1`，归 `0` 立刻释放。

```javascript
let a = { name: "Object A" }; // 计数 1
let b = a;                    // 计数 2
a = null;                     // 计数 1
b = null;                     // 计数 0 -> 立刻回收
```

好处是回收即时，不会把垃圾攒到一起引发大停顿。但它有两个硬伤：一是每次赋值/销毁都要更新计数器，额外开销不小；二是**搞不定循环引用**：

```javascript
function createCycle() {
  let obj1 = { name: "Object 1" };
  let obj2 = { name: "Object 2" };
  obj1.ref = obj2;
  obj2.ref = obj1;
  return { obj1, obj2 };
}

let pair = createCycle();
pair = null;
// 外部已经访问不到 obj1 和 obj2 了，但它们互相指着，引用计数始终为 1，永远收不掉
```

早期 IE 的 DOM/COM 对象就栽在循环引用上，现代 JS 引擎早已不再用纯引用计数做主算法。

### 2. 标记-清除（Mark-Sweep）

现代 GC 的基本盘，分两步走：

1. **标记阶段**：从 GC Roots 出发遍历整个对象图，能到达的对象打上存活标记（比如置 `1`）。
2. **清除阶段**：扫一遍堆内存，把没打标记的对象直接释放，顺手把存活对象的标记复位，等下一轮再用。

![image-20240817235921347](./images/js-memory-gc/130mmeg-2.png)

因为只看「从根能不能到达」，互相指着的孤岛对象（循环引用）根本摸不到，自然会被清掉，也不需要平时维护计数器。但标记-清除有两个麻烦：一是回收过程会暂停 JS 执行（Stop-The-World），二是原地释放后会留下大量**不连续的内存碎片**，明明总空闲空间还够，却塞不进一个连续的大对象。

### 3. 标记-整理（Mark-Compact）

为了解决内存碎片，标记-整理在「标记」和「释放」中间插了一步**整理（Compact）**：

先照常从根标记出所有存活对象：

![image-20240818000640408](./images/js-memory-gc/3tp5i-2.png)

然后把所有存活对象统一往内存一端搬，并修正指向它们的引用地址：

![image-20240818000654836](./images/js-memory-gc/3woi2-2.png)

最后把边界之外的空闲区域整片释放，留出一整块连续内存：

![image-20240818000708341](./images/js-memory-gc/48a1v-2.png)

代价也明显——移动对象和改指针本身耗时，所以不会每次回收都全堆整理，而是按需触发。

| 算法 | 优点 | 缺点 |
| --- | --- | --- |
| 引用计数 | 归零即回收，无集中停顿 | 无法回收循环引用；维护计数开销大 |
| 标记-清除 | 解决循环引用，实现简单 | 存在 STW 停顿；产生内存碎片 |
| 标记-整理 | 消除内存碎片，大对象友好 | 移动对象和更新引用耗时更高 |

## 四、V8 的内存限制与分代回收

### V8 的堆内存上限

V8 并不是把机器物理内存全吃光的，默认会给堆内存设一个上限：早期 64 位 Node.js 默认大概 1.4~1.5 GB（32 位约 0.7 GB），现在的新版本（比如 Node `v20.14.0`）在 64 位大内存机器上默认上限已经放宽到了约 **4 GB**，移动端浏览器则会压得更低（通常 256~512 MB）。

设上限一是为了兜底安全与单页/单进程隔离，二是因为全堆 GC 的耗时和堆大小强相关——堆越大，一次完整的 Full GC 停顿越久。在 Node.js 里可以通过 `v8.getHeapStatistics()` 直接看到当前进程的堆统计（以 Node `v20.14.0` 为例）：

```javascript
// v8.getHeapStatistics() 输出示例（v20.14.0）
{
  total_heap_size: 5455872,
  total_heap_size_executable: 262144,
  total_physical_size: 5455872,
  total_available_size: 4341839008,
  used_heap_size: 4397648,
  heap_size_limit: 4345298944, // ~4 GB
  malloced_memory: 147504,
  peak_malloced_memory: 1204272,
  does_zap_garbage: 0,
  number_of_native_contexts: 1,
  number_of_detached_contexts: 0,
  total_global_handles_size: 8192,
  used_global_handles_size: 2880,
  external_memory: 2275528
}
```

如果跑数据处理脚本确实需要更大堆，可以通过 `--max-old-space-size` 手动调大。

### 分代假说与堆空间划分

程序里大多数对象的生命周期非常极端：**绝大部分对象朝生夕死**（比如函数里的临时变量、一次请求生成的中间对象），少数活下来的对象则会长期常驻（比如全局配置、缓存、核心模块实例）。

基于这个「分代假说」，V8 把堆拆成了几个不同区域，分别用最合适的算法管：

![1723914063435](./images/js-memory-gc/1o6fg0-2.png)

- **New Space（新生代）**：放刚创建、生命周期短的小对象。空间不大，回收极其频繁。
- **Old Space（老生代）**：放从新生代活下来晋升过来的对象，空间大、回收频率低。
- **Large Object Space（大对象空间）**：超出其他区域单块限制的大对象直接扔这里，GC 不会轻易移动它们。
- **Code Space（代码空间）**：存放 JIT 编译出来的机器码。
- **Map Space（映射空间）**：存放对象的隐藏类（Hidden Class / Map），描述对象属性布局。

![image-20240818011143840](./images/js-memory-gc/1ucy7k-2.png)

### 新生代：Scavenge 复制算法

新生代内部被一分为二，分成两块等大的半空间（Semispace）：**From Space**（使用区）和 **To Space**（空闲区）。常规配置下整个新生代最大也就几十 MB（64 位常见上限 32~64 MB，32 位 16 MB）。

因为新生代里大多数对象很快就会死掉，V8 在这里用 **Scavenge（Cheney 复制算法）**——典型拿空间换时间：

1. 新对象都往 `From Space` 里塞。
2. `From Space` 快满时，触发一次 **Minor GC**。
3. 把 `From Space` 里的存活对象挑出来，紧凑地复制到 `To Space` 中，并更新引用指针；死对象直接不管。

![1723915659111](./images/js-memory-gc/23vd66-2.png)

4. 复制完成后，`From Space` 和 `To Space` 角色互换，原来的 `From Space` 整块清空。

![1723915682776](./images/js-memory-gc/249beu-2.png)

因为只复制活下来的那一点点对象，Scavenge 非常快，而且复制完天然紧凑没有碎片。

**对象晋升（Promotion）**：如果一个对象熬过了一轮（或多次）Scavenge 还活着，或者复制时 `To Space` 的占用已经超过 25%（为了保证翻转后还有够用的分配空间），V8 就会直接把它搬进老生代，避免它在两个半空间之间反复倒腾。

### 老生代与 Orinoco 优化

老生代空间动辄几百 MB 甚至几个 GB，存活对象比例也很高，再用一分为二的复制算法就太浪费内存且复制太慢了。所以老生代用 **标记-清除** 为主，遇到碎片严重、放不下新晋升的大对象时再触发 **标记-整理**。

但问题来了：JS 是跑在主线程上的，传统 GC 一启动就得让主线程停下来等它干完，这就是 **全停顿（Stop-The-World, STW）**。新生代空间小，停几毫秒感知不强；老生代如果一次性扫几百 MB，主线程卡个几百毫秒，页面动画直接掉帧、点击无响应。

为了把 STW 压到肉眼几乎无感，V8 引入了 **Orinoco** 垃圾回收器，核心打了四张牌：

#### 1. 并行回收（Parallel）

主线程停下来做 GC 时，不再单打独斗，而是拉上多个辅助线程一起并行干活。假设单核要停 30ms，4 个线程分担后可能压到 10ms 以内。新生代的 Scavenge 就大量受益于并行回收。

#### 2. 增量标记（Incremental Marking）

就算多线程并行，老生代极大时单次标记还是可能卡顿。于是 V8 把原本一口气做完的标记过程切成很多个小片，插在 JS 代码执行的间隙里跑一点、停一点，交替推进：

![1723917018713](./images/js-memory-gc/2hfrv3-2.png)

要做到「随时暂停、随时接着上次继续标」，单靠 0/1 两位标记是不够的，所以 V8 用了**三色标记法**：

- **白色**：还没访问到（初始所有对象都是白色；标记全结束时仍为白色的就是垃圾）。
- **灰色**：对象本身已经访问到了，但它引用的子对象还没检查完，待在待处理队列里。
- **黑色**：对象本身和它的直接子引用都已经检查完毕。

每次恢复标记，只要从灰色队列里接着拿就行；灰色队列一空，标记就结束了。

**写屏障（Write Barrier）**：增量标记停顿期间，JS 代码还在跑，完全可能改掉对象间的引用关系。如果一个已经标黑的对象断开引用，问题不大，顶多本轮多留一个浮动垃圾，下轮收掉；但**如果一个黑色对象新引用了一个白色对象**，那就出大事了——黑色对象本轮不会再扫，这个白色对象会被误当成垃圾清掉。

为了堵住这个漏洞，V8 引入了写屏障（强三色不变性）：每当黑色对象写入一个指向白色对象的引用时，立刻强制把那个白色对象染成灰色，塞回待处理队列，保证绝不误杀。

#### 3. 惰性清理（Lazy Sweeping）

标记完之后，其实没必要立刻把所有死对象的内存全收回来。如果当前剩余内存够 JS 继续跑，V8 会把清理动作延后，等真的需要分配内存时再按页慢慢清，把清理的开销摊平。

#### 4. 并发回收（Concurrent）

比「主线程暂停 + 辅助线程一起干」的并行更进一步：**主线程照常跑 JS，辅助线程直接在后台并发做标记和清理**。主线程只需要在最开始和最后同步状态的极短窗口里停一下（配合写屏障保证引用一致性），极大压缩了卡顿时间。

现在 V8 的主流程基本是这几种手段的组合拳：新生代靠并行 Scavenge，老生代靠并发/增量标记 + 并行/并发清理与整理。

## 五、平时写代码最容易踩的内存问题

理解了可达性，排查内存问题其实就一条主线：**本来以为用完了，但不知道在哪还留着一条连向 GC Roots 的引用链。**

### 几个容易搞混的概念

- **闭包本身不是内存泄漏**：闭包留住外部变量是因为函数后续还要用，只要闭包函数本身不再被引用，它和捕获的变量一起会被正常回收。只有把持有大对象的闭包挂到长期存活的地方（比如全局、未解绑的事件监听）忘了清，才算泄漏。
- **`WeakMap` / `WeakSet`**：它们对键（`WeakMap`）或成员（`WeakSet`）持的是**弱引用**，不计入 GC 的可达性判断。只要外部没有其他强引用指着那个对象，哪怕它还在 `WeakMap` 里，GC 照样回收。给 DOM 节点挂元数据或做对象级缓存时特别好用。

### 常见内存泄漏场景与处理

1. **意外的全局变量**：非严格模式下漏写 `let`/`const`，变量直接挂到 `window` 上，页面不关永远不收。开启 `'use strict'` 或用 ESLint 拦住，平时也尽量把临时状态收敛在局部作用域里：

```javascript
// 差：挂到外层/全局作用域
var i, str = '';
function buildText() {
  for (i = 0; i < 1000; i++) {
    str += i;
  }
}

// 好：限制在函数局部作用域，执行完即释放
function buildText() {
  let str = '';
  for (let i = 0; i < 1000; i++) {
    str += i;
  }
  return str;
}
```

2. **忘了清理的定时器与事件监听**：组件卸载了，`setInterval`、全局 `window.addEventListener` 或事件总线订阅还在跑，回调里闭包的整棵组件状态树都跟着收不掉。在框架生命周期（如 Vue 的 `onUnmounted` / React 的 `useEffect` cleanup）里务必配对 `clearInterval` / `removeEventListener`。
3. **脱离 DOM 树的引用（Detached DOM）**：节点已经从页面 `remove()` 了，但 JS 数组或缓存对象里还存着它的引用。删节点时一并把引用删掉或置 `null`：

```javascript
let element = document.getElementById('myElement');
if (element && element.parentNode) {
  element.parentNode.removeChild(element);
  element = null; // 断开 JS 侧引用
}
```

4. **循环中的无效重复开销**：像在高频循环里反复读取会触发计算的 getter 或创建大临时对象，提前提到循环外能少给新生代制造 GC 压力（普通数组的 `arr.length` 现代 V8 已经会做优化，但 DOM `NodeList` 或复杂属性访问还是提出来更稳妥）。

### 怎么定位泄漏

真怀疑页面漏内存时别靠猜，直接开 Chrome DevTools：

- **Performance 面板**：勾选 Memory 录制一段反复操作（比如反复打开/关闭弹窗），如果内存曲线像楼梯一样只升不降、手动点垃圾桶图标强制 GC 后也回不到基线，基本实锤有泄漏。
- **Memory 面板**：拍两张堆快照（Heap Snapshot），操作前一张、反复操作并手动 GC 后一张，切到 **Comparison（对比）** 视图，重点看 Delta 为正的闭包、Detached HTML 元素和大数组，顺着 **Retainers（引用链）** 一层层往上找就能定位到是哪行代码拽着不放。
