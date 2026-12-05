'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { readIndex, eligible } = require('./files');
const { build, characterChanges } = require('./model');
const { createInsets } = require('./insets');

function activateLive(context) {
  const options = { rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed };
  const added = vscode.window.createTextEditorDecorationType({ ...options, isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('inlineReview.insertedLineBackground') });
  const inserted = vscode.window.createTextEditorDecorationType({ ...options,
    backgroundColor: new vscode.ThemeColor('inlineReview.insertedTextBackground') });
  const deleted = vscode.window.createTextEditorDecorationType({ ...options, before: {
    backgroundColor: new vscode.ThemeColor('inlineReview.deletedTextEmphasis'),
    textDecoration: 'line-through'
  } });
  const insets = createInsets();
  const cache = new Map();
  const subscriptions = new Map();
  let api, timer, generation = 0, disposed = false;

  function enabled() { return vscode.workspace.getConfiguration('inlineReview').get('liveHighlight', true); }

  function schedule() {
    const ticket = ++generation;
    clearTimeout(timer);
    timer = setTimeout(() => {
      insets.prune(vscode.window.visibleTextEditors);
      for (const editor of vscode.window.visibleTextEditors) void paint(editor, ticket);
      const visible = new Set(vscode.window.visibleTextEditors.map((editor) => editor.document.uri.toString()));
      for (const key of cache.keys()) if (!visible.has(key)) cache.delete(key);
    }, 140);
  }

  async function paint(editor, ticket) {
    const { document } = editor;
    const version = document.version;
    const plus = [], insertedRanges = [], deletedRanges = [], blocks = [];
    if (enabled() && document.uri.scheme === 'file' && document.lineCount <= 12000) {
      const repo = api?.getRepository(document.uri);
      const root = repo?.rootUri.fsPath;
      const relative = root && path.relative(root, document.uri.fsPath);
      if (relative && eligible(relative)) {
        try {
          const text = document.getText();
          if (text.length <= 384 * 1024 && !text.includes('\0')) {
            const key = document.uri.toString();
            const index = await readIndex(root, relative, cache.get(key));
            if (ticket !== generation || document.version !== version || disposed) return;
            if (index) {
              cache.set(key, index);
              const normalized = text.replace(/\r\n/g, '\n');
              const baseline = index.text.replace(/\r\n/g, '\n');
              if (normalized !== baseline) {
                const { hunks } = build({ text: baseline }, { text: normalized });
                let detailBudget = 500;
                for (const hunk of hunks) {
                  const count = hunk.new.length;
                  const paired = count === hunk.old.length && count <= detailBudget;
                  const unmatched = [];
                  if (paired) detailBudget -= count;
                  for (let i = 0; i < count; i++) {
                    const line = hunk.b + i;
                    const edits = paired && characterChanges(hunk.old[i], hunk.new[i]);
                    if (!edits) {
                      plus.push(new vscode.Range(line, 0, line, document.lineAt(line).text.length));
                      if (paired) unmatched.push(i);
                      continue;
                    }
                    for (const edit of edits) {
                      if (edit.removed !== undefined) {
                        const contentText = edit.removed.replace(/\t/g, '⇥')
                          .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '�').replace(/ /g, '\u00a0');
                        deletedRanges.push({ range: new vscode.Range(line, edit.column, line, edit.column),
                          renderOptions: { before: { contentText } } });
                      } else {
                        insertedRanges.push(new vscode.Range(line, edit.column, line, edit.column + edit.length));
                      }
                    }
                  }
                  if (!paired) addBlock(hunk.b, hunk.old);
                  for (let i = 0; i < unmatched.length;) {
                    const start = unmatched[i++];
                    let end = start + 1;
                    while (unmatched[i] === end) { i++; end++; }
                    addBlock(hunk.b + start, hunk.old.slice(start, end));
                  }
                }
              }
            } else cache.delete(key);
          }
        } catch { /* Git can briefly be unavailable while changing branches or replacing the index. */ }
      }
    }
    if (ticket !== generation || document.version !== version || disposed || !vscode.window.visibleTextEditors.includes(editor)) return;
    editor.setDecorations(added, plus);
    editor.setDecorations(inserted, insertedRanges);
    editor.setDecorations(deleted, deletedRanges);
    insets.update(editor, blocks, Number(editor.options.tabSize) || 4);

    function addBlock(line, rows) {
      if (!insets.available || !rows.length) return;
      const limit = 30;
      blocks.push({ anchor: Math.min(line, document.lineCount) - 1,
        rows: rows.slice(0, limit).map((text) => ({ text: text.replace(/\n$/, ''), ranges: [] })),
        extra: Math.max(0, rows.length - limit) });
    }
  }

  function subscribe(repo) {
    if (!subscriptions.has(repo)) subscriptions.set(repo, repo.state.onDidChange(schedule));
    schedule();
  }

  context.subscriptions.push(added, inserted, deleted, insets,
    vscode.window.onDidChangeVisibleTextEditors(schedule),
    vscode.window.onDidChangeActiveTextEditor(schedule),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (contentChanges.length && vscode.window.visibleTextEditors.some((editor) => editor.document === document)) schedule();
    }),
    vscode.workspace.onDidSaveTextDocument(schedule),
    vscode.workspace.onDidChangeConfiguration((event) => { if (event.affectsConfiguration('inlineReview.liveHighlight')) schedule(); }),
    { dispose() { disposed = true; clearTimeout(timer); subscriptions.forEach((item) => item.dispose()); } });

  const git = vscode.extensions.getExtension('vscode.git');
  void git?.activate().then((extension) => {
    if (disposed) return;
    api = extension.getAPI(1);
    context.subscriptions.push(api.onDidOpenRepository(subscribe), api.onDidCloseRepository((repo) => {
      subscriptions.get(repo)?.dispose();
      subscriptions.delete(repo);
      schedule();
    }));
    api.repositories.forEach(subscribe);
    schedule();
  }).catch(() => {});
}

module.exports = { activateLive };
