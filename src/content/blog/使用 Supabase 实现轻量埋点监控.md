---
title: 使用 Supabase 实现轻量埋点监控
description: '使用 Supabase 实现轻量埋点监控'
pubDate: '2025-12-9'
tags: ["前端", "Supabase", "埋点"]
categories: ["前端"]
---

给 `xiaozhi-desktop`（Electron 桌面端）做版本迭代时，很想知道真实用户都在用什么系统、装的是哪个版本、有没有启动闪退。但为了一个个人开源桌面端专门去自建 Sentry 或 Umami 又太重了——服务器要花钱，平时还得管维护。

最后折腾了一套基于 **Supabase（PostgreSQL + Edge Functions + Auth + RLS）** 的轻量埋点方案：免费额度对中小项目绰绰有余，不用自己运维服务器，写完表结构和几十行 Deno 边缘函数就能上线，再配个单文件静态 HTML 就能直接当后台看盘。

## 一、整体链路与权限隔离

客户端（尤其是开源桌面端）的代码和配置都是公开的，绝不能把能随便写库的密钥塞进客户端，否则谁拿到都能往表里灌垃圾数据。所以把「写入」和「读取」拆成两条路：

```txt
┌─────────────┐     POST /track      ┌──────────────────┐
│   客户端    │ ──────────────────▶  │  Edge Function   │
│  (App/Web)  │    x-track-token     │  (Deno Runtime)  │
└─────────────┘                      └────────┬─────────┘
                                              │ service_role
                                              ▼
┌─────────────┐     anon key         ┌──────────────────┐
│   仪表盘    │ ◀────────────────── │    PostgreSQL    │
│  (静态页面) │    authenticated     │  events + views  │
└─────────────┘                      └──────────────────┘
```

- **写入走 Edge Function**：客户端只带自定义 `x-track-token` 批量上报，由 Edge Function 做校验、清洗和大小截断后，再用服务端 `service_role` 落库。
- **读取走 RLS + Auth**：仪表盘只配公开的 `anon key`，但必须用管理员账号登录后拿到 `authenticated` 会话才能查表。
- **上报走本地队列**：客户端攒批定时 flush，避免每点一次按钮就发一条请求。

## 二、Supabase 端搭建

### 1. 建表与索引

在 Supabase SQL Editor 里直接建一张 `events` 宽表，公共字段摊平方便建索引，业务自定义字段丢进 `jsonb`：

```sql
create extension if not exists "uuid-ossp";

create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,           -- 匿名设备 ID
  session_id uuid not null,        -- 单次启动会话 ID
  event text not null,             -- 事件名
  ts timestamptz not null,         -- 客户端事件时间
  os_platform text,
  os_release text,
  os_arch text,
  app_version text,
  language text,
  screen_resolution text,
  extra jsonb default '{}'::jsonb, -- 业务扩展字段
  inserted_at timestamptz not null default now()
);

create index idx_events_user_ts on public.events (user_id, ts desc);
create index idx_events_ts on public.events (ts desc);
create index idx_events_event on public.events (event);
```

### 2. 配置 RLS（行级安全）

把 `events` 表锁死：匿名 key 既不能读也不能写，只放行登录后的管理员读取，以及 `service_role` 写入：

```sql
alter table public.events enable row level security;

create policy "events_read" on public.events
  for select to authenticated
  using (true);

create policy "events_insert" on public.events
  for insert to service_role
  with check (true);
```

### 3. 编写并部署 Edge Function

新建 `supabase/functions/track/index.ts`。核心就干四件事：验 `x-track-token`、限单批条数（防恶意大包）、校验必填字段并截断超长 `extra`、批量入库。

```typescript
import { serve } from 'https://deno.land/std@0.223.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const TRACK_TOKEN = Deno.env.get('TRACK_TOKEN')!

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
const MAX_BATCH = 200

serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 })
  }

  const token = req.headers.get('x-track-token')
  if (token !== TRACK_TOKEN) {
    return new Response('Unauthorized', { status: 401 })
  }

  let events
  try {
    events = await req.json()
    if (!Array.isArray(events))
      throw new Error('Body must be an array')
  }
  catch (err) {
    return new Response(`Invalid JSON: ${err}`, { status: 400 })
  }

  if (events.length > MAX_BATCH) {
    return new Response(`Too many events (max ${MAX_BATCH})`, { status: 413 })
  }

  const sanitized = events
    .filter(ev => ev.user_id && ev.session_id && ev.event && ev.ts)
    .map((ev) => {
      if (ev.extra && JSON.stringify(ev.extra).length > 4000) {
        ev.extra = { warning: 'truncated' }
      }
      return ev
    })

  if (sanitized.length === 0) {
    return new Response('No valid events', { status: 400 })
  }

  const { error } = await supabase.from('events').insert(sanitized)
  if (error) {
    return new Response(`Insert failed: ${error.message}`, { status: 500 })
  }

  return new Response(JSON.stringify({ inserted: sanitized.length }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
})
```

通过 CLI 注入环境变量并部署（因为客户端用的是自定义 Token 而不是 Supabase JWT，部署时带上 `--no-verify-jwt`）：

```bash
supabase login

supabase secrets set \
  SUPABASE_URL=https://your-project.supabase.co \
  SUPABASE_SERVICE_ROLE_KEY=your_service_role_key \
  TRACK_TOKEN=your_custom_token \
  --project-ref your_project_ref

supabase functions deploy track --project-ref your_project_ref --no-verify-jwt
```

顺手建两个分析视图，后面查用户画像和生命周期分层直接 `select` 视图就行：

```sql
-- 用户画像视图
create or replace view public.user_profile as
select
  user_id,
  min(ts) as first_seen_at,
  max(ts) as last_seen_at,
  count(*) filter (where event = 'app_start') as total_sessions,
  count(*) as total_events,
  count(distinct date(ts)) as active_days
from public.events
group by user_id;

-- 用户分层视图
create or replace view public.user_tags as
with activity as (
  select
    user_id,
    max(ts) as last_seen_at,
    min(ts) as first_seen_at,
    count(distinct date(ts)) filter (where ts >= now() - interval '7 days') as active_days_7d
  from public.events
  group by user_id
)
select
  user_id,
  case
    when active_days_7d >= 5 then 'heavy'
    when active_days_7d between 2 and 4 then 'medium'
    else 'light'
  end as active_level,
  case
    when first_seen_at >= now() - interval '7 days' then 'new_user'
    when last_seen_at >= now() - interval '7 days' then 'retained'
    when last_seen_at >= now() - interval '30 days' then 'churn_risk'
    else 'churned'
  end as lifecycle_stage
from activity;
```

## 三、`xiaozhi-desktop` 的客户端落地

Electron 是多进程架构，如果让渲染进程自己发埋点，既拿不到完整系统信息，窗口关了还会丢包。所以我把埋点收口到了主进程的 `AnalyticsService`，渲染进程只管通过 IPC 往主进程抛事件：

```txt
┌─────────────────────┐
│  渲染进程           │
│  useAnalytics()     │
│  trackEvent()       │
└─────────┬───────────┘
          │ IPC (analytics:track)
┌─────────▼───────────┐
│  主进程             │
│  AnalyticsService   │
│  - 收集系统信息     │
│  - 缓存事件队列     │
│  - 批量上报         │
└─────────┬───────────┘
          │ POST /bright-task
┌─────────▼───────────┐
│  Supabase           │
│  Edge Function      │
│  Token 鉴权         │
└─────────┬───────────┘
          │ service_role
┌─────────▼───────────┐
│  PostgreSQL         │
│  events 表          │
└─────────────────────┘
```

### 1. 主进程服务与批量上报

`AnalyticsService` 负责生成设备级 `user_id`、收集系统元数据、维护内存队列，触发发送有三个时机：每 **30 秒**定时 flush、队列攒满 **50 条**立刻发、以及应用退出 `shutdown()` 前兜底发完。

```typescript
// src/main/services/AnalyticsService.ts
export class AnalyticsService {
  private config: AnalyticsConfig = {
    enabled: true,
    endpoint: 'https://your-project.supabase.co/functions/v1/bright-task',
    token: 'junsen-track-2025-LightDot',
    flushInterval: 30000,
    flushBatchSize: 50,
  }

  track(event: string, extra?: Record<string, unknown>): void {
    const payload: EventPayload = {
      user_id: this.userId,
      session_id: this.sessionId,
      event,
      ts: new Date().toISOString(),
      ...this.systemInfo,
      extra,
    }

    this.eventQueue.push(payload)

    if (this.eventQueue.length >= this.config.flushBatchSize) {
      this.flush()
    }
  }

  async flush(): Promise<void> {
    if (this.eventQueue.length === 0) return

    const events = [...this.eventQueue]
    this.eventQueue = []

    try {
      await this.sendToSupabase(events)
      this.logger.debug(`成功发送 ${events.length} 个事件`)
    }
    catch (error) {
      this.logger.error('发送事件失败，待写入离线缓存', error)
      await this.saveOffline(events) // 预留离线重试
    }
  }
}
```

### 2. 匿名 `user_id` 生成

桌面端没有强制登录账号体系，如果每次随机生成 UUID，用户重装一次就会被算成新用户。这里用设备序列号配合固定命名空间做 **UUID v5** 哈希：既不传真实硬件明文，又能保证同一台设备重装前后标识稳定。

```typescript
private async generateUserId(): Promise<void> {
  const fingerprintManager = await DeviceFingerprintManager.getInstanceAsync()
  const serialNumber = fingerprintManager.getSerialNumber()

  const UUID_NAMESPACE = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
  this.userId = uuidv5(serialNumber, UUID_NAMESPACE)
}
```

### 3. IPC 与渲染进程桥接

主进程暴露 4 个通道（`analytics:track`、`get-config`、`update-config`、`flush`），经 `preload` 暴露给渲染进程，Vue 组件里用 `useAnalytics()` 一行调用：

```typescript
// src/main/ipc/analyticsIpc.ts
ipcMain.handle('analytics:track', async (_event, eventName: string, extra?: Record<string, unknown>) => {
  const analytics = getAnalyticsService()
  analytics.track(eventName, extra)
  return { success: true }
})

// src/preload/modules/analytics.ts
export const analyticsApi = {
  track: (event: string, extra?: Record<string, unknown>) =>
    ipcRenderer.invoke('analytics:track', event, extra),
  getConfig: () => ipcRenderer.invoke('analytics:get-config'),
  updateConfig: (config: any) => ipcRenderer.invoke('analytics:update-config', config),
  flush: () => ipcRenderer.invoke('analytics:flush'),
}

// src/renderer/src/composables/useAnalytics.ts
export function trackEvent(event: string, extra?: Record<string, unknown>): void {
  window.api
    .analyticsTrack(event, extra)
    .catch(error => console.error('埋点上报失败:', error))
}

export function useAnalytics() {
  return { track: trackEvent }
}
```

### 4. 已接入的核心事件与固定字段

目前先埋了最关键的启动、退出和激活漏斗几个点：

| 事件名称 | 触发位置 | 携带数据 | 说明 |
| --- | --- | --- | --- |
| `app_start` | `src/main/index.ts:147` | `version`, `platform`, `isDev` | 应用启动时上报 |
| `app_quit` | `src/main/index.ts:275` | - | 正常退出时上报（等待 flush 结束） |
| `activation_verified` | `src/main/services/ActivationService.ts:265` | - | 设备激活验证通过 |
| `activation_success` | `src/main/services/ActivationService.ts:360` | `attempts` | 激活成功并记录重试次数 |

每条事件默认带上 `user_id`、`session_id`、`event`、`ts`、`os_platform`、`os_release`、`os_arch`、`app_version`、`language`、`screen_resolution` 和 `extra`。本地测试 Edge Function 可以直接 `curl` 验证：

```bash
curl -X POST https://your-project.supabase.co/functions/v1/bright-task \
  -H "Content-Type: application/json" \
  -H "X-Track-Token: junsen-track-2025-LightDot" \
  -d '[
    {
      "user_id": "550e8400-e29b-41d4-a716-446655440000",
      "session_id": "123e4567-e89b-12d3-a456-426614174000",
      "event": "app_start",
      "ts": "2025-12-09T10:30:00.000Z",
      "os_platform": "darwin",
      "os_release": "24.6.0",
      "os_arch": "arm64",
      "app_version": "1.0.5-beta.7",
      "language": "zh-CN",
      "screen_resolution": "1920x1080",
      "extra": { "version": "1.0.5-beta.7", "platform": "darwin", "isDev": false }
    }
  ]'
```

## 四、扩展：异常捕获、耗时监控与常用 SQL

基础链路通了以后，加错误监控和耗时统计基本都是顺手的事。

### 统一异常与全局未捕获错误

堆栈截断到 500 字符以内，既够定位问题又不会撑爆单条记录：

```typescript
// src/main/utils/errorTracking.ts
export function trackError(error: Error, context?: Record<string, unknown>) {
  getAnalyticsService().track('error_occurred', {
    error_name: error.name,
    error_message: error.message,
    error_stack: error.stack?.substring(0, 500),
    ...context,
  })
}

// src/main/index.ts
process.on('uncaughtException', (error) => {
  trackError(error, { type: 'uncaughtException' })
  logger.error('Uncaught Exception:', error)
})

process.on('unhandledRejection', (reason) => {
  trackError(reason as Error, { type: 'unhandledRejection' })
  logger.error('Unhandled Rejection:', reason)
})
```

### 启动与接口耗时包装

```typescript
// src/main/utils/apiTracking.ts
export async function trackApiCall<T>(
  apiName: string,
  apiCall: () => Promise<T>,
): Promise<T> {
  const startTime = Date.now()
  try {
    const result = await apiCall()
    getAnalyticsService().track('api_call', {
      api_name: apiName,
      success: true,
      duration_ms: Date.now() - startTime,
    })
    return result
  }
  catch (error) {
    getAnalyticsService().track('api_call', {
      api_name: apiName,
      success: false,
      duration_ms: Date.now() - startTime,
      error: (error as Error).message,
    })
    throw error
  }
}
```

### 常用分析 SQL

因为底层就是标准 PostgreSQL，日常想查 DAU/WAU/MAU、留存、会话时长或转化漏斗，直接写 SQL 比拖 BI 报表快得多：

```sql
-- 1. DAU / WAU / MAU
select
  count(distinct user_id) filter (where date(ts) = current_date) as dau,
  count(distinct user_id) filter (where ts >= current_date - interval '7 days') as wau,
  count(distinct user_id) filter (where ts >= current_date - interval '30 days') as mau
from public.events;

-- 2. 最近 7 天功能使用 Top 10
select
  extra->>'feature' as feature_name,
  count(*) as usage_count,
  count(distinct user_id) as unique_users
from public.events
where event = 'feature_used'
  and ts >= now() - interval '7 days'
group by extra->>'feature'
order by usage_count desc
limit 10;

-- 3. 次日留存率
with first_day_users as (
  select distinct user_id, date(ts) as first_day
  from public.events
  where event = 'app_start'
    and date(ts) = '2025-12-08'
)
select
  count(distinct e.user_id)::float / count(distinct f.user_id) * 100 as retention_rate
from first_day_users f
left join public.events e
  on f.user_id = e.user_id
  and date(e.ts) = f.first_day + interval '1 day';

-- 4. 平均 & 中位数会话时长（app_start -> app_quit）
with sessions as (
  select
    session_id,
    extract(epoch from (max(ts) - min(ts))) as duration_sec
  from public.events
  group by session_id
  having count(*) > 1
)
select
  avg(duration_sec) / 60 as avg_minutes,
  percentile_cont(0.5) within group (order by duration_sec) / 60 as median_minutes
from sessions
where duration_sec > 0;

-- 5. 近 7 天激活漏斗转化率
select
  count(*) filter (where event = 'activation_start') as started,
  count(*) filter (where event = 'activation_verified') as verified,
  count(*) filter (where event = 'activation_success') as succeeded,
  round(
    count(*) filter (where event = 'activation_success')::float /
    nullif(count(*) filter (where event = 'activation_start'), 0) * 100,
    2
  ) as conversion_rate
from public.events
where ts >= now() - interval '7 days';
```

## 五、配套的单文件监控看板

为了平时看数据不用老切回 Supabase 后台写 SQL，我顺手撸了一个零构建的单文件 HTML 看板（Tailwind CDN + `supabase-js` + `Chart.js`）。双击浏览器打开，填上 Supabase URL、Anon Key 并用管理员邮箱登录，就能直接看 DAU/WAU/MAU、平均会话时长、近似崩溃率（无 `app_quit` 的会话占比），以及系统、CPU 架构、应用版本、24 小时活跃时段、分辨率分布和原始事件明细表。

完整页面代码比较长，折叠放在下面，需要自用直接复制保存为 `monitor.html` 即可：

<details>
<summary>点击展开：完整单文件监控看板 HTML（Tailwind + Chart.js + Supabase）</summary>

```html
<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>LightDot 用户画像监控</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.2/dist/umd/supabase.min.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@300;400;500;700&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
  <script>
    tailwind.config = {
      theme: {
        extend: {
          fontFamily: {
            sans: ['"Inter"', '"Noto Sans SC"', 'sans-serif'],
          },
          colors: {
            primary: {
              50: '#f0f9ff',
              100: '#e0f2fe',
              500: '#0ea5e9',
              600: '#0284c7',
              700: '#0369a1',
            }
          }
        }
      }
    }
  </script>
  <style>
    body {
       background-color: #f8fafc;
       background-image: 
         radial-gradient(at 0% 0%, hsla(253,16%,7%,0) 0, transparent 50%), 
         radial-gradient(at 50% 0%, hsla(225,39%,30%,0) 0, transparent 50%), 
         radial-gradient(at 100% 0%, hsla(339,49%,30%,0) 0, transparent 50%);
       background-attachment: fixed;
    }
    .glass-panel {
        background: rgba(255, 255, 255, 0.9);
        backdrop-filter: blur(20px);
        -webkit-backdrop-filter: blur(20px);
        border: 1px solid rgba(255, 255, 255, 0.8);
        box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05), 0 2px 4px -1px rgba(0, 0, 0, 0.03);
    }
    .glass-header {
        background: rgba(255, 255, 255, 0.8);
        backdrop-filter: blur(12px);
        border-bottom: 1px solid rgba(226, 232, 240, 0.8);
    }
  </style>
</head>
<body class="min-h-screen font-sans text-slate-800 bg-slate-50">
  
  <!-- Navbar -->
  <nav class="glass-header sticky top-0 z-50">
    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
      <div class="flex justify-between h-16 items-center">
        <div class="flex items-center gap-3">
          <div class="bg-indigo-600 p-1.5 rounded-lg">
            <svg class="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z"></path></svg>
          </div>
          <span class="font-bold text-xl tracking-tight text-slate-900">LightDot <span class="text-indigo-600">Monitor</span></span>
        </div>
        <div class="flex items-center gap-4">
           <div id="auth-status" class="text-sm text-slate-500 hidden md:block">未登录</div>
           <button id="logout-btn" class="hidden px-4 py-2 rounded-lg text-sm font-medium text-slate-600 hover:bg-slate-100 transition-colors">退出登录</button>
        </div>
      </div>
    </div>
  </nav>

  <main class="max-w-7xl mx-auto py-8 px-4 sm:px-6 lg:px-8 space-y-8">
    <div class="grid grid-cols-1 lg:grid-cols-3 gap-8">
      <!-- Left: Login & Config -->
      <div class="lg:col-span-1 space-y-6">
        <section class="glass-panel rounded-2xl p-6">
          <h2 class="text-lg font-bold text-slate-900 mb-4 flex items-center gap-2">
            <svg class="w-5 h-5 text-indigo-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 16l-4-4m0 0l4-4m-4 4h14m-5 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h7a3 3 0 013 3v1"></path></svg>
            管理员登录
          </h2>
          <div class="space-y-4">
            <div>
              <label class="block text-xs font-medium text-slate-500 mb-1 uppercase tracking-wider">Email</label>
              <input id="email" class="w-full px-4 py-2.5 rounded-xl border border-slate-200 bg-slate-50/50 focus:bg-white focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all outline-none text-sm" placeholder="admin@example.com" />
            </div>
            <div>
              <label class="block text-xs font-medium text-slate-500 mb-1 uppercase tracking-wider">Password</label>
              <input id="password" type="password" class="w-full px-4 py-2.5 rounded-xl border border-slate-200 bg-slate-50/50 focus:bg-white focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all outline-none text-sm" placeholder="••••••••" />
            </div>
            <button id="login" class="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-medium shadow-lg shadow-indigo-600/20 transition-all active:scale-95 flex justify-center items-center gap-2">
              <span>登录系统</span>
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M14 5l7 7m0 0l-7 7m7-7H3"></path></svg>
            </button>
            <div id="login-msg" class="text-xs text-center min-h-[1.5em] text-rose-500 font-medium"></div>
          </div>
        </section>

        <section class="glass-panel rounded-2xl p-6">
          <div class="flex items-center justify-between mb-4">
            <h2 class="text-lg font-bold text-slate-900 flex items-center gap-2">
              <svg class="w-5 h-5 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"></path><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path></svg>
              连接配置
            </h2>
            <button id="save-config" class="text-xs bg-slate-100 hover:bg-slate-200 text-slate-600 px-3 py-1.5 rounded-lg transition-colors">保存</button>
          </div>
          <div class="space-y-3">
            <div>
              <label class="block text-xs text-slate-400 mb-1">Supabase URL</label>
              <input id="supabase-url" class="w-full px-3 py-2 rounded-lg border border-slate-200 bg-slate-50/50 text-xs focus:ring-1 focus:ring-indigo-500 outline-none" placeholder="https://..." />
            </div>
            <div>
              <label class="block text-xs text-slate-400 mb-1">Supabase Anon Key</label>
              <input id="supabase-anon" type="password" class="w-full px-3 py-2 rounded-lg border border-slate-200 bg-slate-50/50 text-xs focus:ring-1 focus:ring-indigo-500 outline-none" placeholder="ey..." />
            </div>
          </div>
        </section>
      </div>

      <!-- Right: Dashboard Content -->
      <div class="lg:col-span-2 space-y-8">
        <div class="glass-panel rounded-2xl p-6 mb-6">
          <h3 class="text-lg font-bold text-slate-900 mb-4 flex items-center gap-2">
            <svg class="w-5 h-5 text-indigo-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z"></path></svg>
            用户规模统计
          </h3>
          <div class="grid grid-cols-2 lg:grid-cols-5 gap-4">
            <div class="bg-white rounded-xl p-4 border border-slate-100">
              <span class="text-xs text-slate-500 font-medium uppercase tracking-wider">总用户数</span>
              <span id="stat-total-users" class="text-2xl font-bold text-slate-800 mt-1 block">-</span>
            </div>
            <div class="bg-white rounded-xl p-4 border border-slate-100">
              <span class="text-xs text-slate-500 font-medium uppercase tracking-wider">日活 (DAU)</span>
              <span id="stat-dau" class="text-2xl font-bold text-emerald-600 mt-1 block">-</span>
            </div>
            <div class="bg-white rounded-xl p-4 border border-slate-100">
              <span class="text-xs text-slate-500 font-medium uppercase tracking-wider">周活 (WAU)</span>
              <span id="stat-wau" class="text-2xl font-bold text-blue-600 mt-1 block">-</span>
            </div>
            <div class="bg-white rounded-xl p-4 border border-slate-100">
              <span class="text-xs text-slate-500 font-medium uppercase tracking-wider">月活 (MAU)</span>
              <span id="stat-mau" class="text-2xl font-bold text-indigo-600 mt-1 block">-</span>
            </div>
            <div class="bg-white rounded-xl p-4 border border-slate-100">
              <span class="text-xs text-slate-500 font-medium uppercase tracking-wider">新用户 (本周)</span>
              <span id="stat-new-users" class="text-2xl font-bold text-purple-600 mt-1 block">-</span>
            </div>
          </div>
        </div>

        <div class="glass-panel rounded-2xl p-6 mb-6">
          <h3 class="text-lg font-bold text-slate-900 mb-4 flex items-center gap-2">
            <svg class="w-5 h-5 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>
            用户行为分析
          </h3>
          <div class="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div class="bg-white rounded-xl p-4 border border-slate-100">
              <span class="text-xs text-slate-500 font-medium uppercase tracking-wider">平均使用时长</span>
              <span id="stat-avg-duration" class="text-2xl font-bold text-slate-800 mt-1 block">-</span>
              <span class="text-xs text-slate-400">分钟/会话</span>
            </div>
            <div class="bg-white rounded-xl p-4 border border-slate-100">
              <span class="text-xs text-slate-500 font-medium uppercase tracking-wider">日均启动次数</span>
              <span id="stat-avg-starts" class="text-2xl font-bold text-blue-600 mt-1 block">-</span>
              <span class="text-xs text-slate-400">次/天</span>
            </div>
            <div class="bg-white rounded-xl p-4 border border-slate-100">
              <span class="text-xs text-slate-500 font-medium uppercase tracking-wider">激活成功率</span>
              <span id="stat-activation-rate" class="text-2xl font-bold text-emerald-600 mt-1 block">-</span>
              <span class="text-xs text-slate-400">%</span>
            </div>
            <div class="bg-white rounded-xl p-4 border border-slate-100">
              <span class="text-xs text-slate-500 font-medium uppercase tracking-wider">崩溃率</span>
              <span id="stat-crash-rate" class="text-2xl font-bold text-rose-600 mt-1 block">-</span>
              <span class="text-xs text-slate-400">%</span>
            </div>
          </div>
        </div>

        <section class="glass-panel rounded-2xl p-6 md:p-8">
          <div class="flex items-center justify-between mb-8">
            <div>
              <h2 class="text-2xl font-bold text-slate-900">数据概览</h2>
              <p class="text-slate-500 text-sm mt-1">实时聚合用户画像数据</p>
            </div>
            <button id="load-charts" class="px-4 py-2 rounded-xl bg-white border border-slate-200 text-slate-600 hover:text-indigo-600 hover:border-indigo-200 hover:shadow-md transition-all flex items-center gap-2 text-sm font-medium">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
              刷新数据
            </button>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div class="bg-white rounded-xl p-5 border border-slate-100 shadow-sm">
              <h3 class="text-sm font-semibold text-slate-700 mb-4 flex items-center gap-2">
                <span class="w-2 h-2 rounded-full bg-blue-500"></span> 操作系统分布
              </h3>
              <div class="h-48 flex items-center justify-center"><canvas id="chart-platform"></canvas></div>
            </div>
            <div class="bg-white rounded-xl p-5 border border-slate-100 shadow-sm">
              <h3 class="text-sm font-semibold text-slate-700 mb-4 flex items-center gap-2">
                <span class="w-2 h-2 rounded-full bg-indigo-500"></span> CPU 架构分布
              </h3>
              <div class="h-48"><canvas id="chart-arch"></canvas></div>
            </div>
            <div class="bg-white rounded-xl p-5 border border-slate-100 shadow-sm">
              <h3 class="text-sm font-semibold text-slate-700 mb-4 flex items-center gap-2">
                <span class="w-2 h-2 rounded-full bg-orange-500"></span> 应用版本分布 (Top 6)
              </h3>
              <div class="h-48"><canvas id="chart-version"></canvas></div>
            </div>
            <div class="bg-white rounded-xl p-5 border border-slate-100 shadow-sm">
              <h3 class="text-sm font-semibold text-slate-700 mb-4 flex items-center gap-2">
                <span class="w-2 h-2 rounded-full bg-emerald-500"></span> 活跃时段分布 (24h)
              </h3>
              <div class="h-48"><canvas id="chart-hour"></canvas></div>
            </div>
            <div class="bg-white rounded-xl p-5 border border-slate-100 shadow-sm">
              <h3 class="text-sm font-semibold text-slate-700 mb-4 flex items-center gap-2">
                <span class="w-2 h-2 rounded-full bg-purple-500"></span> 环境分布
              </h3>
              <div class="h-48"><canvas id="chart-env"></canvas></div>
            </div>
            <div class="bg-white rounded-xl p-5 border border-slate-100 shadow-sm">
              <h3 class="text-sm font-semibold text-slate-700 mb-4 flex items-center gap-2">
                <span class="w-2 h-2 rounded-full bg-pink-500"></span> 屏幕分辨率 (Top 5)
              </h3>
              <div class="h-48"><canvas id="chart-resolution"></canvas></div>
            </div>
          </div>
        </section>

        <section class="glass-panel rounded-2xl p-6 md:p-8">
          <div class="flex items-center justify-between mb-6">
            <h2 class="text-xl font-bold text-slate-900">详细数据</h2>
            <div class="flex bg-slate-100 p-1 rounded-lg">
              <button id="load-combined" class="px-4 py-1.5 rounded-md text-sm font-medium text-slate-600 hover:bg-white hover:shadow-sm transition-all">用户汇总</button>
              <button id="load-events" class="px-4 py-1.5 rounded-md text-sm font-medium text-slate-600 hover:bg-white hover:shadow-sm transition-all">原始事件</button>
            </div>
          </div>
          <div id="table-container" class="bg-white border border-slate-200 rounded-xl overflow-hidden min-h-[200px]">
             <div class="h-full flex flex-col items-center justify-center text-slate-400 py-12 space-y-2">
                <svg class="w-12 h-12 text-slate-200" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4m0 5c0 2.21-3.582 4-8 4s-8-1.79-8-4"></path></svg>
                <span class="text-sm">请先登录并加载数据</span>
             </div>
          </div>
        </section>
      </div>
    </div>
  </main>

  <script>
    const cfgKeys = { supabaseUrl: 'supabase-url', supabaseAnon: 'supabase-anon' };
    const DEFAULT_CONFIG = { supabaseUrl: 'https://your-project.supabase.co', supabaseAnon: '' };

    const getConfig = () => ({
      supabaseUrl: localStorage.getItem(cfgKeys.supabaseUrl) || DEFAULT_CONFIG.supabaseUrl || '',
      supabaseAnon: localStorage.getItem(cfgKeys.supabaseAnon) || DEFAULT_CONFIG.supabaseAnon || ''
    });

    const setConfig = (cfg) => {
      localStorage.setItem(cfgKeys.supabaseUrl, cfg.supabaseUrl.trim());
      localStorage.setItem(cfgKeys.supabaseAnon, cfg.supabaseAnon.trim());
    };

    let supabaseClient = null;
    const ensureSupabase = () => {
      const cfg = getConfig();
      if (!cfg.supabaseUrl || !cfg.supabaseAnon) {
        showMsg('请先配置 Supabase URL 和 Key', 'error');
        return null;
      }
      if (supabaseClient) return supabaseClient;
      try {
        supabaseClient = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnon);
      } catch (e) {
        showMsg('Supabase 初始化失败: ' + e.message, 'error');
        return null;
      }
      return supabaseClient;
    };

    const showMsg = (msg, type = 'info') => {
      const el = document.getElementById('login-msg');
      el.textContent = msg;
      el.className = `text-xs text-center min-h-[1.5em] font-medium ${type === 'error' ? 'text-rose-500' : 'text-emerald-500'}`;
      setTimeout(() => { el.textContent = ''; }, 3000);
    };

    const updateAuthUI = async () => {
      const supa = ensureSupabase();
      if (!supa) return;
      const { data: { session } } = await supa.auth.getSession();
      const statusEl = document.getElementById('auth-status');
      const logoutBtn = document.getElementById('logout-btn');
      if (session) {
        statusEl.textContent = session.user.email;
        statusEl.classList.add('text-indigo-600', 'font-medium');
        logoutBtn.classList.remove('hidden');
      } else {
        statusEl.textContent = '未登录';
        statusEl.classList.remove('text-indigo-600', 'font-medium');
        logoutBtn.classList.add('hidden');
      }
    };

    const formatTime = (ts) => ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-';

    const charts = {};
    const upsertChart = (key, ctx, config) => {
      if (charts[key]) {
        charts[key].destroy();
        delete charts[key];
      }
      charts[key] = new Chart(ctx, config);
    };

    const toDataset = (m) => {
      const labels = Object.keys(m);
      return { labels, values: labels.map(k => m[k]) };
    };

    const palette = ['#3b82f6', '#6366f1', '#10b981', '#f97316', '#ef4444', '#14b8a6', '#a855f7', '#f59e0b'];

    const loadCharts = async () => {
      const supa = ensureSupabase();
      if (!supa) return;
      const { data: { session } } = await supa.auth.getSession();
      if (!session) { showMsg('请先登录', 'error'); return; }

      const { data: events, error } = await supa.from('events').select('*').limit(10000);
      if (error) { showMsg('数据加载失败，请检查权限', 'error'); return; }
      if (!events || events.length === 0) { showMsg('暂无数据', 'info'); return; }

      const totalUsers = new Set(events.map(e => e.user_id)).size;
      document.getElementById('stat-total-users').textContent = totalUsers;

      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
      const dau = new Set(events.filter(e => new Date(e.ts) >= todayStart).map(e => e.user_id)).size;
      document.getElementById('stat-dau').textContent = dau;

      const dayOfWeek = now.getDay();
      const daysToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
      const thisWeekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysToMonday, 0, 0, 0);
      const wau = new Set(events.filter(e => new Date(e.ts) >= thisWeekStart).map(e => e.user_id)).size;
      document.getElementById('stat-wau').textContent = wau;

      const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0);
      const mau = new Set(events.filter(e => new Date(e.ts) >= thisMonthStart).map(e => e.user_id)).size;
      document.getElementById('stat-mau').textContent = mau;

      const newUsers = events.filter(e => e.event === 'activation_success' && new Date(e.ts) >= thisWeekStart).length;
      document.getElementById('stat-new-users').textContent = newUsers;

      const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);
      const recentEvents = events.filter(e => new Date(e.ts) >= thirtyDaysAgo);

      const sessions = {};
      recentEvents.forEach(e => {
        if (e.event === 'app_start') sessions[e.session_id] = { start: new Date(e.ts), quit: null };
        else if (e.event === 'app_quit' && sessions[e.session_id]) sessions[e.session_id].quit = new Date(e.ts);
      });

      const durations = Object.values(sessions)
        .filter(s => s.quit)
        .map(s => (s.quit - s.start) / 1000 / 60)
        .filter(d => d >= 0.17 && d <= 120);

      document.getElementById('stat-avg-duration').textContent = durations.length > 0
        ? (durations.reduce((a, b) => a + b, 0) / durations.length).toFixed(1)
        : '0';

      const appStarts = recentEvents.filter(e => e.event === 'app_start');
      const activeUserDays = new Set(appStarts.map(e => `${e.user_id}_${new Date(e.ts).toDateString()}`)).size;
      document.getElementById('stat-avg-starts').textContent = activeUserDays > 0 ? (appStarts.length / activeUserDays).toFixed(1) : '0';

      const recentActivations = recentEvents.filter(e => e.event === 'activation_success');
      const recentUsers = new Set(recentEvents.map(e => e.user_id)).size;
      document.getElementById('stat-activation-rate').textContent = recentUsers > 0 ? ((recentActivations.length / recentUsers) * 100).toFixed(1) : '0';

      const totalSessions = Object.keys(sessions).length;
      const crashedSessions = Object.values(sessions).filter(s => !s.quit).length;
      document.getElementById('stat-crash-rate').textContent = totalSessions > 0 ? ((crashedSessions / totalSessions) * 100).toFixed(1) : '0';

      const groupUsersBy = (field) => {
        const m = {};
        events.forEach(e => {
          if (e[field]) {
            if (!m[e[field]]) m[e[field]] = new Set();
            m[e[field]].add(e.user_id);
          }
        });
        return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.size]));
      };

      const platformData = toDataset(groupUsersBy('os_platform'));
      upsertChart('platform', document.getElementById('chart-platform').getContext('2d'), {
        type: 'doughnut',
        data: { labels: platformData.labels, datasets: [{ data: platformData.values, backgroundColor: palette, borderWidth: 0 }] },
        options: { plugins: { legend: { position: 'right', labels: { boxWidth: 12, font: { size: 11 } } } }, cutout: '65%' }
      });

      const archData = toDataset(groupUsersBy('os_arch'));
      upsertChart('arch', document.getElementById('chart-arch').getContext('2d'), {
        type: 'doughnut',
        data: { labels: archData.labels, datasets: [{ data: archData.values, backgroundColor: palette, borderWidth: 0 }] },
        options: { plugins: { legend: { position: 'right', labels: { boxWidth: 12, font: { size: 11 } } } }, cutout: '65%' }
      });

      const versionEntries = Object.entries(groupUsersBy('app_version')).sort((a, b) => b[1] - a[1]).slice(0, 6);
      upsertChart('version', document.getElementById('chart-version').getContext('2d'), {
        type: 'bar',
        data: { labels: versionEntries.map(e => e[0]), datasets: [{ label: '用户数', data: versionEntries.map(e => e[1]), backgroundColor: palette[3], borderRadius: 4 }] },
        options: { indexAxis: 'y', plugins: { legend: { display: false } }, scales: { x: { beginAtZero: true, grid: { display: false } }, y: { grid: { display: false } } } }
      });

      const hourMap = {};
      for (let i = 0; i < 24; i++) hourMap[i] = new Set();
      events.forEach(e => hourMap[new Date(e.ts).getHours()].add(e.user_id));
      upsertChart('hour', document.getElementById('chart-hour').getContext('2d'), {
        type: 'line',
        data: {
          labels: Object.keys(hourMap).map(h => `${h}:00`),
          datasets: [{ label: '活跃用户数', data: Object.values(hourMap).map(s => s.size), backgroundColor: 'rgba(16, 185, 129, 0.1)', borderColor: palette[2], borderWidth: 2, fill: true, tension: 0.4 }]
        },
        options: { plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, grid: { color: 'rgba(0,0,0,0.05)' } }, x: { grid: { display: false } } } }
      });

      const devUsers = new Set();
      const prodUsers = new Set();
      events.forEach(e => {
        if (e.extra && typeof e.extra === 'object') {
          if (e.extra.isDev === true) devUsers.add(e.user_id);
          else if (e.extra.isDev === false) prodUsers.add(e.user_id);
        }
      });
      upsertChart('env', document.getElementById('chart-env').getContext('2d'), {
        type: 'doughnut',
        data: { labels: ['生产环境', '开发环境'], datasets: [{ data: [prodUsers.size, devUsers.size], backgroundColor: [palette[2], palette[6]], borderWidth: 0 }] },
        options: { plugins: { legend: { position: 'right', labels: { boxWidth: 12, font: { size: 11 } } } }, cutout: '65%' }
      });

      const resolutionEntries = Object.entries(groupUsersBy('screen_resolution')).sort((a, b) => b[1] - a[1]).slice(0, 5);
      upsertChart('resolution', document.getElementById('chart-resolution').getContext('2d'), {
        type: 'bar',
        data: { labels: resolutionEntries.map(e => e[0]), datasets: [{ label: '用户数', data: resolutionEntries.map(e => e[1]), backgroundColor: palette[7], borderRadius: 4 }] },
        options: { indexAxis: 'y', plugins: { legend: { display: false } }, scales: { x: { beginAtZero: true, grid: { display: false } }, y: { grid: { display: false } } } }
      });

      showMsg('图表已更新', 'success');
    };

    const renderTable = (rows, columns = []) => {
      const el = document.getElementById('table-container');
      if (!rows || rows.length === 0) {
        el.innerHTML = '<div class="p-12 text-center text-slate-400">暂无数据</div>';
        return;
      }
      const headers = columns.length > 0 ? columns : Object.keys(rows[0]);
      const getVal = (row, col) => {
        const key = typeof col === 'string' ? col : col.key;
        const val = row[key];
        return typeof col === 'object' && col.format ? col.format(val, row) : (val ?? '-');
      };
      const getHeader = (col) => typeof col === 'string' ? col : col.label;
      el.innerHTML = [
        '<div class="overflow-auto max-h-[500px]"><table class="min-w-full text-left border-collapse">',
        '<thead class="sticky top-0 z-10 bg-slate-50"><tr>',
        headers.map(h => `<th class="px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider border-b border-slate-200 whitespace-nowrap">${getHeader(h)}</th>`).join(''),
        '</tr></thead><tbody class="divide-y divide-slate-100 bg-white">',
        rows.map(r => `<tr class="hover:bg-slate-50 transition-colors">${headers.map(h => `<td class="px-4 py-3 text-sm text-slate-600 border-b border-slate-50 max-w-xs truncate" title="${getVal(r, h)}">${getVal(r, h)}</td>`).join('')}</tr>`).join(''),
        '</tbody></table></div>'
      ].join('');
    };

    const loadTableData = async (type) => {
      const supa = ensureSupabase();
      if (!supa) return;
      const { data: { session } } = await supa.auth.getSession();
      if (!session) { showMsg('请先登录', 'error'); return; }

      if (type === 'combined') {
        const { data: events, error } = await supa.from('events').select('*').order('ts', { ascending: false }).limit(1000);
        if (error) { showMsg('加载失败', 'error'); return; }

        const userMap = new Map();
        events.forEach(e => {
          if (!userMap.has(e.user_id)) {
            userMap.set(e.user_id, {
              user_id: e.user_id,
              os_platform: e.os_platform,
              os_arch: e.os_arch,
              app_version: e.app_version,
              screen_resolution: e.screen_resolution,
              first_seen_at: e.ts,
              last_seen_at: e.ts,
              total_events: 0,
              total_sessions: new Set()
            });
          }
          const user = userMap.get(e.user_id);
          user.total_events++;
          user.total_sessions.add(e.session_id);
          if (new Date(e.ts) < new Date(user.first_seen_at)) user.first_seen_at = e.ts;
          if (new Date(e.ts) > new Date(user.last_seen_at)) {
            user.last_seen_at = e.ts;
            user.os_platform = e.os_platform || user.os_platform;
            user.app_version = e.app_version || user.app_version;
          }
        });

        const data = Array.from(userMap.values()).map(u => ({ ...u, total_sessions: u.total_sessions.size }));
        renderTable(data, [
          { key: 'user_id', label: 'User ID' },
          { key: 'os_platform', label: '操作系统' },
          { key: 'os_arch', label: 'CPU架构' },
          { key: 'app_version', label: '应用版本' },
          { key: 'screen_resolution', label: '屏幕分辨率' },
          { key: 'total_sessions', label: '会话数' },
          { key: 'total_events', label: '事件数' },
          { key: 'first_seen_at', label: '首次活跃', format: formatTime },
          { key: 'last_seen_at', label: '最后活跃', format: formatTime },
        ]);
      } else {
        const { data: rawData, error } = await supa.from(type).select('*').order('ts', { ascending: false }).limit(100);
        if (error) { showMsg(`加载失败: ${error.message}`, 'error'); return; }
        const columns = Object.keys(rawData[0] || {}).map(k =>
          (k.includes('_at') || k.includes('time') || k === 'ts') ? { key: k, label: k, format: formatTime } : k
        );
        renderTable(rawData, columns);
      }
      showMsg('已加载数据', 'success');
    };

    document.getElementById('supabase-url').value = getConfig().supabaseUrl;
    document.getElementById('supabase-anon').value = getConfig().supabaseAnon;
    document.getElementById('save-config').onclick = () => {
      setConfig({
        supabaseUrl: document.getElementById('supabase-url').value,
        supabaseAnon: document.getElementById('supabase-anon').value
      });
      supabaseClient = null;
      showMsg('配置已保存', 'success');
    };
    document.getElementById('login').onclick = async () => {
      const supa = ensureSupabase();
      if (!supa) return;
      const email = document.getElementById('email').value.trim();
      const password = document.getElementById('password').value.trim();
      if (!email || !password) { showMsg('请输入邮箱和密码', 'error'); return; }
      const { error } = await supa.auth.signInWithPassword({ email, password });
      if (error) showMsg(error.message, 'error');
      else { showMsg('登录成功', 'success'); updateAuthUI(); }
    };
    document.getElementById('logout-btn').onclick = async () => {
      const supa = ensureSupabase();
      if (!supa) return;
      await supa.auth.signOut();
      showMsg('已退出登录', 'info');
      updateAuthUI();
      document.getElementById('table-container').innerHTML = '<div class="h-full flex flex-col items-center justify-center text-slate-400 py-12 space-y-2"><span class="text-sm">请先登录并加载数据</span></div>';
    };
    document.getElementById('load-charts').onclick = loadCharts;
    document.getElementById('load-combined').onclick = () => loadTableData('combined');
    document.getElementById('load-events').onclick = () => loadTableData('events');
    setTimeout(updateAuthUI, 500);
  </script>
</body>
</html>
```

</details>
