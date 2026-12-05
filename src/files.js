'use strict';

const { execFile } = require('node:child_process');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify, TextDecoder } = require('node:util');
const { randomUUID } = require('node:crypto');
const exec = promisify(execFile);
const MAX_FILE = 384 * 1024;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 12000;
const MAX_LINES = 12000;
const ignored = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', '.cache', '.ssh', '.gnupg', 'dist', 'build', 'out', 'coverage']);
const blocked = /^(?:\.env(?:\..*)?|\.inline-review-.*\.tmp|id_(?:rsa|ed25519|ecdsa)(?:\..*)?|credentials(?:\.json)?|.*\.(?:pem|pfx|key|vsix|zip))$/i;
const inside = (relative) => relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
const eligible = (relative) => inside(relative) && relative.split(path.sep).every((part) => !ignored.has(part) && !blocked.test(part));
const missing = (error) => error.code === 'ENOENT' || error.code === 'ENOTDIR';

async function candidates(root) {
  const options = { cwd: root, maxBuffer: 8 * 1024 * 1024, timeout: 15000, encoding: 'buffer' };
  let git = true;
  try { await exec('git', ['rev-parse', '--is-inside-work-tree'], options); }
  catch (error) {
    if (error.code !== 128 && error.code !== 'ENOENT') throw error;
    git = false;
  }
  if (git) {
    const { stdout } = await exec('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'], options);
    return [...new Set(stdout.toString('utf8').split('\0').filter(eligible))];
  }
  const result = [];
  async function walk(relative) {
    for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      if (!eligible(child)) continue;
      if (entry.isDirectory()) await walk(child);
      if (entry.isFile()) result.push(child);
      if (result.length > MAX_FILES) throw new Error(`Workspace exceeds the ${MAX_FILES.toLocaleString()} file review limit.`);
    }
  }
  await walk('');
  return result;
}

async function readHead(file) {
  const { stdout } = await exec('git', ['cat-file', 'blob', `HEAD:./${path.basename(file)}`], {
    cwd: path.dirname(file), encoding: 'buffer', timeout: 5000, maxBuffer: MAX_FILE
  });
  if (stdout.includes(0)) throw new Error('The HEAD version is not a supported text file.');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout);
  if ((text.match(/\n/g)?.length ?? 0) >= MAX_LINES) throw new Error('The HEAD version exceeds the review line limit.');
  return { text };
}

async function readIndex(root, relative, cached) {
  const options = { cwd: root, encoding: 'buffer', timeout: 5000, maxBuffer: MAX_FILE };
  const { stdout } = await exec('git', ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', relative], options);
  const entries = stdout.toString('utf8').split('\0').filter(Boolean);
  if (!entries.length) {
    try {
      await exec('git', ['check-ignore', '-q', '--', relative], options);
      return undefined;
    } catch (error) {
      if (error.code === 1) return { oid: null, text: '' };
      throw error;
    }
  }
  const match = entries.length === 1 && /^100(?:644|755) ([a-f0-9]+) 0\t/.exec(entries[0]);
  if (!match) return undefined;
  const oid = match[1];
  if (cached?.oid === oid) return cached;
  const { stdout: blob } = await exec('git', ['cat-file', 'blob', oid], options);
  if (blob.includes(0)) return undefined;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(blob);
  return { oid, text };
}

// null is absent; undefined is unreadable/unsupported and must never be treated as a deletion.
async function read(root, file) {
  const relative = path.relative(root, file);
  if (!eligible(relative)) return undefined;
  let handle;
  try {
    const parent = path.dirname(file);
    if (await fs.realpath(parent) !== parent) return undefined;
    const initial = await fs.lstat(file);
    if (!initial.isFile() || initial.size > MAX_FILE) return undefined;
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE) return undefined;
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const end = await handle.stat();
    if (offset !== stat.size || end.mtimeMs !== stat.mtimeMs || end.ctimeMs !== stat.ctimeMs) return undefined;
    const data = buffer.subarray(0, offset);
    if (data.includes(0)) return undefined;
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    if ((text.match(/\n/g)?.length ?? 0) >= MAX_LINES) return undefined;
    return { text, mode: stat.mode & 0o777, bytes: offset, inode: stat.ino, device: stat.dev };
  } catch (error) {
    return missing(error) ? null : undefined;
  } finally {
    await handle?.close();
  }
}

async function scan(roots, previous = new Map()) {
  const found = new Map();
  const unsupported = new Set();
  let total = 0, count = 0;
  for (const root of roots) {
    const names = new Set(await candidates(root));
    for (const [file, entry] of previous) {
      if (entry.root === root) names.add(path.relative(root, file));
    }
    count += names.size;
    if (count > MAX_FILES) throw new Error(`Workspace exceeds the ${MAX_FILES.toLocaleString()} file review limit.`);
    const files = [...names].map((name) => path.join(root, name));
    for (let i = 0; i < files.length; i += 24) {
      const batch = files.slice(i, i + 24);
      const contents = await Promise.all(batch.map((file) => read(root, file)));
      for (let n = 0; n < batch.length; n++) {
        const entry = contents[n];
        if (entry === undefined) unsupported.add(batch[n]);
        if (!entry) continue;
        total += entry.bytes;
        if (total > MAX_BYTES) throw new Error('Workspace exceeds the 64 MiB text snapshot limit. Open a smaller folder.');
        found.set(batch[n], { ...entry, root });
      }
    }
  }
  return { found, unsupported };
}

function same(actual, expected) {
  if (!expected) return actual === null;
  return Boolean(actual && actual.text === expected.text && actual.mode === expected.mode &&
    actual.inode === expected.inode && actual.device === expected.device);
}

async function replace(root, file, expected, replacement, guard, trash) {
  async function verify() {
    const actual = await read(root, file);
    if (!same(actual, expected) || !guard()) throw new Error('The file changed or has unsaved edits. Review the newest version first.');
  }
  await verify();
  if (await fs.realpath(path.dirname(file)) !== path.dirname(file)) throw new Error('The parent directory is not available.');
  if (!replacement) {
    await verify();
    return trash(file);
  }
  if (!expected) {
    await verify();
    return fs.writeFile(file, replacement.text, { flag: 'wx', mode: replacement.mode });
  }
  const temporary = path.join(path.dirname(file), `.inline-review-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, replacement.text, { flag: 'wx', mode: expected.mode });
    await fs.chmod(temporary, expected.mode);
    await verify();
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

module.exports = { eligible, scan, read, readHead, readIndex, same, replace };
