'use strict';

const vscode = require('vscode');
const { highlight } = require('./syntax');
const escapeHtml = (text) => text.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);

function removedRow(text, ranges, language) {
  let cursor = 0;
  const syntax = highlight(text, language);
  const chunks = syntax === undefined ? [escapeHtml(text)] : syntax.split(/(<span class="[\w .-]+">|<\/span>)/);
  let rangeIndex = 0;
  function annotate(chunk) {
    if (chunk.startsWith('<')) return chunk;
    const end = cursor + chunk.replace(/&(?:amp|lt|gt|quot|#x27);/g, 'x').length;
    let html = '';
    while (rangeIndex < ranges.length && ranges[rangeIndex].column < end) {
      const { column, length } = ranges[rangeIndex];
      const start = Math.max(column, cursor);
      const stop = Math.min(column + length, end);
      html += escapeHtml(text.slice(cursor, start));
      html += `<mark>${escapeHtml(text.slice(start, stop))}</mark>`;
      cursor = stop;
      if (cursor === column + length) rangeIndex++;
      if (cursor === end) break;
    }
    html += escapeHtml(text.slice(cursor, end));
    cursor = end;
    return html;
  }
  return chunks.map(annotate).join('');
}

function createInsets() {
  const editors = new Map();
  const create = vscode.window.createWebviewTextEditorInset;
  function update(editor, blocks, tabSize) {
    const previous = editors.get(editor) ?? new Map();
    const next = new Map();
    for (const block of blocks) {
      const language = editor.document.languageId;
      const key = JSON.stringify([block, tabSize, language]);
      if (previous.has(key)) {
        next.set(key, previous.get(key));
        previous.delete(key);
      } else {
        let inset;
        try {
          inset = create(editor, block.anchor, block.rows.length + Number(block.extra > 0), { localResourceRoots: [] });
          inset.webview.html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html,body{height:100%;margin:0;padding:0;overflow:hidden;background:transparent}
body{display:grid;grid-auto-rows:minmax(0,1fr);font:var(--vscode-editor-font-weight) var(--vscode-editor-font-size)/1 var(--vscode-editor-font-family),monospace;tab-size:${tabSize}}
.row{min-width:0;display:flex;align-items:center;background:var(--vscode-inlineReview-deletedTextBackground);color:var(--vscode-editor-foreground,var(--vscode-foreground))}
.row code{font:inherit;color:inherit;background:transparent;padding:0;min-width:0;white-space:pre;overflow:hidden;text-overflow:ellipsis}
mark{background:var(--vscode-inlineReview-deletedTextEmphasis);color:inherit}
.hljs-code,.hljs-attr,.hljs-variable{color:var(--vscode-textLink-foreground,#4daafc)}
.hljs-string,.hljs-regexp{color:var(--vscode-symbolIcon-stringForeground,#ce9178)}
.hljs-keyword,.hljs-literal{color:var(--vscode-symbolIcon-keywordForeground,#569cd6)}
.hljs-number{color:var(--vscode-symbolIcon-numberForeground,#b5cea8)}
.hljs-comment,.hljs-quote{color:var(--vscode-descriptionForeground,#858585)}
.hljs-section,.hljs-title,.hljs-link{color:var(--vscode-textLink-foreground,#4daafc)}
.hljs-strong{font-weight:bold}.hljs-emphasis{font-style:italic}
</style></head><body>${block.rows.map(({ text, ranges }) =>
  `<div class="row" dir="ltr"><code>${removedRow(text, ranges, language)}</code></div>`).join('')}${
  block.extra ? `<div class="row"><code>${block.extra} more deleted lines</code></div>` : ''}</body></html>`;
          next.set(key, inset);
          inset.onDidDispose(() => {
            const entries = editors.get(editor);
            if (entries?.get(key) === inset) entries.delete(key);
          });
        } catch {
          inset?.dispose();
        }
      }
    }
    previous.forEach((inset) => inset.dispose());
    if (next.size) editors.set(editor, next);
    else editors.delete(editor);
  }
  function prune(visible) {
    for (const editor of editors.keys()) if (!visible.includes(editor)) update(editor, []);
  }
  return { available: typeof create === 'function', update, prune, dispose: () => prune([]) };
}

module.exports = { createInsets };
