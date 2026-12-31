// r347: Markdown 块级评论纯辅助函数（无 JSX，供前端组件与 Node 白盒单测共用）

export function makeMarkdownBlockId(tagName, node, baseOffset = 0) {
  const startOff = node?.position?.start?.offset;
  const endOff = node?.position?.end?.offset;
  const tag = String(tagName || 'block').toLowerCase();
  if (Number.isInteger(startOff) && Number.isInteger(endOff)) {
    const off = Number.isInteger(baseOffset) && baseOffset > 0 ? baseOffset : 0;
    return `md-${tag}-${startOff + off}-${endOff + off}`;
  }
  const line = node?.position?.start?.line;
  const col = node?.position?.start?.column;
  if (Number.isInteger(line)) {
    return `md-${tag}-L${line}C${col || 1}`;
  }
  return `md-${tag}`;
}

/** 提取渲染元素内纯文本摘要（克隆或遍历排除内嵌评论卡 UI 与触发按钮，杜绝把按钮文案混入 snippet）。 */
export function readBlockSnippet(el) {
  try {
    if (!el) return '';
    if (typeof el.cloneNode === 'function') {
      const cloned = el.cloneNode(true);
      if (typeof cloned.querySelectorAll === 'function') {
        const uiNodes = cloned.querySelectorAll('[data-inline-comment-ui="1"], [data-testid="md-block-comment-btn"]');
        for (const n of uiNodes) {
          if (typeof n.remove === 'function') n.remove();
          else if (n.parentNode?.removeChild) n.parentNode.removeChild(n);
        }
      }
      return String(cloned.innerText || cloned.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 220);
    }
    const parts = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        if (node.textContent) parts.push(String(node.textContent));
        return;
      }
      const isUi = (typeof node.getAttribute === 'function'
        && (node.getAttribute('data-inline-comment-ui') === '1'
          || node.getAttribute('data-testid') === 'md-block-comment-btn'))
        || node.dataset?.inlineCommentUi === '1';
      if (isUi) return;
      if (Array.isArray(node.childNodes) && node.childNodes.length > 0) {
        for (const ch of node.childNodes) walk(ch);
      } else if (node.textContent) {
        parts.push(String(node.textContent));
      }
    };
    walk(el);
    return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 220);
  } catch {
    return '';
  }
}
