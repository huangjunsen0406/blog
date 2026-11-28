---
title: '从“会写标签”到“理解 HTML 结构”'
description: '探讨 HTML 规范的底层逻辑，解析元素与标签的区别、DOM 反射机制以及 Content Model 对文档结构的核心约束。'
pubDate: '2026-04-16 14:28:00'
tags: ["HTML", "前端", "Web标准", "重学前端"]
categories: ["前端"]
---

很多人学 HTML 都是从背标签开始的：`div`、`span`、`p`、`a`、`img`，认识几个就能拼出页面。入门确实快，可一旦碰到语义化、无障碍、表单行为、SEO 或者莫名其妙的浏览器 DOM 自动补全，脑子就容易发懵。原因不在标签没背全，而在没搞清三件事：**这些标签为什么存在、源码和浏览器里的 DOM 有什么区别，以及为什么有些标签不能随便互相套**。

## 一、HTML 不是用来画页面的

一句话说清 HTML 的定位：**它是用来描述内容结构与含义的标记语言**，不是排版工具。

Tim Berners-Lee 最早（1989~1990）设计 Web 和 HTML 是为了组织和互联科学文档，而不是做像素级视觉还原。一路从 HTML 4、HTML5 走到今天 WHATWG 维护的 **Living Standard**（不再按几年一次冻结大版本，而是跟着浏览器实现持续迭代），它最核心的价值一直没变：明确标出「哪块是标题、哪块是段落、哪块是导航、哪块是正文」，让浏览器、搜索引擎和屏幕阅读器都能读懂文档结构。

## 二、元素、标签与属性反射

平时口头上常把「元素」和「标签」混着叫，但在规范里它们不是一回事：
- **标签（Tag）**是源码里的语法边界，用来标记开始和结束；
- **元素（Element）**才是解析后落在 DOM 树里的结构单元。

```html
<a href="https://developer.mozilla.org/" target="_blank">打开 MDN</a>
```

`<a>` 和 `</a>` 是标签，`href`、`target` 是属性，整个 `a` 元素表达的是「一个超链接」。其中像 `disabled`、`checked` 这类**布尔属性**，判断真假看的是「属性有没有出现」，而不是写没写 `"true"`——哪怕你写 `disabled="false"`，在 HTML 里依然是禁用状态。

规范里还把属性分成了两层：
- **Content attribute**：写在 HTML 源码里的文本属性；
- **IDL attribute**：浏览器构建完 DOM 后，暴露在 JS 对象上的属性（可以是布尔、数字、字符串或对象）。

两者靠**反射（reflection）**机制关联，比如 JS 改了 `el.id`，HTML 里的 `id` 属性跟着变。但它们并非一一等价：
- 命名差异：HTML 里的 `class`、`for`，到 JS 上成了 `className`、`htmlFor`；
- 语义差异：最典型的是表单控件。写在 HTML 里的 `<input value="123">` 定义的是**初始默认值**（对应 `input.defaultValue`），而 JS 里读写的 `input.value` 才是用户输入后的**当前值**。

把这层理顺，就能明白一件前端很关键的事：**你写的 HTML 源码只是描述初始状态的字符串，浏览器解析完跑在内存里的 DOM 才是活的对象树。**

顺带一提，HTML 标签名虽然大小写不敏感（`<TITLE>` 也能解析），但现代工程一律小写，纯粹为了团队可读性和工具链统一。

## 三、空元素不是「自闭合标签」

平时习惯把 `<img>`、`<br>`、`<input>` 叫「自闭合标签」，其实这是从 XML / XHTML / JSX 带过来的习惯，在原生 HTML 规范里并不准确。

WHATWG 管它们叫 **void element（空元素）**：它们天然只有开始标签、没有结束标签，也不能包含子节点。

```html
<img src="cover.png" alt="封面" />
```

末尾那个 `/` 在 HTML 解析器眼里**没有任何作用**，它只有在 SVG、MathML 这类 foreign elements 里才代表自闭合。当然，配合 Prettier 或框架模板写不写 `/` 都没事，但心里得知道它并不是 HTML 里的闭合语法。

## 四、文档骨架不是编辑器模板

新建 HTML 文件时自带的那几行骨架，每一层都有对应的规范约束：

```html
<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>HTML 结构</title>
  </head>
  <body>
    ...
  </body>
</html>
```

- `<!doctype html>`：现代标准里它唯一的作用就是确保浏览器进 **no-quirks（标准）模式**，老式复杂 doctype 早就没必要写了。
- `<html lang="zh-CN">`：根元素内容模型固定是一个 `head` 跟一个 `body`；`lang` 直接影响屏幕阅读器的语音合成和浏览器的翻译判断。
- `<head>`：放文档元数据。`meta charset` 应该放在文档前 1024 字节内；`title` 要做到脱离页面正文（在书签、历史记录、搜索结果里）也能一眼看懂这是什么页。
- `<body>`：才是真正的文档内容。

## 五、管住嵌套的不是「块级/行内」，而是内容模型

早年学 CSS 时大家习惯把标签粗分成「块级元素」和「行内元素」，但 HTML 规范判断嵌套合不合法，靠的不是 CSS 显示模式，而是 **Content Model（内容模型）**。

WHATWG 把元素划进了 `metadata`、`flow`、`sectioning`、`heading`、`phrasing`、`embedded`、`interactive` 这几类内容分类：

```mermaid
graph TD
    Flow[Flow content]
    Metadata[Metadata content]
    Sectioning[Sectioning content]
    Heading[Heading content]
    Phrasing[Phrasing content]
    Embedded[Embedded content]
    Interactive[Interactive content]

    Flow --> Sectioning
    Flow --> Heading
    Flow --> Phrasing
    Flow --> Embedded
    Flow --> Interactive

    Metadata -.有时属于.-> Flow
    Metadata -.有时属于.-> Phrasing
    Embedded --> Phrasing
    Embedded -.有时属于.-> Interactive
    Interactive -.有时属于.-> Phrasing
```

这里面有个很特别的**透明内容模型（Transparent content model）**，代表标签是 `<a>`、`<ins>`、`<del>`。所谓透明，意思是它自己在嵌套校验时相当于隐形，内部能塞什么完全看它**父元素**允许什么：
- `<a>` 放在 `<div>` 或 `<body>` 里（允许 flow content），那 `<a>` 里面就能包一整个 `<div>` 商品卡片；
- `<a>` 放在 `<p>` 里（只允许 phrasing content），那 `<a>` 里再塞 `<div>` 就不合法，浏览器解析时会强行拆树。

不过 `<a>` 也有红线：哪怕透明，内部也**不能包含交互式后代**（如 `<button>`）或再套一层 `<a>`。

来看看违背内容模型时浏览器是怎么「悄悄改树」的。`<p>` 只接受 phrasing content，规范里举过这个经典例子：

```html
<p>Welcome. <form><label>Name:</label> <input></form>
```

浏览器看到 `<form>` 时，会立刻把前面的 `<p>` 隐式闭合掉，最终 DOM 里 `<form>` 和 `<p>` 变成了兄弟节点，而不是父子关系。你在源码里以为写了一棵树，浏览器实际造出了另一棵。

表格也是同理：

```html
<table>
  <tr><td>1</td></tr>
</table>
```

HTML 允许省略 `<tbody>` 标签，但解析完打开 DevTools 一看，DOM 树里浏览器自动给你补了一层 `<tbody>`。写 CSS 选择器 `table > tr` 突然不生效，十有八九就是撞上了这个。

## 六、常见元素的嵌套与语义坑

| 元素 | 允许内容 / 语义 | 常见误用 | 浏览器行为或后果 |
| --- | --- | --- | --- |
| `p` | 段落；内容模型为 **phrasing content** | 往里塞 `div`、`form`、`ul`、`table` | 解析到块级结构时**隐式结束 `p`**，DOM 与源码直觉不符 |
| `div` | 无语义兜底容器 | 拿 `div` 替代 `article`/`nav`/`header` | DOM 不会报错，但丢失语义、可访问性和大纲结构 |
| `a` | **transparent** 内容模型，但禁止交互式后代、嵌套 `a` 或显式 `tabindex` 后代 | `<a><button>...</button></a>`、链接套链接 | 虽能渲染，但点击冒泡和读屏器语义冲突 |
| `span` | 文本级包装器（phrasing） | 拿来假装按钮、Tab 或开关 | 缺少键盘聚焦、回车触发与控件语义，得手补一堆逻辑和 ARIA |
| `img` | void element，无结束标签 | 迷信 `<img />` 自闭合，或漏写 `alt` | `/` 在 HTML 里无效果；缺 `alt` 直接伤害无障碍 |
| `form` | flow content | 塞进 `<p>`，或只拿来凑布局 | 在 `<p>` 里会提前闭合段落，表单边界易乱 |
| `button` | phrasing content，禁止交互式后代 | 按钮里再塞 `<a>` 或 `<input>` | 交互层级冲突，语义和可访问性均不成立 |
| `ul`/`ol`/`li` | 列表；不是 `p` 的合法子项 | 把列表直接写进 `<p>` 里 | 浏览器提前闭合 `<p>`，结构被切开 |
| `section`/`article`/`nav` | `section` 主题分区；`article` 独立可分发单元；`nav` 主导航区 | 把 `section` 当有语义的 `div`，或把所有链接都包进 `nav` | 扭曲页面地标，影响辅助技术快速跳转 |
| `header`/`footer` | 引导头部 / 最近分区的页脚，**均非** sectioning content | 以为它们会开启新 section，或在内部互相嵌套 | 规范禁止后代嵌套，文档地标会偏离预期 |

## 七、隐式 ARIA 与无障碍落地

HTML 语义真正能帮到视障用户，靠的是浏览器把标签映射成操作系统的无障碍树，具体规则定义在 W3C 的 **ARIA in HTML** 和 **HTML-AAM** 里。

第一层是**元素 + 属性共同决定隐式角色**：`nav` 默认是 `navigation`，`main` 是 `main`，带 `href` 的 `a` 是 `link`——可一旦 `<a>` 没写 `href`，角色立刻退化成普通容器 `generic`。表单控件更细：`input[type=number]` 是 `spinbutton`，`type=search`（无 `list`）是 `searchbox`，`type=password` 甚至在 AAM 里没有对应 role。

第二层容易被忽略：**上下文也会改变角色**。`<header>` 和 `<footer>` 只有在页面顶层时才映射成 `banner` 和 `contentinfo` 地标；一旦放进 `article`、`section`、`main` 或 `nav` 里面，就不再是页面级地标。`<section>` 也一样——**只有给了可访问名称（比如 `aria-labelledby` / `aria-label`）才会变成 `region`**，光秃秃写个 `<section>` 对读屏器来说跟 `<div>` 没区别。

```html
<header>
  <h1>站点标题</h1>
</header>

<section>
  <h2>只是分块，但没有命名</h2>
</section>

<section aria-labelledby="hot-title">
  <h2 id="hot-title">热门文章</h2>
</section>

<a>这不是链接，只是 generic 容器</a>
<a href="/docs">这才是 link</a>
```

第三层是**原生优先，别画蛇添足**。原生 HTML 属性和 `aria-*` 对位时，直接用原生即可：写了 `disabled` 就别再补 `aria-disabled="true"`，写了 `required` 就别补 `aria-required`，更别写 `<button role="button">`、`<main role="main">` 这种冗余代码（规范明确标了 NOT RECOMMENDED）。WAI-ARIA APG 有句话说得很实在：**No ARIA is better than Bad ARIA**——写错 ARIA 比不写更糟，因为那等于直接给读屏器喂假信息。

```html
<!-- 多余：重复原生语义 -->
<button role="button">保存</button>
<main role="main">...</main>

<!-- 干净：原生标签自己就带完整角色 -->
<button>保存</button>
<main>...</main>
```

多数时候，把 `<nav>`、`<main>`、`<label for>`、`<button>` 用对，就已经天然支持读屏器按地标和控件跳转了，你真正需要手动补的往往只是 `aria-label` 这类名称：

```html
<nav aria-label="主导航">
  <a href="/">首页</a>
  <a href="/docs">文档</a>
</nav>

<form>
  <label for="q">站内搜索</label>
  <input id="q" type="search" />
  <button>搜索</button>
</form>
```

## 八、日常写 HTML 的几条检查习惯

- 第一行老老实实写 `<!doctype html>`，根元素标上 `lang`，`<meta charset="UTF-8">` 放在 `<head>` 最前面。
- 把 `div` 和 `span` 当兜底，能用 `article`、`nav`、`header`、`footer`、`button`、`label` 时别偷懒全写 `div`。
- 布局或者选择器莫名其妙对不上时，别光盯源码，打开 DevTools Elements 面板看看实际解析出来的 DOM 树是不是被隐式闭合或补了 `tbody`。
- 语义化对可维护性和无障碍收益极大，但别神话它的 SEO 魔法——搜索引擎看重的是清晰内容、可抓取和基本结构正确，而不是靠套几个 `section` 拉排名。

## 参考资料

1. [HTML Standard: Introduction](https://html.spec.whatwg.org/multipage/introduction.html)
2. [HTML Standard: Common microsyntaxes (Boolean attributes)](https://html.spec.whatwg.org/multipage/common-microsyntaxes.html#boolean-attributes)
3. [HTML Standard: Semantics, structure, and APIs of HTML documents](https://html.spec.whatwg.org/multipage/semantics.html)
4. [HTML Standard: Common DOM interfaces](https://html.spec.whatwg.org/multipage/common-dom-interfaces.html)
5. [HTML Standard: Grouping content (The p element)](https://html.spec.whatwg.org/multipage/grouping-content.html)
6. [HTML Standard: Text-level semantics (The a element)](https://html.spec.whatwg.org/multipage/text-level-semantics.html)
7. [HTML Standard: Form elements](https://html.spec.whatwg.org/multipage/form-elements.html)
8. [HTML Standard: Tabular data (The tbody element)](https://html.spec.whatwg.org/multipage/tables.html)
9. [Content categories - HTML | MDN](https://developer.mozilla.org/en-US/docs/Web/HTML/Content_categories)
10. [Anatomy of the DOM - MDN](https://developer.mozilla.org/en-US/docs/Web/API/Document_Object_Model/Anatomy_of_the_DOM)
11. [Void element - MDN Web Docs Glossary](https://developer.mozilla.org/en-US/docs/Glossary/Void_element)
12. [ARIA in HTML | W3C](https://www.w3.org/TR/html-aria/)
13. [HTML Accessibility API Mappings 1.0 | W3C](https://www.w3.org/TR/html-aam-1.0/)
14. [WAI-ARIA Authoring Practices Guide (APG) | W3C](https://www.w3.org/WAI/ARIA/apg/)
15. [Semantic Structure | WebAIM](https://webaim.org/techniques/semanticstructure/)
