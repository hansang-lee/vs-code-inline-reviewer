'use strict';

const { createHash } = require('node:crypto');
const { diffLines, diffArrays } = require('diff');
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function characterChanges(before, after) {
  const old = before.replace(/\n$/, '');
  const next = after.replace(/\n$/, '');
  if (!old || !next || old === next || old.length + next.length > 4000) return undefined;
  const split = (text) => Array.from(graphemes.segment(text), ({ segment }) => segment);
  const parts = diffArrays(split(old), split(next), { timeout: 10, maxEditLength: 200 });
  if (!parts?.some((part) => !part.added && !part.removed)) return undefined;
  let column = 0;
  const edits = [];
  for (const part of parts) {
    const text = part.value.join('');
    if (part.removed) edits.push({ column, removed: text });
    else {
      if (part.added) edits.push({ column, length: text.length });
      column += text.length;
    }
  }
  return edits;
}

// Keep line terminators in the model so accepting or rejecting a block doesn't alter other lines.
function lines(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function build(before, after) {
  let a = 0, b = 0, hunk;
  const parts = [];
  const hunks = [];
  const oldText = before?.text ?? '';
  const newText = after?.text ?? '';
  const changes = diffLines(oldText, newText, { timeout: 100, maxEditLength: 4000 }) ??
    [{ removed: true, value: oldText }, { added: true, value: newText }];
  for (const change of changes) {
    const rows = lines(change.value);
    if (change.added || change.removed) {
      if (!hunk) {
        hunk = { kind: 'hunk', id: hunks.length, a, b, old: [], new: [] };
        hunks.push(hunk);
        parts.push(hunk);
      }
      if (change.removed) { hunk.old.push(...rows); a += rows.length; }
      else { hunk.new.push(...rows); b += rows.length; }
    } else {
      hunk = undefined;
      if (rows.length) parts.push({ kind: 'context', a, b, rows });
      a += rows.length;
      b += rows.length;
    }
  }
  // A file can be created or removed even when it has no lines.
  if (!hunks.length && Boolean(before) !== Boolean(after)) {
    const empty = { kind: 'hunk', id: 0, a: 0, b: 0, old: [], new: [] };
    hunks.push(empty);
    parts.push(empty);
  }
  return { parts, hunks, added: hunks.reduce((n, h) => n + h.new.length, 0),
    removed: hunks.reduce((n, h) => n + h.old.length, 0) };
}

function fingerprint(before, after) {
  return createHash('sha256').update(JSON.stringify([before?.text ?? null, after?.text ?? null])).digest('hex');
}

function resolve(before, after, hunk, keep) {
  if (!hunk || !before || !after) return keep ? after : before;
  const source = keep ? before : after;
  const rows = lines(source.text);
  const index = keep ? hunk.a : hunk.b;
  const remove = keep ? hunk.old : hunk.new;
  const insert = keep ? hunk.new : hunk.old;
  return { ...source, text: [...rows.slice(0, index), ...insert, ...rows.slice(index + remove.length)].join('') };
}

module.exports = { build, fingerprint, resolve, characterChanges };
