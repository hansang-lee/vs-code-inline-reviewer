'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');
const model = require('../src/model');
const files = require('../src/files');
const entry = (text) => ({ text });
const git = promisify(execFile);

test('character changes use editor offsets without splitting Korean combining text or emoji', () => {
  assert.deepEqual(model.characterChanges('🎬 색은 빨강\n', '🎬 색은 초록\n'), [
    { column: 6, removed: '빨강' }, { column: 6, length: 2 }
  ]);
  assert.deepEqual(model.characterChanges('값 a\u0301!', '값 a!'), [
    { column: 2, removed: 'a\u0301' }, { column: 2, length: 1 }
  ]);
  assert.deepEqual(model.characterChanges('max = 3;', 'max = 5;'), [
    { column: 6, removed: '3' }, { column: 6, length: 1 }
  ]);
});

async function sandbox(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'inline-review-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('accepting one block leaves the other block pending and does not modify saved text', () => {
  const before = entry('one\nold\nthree\nfour\nold end\n');
  const after = entry('one\nnew\nthree\nfour\nnew end\n');
  const review = model.build(before, after);
  assert.equal(review.hunks.length, 2);
  const accepted = model.resolve(before, after, review.hunks[0], true);
  assert.equal(accepted.text, 'one\nnew\nthree\nfour\nold end\n');
  assert.equal(model.build(accepted, after).hunks.length, 1);
  assert.equal(model.resolve(accepted, after, model.build(accepted, after).hunks[0], false).text, accepted.text);
});

test('rejecting a block preserves unrelated CRLF, BOM, blank lines and final newline state', () => {
  const before = entry('\uFEFFone\r\nold\r\n\r\nend');
  const after = entry('\uFEFFone\r\nnew\r\n\r\nend\r\n');
  const review = model.build(before, after);
  assert.equal(review.hunks.length, 2);
  assert.equal(model.resolve(before, after, review.hunks[0], false).text, '\uFEFFone\r\nold\r\n\r\nend\r\n');
});

test('an empty added or deleted file is still reviewable', () => {
  assert.equal(model.build(undefined, entry('')).hunks.length, 1);
  assert.equal(model.build(entry(''), undefined).hunks.length, 1);
  assert.equal(model.resolve(undefined, entry(''), undefined, false), undefined);
  assert.notEqual(model.fingerprint(undefined, entry('')), model.fingerprint(entry(''), undefined));
});

test('workspace scan includes tracked and new text but excludes ignored files, symlinks and binary data', async (t) => {
  const root = await sandbox(t);
  await git('git', ['init', '-q'], { cwd: root });
  await fs.writeFile(path.join(root, '.gitignore'), 'scratch.txt\n');
  await fs.writeFile(path.join(root, 'old.txt'), 'tracked');
  await git('git', ['add', 'old.txt'], { cwd: root });
  await fs.writeFile(path.join(root, 'new.txt'), '\uFEFFnew');
  await fs.writeFile(path.join(root, 'scratch.txt'), 'ignored');
  await fs.writeFile(path.join(root, '.env'), 'excluded');
  await fs.writeFile(path.join(root, 'data.bin'), Buffer.from([0, 1, 2]));
  await fs.symlink('old.txt', path.join(root, 'link.txt'));
  const { found, unsupported } = await files.scan([root]);
  assert.deepEqual([...found.keys()].map((file) => path.basename(file)).sort(), ['.gitignore', 'new.txt', 'old.txt']);
  assert.equal(found.get(path.join(root, 'new.txt')).text, '\uFEFFnew');
  assert.ok(unsupported.has(path.join(root, 'link.txt')));
  assert.ok(unsupported.has(path.join(root, 'data.bin')));
});

test('reject refuses stale text and unsaved editor state before touching disk', async (t) => {
  const root = await sandbox(t);
  const file = path.join(root, 'file.txt');
  await fs.writeFile(file, 'snapshot');
  const expected = await files.read(root, file);
  await fs.writeFile(file, 'external edit');
  await assert.rejects(files.replace(root, file, expected, entry('old'), () => true), /changed/);
  await assert.rejects(files.replace(root, file, await files.read(root, file), entry('old'), () => false), /unsaved/);
  assert.equal(await fs.readFile(file, 'utf8'), 'external edit');
});

test('reject preserves mode, moves an added file through trash, and only restores absent files', async (t) => {
  const root = await sandbox(t);
  const file = path.join(root, 'file.txt');
  const trash = path.join(root, 'trash.txt');
  await fs.writeFile(file, 'changed', { mode: 0o750 });
  await files.replace(root, file, await files.read(root, file), entry('old'), () => true);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o750);
  await files.replace(root, file, await files.read(root, file), undefined, () => true, (found) => fs.rename(found, trash));
  assert.equal(await fs.readFile(trash, 'utf8'), 'old');
  await files.replace(root, file, undefined, { text: 'restored', mode: 0o600 }, () => true);
  await assert.rejects(files.replace(root, file, undefined, { text: 'overwrite' }, () => true), /changed/);
  assert.equal(await fs.readFile(file, 'utf8'), 'restored');
});
