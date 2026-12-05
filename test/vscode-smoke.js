'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { chromium } = require('playwright-core');

async function waitFor(find, label) {
  for (let i = 0; i < 100; i++) {
    const value = await find();
    if (value) return value;
    await sleep(200);
  }
  throw new Error(`Timed out: ${label}`);
}

async function main() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'inline-review-ui-'));
  const root = path.join(directory, 'project');
  await fs.mkdir(root);
  const file = path.join(root, 'sample.js');
  await fs.writeFile(file, 'const speed = 2;\n\n// User edit before session\nconst theme = "classic";\n');
  const dev = path.resolve(__dirname, '..');
  const code = spawn(process.env.VSCODE_BINARY || '/usr/share/code/code', ['--user-data-dir', path.join(directory, 'profile'),
    '--extensions-dir', path.join(directory, 'extensions'), `--extensionDevelopmentPath=${dev}`, '--remote-debugging-port=0',
    '--disable-workspace-trust', '--disable-updates', '--skip-welcome', '--skip-release-notes', root], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', browser;
  code.stdout.on('data', (chunk) => { output += chunk; });
  code.stderr.on('data', (chunk) => { output += chunk; });
  code.on('error', (error) => { output += error.message; });
  try {
    const endpoint = await waitFor(() => /DevTools listening on (ws:\/\/[^\s]+)/.exec(output)?.[1], 'local VS Code DevTools');
    browser = await chromium.connectOverCDP(endpoint);
    const page = await waitFor(() => browser.contexts().flatMap((context) => context.pages()).find((item) =>
      item.url().includes('workbench')), 'VS Code workbench');
    page.setDefaultTimeout(15000);
    const start = page.getByText('Start Review', { exact: true });
    await start.click();
    await page.getByText('Inline Review started. Run your agent when ready.', { exact: true }).waitFor();
    await fs.writeFile(file, 'const speed = 3;\n\n// User edit before session\nconst theme = "new";\n');
    await page.getByText('1 file to review', { exact: true }).click();
    const frame = await waitFor(async () => {
      for (const item of page.frames()) if (await item.locator('.hunk').count().catch(() => 0) === 2) return item;
    }, 'webview with both saved hunks');
    assert.equal(await frame.locator('.line.removed').first().locator('code').textContent(), 'const speed = 2;');
    assert.equal(await frame.locator('.line.added').first().locator('code').textContent(), 'const speed = 3;');
    if (process.env.REVIEW_SCREENSHOT) await page.screenshot({ path: process.env.REVIEW_SCREENSHOT });
    await frame.getByRole('button', { name: '✓ Accept', exact: true }).first().click();
    await waitFor(async () => await frame.locator('.hunk').count() === 1, 'only the unaccepted hunk stays pending');
    assert.match(await fs.readFile(file, 'utf8'), /theme = "new"/);
    await frame.getByRole('button', { name: '× Reject', exact: true }).click();
    await frame.getByText('No pending changes', { exact: true }).waitFor();
    assert.equal(await fs.readFile(file, 'utf8'), 'const speed = 3;\n\n// User edit before session\nconst theme = "classic";\n');
    process.stdout.write('VS Code smoke passed: watcher, red/green rows, Accept, Reject, and pre-session edits.\n');
    if (process.env.REVIEW_GIT_FIXTURE) {
      await frame.getByRole('button', { name: 'End session' }).click();
      const repo = path.join(root, 'git-preview');
      execFileSync('git', ['clone', '--quiet', '--no-checkout', process.env.REVIEW_GIT_FIXTURE, repo]);
      const readme = path.join(repo, 'README.md');
      const baseline = execFileSync('git', ['show', 'HEAD:README.md'], { cwd: repo, encoding: 'utf8' });
      await fs.writeFile(readme, `${baseline}\ninline-preview-smoke-marker\n`);
      await page.keyboard.press('Control+p');
      const input = page.locator('.quick-input-widget input').filter({ visible: true }).first();
      await input.fill(readme);
      await input.press('Enter');
      await page.getByRole('tab', { name: /README\.md/ }).first().click();
      await page.keyboard.press('F1');
      await input.fill('>Inline Review: Review Current File vs HEAD');
      await page.getByText('Inline Review: Review Current File vs HEAD', { exact: true }).first().waitFor();
      await input.press('Enter');
      await frame.getByText('HEAD → saved file · read-only', { exact: true }).waitFor();
      assert.equal(await frame.locator('.line.added').getByText('inline-preview-smoke-marker', { exact: true }).count(), 1);
      assert.equal(await frame.getByRole('button', { name: /Reject/ }).count(), 0);
      process.stdout.write('VS Code smoke passed: already saved changes appear in the read-only HEAD review.\n');
    }
  } catch (error) {
    process.stderr.write(`${output}\n`);
    throw error;
  } finally {
    await browser?.close();
    if (code.exitCode === null && code.pid) {
      code.kill();
      await Promise.race([new Promise((resolve) => code.once('exit', resolve)), sleep(3000)]);
    }
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((error) => { process.stderr.write(`${error.stack}\n`); process.exitCode = 1; });
