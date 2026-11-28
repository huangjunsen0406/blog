---
title: '当 HTML 走进 head 以后：从 meta 到 JSON-LD 的 SEO 演进与实战'
pubDate: '2026-04-18 12:00:00'
description: '厘清 HTML 规范、词汇表与搜索引擎文档的边界。深度解析 Microdata、microformats、JSON-LD 与 meta 标签在现代 SEO 与前端工程中的抉择与实战。'
tags: ["HTML", "SEO", "前端", "Web标准", "重学前端"]
categories: ["前端"]
---

写前端做 SEO 的时候，最容易让人犯晕的往往不是某个 `itemprop` 或 `@type` 拼错了，而是把好几层完全不同的东西混在一起看：**WHATWG / W3C** 定的 HTML 语法标准、**schema.org** 定的词汇表、以及 **Google / Bing** 各自认不认账的抓取规则。

把这三层拆开其实就清爽了：HTML 规范管怎么写、浏览器怎么解析；词汇表管「怎么描述一个实体」；搜索引擎文档才决定「它吃不吃这套、给不给展示富结果」。下面把 `<meta>`、microformats、Microdata、RDFa 和 JSON-LD 放回各自的位置理一遍。

## 一、先说结论：现代项目怎么选

如果目标是对接主流搜索引擎的结构化数据，**默认直接上 schema.org + JSON-LD 就够了**。Google 明确推荐它，Bing 的 Markup Validator 也完整支持，而且它把数据和页面 DOM 拆开了，前后端协作和维护成本最低。

另外几个方案各自的位置：
- **Microdata / RDFa**：Google 和 Bing 依然支持，但属性得嵌在模板标签里，页面一改版很容易顺手把标注改坏。
- **microformats**：靠 `class` / `rel` 约定的社区生态，可读性很好，但不在 Google rich results 的主支持列表里。
- **`<meta>`**：跟上面不是同一赛道。它控制的是搜索摘要（snippet）、抓取索引策略和移动端视口，替代不了结构化数据。

还有个很现实的前提：决定 SEO 效果的往往不是你选了 JSON-LD 还是 Microdata，而是三件事——**实体类型和必填字段给全了没有、字段内容和页面肉眼可见的正文一不一致、以及这个页面最终有没有拿到 rich result 展示资格**。Google 官方早就把话说死了：写了结构化数据不保证出富结果，`meta description` 也只是「有时」被采纳，至于 `meta keywords`，它对索引和排名完全没用。

## 二、把几个概念放回各自的标准里

翻一下规范文档就会发现，这几样东西压根不在同一个抽屉里：

- **`<meta>`**：位于 WHATWG `semantics.html`，负责文档级的 name-value 元数据。`description` 适合目录或搜索引擎拿去做摘要；`keywords` 虽然还在标准名录里，但规范自己都注明它长期被滥用，多数搜索引擎已经无视。
- **Microdata**：HTML Living Standard 里的独立章节，用 `itemscope`、`itemtype`、`itemprop`、`itemref`、`itemid` 把页面内容直接编成键值对。
- **JSON-LD**：不是 HTML 原生语义标签，而是借了 `<script>` 的 **data block** 机制来承载数据，真正的语义规范来自 W3C 的 JSON-LD 1.1 和 schema.org 词汇表。
- **microformats**：不属于 WHATWG 规范，是一套建立在普通 `class` 和 `rel` 属性上的社区约定。

这里最常被搞混的一件事是：**schema.org 是词汇表，不是语法；Microdata / RDFa / JSON-LD 才是承载语法**；而 microformats 基本自成一套词汇体系。先分清词汇和语法，讨论迁移才不会鸡同鸭讲。

```mermaid
timeline
    title 从社区约定到搜索引擎产品化
    2005 : microformats 社区实践开始成形
    2011 : W3C 发布 HTML Microdata Working Draft，WHATWG 持续推进
         : schema.org 由 Google、Bing、Yahoo 发起
    2015 : Google 扩大 JSON-LD 支持
    2018 : Bing Webmaster Tools 新增 JSON-LD 验证
    2020 : W3C 将 JSON-LD 1.1 发布为 Recommendation
    2023 : Google 缩减 FAQ rich results 展示范围
         : Google 扩展 Organization 结构化数据支持
```

这条线背后的脉络很清楚：最早是社区拿 `class` 摸索出 microformats，后来 HTML 标准补了 Microdata，再后来各大搜索引擎联手搞出 schema.org 把结构化数据产品化，最后大家发现把数据从模板里剥离成 JSON-LD 最省心，它就成了今天的默认选项。

## 三、浏览器和爬虫分别看到了什么

**浏览器层面**，`<script type="application/ld+json">` 属于非 JS 的 data block，规范定义它不向用户呈现任何内容，浏览器解析完直接放那不管；Microdata 和 microformats 则直接贴在正文 DOM 上。

**爬虫层面**，各家搜索引擎的支持边界并不一致：Google 当前对 rich results 只认 **JSON-LD、Microdata、RDFa**；Bing 的帮助文档则把 schema.org、RDFa、microdata、microformats 都列了进去，2018 年起也把 JSON-LD 接进了自家验证工具。所以千万别只看完 WHATWG 或 W3C 文档，就想当然以为爬虫一定会照单全收。

```mermaid
flowchart LR
    A[HTML 响应] --> B[解析 head 元数据]
    A --> C[解析正文 DOM]
    C --> D[提取 microformats class/rel]
    C --> E[提取 Microdata itemscope/itemprop]
    C --> G1[提取内联 application/ld+json]
    A --> F[JS 渲染后的 DOM]
    F --> G2[提取动态注入的 application/ld+json]
    B --> H[snippet/indexing/mobile 信号]
    D --> I[实体与属性候选]
    E --> I
    G1 --> I
    G2 --> I
    H --> J[可访问性与质量校验]
    I --> J
    J --> K[索引与 rich result 资格]
```

关于 JS 动态注入，Google 的容忍度其实比很多人想的高——只要它渲染页面时 DOM 里已经有了结构化数据，就能抓到。但官方也专门提醒过：**动态生成的 Product 标记会让 Shopping 抓取不稳定，尤其是价格、库存这种高频变动字段**。所以「CSR 能识别」和「商品页适合纯 CSR 输出」完全是两码事。

另一个容易踩坑的边界在于「隐藏字段」：WHATWG 允许你在 Microdata 里用 `<meta itemprop>`、`<link itemprop>` 补充页面上没直接写出来的值，语法完全合法；但 Google 的质量指南要求结构化数据必须对应页面可见的主体内容，不能偷偷标一堆用户看不到的东西。**规范允许，不等于搜索引擎买账。**

`<meta>` 的处境类似：`robots`、`googlebot`、`viewport` 加上 `description`，共同构成了一套「抓取、摘要与移动端渲染的控制面板」，它们解决的是文档级信号问题，而不是实体建模。

## 四、选型对照

把规范支持、验证工具和团队日常维护成本放到一起比，大概是这张表：

| 方案 | 可读性 | 实现难度 | 搜索引擎支持 | 验证工具 | 动态内容友好度 | 无障碍影响 | 维护成本 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **microformats** | 贴着正文读最直观 | 中 | Google rich results 弱；Bing/社区解析尚可 | 社区解析器、Bing Validator | 低到中 | 中性，取决于底层 HTML | 中到高 |
| **RDFa** | 偏重，属性体系复杂 | 中下 | Google/Bing 支持；传统 CMS 常见 | Rich Results Test、Schema Validator | 中 | 中性 | 中到高 |
| **Microdata** | 模板作者尚可，审查较散 | 中 | Google/Bing 支持（Google 非首选） | Rich Results Test、Schema Validator | 中 | 中性，隐藏值易和正文脱节 | 中 |
| **JSON-LD** | 前后端与 SEO 协作最清爽 | 高 | Google 推荐；Bing 成熟支持 | Rich Results Test、Schema Validator、Bing Validator | 高 | 不干扰 DOM 语义 | 低到中 |
| **`<meta>`** | 最直白 | 高 | 直接影响 snippet/索引/移动端，非结构化数据 | 浏览器、搜索站长工具 | 高 | `viewport` 直接影响缩放无障碍 | 低 |

原则很简单：**默认用 JSON-LD**；只有在老模板改不动、必须贴着 DOM 写，或者明确要接入 IndieWeb / microformats 生态时，再选别的。好在这几套方案的降级都很温和，不认识它的浏览器和爬虫直接跳过即可，不会影响页面正常访问。

## 五、常见场景实战写法

### 1. `<head>` 里真正有用的 `<meta>`

```html
<head>
  <meta charset="utf-8" />
  <title>从“会写标签”到“理解 HTML 结构”</title>

  <meta
    name="description"
    content="一篇面向开发者的文章：重新理解 HTML 语义、结构化数据与 SEO 的边界。"
  />

  <meta
    name="robots"
    content="index,follow,max-snippet:-1,max-image-preview:large"
  />

  <meta
    name="viewport"
    content="width=device-width, initial-scale=1"
  />
</head>
```

`description` 参与摘要生成，`robots` 控制索引与预览策略，`viewport` 负责移动端适配；`keywords` 直接省掉就行，写了也没人看。

### 2. microformats 标注文章

```html
<article class="h-entry">
  <h1 class="p-name">从“会写标签”到“理解 HTML 结构”</h1>
  <p>
    作者：<a class="p-author h-card" href="/about">某某</a>
    ·
    <time class="dt-published" datetime="2026-04-16T14:28:00+08:00">
      2026-04-16
    </time>
  </p>
  <p class="p-summary">不是标签大全，而是把 HTML 放回结构和语义里。</p>
  <div class="e-content">
    <p>正文……</p>
  </div>
</article>
```

代码读起来很干净，适合个人独立博客和社区订阅生态，但别指望靠它吃 Google 富结果。

### 3. Microdata 标注商品

```html
<section itemscope itemtype="https://schema.org/Product">
  <h1 itemprop="name">机械键盘 K87 Pro</h1>
  <img itemprop="image" src="/images/k87-pro.jpg" alt="K87 Pro 机械键盘" />
  <p itemprop="description">热插拔、三模连接、PBT 键帽。</p>

  <div itemprop="brand" itemscope itemtype="https://schema.org/Brand">
    品牌：<span itemprop="name">KeyNorth</span>
  </div>

  <div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
    <meta itemprop="priceCurrency" content="CNY" />
    价格：<span itemprop="price">499</span> 元
    <link itemprop="availability" href="https://schema.org/InStock" />
  </div>
</section>
```

好处是「展示什么就标什么」，坏处是业务复杂后模板里全是 `itemscope`/`itemprop` 噪音，而且像 `priceCurrency`、`availability` 这类隐藏标签务必和页面展示的真实状态对齐。

### 4. RDFa 标注文章

```html
<article vocab="https://schema.org/" typeof="Article">
  <h1 property="headline">从“会写标签”到“理解 HTML 结构”</h1>
  <p>
    作者：<span property="author" typeof="Person"><span property="name">某某</span></span>
    ·
    <time property="datePublished" datetime="2026-04-16T14:28:00+08:00">2026-04-16</time>
  </p>
  <p property="description">不是标签大全，而是把 HTML 放回结构和语义里。</p>
</article>
```

跟 Microdata 思路接近，但通过 `vocab`/`typeof`/`property` 支持混用多套命名空间，在 Drupal 等传统 CMS 里常见，现代组件化前端用得不多。

### 5. JSON-LD 标注文章

```html
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "BlogPosting",
  "headline": "从“会写标签”到“理解 HTML 结构”",
  "datePublished": "2026-04-16T14:28:00+08:00",
  "dateModified": "2026-04-16T14:28:00+08:00",
  "author": {
    "@type": "Person",
    "name": "某某"
  },
  "description": "一篇从结构、语义和规范理解 HTML 的文章。",
  "mainEntityOfPage": "https://example.com/posts/html-structure",
  "image": [
    "https://example.com/images/html-structure-cover.jpg"
  ]
}
</script>
```

数据独立成块，非常适合 Astro、Next.js、Nuxt 这类 SSR/SSG 框架在 Layout 里统一注入。唯一要注意的是：**别手写两份数据**，JSON-LD 的字段应该和页面标题、日期、封面图共用同一个数据对象，避免改了正文忘了改脚本。

### 6. JSON-LD 标注活动（Event）

```html
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Event",
  "name": "前端语义化与结构化数据分享会",
  "startDate": "2026-05-10T19:30:00+08:00",
  "endDate": "2026-05-10T21:30:00+08:00",
  "eventAttendanceMode": "https://schema.org/OnlineEventAttendanceMode",
  "eventStatus": "https://schema.org/EventScheduled",
  "location": {
    "@type": "VirtualLocation",
    "url": "https://example.com/live"
  },
  "organizer": {
    "@type": "Organization",
    "name": "Example Dev Community"
  },
  "offers": {
    "@type": "Offer",
    "price": "0",
    "priceCurrency": "CNY",
    "availability": "https://schema.org/InStock",
    "url": "https://example.com/register"
  }
}
</script>
```

时间、地点、状态、票价散落在页面不同卡片甚至弹窗里时，用 JSON-LD 一次性拼齐比在 DOM 上打散标记省事得多。

### 7. JSON-LD 标注面包屑与组织

```html
<script type="application/ld+json">
[
  {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    "itemListElement": [
      {
        "@type": "ListItem",
        "position": 1,
        "name": "首页",
        "item": "https://example.com/"
      },
      {
        "@type": "ListItem",
        "position": 2,
        "name": "重学前端",
        "item": "https://example.com/frontend/"
      },
      {
        "@type": "ListItem",
        "position": 3,
        "name": "HTML 结构与语义",
        "item": "https://example.com/posts/html-structure"
      }
    ]
  },
  {
    "@context": "https://schema.org",
    "@type": "Organization",
    "name": "Example Studio",
    "url": "https://example.com",
    "logo": "https://example.com/logo.png",
    "sameAs": [
      "https://weibo.com/example",
      "https://www.zhihu.com/org/example"
    ]
  }
]
</script>
```

注意 `Organization` 没必要每个子页面都塞一遍，Google 建议放在首页或 About 页即可；`BreadcrumbList` 则按页面实际层级生成。

### 8. JSON-LD 标注 FAQ

```html
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "FAQPage",
  "mainEntity": [
    {
      "@type": "Question",
      "name": "JSON-LD 一定比 Microdata 更利于排名吗？",
      "acceptedAnswer": {
        "@type": "Answer",
        "text": "不一定。它更像是实现和维护优势，而不是天然排名加成。"
      }
    },
    {
      "@type": "Question",
      "name": "FAQ 标记现在还值得做吗？",
      "acceptedAnswer": {
        "@type": "Answer",
        "text": "如果你是健康或政府类权威站点，可以；普通站点别对 FAQ 富结果抱太高预期。"
      }
    }
  ]
}
</script>
```

2023 年之后 Google 把 FAQ 富结果基本收紧到了政府和医疗健康类权威站点，普通站点写了大概率也不会在搜索结果里展开折叠问答；另外如果是知乎/StackOverflow 那种允许用户提交多条回答的页面，应该用 `QAPage` 而不是 `FAQPage`。

## 六、SEO 现实预期、常见坑与迁移方式

结构化数据不是「加了就能涨排名」的开关，它真正影响的是**搜索引擎对实体的理解**和**拿到富展示的资格**，进而才可能拉高点击率（CTR）。SearchPilot 做过不少对照测试，结果也很一致：单纯把等价的 Microdata 换成 JSON-LD，流量通常没啥波澜；真正有效果的是补齐了以前缺失的富展示信息。

平时最容易踩的几个坑：
- 给页面上压根没显示的内容硬加标注；
- 同一个实体同时写两套语法（比如 Microdata 和 JSON-LD 混着来），徒增解析冲突；
- 把多用户问答页错标成 `FAQPage`；
- 全站所有页面共用同一句 `meta description`，或者还在费劲维护 `meta keywords`；
- `viewport` 里写了 `user-scalable=no`，直接破坏移动端无障碍缩放。

如果要把老项目从 Microdata 迁到 JSON-LD，别一页一页手改模板，先在代码里抽一层统一的领域数据模型（比如文章页统一产 `headline/datePublished/author`，商品页产 `name/offers/brand`），让页面组件和 JSON-LD 序列化器读同一份源数据，从根上杜绝两边对不上。渲染方式上优先走 **SSR / SSG**，文章、组织信息用 CSR 注入问题不大，但商品价格、库存这类高频变动字段，最好在首屏 HTML 里直接吐出来。

上线前记得把页面丢进 **Google Rich Results Test** 和 **Schema Markup Validator** 跑一遍，需要兼顾 Bing 再过一下 Bing Webmaster Tools，别凭感觉以为自己写对了。

## 参考资料

**官方规范与标准：**
1. [HTML Standard: The meta element](https://html.spec.whatwg.org/multipage/semantics.html#the-meta-element)
2. [HTML Standard: Microdata](https://html.spec.whatwg.org/multipage/microdata.html)
3. [HTML Standard: The script element (data block)](https://html.spec.whatwg.org/multipage/scripting.html#the-script-element)
4. [JSON-LD 1.1 - W3C Recommendation](https://www.w3.org/TR/json-ld11/)

**搜索引擎文档：**
5. [Intro to How Structured Data Markup Works | Google Search Central](https://developers.google.com/search/docs/appearance/structured-data/intro-structured-data)
6. [Mark Up FAQs with Structured Data | Google Search Central](https://developers.google.com/search/docs/appearance/structured-data/faqpage)
7. [Marking Up Your Site with Structured Data - Bing Webmaster Tools](https://www.bing.com/webmasters/help/marking-up-your-site-with-structured-data-3a93e731)
8. [Introducing JSON-LD Support in Bing Webmaster Tools (2018)](https://blogs.bing.com/webmaster/august-2018/Introducing-JSON-LD-Support-in-Bing-Webmaster-Tools)
