/**
 * Remark plugin that fixes CommonMark's strict flanking delimiter rule for CJK
 * punctuation next to `**...**` strong emphasis.
 *
 * In CommonMark, `**高比例电力电子设备（逆变器/变流器）**接入` or
 * `满足**“无设备状态绑定”**三个条件` fails to parse because `**` borders
 * full-width punctuation on the inside and a CJK character on the outside.
 *
 * This plugin scans phrasing containers after standard parsing and upgrades
 * remaining paired `**...**` spans (including spans crossing inlineCode, links,
 * or inlineMath) into proper `strong` MDAST nodes.
 */

const SKIP_TYPES = new Set([
  'code',
  'inlineCode',
  'html',
  'math',
  'inlineMath',
  'yaml',
  'toml',
  'mdxjsEsm',
  'mdxFlowExpression',
  'mdxTextExpression',
]);

const DOUBLE_STAR_RE = /(?<!\*)\*\*(?!\*)/g;
const WHITESPACE_RE = /\s/;
const PUNCT_RE = /[\p{P}\p{S}]/u;

function firstChar(node) {
  if (!node) return '';
  if (node.type === 'text') return node.value[0] || '';
  return 'X';
}

function lastChar(node) {
  if (!node) return '';
  if (node.type === 'text') return node.value[node.value.length - 1] || '';
  return 'X';
}

function mergeAdjacentText(nodes) {
  const result = [];
  for (const node of nodes) {
    const prev = result[result.length - 1];
    if (prev && prev.type === 'text' && node.type === 'text') {
      prev.value += node.value;
    } else {
      result.push(node);
    }
  }
  return result;
}

function processChildren(children) {
  // Quick exit: skip if no direct text child contains `**`
  let hasDoubleStar = false;
  for (const child of children) {
    if (child?.type === 'text' && child.value.includes('**')) {
      hasDoubleStar = true;
      break;
    }
  }
  if (!hasDoubleStar) return children;

  // Tokenize text nodes by `**` markers while preserving sibling inline nodes
  const tokens = [];
  for (const child of children) {
    if (child?.type === 'text' && child.value.includes('**')) {
      let lastIndex = 0;
      DOUBLE_STAR_RE.lastIndex = 0;
      let match;
      while ((match = DOUBLE_STAR_RE.exec(child.value)) !== null) {
        if (match.index > lastIndex) {
          tokens.push({ type: 'text', value: child.value.slice(lastIndex, match.index) });
        }
        tokens.push({ type: '__cjk_strong_marker__' });
        lastIndex = match.index + 2;
      }
      if (lastIndex < child.value.length) {
        tokens.push({ type: 'text', value: child.value.slice(lastIndex) });
      }
    } else {
      tokens.push(child);
    }
  }

  const out = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token.type !== '__cjk_strong_marker__') {
      out.push(token);
      i++;
      continue;
    }

    const next = tokens[i + 1];
    const openInner = firstChar(next);
    const validOpen = next && next.type !== '__cjk_strong_marker__' && openInner && !WHITESPACE_RE.test(openInner);

    let closeIdx = -1;
    if (validOpen) {
      for (let j = i + 2; j < tokens.length; j++) {
        if (tokens[j].type !== '__cjk_strong_marker__') continue;
        const prev = tokens[j - 1];
        const closeInner = lastChar(prev);
        if (
          prev &&
          prev.type !== '__cjk_strong_marker__' &&
          closeInner &&
          !WHITESPACE_RE.test(closeInner) &&
          (PUNCT_RE.test(openInner) || PUNCT_RE.test(closeInner))
        ) {
          closeIdx = j;
          break;
        }
      }
    }

    if (closeIdx !== -1) {
      out.push({
        type: 'strong',
        children: mergeAdjacentText(tokens.slice(i + 1, closeIdx)),
      });
      i = closeIdx + 1;
    } else {
      out.push({ type: 'text', value: '**' });
      i++;
    }
  }

  return mergeAdjacentText(out);
}

export default function remarkCjkStrong() {
  const walk = (node) => {
    if (!node || SKIP_TYPES.has(node.type) || !Array.isArray(node.children)) return;
    node.children = processChildren(node.children);
    for (const child of node.children) {
      walk(child);
    }
  };

  return (tree) => {
    walk(tree);
  };
}
