/**
 * Rehype plugin that wraps every Markdown/MDX <table> in a scrollable
 * <div class="table-wrapper"> container so wide tables scroll horizontally
 * inside the article column without breaking page layout.
 */
export default function rehypeTableWrapper() {
  const wrapTables = (node) => {
    if (!node || !Array.isArray(node.children)) return;

    const alreadyWrapped =
      node.type === 'element' &&
      node.tagName === 'div' &&
      Array.isArray(node.properties?.className) &&
      node.properties.className.includes('table-wrapper');

    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i];
      if (!alreadyWrapped && child?.type === 'element' && child.tagName === 'table') {
        node.children[i] = {
          type: 'element',
          tagName: 'div',
          properties: { className: ['table-wrapper'] },
          children: [child],
        };
      } else {
        wrapTables(child);
      }
    }
  };

  return (tree) => {
    wrapTables(tree);
  };
}
