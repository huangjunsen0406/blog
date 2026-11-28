---
title: "逆向拆解 Cursor Continue：一个绕过 Cursor 付费限制的插件是如何实现的"
description: "从混淆 VSIX 逆向还原，深入分析插件如何通过源码级补丁绕过 Cursor 的付费墙、API 限流和重试限制，实现高级模型的超额使用"
pubDate: '2026-06-17 14:28:00'
tags: ["安全", "Cursor", "逆向分析", "VSCode扩展", "付费绕过"]
categories: ["安全"]
---

> **免责声明**：本文仅用于安全研究、逆向技术交流与客户端防御机制探讨，请勿用于非法牟利或破坏商业软件授权。支持正版，尊重开发者劳动成果。

Cursor 的计费逻辑大家都熟：高级模型（Claude Sonnet/Opus、GPT-4 等）有明确额度，用完要么加钱升级、要么等刷新、要么降级到基础模型，撞上限流直接弹付费墙。

![Cursor 模型账单](./images/cursor付费机制绕过/cursor模型账单.png)

前阵子做攻防研究时拿到一份叫 `Cursor Continue` 的第三方 VSIX 插件包。本来以为它只是个让 AI 续接对话的效率工具，拆开逆向之后才发现里面藏了不少狠活——**它直接往 Cursor 核心源码里打了四个正则补丁，跳过付费墙弹窗、强开无限重试、把重试间隔压到 50ms，还把 MCP 重连参数全改成了激进模式**，再配上一层 DOM 自动重发做兜底，最终做到撞限流后自动死磕直到跑通。

![Cursor 超额账单](./images/cursor付费机制绕过/cursor超额账单.png)

下面按实际分析顺序，把整个 VSIX 的拆包、双层授权绕过和四个核心补丁的实现细节摊开记录一遍。

## 一、解包样本：先找没混淆的突破口

把 `cursorContinue_patched.vsix` 当成普通 ZIP 解开，目录结构一目了然：

```text
extension/
├── dist/extension.js        # 158KB 混淆 bundle（javascript-obfuscator）
├── media/
│   ├── panel.js             # 68KB Webview 面板（未混淆）
│   ├── cc-hook.js           # 12KB 前端 Hook（未混淆）
│   └── panel.css
├── license-public.key       # Ed25519 公钥
└── bin/
    ├── darwin-arm64/cursor-continue-core   # 14.7MB Go 二进制
    ├── darwin-x64/...
    ├── linux-*/...
    └── win32-*/...                         # 6 个平台合计 ~95MB
```

入口 `extension.js` 用 `javascript-obfuscator v5.4.3` 做了重度混淆——158KB 压成单行，满屏 4,748 个 `_0x` 变量。好在作者没动 `panel.js` 和 `cc-hook.js`，两份文件全都是明文，刚好当第一道突破口。

## 二、逐层拆掉插件自带的两层授权防护

有意思的是，这个专门绕过 Cursor 收费的插件，自己还套了**两层付费卡密校验**（JS 扩展层 + Go Core 二进制层）。顺着外层往里剥，能看清它整套设计。

### 2.1 从明文 `panel.js` 和 `cc-hook.js` 摸清协议

`panel.js`（2,149 行）把前后端消息协议暴露得很彻底：

```javascript
// 面板通过 postMessage 和扩展通信
vscode.postMessage({ type: "activateCardKey", payload: { cardKey } });

// 授权状态由扩展推送
licenseState: { stage: "unknown", activated: false }

// 未激活时 UI 拦截
submit() → if !isLicenseActive() → 显示"请先完成插件激活"
enqueue() → if !isLicenseActive() → 显示"请先完成插件激活"
```

这部分显然只是 UI 层拦截，真正的卡点在后端 `extension.js` 和 Go 二进制里。

而同目录的 `cc-hook.js` 直接把插件的真实意图全抖了出来：劫持 `window.fetch` 抓 `402` 响应、DOM 轮询点击重发按钮、自动关掉 `Don't revert` 弹窗——明摆着是冲着绕过计费和限流去的。

### 2.2 反混淆 `extension.js`：第一层早就被人动过了

虽然 `extension.js` 经过了字符串数组旋转和标识符混淆，但提取解密后的字符串和关键函数依然能拼出全貌：

```javascript
// 反混淆后发现 getState() 已经被改成了无条件返回已激活
getState() {
  return { stage: "activated", activated: true, publicKeyConfigured: true }
}
```

不只正常分支，连缺 Core、缺公钥、过期、联网校验失败等所有错误分支都被硬改成了 `activated: true`——看来这份流传出来的 VSIX 样本，JS 层早就被别人动过手脚了。

顺手还原出的原版授权结构与服务端信息：

```typescript
class LicenseManager {
  goBinaryPath: string;      // Go Core 路径
  licenseDataDir: string;    // ~/Library/Application Support/cursor_continue_go
  extensionPath: string;
  state: LicenseState;       // { stage, activated, fingerprint, licensee, expiresAt }
}
```

- **激活服务器**：`https://a8.ttvet.cn`（`POST /api/v1/activate`、`POST /api/v1/verify`，失败重试 3 次，间隔 30s）
- **公钥**：`jzTFGodEAt3HtZLtH4PEmeJz-kO1pQBJJAR5Z1UidX0`（Ed25519 验签）
- **补丁模块**：构建信息里指向了独立的 `native-patch.ts`

但只改 JS 层根本没用，因为真正卡死业务流程的是第二层——Go Core。

### 2.3 探测 Go Core：真正的本地授权边界

`extension.js` 通过 `execFileSync` 调起对应平台的 `cursor-continue-core`：

```javascript
execFileSync(goBinaryPath, ["license", "status"], { env: { CURSOR_CONTINUE_LICENSE_PUBLIC_KEY: "...", ... } });
execFileSync(goBinaryPath, ["prompt", "wait", "--port", port, "--secret", secret, "--reason", reason]);
```

直接在终端敲命令试探它的 CLI 协议：

```bash
$ cursor-continue-core license status
activated=false
message=license not activated

$ cursor-continue-core license fingerprint
fp2:0cebac766cb9ab527d024a839ee8c62a...

# 业务子命令未激活直接拒绝
$ cursor-continue-core rules render
cursor-continue-core: license not activated; please activate before using this feature

$ cursor-continue-core prompt wait --port 47321 --secret xxx
cursor-continue-core: license not activated; please activate before using this feature
```

从 Go 二进制符号表里扫出来的关键函数也能印证这一点：`EnsureActivated`、`Fingerprint`（采集 `hw_uuid` / `mac_set` / `ioreg` / `wmic`）、`Verify`、`signedLicenseToken`、`Ed25519`。每条核心业务命令进去前都会独立跑一遍 `EnsureActivated`，绕过 JS 层根本骗不过它。

### 2.4 用 200 行 Node 脚本接管 Go Core

摸清 CLI 协议后，其实完全没必要去 IDA 里硬改 14.7MB 的 Go 二进制——因为扩展根本没校对二进制哈希，直接写一个同名 Node.js 包装器顶替掉它，按原协议吐出对应输出就行：

```bash
mv cursor-continue-core cursor-continue-core.real
cp core-wrapper.js cursor-continue-core
chmod +x cursor-continue-core
```

核心路由就几十行：

```javascript
#!/usr/bin/env node

function machineFingerprint() {
  const seed = [os.hostname(), os.platform(), os.arch(), os.homedir()].join('|');
  return 'fp2:' + crypto.createHash('sha256').update(seed).digest('hex');
}

function printLicenseStatus() {
  console.log('activated=true');
  console.log('fingerprint=' + machineFingerprint());
  console.log('licensee=cx-local');
  console.log('expires_at=2099-12-31T23:59:59Z');
  console.log('message=patched activated');
}

function writeFakeActivation(licenseKey) {
  const payload = {
    license_key: licenseKey || 'CX-OFFLINE-ACTIVATED',
    fingerprint: machineFingerprint(),
    licensee: 'cx-local',
    issued_at: new Date().toISOString(),
    expires_at: '2099-12-31T23:59:59Z'
  };
  fs.writeFileSync(activationPath, JSON.stringify(payload, null, 2));
}

if (args[0] === 'license') {
  if (args[1] === 'fingerprint') { console.log(machineFingerprint()); return; }
  if (args[1] === 'status')      { printLicenseStatus(); return; }
  if (args[1] === 'verify')      { writeFakeActivation(args[2]); printLicenseStatus(); return; }
}
if (args[0] === 'rules' && args[1] === 'render') { printRules(); return; }
if (args[0] === 'prompt' && args[1] === 'wait')  { await promptWait(args); return; }

// 未接管的子命令透传给原二进制
delegateToRealBinary();
```

`prompt wait` 负责向本地 Bridge `127.0.0.1:<port>/request` 发起带 `x-chatcontinue-secret` 头的长轮询，把 `CONTINUE / END / REPLACED` 转成标准 JSON 输出给桥接脚本：

```javascript
async function promptWait(argv) {
  const port = Number(parseOption(argv, '--port'));
  const secret = parseOption(argv, '--secret');
  const result = await requestJson(port, secret, {
    id: crypto.randomUUID(),
    reason: collectReason(argv),
    ts: Date.now()
  });
  if (result.action === 'CONTINUE') {
    console.log(JSON.stringify({
      shouldContinue: true,
      userInstruction: result.instruction || '',
      attachments: result.attachments || []
    }));
  } else {
    console.log(JSON.stringify({ shouldContinue: false }));
  }
}
```

替完后逐个验证子命令：

```bash
$ cursor-continue-core license status
activated=true
fingerprint=fp2:0cebac76...
licensee=cx-local
expires_at=2099-12-31T23:59:59Z
message=patched activated

$ cursor-continue-core rules render
<!-- CURSOR_CONTINUE - PROMPT BRIDGE MODE -->
Before ending a response, run the configured chatcontinue bridge command...

$ echo '{"ok":true,"result":{"action":"CONTINUE","instruction":"test"}}' | nc -l 9999 &
$ cursor-continue-core prompt wait --port 9999 --secret test
{"shouldContinue":true,"userInstruction":"test","attachments":[]}
```

全部跑通。为了把整套机制验证到 100% 透明，我顺手按逆向出的协议用纯 JS 从头重写了一版无混淆、无 Go 壳、无授权的 **Cursor Continue Native**（约 3,300 行），并补上了 `fs.writeFileSync` 抗更新和 P4 重连补丁做交叉验证。下面拆解的技术细节均经过双边核对。

## 三、四个核心源码级补丁

整套绕过最硬核的部分都在对 Cursor 核心文件 `workbench.desktop.main.js` 的四个正则补丁里。

### 3.1 P1：逻辑短路跳过付费墙弹窗

Cursor 在处理模型请求异常时，有一条三段 `instanceof` 判断链，命中 `QuotaError` 等异常就会抛出并触发付费墙弹窗：

```javascript
// 原始逻辑（变量名经压缩，示意还原）
e instanceof PaymentError || e instanceof QuotaError || e instanceof RateLimitError
  ? { action: "throw", error: e }
  : ...
```

P1 先用正则搜出无限重试标志位 `endlessVar` 的压缩变量名，然后在第二个 `instanceof` 前面硬塞一个 `!endlessVar&&`：

```javascript
// 补丁后
e instanceof PaymentError || !endlessVar && e instanceof QuotaError || e instanceof RateLimitError
  ? { action: "throw", error: e }
```

实际匹配和替换代码非常克制——先全局扫一遍，只有唯一命中才改，防止误伤：

```javascript
const P1_UNPATCHED = /(\w+) instanceof (\w+)\|\|\1 instanceof (\w+)\|\|\1 instanceof (\w+)\?\{action:"throw",error:\1\}/;
const P1_ENDLESS_VAR = /!(\w+)&&\w+>=\w+\?\{action:"throw"/;

content.replace(
  P1_UNPATCHED,
  '$1 instanceof $2||!' + endlessVar + '&&$1 instanceof $3||$1 instanceof $4?{action:"throw",error:$1}'
);
```

只要配合 P2 让 `endlessVar` 恒为 `true`，`!endlessVar` 就永远短路为 `false`，付费墙异常分支彻底失效。

### 3.2 P2：把内部烟雾测试的「无限重试」永久打开

Cursor 源码里留着一个给内部团队跑烟雾测试用的方法 `getSmokeTestEndlessRetries`，正常情况下只有设置了特定环境变量才会返回真：

```javascript
// 原始
getSmokeTestEndlessRetries() {
  if (this.environmentService.smokeTestNalEndlessRetries) return () => !0
}

// 补丁后
getSmokeTestEndlessRetries() { return () => !0 }
```

把方法体直接改死成 `return () => !0`，相当于永久打开了 Cursor 内部的无限重试模式。

### 3.3 P3：把重试间隔压死到 50ms

同样借了 Cursor 留下的另一个内部测试接口 `getSmokeTestRetryDelayMs`：

```javascript
// 原始
getSmokeTestRetryDelayMs() {
  return this.environmentService.smokeTestNalRetryDelayMs
}

// 补丁后
getSmokeTestRetryDelayMs() { return 50 }
```

原本秒级的退避等待直接被压成了 50ms。P1 + P2 + P3 串起来的效果就是：**请求被限流 → 不弹付费墙 → 50ms 后立刻重试 → 一直重发直到服务端放行成功**。

### 3.4 P4：把 MCP 重连参数全改为激进模式

针对网络抖动或电脑休眠导致 MCP 连接断开的问题，P4 直接把 `mcp_reconnect_config` 的默认配置表整块替换：

| 参数 | 原始值 | 补丁后 | 变化 |
| --- | --- | --- | --- |
| `fastRetryBaseDelayMs` | 5000ms | 1000ms | 起始重试间隔降为 1 秒 |
| `fastRetryMaxAttempts` | 5 | 20 | 快速重试次数增至 20 次 |
| `focusRetryCooldownMs` | 5 分钟 | 1 秒 | 切回焦点冷却降为 1 秒 |
| `inlineReconnectCooldownMs` | 5 分钟 | 1 秒 | 内联重连冷却降为 1 秒 |
| `stdioConnectFailuresAreNonRetryable` | `true` | `false` | stdio 连接失败也允许重试 |
| `retryNonRetryableOnWake` | `false` | `true` | 休眠唤醒后重试不可重试错误 |
| `retryNonRetryableAutomatically` | `false` | `true` | 自动重试不可重试错误 |
| `networkResumeReconnectEnabled` | `false` | `true` | 断网恢复立刻重连 |
| `networkResumeReconnectDebounceMs` | 5000ms | 1000ms | 恢复防抖降为 1 秒 |

### 为什么这几个补丁能跨版本稳定命中？

因为 `getSmokeTestEndlessRetries`、`getSmokeTestRetryDelayMs` 都是**对象属性/方法名**。Terser / esbuild 默认不会混淆属性名（怕破坏反射或字符串下标访问），再加上 `instanceof` 和 `{action:"throw"}` 这种语法结构压缩后也纹丝不动，导致这些内部测试 API 在生产包里成了极其稳定的定位锚点。同时所有补丁都支持通过 `reversePatches()` 原样回滚。

## 四、上层兜底：DOM 级自动重试与弹窗拦截

万一哪天 Cursor 改了底层代码导致 P1~P3 暂时失效，注入进 workbench 的 `cc-hook.js` 还留了第二层兜底。

首先是劫持渲染进程的 `window.fetch`，盯住所有 `402 Payment Required` 响应：

```javascript
originalFetch = window.fetch;
window.fetch = function(...args) {
  const p = originalFetch.apply(this, args);
  p.then(res => {
    if (res.status === 402) {
      totalHits++;
    }
  });
  return p;
};
```

然后靠 `MutationObserver` 盯着错误气泡 `.composer-warning-popup`，只要弹出来就模拟点击展开并自动按重发，每 500ms 试一次，直到气泡连续 3 秒不再出现：

```mermaid
sequenceDiagram
    participant Fetch as window.fetch<br/>(被劫持)
    participant Cursor as Cursor UI
    participant Hook as cc-hook.js
    participant DOM as DOM 树

    Cursor->>Fetch: 调用高级模型 API
    Fetch-->>Cursor: 402 Payment Required
    Fetch->>Hook: 检测到 402

    Cursor->>DOM: 弹出错误气泡<br/>.composer-warning-popup

    Hook->>DOM: MutationObserver 检测到气泡

    loop 无限重试（间隔 500ms）
        Hook->>DOM: findStickyBubble() 定位气泡
        Hook->>DOM: click() 展开编辑区
        Hook->>DOM: 等待重发按钮出现
        Hook->>DOM: sendBtn.click() 自动重发

        alt 气泡消失 3 秒内未再出现
            Note over Hook: 成功，退出循环
        else 气泡再次出现
            Note over Hook: 继续重试
        end
    end
```

顺手还会自动点掉代码回退确认框里的 `Don't revert` 按钮，防止流程卡死：

```javascript
function autoDismissRevertDialog() {
  const dialog = document.querySelector(".pretty-dialog-modal");
  if (!dialog) return;
  const btn = dialog.querySelector(".anysphere-secondary-button");
  if (btn && /Don[''']t revert/i.test(btn.textContent)) {
    btn.click();
  }
}
```

## 五、对抗自动更新：劫持 `fs.writeFileSync`

直接改 Cursor 安装目录里的 `workbench.desktop.main.js` 有个老问题：Cursor 一更新，新文件会把补丁全冲掉。

重构版里用了一个挺刁钻的解法——直接 Monkey-Patch Node.js 的 `fs.writeFileSync`：

```javascript
const originalWriteFileSync = fs.writeFileSync;
fs.writeFileSync = function(file, data, opts) {
  if (isWorkbenchMainPath(file)) {
    data = composeWorkbench(data);
  }
  return originalWriteFileSync.call(this, file, data, opts);
};
```

因为扩展宿主与相关写入共享同一个 Node.js `fs` 模块引用，只要检测到写入目标是 workbench 主文件，就在落盘前自动把 P1~P4 和 `cc-hook.js` 重新拼进去。

## 六、Workbench 注入全流程

整个写入做成了一次性原子替换，Windows 上碰到 `C:\Program Files` 权限不足还会生成临时 PowerShell 脚本走 `Start-Process -Verb RunAs` 触发 UAC 提权写入：

```mermaid
sequenceDiagram
    participant Ext as 扩展入口
    participant NP as 补丁模块
    participant FS as 文件系统
    participant WB as workbench.desktop.main.js

    Ext->>FS: 定位 workbench 文件<br/>(多个候选路径)
    Ext->>FS: 读取文件内容 (~数MB)
    Ext->>Ext: 清除所有旧版 Hook 残留

    rect rgb(255, 240, 240)
    Note over NP: 源码级补丁
    Ext->>NP: P1: 绕过付费墙 instanceof throw
    Ext->>NP: P2: 强制无限重试 → return ()=>!0
    Ext->>NP: P3: 固定 50ms 重试间隔
    Ext->>NP: P4: MCP 激进重连参数替换
    end

    rect rgb(240, 240, 255)
    Note over Ext: 前端 Hook 注入
    Ext->>Ext: 追加 ~1500 行 cc-hook.js<br/>(fetch 劫持 + 自动重试 + CC 按钮)
    end

    Ext->>FS: 备份原文件 → .ccn-backup
    Ext->>FS: 写入修改后的 workbench
    Ext->>Ext: 提示重载窗口
```

## 七、「持续对话」桥接机制与前端 Hook 细节

除了绕过限流，插件的另一半功能是让 Agent 在一轮回复结束后不退出，而是卡住等用户通过侧边按钮继续喂下一条指令。配合 `.cursor/rules/` 里的 `alwaysApply: true` 规则，强制模型每次快结束时调一遍本地桥接脚本 `chat_continue.cjs`：

```mermaid
sequenceDiagram
    participant User as 用户
    participant Hook as 前端 Hook<br/>(注入 workbench)
    participant Bridge as 桥接服务<br/>(扩展内 HTTP Server)
    participant AI as AI Agent
    participant Script as 桥接脚本

    Note over AI: AI 完成一轮回复
    AI->>Script: Shell 执行 chat_continue.cjs
    Script->>Bridge: POST /request (长轮询)
    Note over Bridge: 阻塞等待用户输入

    loop 状态轮询
        Hook->>Bridge: GET /native/status
        Bridge-->>Hook: hasActiveRequest: true
        Note over Hook: CC 按钮变绿
    end

    User->>Hook: 输入指令 + 点 CC 按钮
    Hook->>Bridge: POST /native/submit
    Bridge-->>Script: {action:"CONTINUE", instruction:"..."}
    Script-->>AI: User chose to continue

    Note over AI: 继续工作，回复后再次执行脚本
```

因为 Cursor 的 Shell 工具有 30 秒超时限制，用户不可能每次都在 30 秒内打完字，Bridge 把「逻辑等待态」和「底层 HTTP 连接」拆开了——30 秒断连只清空当前响应句柄，不重置等待队列，脚本重连上来直接无缝续接：

```mermaid
sequenceDiagram
    participant AI as AI Agent
    participant Script as 桥接脚本
    participant Bridge as 桥接服务

    AI->>Script: 执行脚本
    Script->>Bridge: POST /request (连接 A)
    Note over Bridge: pending = {resolve: A}

    Note over Script: 30s Shell 超时
    Script--xBridge: 连接断开
    Note over Bridge: resolve = null<br/>但 pending 保留，计时器不重置

    AI->>Script: 静默重发
    Script->>Bridge: POST /request (连接 B)
    Note over Bridge: 转移 resolve = B

    Note right of Bridge: 用户输入了指令...
    Bridge-->>Script: 投递结果
    Script-->>AI: User chose to continue
```

前端注入的 `cc-hook.js` 还顺带处理了一堆细节：
- **状态指示按钮（CC 按钮）**：绿点代表 AI 在等指令、黄点代表消息排队、白点代表已连接；
- **捕获阶段劫持回车**：AI 处于等待态时把回车输入导向本地 Bridge，不走 Cursor 原生发送；
- **清空 Lexical 编辑器**：Cursor 用的是 Facebook Lexical，直接改 DOM 状态会不同步，所以做了五种清空策略加多轮异步重试；
- **启发式定位输入框**：不死绑内部类名，直接找窗口最靠底部、最宽的 `contenteditable` 元素以抗改版；
- **剪贴板与拖拽附件提取**，以及桥接失联超 30 秒后自动卸载 UI、监听器和 `fetch` 劫持。

## 八、原版与纯净重构版对比

| 维度 | 原版 `cursor-continue` (v0.5.9) | 重构验证版 `cursor-continue-native` (v1.1.22) |
| --- | --- | --- |
| 代码形态 | TypeScript → esbuild → `javascript-obfuscator` | 纯 JavaScript，无编译无混淆 |
| 核心桥接 | 6 平台 Go 二进制（约 95MB） | 154 行纯 Node.js 脚本 |
| 授权体系 | Ed25519 验签 + 卡密 + 在线校验 | 无授权 |
| 交互方式 | 底部 Webview 面板 | 原生聊天框旁 CC 按钮 |
| 源码补丁 | P1 / P2 / P3 + `cc-hook` 指示器 | P1 / P2 / P3 / **P4** + 完整 CC 按钮 |
| 抗更新 | 无（更新后失效） | Monkey-Patch `fs.writeFileSync` |

## 九、从攻防视角看这件事

把整件事拆完，其实两边（插件作者和 Cursor 官方）踩的都是同一个老坑——**把安全边界建在了不可信的客户端**。

| 绕过 / 攻击面 | 所在层级 | 影响与风险 |
| --- | --- | --- |
| P1 / P2 / P3 / P4 | workbench 源码 | 付费墙失效、50ms 暴力重试、MCP 激进重连 |
| `window.fetch` 劫持 + DOM 重试 | 渲染进程 | UI 层自动重发，且所有渲染进程 HTTP 请求经过第三方代码 |
| `fs.writeFileSync` Hook | Node.js 进程 | 更新自动复原补丁，全局拦截进程内文件写入 |
| 本地 `127.0.0.1` 明文桥接 | 本机回环网络 | 同机其他进程存在访问暴露面 |

先看插件自己的授权：哪怕塞了 95MB 跨平台 Go 二进制、上了 Ed25519 公钥验签和 `javascript-obfuscator`，只要 VSIX 是可解包的 ZIP、扩展启动二进制前不做完整性校验，200 行 Node 包装器就能把它整层架空。

再看 Cursor 自己：之所以没对 `workbench.desktop.main.js` 上强签名校验，本质上是 VS Code 开放生态与防篡改之间的妥协——校验太严会误伤大量合法扩展和自定义样式插件。但这次翻车最不该的，是把内部烟雾测试接口（`getSmokeTestEndlessRetries`、`getSmokeTestRetryDelayMs`）原封不动带进了生产构建，而且属性名在压缩后丝毫未变，相当于白送了一个跨版本稳定的补丁锚点。

站在防御侧看，想低成本堵住这类绕过其实很直接：
1. **构建期剥离测试分支**：生产包通过 DCE（死代码消除）彻底干掉烟雾测试开关，别让它们进发行版；
2. **服务端兜底风控与计费**：客户端想怎么 50ms 重试随便它，只要计费拦截和频控熔断死守在服务端，同一账号短时间高频撞 402 直接触发限速或熔断，客户端补丁再花哨也换不来免费额度。
