'use strict';

const vscode = acquireVsCodeApi();
const editor = document.getElementById('editor');
const toolbar = document.getElementById('toolbar');
const sidebar = document.getElementById('files');
const summary = document.getElementById('summary');
let state, busy = false, selectedHunk = 0;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function post(type, extras = {}) { vscode.postMessage({ type, ...extras }); }
function button(label, action, className, title) {
  const node = element('button', className, label);
  node.type = 'button';
  if (title) node.title = title;
  node.addEventListener('click', action);
  return node;
}

function decide(keep, scope, hunk) {
  if (busy || !state.active || state.headPreview) return;
  busy = true;
  editor.setAttribute('aria-busy', 'true');
  post('resolve', { keep, scope, hunk, file: state.active.file, token: state.active.token,
    targets: scope === 'all' ? state.list.map(({ file, token }) => ({ file, token })) : undefined });
}

function syntax(code, data) {
  if (!data.syntax) { code.textContent = data.text; return; }
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', '#x27': "'" };
  const stack = [code];
  for (const value of data.syntax.split(/(<span class="[\w -]+">|<\/span>)/)) {
    if (value.startsWith('<span class="')) {
      const next = element('span', value.slice(13, -2));
      stack.at(-1).append(next);
      stack.push(next);
    } else if (value === '</span>' && stack.length > 1) stack.pop();
    else stack.at(-1).append(document.createTextNode(value.replace(/&(amp|lt|gt|quot|#x27);/g, (_, name) => entities[name])));
  }
}

function row(data, number, type = '', missingBreak = false) {
  const line = element('div', `line ${type}`);
  const count = element('span', 'number', String(number));
  count.setAttribute('aria-hidden', 'true');
  const sign = element('span', 'sign', type === 'added' ? '+' : type === 'removed' ? '−' : '');
  sign.setAttribute('aria-hidden', 'true');
  const code = element('code');
  syntax(code, data);
  if (missingBreak) code.append(element('span', 'no-eol', ' ⏎'));
  line.append(count, sign, code);
  return line;
}

function context(part, index, last, expanded) {
  const { rows, b } = part;
  const group = element('div', 'context');
  const add = (parent, from, to) => {
    for (let i = from; i < to; i++) parent.append(row(rows[i], b + i + 1));
  };
  const first = index === 0;
  const start = first ? 0 : 3;
  const end = rows.length - (last ? 0 : 3);
  if (end - start <= 7) { add(group, 0, rows.length); return group; }
  add(group, 0, start);
  const more = element('details', 'fold');
  more.dataset.part = String(index);
  function expand() {
    if (more.open && more.childElementCount === 1) add(more, start, end);
  }
  more.append(element('summary', '', `+${end - start} unchanged lines`));
  if (expanded.has(String(index))) more.open = true;
  more.addEventListener('toggle', expand);
  expand();
  group.append(more);
  add(group, end, rows.length);
  return group;
}

function change(part, index, readOnly) {
  const block = element('section', 'hunk');
  block.dataset.hunk = String(part.id);
  block.tabIndex = 0;
  block.setAttribute('aria-label', `Change ${index + 1}`);
  block.addEventListener('focusin', () => { selectedHunk = part.id; });
  block.addEventListener('click', () => { selectedHunk = part.id; });
  const controls = element('div', 'actions');
  controls.append(button('✓ Accept', () => decide(true, 'hunk', part.id), 'lens', 'Alt+Enter'),
    element('span', 'separator', '|'), button('× Reject', () => decide(false, 'hunk', part.id), 'lens', 'Alt+Shift+Enter'));
  if (!readOnly) block.append(controls);
  part.old.forEach((data, i) => block.append(row(data, part.a + i + 1, 'removed', data.noEol)));
  part.new.forEach((data, i) => block.append(row(data, part.b + i + 1, 'added', data.noEol)));
  if (!part.old.length && !part.new.length) block.append(element('div', 'empty-file', 'Empty file'));
  return block;
}

function navigate(delta) {
  const hunks = [...editor.querySelectorAll('.hunk')];
  if (!hunks.length) return;
  const index = hunks.findIndex((item) => Number(item.dataset.hunk) === selectedHunk);
  const item = hunks[(index + delta + hunks.length) % hunks.length];
  item.focus({ preventScroll: true });
  item.scrollIntoView({ block: 'center', behavior: 'instant' });
}

function render(next) {
  const sameFile = state?.active?.file === next.active?.file;
  const oldToken = state?.active?.token;
  const focused = document.activeElement?.closest('.hunk');
  const scroll = sameFile ? editor.scrollTop : 0;
  const horizontal = sameFile ? editor.scrollLeft : 0;
  const expanded = new Set(sameFile && oldToken === next.active?.token ?
    [...editor.querySelectorAll('details[open]')].map((detail) => detail.dataset.part) : []);
  state = next;
  busy = false;
  if (!sameFile) selectedHunk = 0;
  editor.removeAttribute('aria-busy');
  summary.textContent = state.headPreview ? 'HEAD → saved file · read-only' : state.running ?
    `${state.list.length} ${state.list.length === 1 ? 'file' : 'files'} with changes` : '';
  toolbar.replaceChildren();
  sidebar.replaceChildren();
  editor.replaceChildren();

  if (state.headPreview) {
    toolbar.append(button('Refresh', () => post('refresh')),
      button(state.running ? 'Back to session' : 'Start Session', () => post(state.running ? 'sessionView' : 'start')));
  } else if (state.running) {
    toolbar.append(button('Refresh', () => post('refresh')), button('End session', () => post('stop')));
    if (state.list.length) toolbar.append(button('Reject all', () => decide(false, 'all')),
      button('Accept all', () => decide(true, 'all'), 'primary'));
  }
  if (!state.active) {
    const empty = element('div', 'empty');
    empty.append(element('h1', '', state.running ? 'No pending changes' : 'Review Changes'),
      element('p', '', state.running ? 'Saved changes since the session started will appear here.' :
        'Start a session before running your terminal agent. Review its saved changes here.'));
    if (!state.running) empty.append(button('Start Session', () => post('start'), 'primary'));
    if (state.skipped) empty.append(element('p', 'muted', `${state.skipped} unsupported files skipped.`));
    editor.append(empty);
    return;
  }

  const active = state.active;
  sidebar.append(element('h2', '', 'Files with changes'));
  for (const file of state.headPreview ? [] : state.list) {
    const item = button('', () => post('select', { file: file.file }), `file${file.file === active.file ? ' active' : ''}`, file.label);
    item.setAttribute('aria-current', String(file.file === active.file));
    item.append(element('span', `kind ${file.kind}`, file.kind), element('span', 'path', file.label));
    if (file.added) item.append(element('span', 'plus', `+${file.added}`));
    if (file.removed) item.append(element('span', 'minus', `−${file.removed}`));
    sidebar.append(item);
  }
  if (state.headPreview) sidebar.replaceChildren();
  if (state.skipped) sidebar.append(element('p', 'skipped', `${state.skipped} unsupported files skipped`));

  const bar = element('div', 'filebar');
  const label = element('strong', 'path', active.label);
  label.title = active.label;
  bar.append(label, button('↑', () => navigate(-1), 'icon', 'Previous change'),
    button('↓', () => navigate(1), 'icon', 'Next change'));
  if (active.kind !== 'D') bar.append(button('Open file', () => post('openSource', { file: active.file })));
  if (!state.headPreview) bar.append(button('Reject file', () => decide(false, 'file')), button('Accept file', () => decide(true, 'file')));
  editor.append(bar);
  if (state.headPreview && !active.added && !active.removed) {
    editor.append(element('p', 'empty', 'No saved changes compared with HEAD.'));
    return;
  }
  let index = 0;
  active.parts.forEach((part, i) => editor.append(part.kind === 'context' ?
    context(part, i, i === active.parts.length - 1, expanded) : change(part, index++, state.headPreview)));
  editor.scrollTop = scroll;
  editor.scrollLeft = horizontal;
  if (focused && sameFile) {
    const hunks = [...editor.querySelectorAll('.hunk')];
    const item = hunks.find((node) => Number(node.dataset.hunk) === selectedHunk) ?? hunks.at(-1);
    item?.focus({ preventScroll: true });
  }
}

window.addEventListener('message', ({ data }) => { if (data?.type === 'state') render(data); });
window.addEventListener('keydown', (event) => {
  if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === 'Enter' && state?.active && !state.headPreview) {
    event.preventDefault();
    decide(!event.shiftKey, 'hunk', selectedHunk);
  }
});
post('ready');
