---
title: '前端 DOCX 预览、高亮与替换：三种方案的踩坑对比'
description: '围绕 DOCX 预览、高亮标注与精准文本替换，对比 docx-preview + JSZip、@vue-office/docx 和 OnlyOffice 三套落地实践，重点记下跨 Run 替换、表格行匹配和 SEGID 清理这些真实踩到的坑。'
pubDate: '2025-11-6 01:51:00'
tags: ["前端", "DOCX"]
categories: ["前端"]
---

之前接了个文档审查需求，要在页面里直接预览 `.docx`，支持按 AI 返回的片段做高亮标注、局部内容替换，改完还能把修订后的 Word 导出来。

为了摸清边界，先后试了三套路子：**`docx-preview + JSZip` 自己操作 XML**、**`@vue-office/docx` 现成组件**，以及 **OnlyOffice 服务端方案**。下面按实际写下来的代码和踩到的坑，把三者的取舍记一笔。

| 方案 | 运行形态 | 编辑/导出 | 高亮与定位精度 | 落地成本 |
| :--- | :--- | :--- | :--- | :--- |
| `docx-preview + JSZip` | 纯前端 | 改 XML 后重新打包导出 | 段落/表格/Run 级，完全可控 | 中高（得啃 OOXML 细节） |
| `@vue-office/docx` | 纯前端 | 只读，不能导出修改 | 仅 DOM 文本匹配，刷新即丢 | 最低，几行代码跑通 |
| OnlyOffice | 需独立服务端 + JWT 签名 | 完整所见即所得 + 协同 | 依赖插件 Command API，细粒度受限 | 高（Docker 4GB+ 内存 + 商业授权考量） |

## 方案一：docx-preview + JSZip（自己啃 XML）

这套思路最折腾，但也是纯前端里唯一能把“高亮定位 + 文本替换 + 导回 Word”整条链路闭环的方案。本质上 `.docx` 就是一个 ZIP 包，正文全在 `word/document.xml` 里：先用 `JSZip` 解开 XML，给每个段落注入隐藏标记，再喂给 `docx-preview` 渲染成 HTML；改内容时直接改 XML，导出时清理标记再重新打包。

加载时给每个 `<w:p>` 塞一个隐藏的 `__SEGID_p_idx__` Run，把 DOM 和 XML 节点建立起一一映射：

```typescript
async function loadDocx(file: File) {
  const buf = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(buf);
  const xml = parseDocumentXML(zip);

  const ps = Array.from(xml.getElementsByTagName("w:p"));
  ps.forEach((pEl, idx) => {
    const segId = `__SEGID_p_${idx}__`;
    injectSegIdRun(xml, pEl, segId);
    paraList.push({ segmentId: segId, text: getParagraphText(pEl), nodeRef: pEl });
  });

  await refreshPreview();
}
```

这套方案真正的坑全在 OOXML 细节里，主要踩了四个：

### 1. 跨 Run 文本替换

Word 经常把肉眼看起来连续的一句话拆成好几个 `<w:r>`（只要中间改过字号、拼写检查或修订痕迹就会拆）：

```xml
<w:p>
  <w:r><w:t>Hel</w:t></w:r>
  <w:r><w:t>lo Wo</w:t></w:r>
  <w:r><w:t>rld</w:t></w:r>
</w:p>
```

直接拿单个 `<w:t>` 去 `replace` 基本必败。稳妥的做法是把同一段落所有 Run 拼成一整段 `bigText`，同时记下每个 Run 的起止偏移，定位到目标区间后再反查首尾 Run，把中间夹着的 Run 删掉、只改首尾两个节点：

```typescript
function replaceAcrossRunsOnce(pEl: Element, from: string, to: string) {
  const runs = Array.from(pEl.getElementsByTagName("w:r"));
  let offset = 0;
  const runMap: Array<{ r: Element; start: number; end: number; text: string }> = [];

  runs.forEach(r => {
    const txt = getRunText(r);
    runMap.push({ r, start: offset, end: offset + txt.length, text: txt });
    offset += txt.length;
  });

  const bigText = runMap.map(x => x.text).join("");
  const idx = bigText.indexOf(from);
  if (idx === -1) return false;

  const endIdx = idx + from.length;
  const firstRun = runMap.find(x => idx >= x.start && idx < x.end);
  const lastRun = runMap.find(x => endIdx > x.start && endIdx <= x.end);
  // 保留 firstRun 前缀 + 新文本 + lastRun 后缀，移除中间节点
}
```

### 2. AI 返回的表格片段定位

让大模型审核 Word 表格时，它吐回来的行文本经常会少个空格、换个标点甚至丢一列，单靠全等匹配很容易漏。最后做了四级兜底——精确匹配 → 包含匹配 → Token 有序子序列 → 多列交集最多行：

```typescript
function findBestRow(snippet?: string): RowRec | null {
  const s = norm(snippet);
  const sTokens = splitCols(s);

  let hit = rowIndex.find(r => norm(r.rowTextPipe) === s);
  if (hit) return hit;

  hit = rowIndex.find(r => norm(r.rowTextPipe).includes(s));
  if (hit) return hit;

  hit = rowIndex.find(r => isSubsequence(sTokens, r.tokens));
  if (hit) return hit;

  let best: RowRec | null = null;
  let maxIntersection = 0;
  rowIndex.forEach(r => {
    const intersect = countIntersection(sTokens, r.tokens);
    if (intersect > maxIntersection) {
      maxIntersection = intersect;
      best = r;
    }
  });
  return best;
}
```

### 3. DOM 高亮与 XML 替换同步

高亮打在渲染出来的 HTML DOM 上，替换改的是底层 XML。文本改完如果忘了清旧高亮，页面上就会留着“孤儿 span”。通过前面注入的 `data-segid` 把块和 XML 段落对齐，每次修改后顺手扫一遍，把 XML 里已经不存在的文本节点还原掉：

```typescript
function cleanupBrokenHighlights(segId: string) {
  const block = previewRef.value?.querySelector(`.seg-block[data-segid="${segId}"]`);
  const para = paraList.find(p => p.segmentId === segId);
  if (!block || !para) return;

  block.querySelectorAll<HTMLElement>(".inline-highlight").forEach(span => {
    const txt = span.textContent || "";
    if (!para.text.includes(txt)) {
      span.parentNode?.replaceChild(document.createTextNode(txt), span);
    }
  });
}
```

### 4. 导出前务必清理 `SEGID`

注入的 `__SEGID_p_x__` 虽然用 `w:vanish` 藏起来了，但导出前一定要 clone 一份 XML 把它们全删干净，并校验清理前后段落数有没有误删，再重新塞回 ZIP 导出：

```typescript
function removeSegIdRuns(doc: Document) {
  Array.from(doc.getElementsByTagName("w:r")).forEach(r => {
    if (/^__SEGID_[^_]+_\d+__$/.test(getRunText(r))) {
      r.parentNode?.removeChild(r);
    }
  });
}

async function exportDocx(name = "修订后版本.docx") {
  const beforePs = xmlDoc.value.getElementsByTagName("w:p").length;
  const clean = xmlDoc.value.cloneNode(true) as Document;
  removeSegIdRuns(clean);
  if (beforePs !== clean.getElementsByTagName("w:p").length) {
    console.error("段落数量不一致，可能误删了非 SEGID 节点");
  }

  originalZip.value.file("word/document.xml", serialize(clean));
  const blob = await originalZip.value.generateAsync({ type: "blob" });
  download(blob, name);
}
```

这套方案的上限也很明显：`docx-preview` 对复杂嵌套表格、文本框、SmartArt 和特殊中文字体的还原度一般，超过 100 页的大文档频繁序列化 XML 也会卡。但如果是 50 页以内的合同/报告类文档，又要精细控制替换和导出，纯前端基本只能走这条路。

## 方案二：@vue-office/docx（只读预览最省事）

如果需求只是“把 Word 展示出来 + 标个关键词”，完全没必要自己拆 ZIP。`@vue-office/docx` 底层同样包着 `docx-preview`，接进来几行就能出图，然后在渲染完成回调里用 `TreeWalker` 遍历文本节点包一层高亮 span：

```typescript
const highlightInParagraph = (paragraph: HTMLElement) => {
  const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT, null);
  let currentNode = walker.currentNode as Text | null;

  while (currentNode) {
    const text = currentNode.textContent || "";
    // 注意：带 g 标志的正则每次 test 前要重置 lastIndex，否则会间歇漏匹配
    reg.value.lastIndex = 0;
    if (reg.value.test(text)) {
      setHighlight(currentNode);
    }
    currentNode = walker.nextNode() as Text | null;
  }
};

const setHighlight = (node: Text) => {
  const html = (node.textContent || "").replace(
    reg.value,
    match => `<span class="keyword-highlight">${match}</span>`
  );
  const range = document.createRange();
  range.selectNode(node);
  range.deleteContents();
  range.insertNode(range.createContextualFragment(html));
};
```

用下来有三个很现实的局限：一是纯只读，不能改写也导不出修改后的文件；二是渲染是异步的，高亮必须卡在组件的 `rendered` 事件 + `nextTick` 之后跑；三是没有段落 ID，想滚动定位只能靠 `textContent.includes` 模糊搜，遇到重复文本很容易跳错行。

## 方案三：OnlyOffice（高保真和真正编辑）

如果业务要求“跟本地 Word 长得一模一样”，还要支持在线编辑、批注甚至多人协同，前面两个纯前端方案都扛不住，只能上 OnlyOffice。

架构上会重很多，除了前端加载 `DocsAPI`，还得在服务端起一个 OnlyOffice Document Server（Docker 至少预留 4GB 内存）和一个专门签发 JWT 配置的后端服务：

```yaml
services:
  onlyoffice-documentserver:
    image: onlyoffice/documentserver:latest
    ports:
      - "1080:80"
    environment:
      - JWT_ENABLED=true
      - JWT_SECRET=your-secret-key
    volumes:
      - ./onlyoffice-data:/var/www/onlyoffice/Data

  oo-backend:
    build: ./oo-backend
    ports:
      - "8090:8090"
    environment:
      - OO_JWT_SECRET=your-secret-key
      - OO_DS_ORIGIN=http://192.168.191.22:1080
```

前端拿到后端签名后的配置初始化编辑器，再用 `createConnector()` 通过插件命令做高亮和替换：

```typescript
async function loadDocument(docUrl: string, docFileName: string, fileId: string) {
  await loadScript(getApiScriptUrl());
  const cfg = await fetch(getConfigUrl(docUrl, fileId, docFileName)).then(r => r.json());
  docEditor = new window.DocsAPI.DocEditor(placeholderId, cfg);

  cfg.events.onDocumentReady = () => {
    connector = docEditor.createConnector();
    ready.value = true;
  };
}

function replaceAll(find: string, replace: string) {
  runCommand(() => {
    window.Asc.plugin.callCommand(() => {
      const oDocument = Api.GetDocument();
      oDocument.SearchAndReplace(find, replace);
    });
  });
}
```

OnlyOffice 渲染和编辑体验确实没得挑，但落地前有两个坑要想清楚：社区版有约 20 并发连接限制，且很多业务级插件能力要商业授权；另外前端碰不到底层 DOM 和 XML，所有高亮/替换都得绕 `Asc.plugin` 命令异步调用，像我们前面那种“按表格列精准差异替换”的细粒度逻辑反而不好做。

## 怎么选

实际做选型其实不用纠结太久，按场景切得很干脆：

- **只看、偶尔搜个词**：直接 `@vue-office/docx`，半天上线。
- **纯前端、文档不大、需要结合 AI 做精细定位替换并导出 Word**：`docx-preview + JSZip` 自己管 XML，前期麻烦点但后面想怎么改都行。
- **高保真排版、复杂 Word 样式、多人在线编辑**：直接上 OnlyOffice，提前算好服务器资源和授权预算。
