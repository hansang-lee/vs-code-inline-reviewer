'use strict';

const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const files = require('./files');
const model = require('./model');
const { activateLive } = require('./live');
const { highlight } = require('./syntax');
const languages = { sh: 'bash', c: 'cpp', cc: 'cpp', cpp: 'cpp', h: 'cpp', hpp: 'cpp', css: 'css',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', json: 'json', jsonc: 'json', md: 'markdown',
  py: 'python', ts: 'typescript', tsx: 'typescript', html: 'xml', xml: 'xml', yml: 'yaml', yaml: 'yaml' };

function previewParts(review, file) {
  const language = languages[path.extname(file).slice(1).toLowerCase()];
  function row(value, changed = false) {
    const text = value.replace(/\r?\n$/, '');
    const result = { text, noEol: changed && !value.endsWith('\n') };
    result.syntax = highlight(text, language);
    return result;
  }
  return review.parts.map((part) => part.kind === 'context' ? { ...part, rows: part.rows.map((value) => row(value)) } :
    { ...part, old: part.old.map((value) => row(value, true)), new: part.new.map((value) => row(value, true)) });
}

function activate(context) {
  activateLive(context);
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
  let session, panel, selected, ready, timer, workingPreview;
  let changes = new Map();
  let queue = Promise.resolve();

  function run(operation) {
    queue = queue.then(operation).catch((error) => {
      void vscode.window.showErrorMessage(`Inline Review: ${error.message}`);
      publish();
    });
    return queue;
  }

  function open(preserveFocus = false) {
    if (panel) { panel.reveal(undefined, preserveFocus); return; }
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    const created = vscode.window.createWebviewPanel('inlineReview', 'Inline Review',
      { viewColumn: vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One, preserveFocus },
      { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true });
    panel = created;
    const web = created.webview;
    const nonce = randomBytes(18).toString('base64');
    const uri = (name) => web.asWebviewUri(vscode.Uri.joinPath(media, name));
    created.onDidDispose(() => { if (panel === created) { panel = undefined; ready = false; workingPreview = undefined; } });
    web.onDidReceiveMessage((msg) => {
      if (panel !== created || !msg || typeof msg.type !== 'string') return;
      if (msg.type === 'ready') { ready = true; publish(); return; }
      if (msg.type === 'start') return run(start);
      if (msg.type === 'refresh') return run(() => workingPreview ? reviewWorkingFile(workingPreview) : refresh());
      if (msg.type === 'sessionView') { workingPreview = undefined; publish(); return; }
      if (msg.type === 'stop') return run(stop);
      if (msg.type === 'select') {
        if (changes.has(msg.file)) selected = msg.file;
        return publish();
      }
      if (msg.type === 'openSource') return run(async () => {
        const change = workingPreview?.file === msg.file ? workingPreview : changes.get(msg.file);
        if (change?.after) await vscode.window.showTextDocument(vscode.Uri.file(change.file), { preview: false });
      });
      if (msg.type === 'resolve' && !workingPreview && typeof msg.keep === 'boolean') return run(() => decide(msg));
    });
    web.html = `<!doctype html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="${uri('review.css')}">
<title>Inline Review</title></head><body>
<header><div class="heading"><strong>Review Changes</strong><span id="summary"></span></div><div id="toolbar"></div></header>
<div class="layout"><main id="editor" aria-label="Inline changes"></main><aside id="files" aria-label="Changed files"></aside></div>
<script nonce="${nonce}" src="${uri('review.js')}"></script></body></html>`;
  }

  function publish() {
    status.command = session ? 'inlineReview.open' : 'inlineReview.start';
    status.text = session ? `$(diff) ${changes.size} ${changes.size === 1 ? 'file' : 'files'} to review` : '$(diff) Start Review';
    status.tooltip = session ? 'Open Inline Review' : 'Start an Inline Review session before running an agent';
    status.show();
    if (!panel || !ready) return;
    if (workingPreview) {
      const { file, label, token, review } = workingPreview;
      panel.title = `${path.basename(file)} — HEAD Review`;
      const item = { file, label, token, kind: 'M', added: review.added, removed: review.removed };
      void panel.webview.postMessage({ type: 'state', active: { ...item, parts: previewParts(review, file) },
        list: [item], running: Boolean(session), headPreview: true });
      return;
    }
    if (!changes.has(selected)) selected = changes.keys().next().value;
    const item = changes.get(selected);
    panel.title = item ? `${path.basename(item.file)} — Review` : 'Inline Review';
    const list = [...changes.values()].map((c) => ({ file: c.file, label: c.label, token: c.token,
      kind: c.kind, added: c.review.added, removed: c.review.removed }));
    const active = item && { ...list.find((c) => c.file === item.file), parts: previewParts(item.review, item.file) };
    void panel.webview.postMessage({ type: 'state', active, list, running: Boolean(session), skipped: session?.skipped ?? 0 });
  }

  function schedule(current) {
    if (session !== current) return;
    clearTimeout(timer);
    timer = setTimeout(() => { if (session === current) void run(() => refresh(current)); }, 400);
  }

  async function start() {
    workingPreview = undefined;
    if (session) { open(); publish(); return; }
    const workspace = vscode.workspace.workspaceFolders ?? [];
    if (!vscode.workspace.isTrusted || !workspace.length || workspace.some((folder) => folder.uri.scheme !== 'file')) {
      void vscode.window.showInformationMessage('Inline Review needs a trusted local workspace folder.');
      return;
    }
    const workspaceRoots = await Promise.all(workspace.map((folder) => fs.realpath(folder.uri.fsPath)));
    const roots = [...new Set(workspaceRoots)].sort((a, b) => a.length - b.length)
      .filter((root, i, ordered) => !ordered.slice(0, i).some((outer) => root.startsWith(`${outer}${path.sep}`)));
    const current = { roots, watchers: [], autoOpened: Boolean(panel) };
    try {
      for (const folder of workspace) {
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*'));
        const notify = (uri) => {
          if (files.eligible(path.relative(folder.uri.fsPath, uri.fsPath))) schedule(current);
        };
        current.watchers.push(watcher, watcher.onDidCreate(notify), watcher.onDidChange(notify), watcher.onDidDelete(notify));
      }
      const { found, unsupported } = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window,
        title: 'Inline Review: capturing saved files' }, () => files.scan(roots));
      current.baseline = found;
      current.excluded = unsupported;
      current.skipped = unsupported.size;
      session = current;
      publish();
      schedule(current);
      void vscode.window.showInformationMessage('Inline Review started. Run your agent when ready.');
    } catch (error) {
      current.watchers.forEach((watcher) => watcher.dispose());
      throw error;
    }
  }

  async function reviewWorkingFile(target) {
    const uri = target?.uri ?? vscode.window.activeTextEditor?.document.uri;
    const folder = uri && vscode.workspace.getWorkspaceFolder(uri);
    if (!vscode.workspace.isTrusted || uri?.scheme !== 'file' || !folder) {
      throw new Error('Open a tracked file in a trusted local workspace first.');
    }
    const root = await fs.realpath(folder.uri.fsPath);
    const label = path.relative(folder.uri.fsPath, uri.fsPath);
    const file = path.join(root, label);
    const after = await files.read(root, file);
    if (!after) throw new Error('The saved file is missing or is not a supported text file.');
    const before = await files.readHead(file).catch((error) => {
      if (Number.isInteger(error.code)) throw new Error('The current file has no version in Git HEAD.');
      throw error;
    });
    workingPreview = { uri, file, label, after, token: model.fingerprint(before, after), review: model.build(before, after) };
    open();
    publish();
  }

  function stop() {
    clearTimeout(timer);
    session?.watchers.forEach((item) => item.dispose());
    session = undefined;
    changes = new Map();
    selected = undefined;
    publish();
  }

  async function refresh(current = session) {
    if (!current || session !== current) return;
    const { found, unsupported } = await files.scan(current.roots, current.baseline);
    current.skipped = new Set([...unsupported, ...current.excluded]).size;
    const next = new Map();
    for (const file of [...new Set([...current.baseline.keys(), ...found.keys()])].sort()) {
      if (unsupported.has(file) || current.excluded.has(file)) continue;
      const before = current.baseline.get(file), after = found.get(file);
      if (before?.text === after?.text) continue;
      const root = (after ?? before).root;
      const token = model.fingerprint(before, after);
      const previous = changes.get(file);
      const relative = path.relative(root, file);
      next.set(file, { file, root, token, before, after,
        label: current.roots.length > 1 ? `${path.basename(root)}/${relative}` : relative,
        kind: before ? (after ? 'M' : 'D') : 'A',
        review: previous?.token === token ? previous.review : model.build(before, after) });
    }
    changes = next;
    if (changes.size && !current.autoOpened && vscode.workspace.getConfiguration('inlineReview').get('autoOpen', true)) {
      current.autoOpened = true;
      if (!panel) open(true);
    }
    publish();
  }

  function clean(file) {
    return !vscode.workspace.textDocuments.some((doc) => doc.isDirty && doc.uri.scheme === 'file' &&
      (doc.uri.fsPath === file || session?.aliases?.get(doc.uri.fsPath) === file));
  }

  async function decide(msg) {
    if (!session || !['hunk', 'file', 'all'].includes(msg.scope)) return;
    const targets = msg.scope === 'all' ? msg.targets : [{ file: msg.file, token: msg.token }];
    if (!Array.isArray(targets) || targets.length > changes.size) { await refresh(); return; }
    const failures = [];
    for (const target of targets) {
      const change = changes.get(target?.file);
      if (!change || change.token !== target.token) { failures.push('A change was updated.'); continue; }
      const { file, root, before, after, review, label } = change;
      let hunk;
      if (msg.scope === 'hunk') {
        hunk = review.hunks[msg.hunk];
        if (!hunk || !Number.isInteger(msg.hunk)) continue;
      }
      try {
        // Resolve symlink aliases of open editors before checking their dirty state.
        const aliases = new Map();
        await Promise.all(vscode.workspace.textDocuments.filter((d) => d.uri.scheme === 'file').map(async (d) => {
          const real = await fs.realpath(d.uri.fsPath).catch(() => undefined);
          if (real) aliases.set(d.uri.fsPath, real);
        }));
        session.aliases = aliases;
        if (msg.keep) {
          if (!files.same(await files.read(root, file), after) || !clean(file)) throw new Error('File changed or has unsaved edits.');
          const accepted = model.resolve(before, after, hunk, true);
          if (accepted) session.baseline.set(file, accepted);
          else session.baseline.delete(file);
        } else {
          const replacement = model.resolve(before, after, hunk, false);
          await files.replace(root, file, after, replacement, () => clean(file),
            (targetFile) => vscode.workspace.fs.delete(vscode.Uri.file(targetFile), { useTrash: true }));
        }
      } catch (error) { failures.push(`${label}: ${error.message}`); }
    }
    await refresh();
    if (failures.length) void vscode.window.showWarningMessage(`Inline Review skipped ${failures.length} change(s). ${failures[0]}`);
  }

  context.subscriptions.push(status, { dispose: () => { stop(); panel?.dispose(); } },
    vscode.commands.registerCommand('inlineReview.start', () => run(start)),
    vscode.commands.registerCommand('inlineReview.open', () => { workingPreview = undefined; open(); publish(); }),
    vscode.commands.registerCommand('inlineReview.reviewWorkingFile', () => {
      const uri = vscode.window.activeTextEditor?.document.uri;
      return run(() => reviewWorkingFile({ uri }));
    }),
    vscode.commands.registerCommand('inlineReview.stop', () => run(stop)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { if (session) void run(stop); }));
  publish();
}

module.exports = { activate };
