'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { chromium } = require('playwright-core');

async function until(check, label) {
  for (let i = 0; i < 100; i++) {
    const result = await check();
    if (result) return result;
    await sleep(200);
  }
  throw new Error(`Timed out: ${label}`);
}

async function main() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'inline-review-live-'));
  const root = path.join(base, 'repo');
  await fs.mkdir(root);
  const file = path.join(root, 'sample.md');
  const original = '`alpha = 3`\ncontext one\n`whole deleted line`\ncontext two\nbeta = 7\n';
  const changed = '`alpha = 5`\ncontext one\ncontext two\nbeta = 9\n';
  const git = (args, input) => execFileSync('git', args, { cwd: root, input });
  git(['init', '-q']);
  await fs.writeFile(file, original);
  git(['add', '--', 'sample.md']);
  await fs.writeFile(file, changed);

  const code = spawn(process.env.VSCODE_BINARY || '/usr/share/code/code', ['--user-data-dir', path.join(base, 'profile'),
    '--extensions-dir', path.join(base, 'extensions'), `--extensionDevelopmentPath=${path.resolve(__dirname, '..')}`,
    '--enable-proposed-api', 'local-tools.inline-review', '--remote-debugging-port=0', '--disable-workspace-trust', '--disable-updates', '--skip-welcome', '--skip-release-notes', root, file],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', browser, page;
  code.stdout.on('data', (chunk) => { output += chunk; });
  code.stderr.on('data', (chunk) => { output += chunk; });
  code.on('error', (error) => { output += error.message; });
  try {
    const endpoint = await until(() => /DevTools listening on (ws:\/\/\S+)/.exec(output)?.[1], 'local VS Code DevTools');
    browser = await chromium.connectOverCDP(endpoint);
    page = await until(() => browser.contexts().flatMap((ctx) => ctx.pages()).find((p) => p.url().includes('workbench')), 'workbench');
    const lines = page.locator('.view-line');
    const removedRow = async () => {
      for (const frame of page.frames()) {
        const token = frame.locator('.row .hljs-code').getByText('`whole deleted line`', { exact: true });
        if (await token.count().catch(() => 0)) return token;
      }
    };
    const inlineDeleted = (line, digit) => lines.filter({ hasText: line }).locator('span').evaluateAll((elements, value) =>
      elements.some((el) => {
        const style = getComputedStyle(el, '::before');
        return style.content === `"${value}"` && style.textDecorationLine === 'line-through' &&
          /^rgba\(189, 72, 85, /.test(style.backgroundColor);
      }), digit);
    const greenText = () => page.locator('.view-overlays div').evaluateAll((elements) => elements.filter((el) =>
      /^rgba\(112, 167, 47, /.test(getComputedStyle(el).backgroundColor)).map((el) => el.getBoundingClientRect().width));
    const green = () => page.locator('.view-overlays div').evaluateAll((elements) => elements.filter((el) =>
      /^rgba\(93, 134, 43, /.test(getComputedStyle(el).backgroundColor)).length);
    await until(async () => await inlineDeleted('alpha = 5', '3') && await inlineDeleted('beta = 9', '7'), 'red strike-through on the current lines');
    const token = await until(removedRow, 'whole deleted Markdown line');
    const before = await token.boundingBox();
    const after = await lines.filter({ hasText: 'context two' }).boundingBox();
    assert.ok(before && after && before.y < after.y && after.y - before.y < 30, 'whole deleted line appears above the following text');
    assert.ok(await token.evaluate((node) => getComputedStyle(node).color !== getComputedStyle(node.closest('code')).color));
    await until(async () => (await greenText()).length === 2, 'both changed digits are green');
    assert.ok((await greenText()).every((width) => width > 0 && width < 20), 'each green range is one character wide');
    assert.equal(await green(), 0);

    git(['apply', '--cached', '--unidiff-zero'], 'diff --git a/sample.md b/sample.md\n--- a/sample.md\n+++ b/sample.md\n@@ -1 +1 @@\n-`alpha = 3`\n+`alpha = 5`\n');
    await until(async () => !await inlineDeleted('alpha = 5', '3') && await inlineDeleted('beta = 9', '7') && (await greenText()).length === 1, 'only the staged block clears');
    git(['add', '--', 'sample.md']);
    await until(async () => !await inlineDeleted('beta = 9', '7') && !await removedRow() && !(await greenText()).length, 'git add clears all staged decorations');

    await fs.writeFile(file, `${changed}external edit\n`);
    await until(async () => await green() === 1 && await lines.getByText('external edit').count(), 'external edit repaints the open file');
    assert.equal(await fs.readFile(file, 'utf8'), `${changed}external edit\n`);
    process.stdout.write('VS Code live smoke passed: red/green, partial staging, git add, and external writes.\n');
  } catch (error) {
    if (page) {
      process.stderr.write(`${JSON.stringify(await page.locator('.view-line').allTextContents())}\n`);
      await page.screenshot({ path: '/tmp/opencode/inline-review-live-failure.png' });
    }
    process.stderr.write(`${output}\n`);
    throw error;
  } finally {
    await browser?.close();
    if (code.exitCode === null && code.pid) {
      code.kill();
      await Promise.race([new Promise((resolve) => code.once('exit', resolve)), sleep(3000)]);
    }
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((error) => { process.stderr.write(`${error.stack}\n`); process.exitCode = 1; });
