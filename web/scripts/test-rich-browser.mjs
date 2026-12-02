import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const tempRoot = await realpath(tmpdir());
const storage = await realpath(await mkdtemp(join(tempRoot, 'kuractus-rich-browser-')));
assert.equal(dirname(storage), tempRoot);
const token = 'browser-test-only-token-0123456789abcdef';
const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
let server;
let browser;

async function startServer() {
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Test server did not start')), 30_000);
    server = spawn(process.env.KURACTUS_TEST_PYTHON || 'python', ['tests/support/rich_browser_server.py'], {
      cwd: repo,
      env: { ...process.env, PYTHONPATH: repo, KURACTUS_BROWSER_TEST_DIR: storage, AURA_API_TOKEN: token },
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    });
    let output = '';
    server.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/BROWSER_TEST_PORT=(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    server.once('error', error => { clearTimeout(timer); reject(error); });
    server.once('exit', code => { clearTimeout(timer); reject(new Error('Test server exited with ' + code)); });
  });
  const origin = 'http://127.0.0.1:' + port;
  for (let attempt = 0; attempt < 100; attempt++) {
    const ready = await fetch(origin + '/ready').catch(() => null);
    if (ready?.ok) return origin;
    await delay(100);
  }
  throw new Error('Test server did not become ready');
}

async function stopServer() {
  if (!server || server.exitCode !== null || server.signalCode) return;
  const exited = new Promise(resolve => server.once('exit', resolve));
  server.kill();
  await exited;
}

try {
  const origin = await startServer();
  const project = await fetch(origin + '/v1/workspace/projects', {
    method: 'POST', headers, body: JSON.stringify({ name: 'Browser acceptance' }),
  });
  assert.equal(project.status, 201, await project.text());
  browser = await chromium.launch({ channel: process.env.KURACTUS_BROWSER_CHANNEL || 'chrome' });
  const context = await browser.newContext({ viewport: { width: 1160, height: 850 } });
  await context.addInitScript(({ testOrigin, apiToken }) => {
    if (window === window.top && location.origin === testOrigin) sessionStorage.setItem('aura-api-token', apiToken);
  }, { testOrigin: origin, apiToken: token });
  const unexpected = [];
  await context.route('**/*', route => {
    if (route.request().url().startsWith(origin + '/')) return route.continue();
    unexpected.push(route.request().url());
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', error => console.error('Browser page error:', error.message));
  const click = async (locator) => {
    await locator.waitFor();
    assert.ok(await locator.isEnabled());
    await locator.evaluate(element => element.click());
  };
  await page.goto(origin);
  const home = page.getByPlaceholder('What would you like to work through?');
  await click(page.getByRole('button', { name: 'Project for new conversation' }));
  await click(page.getByRole('option', { name: 'Browser acceptance', exact: true }));
  await home.fill('Explain a coroutine in a short Markdown answer.');
  await click(page.getByRole('button', { name: 'Start', exact: true }));
  await page.getByRole('heading', { name: 'Coroutine basics' }).waitFor();
  assert.equal(await page.getByText('pause and resume', { exact: true }).count(), 1);
  assert.equal(await page.getByText(/Web sources/).count(), 0);

  const composer = page.getByPlaceholder('Ask Kuractus in this chat…');
  await composer.fill('Check current Python docs and create a comparison, chart, diagrams and interactive report.');
  await click(page.getByRole('button', { name: 'Send', exact: true }));
  for (const tool of ['web_search', 'web_fetch', 'create_artifact']) {
    const approvalResponse = page.waitForResponse(response => response.url().includes('/decision') && response.request().method() === 'POST');
    await page.getByText(tool, { exact: true }).first().waitFor();
    await click(page.getByRole('button', { name: 'Approve Execution' }));
    assert.ok((await approvalResponse).ok());
  }
  await page.getByRole('heading', { name: 'Concurrency comparison' }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Official docs' }).getAttribute('href'), 'https://docs.python.org/3/library/asyncio.html');
  await page.getByRole('table').first().waitFor();
  await page.locator('pre').filter({ hasText: 'async def fetch():' }).waitFor();
  assert.equal(await page.getByText('private browser reasoning fixture', { exact: false }).count(), 0);
  await page.getByRole('img', { name: 'Illustrative latency' }).waitFor();
  for (const name of ['Flowchart', 'Sequence diagram']) {
    const diagram = page.getByRole('img', { name, exact: true });
    await diagram.waitFor();
    await diagram.evaluate(img => img.decode());
  }
  await page.getByText('Diagram could not be rendered.').waitFor();
  await page.setViewportSize({ width: 700, height: 780 });
  await click(page.getByRole('button', { name: /Latency explorer/ }));
  const iframe = page.locator('iframe[title="Latency explorer"]');
  const frame = page.frameLocator('iframe[title="Latency explorer"]');
  await frame.getByRole('heading', { name: 'Latency dashboard' }).waitFor();
  assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
  const firstValue = frame.getByLabel('First value');
  await firstValue.fill('4');
  await frame.getByText('12', { exact: true }).waitFor();
  await click(frame.getByRole('button', { name: 'Sort by ms' }));
  assert.equal(await frame.locator('tbody tr').first().locator('td').first().textContent(), 'Coroutine');
  await frame.getByRole('searchbox').fill('Coroutine');
  await frame.getByRole('row', { name: 'Thread 8' }).waitFor({ state: 'hidden' });
  const isolated = await frame.locator('body').evaluate(() => {
    try {
      void parent.sessionStorage;
      return false;
    } catch (error) {
      return error.name === 'SecurityError' && window.origin === 'null' && !window.untrusted;
    }
  });
  assert.ok(isolated, 'The artifact must have an opaque origin and no access to the parent or model script execution');
  assert.equal(await frame.locator('img, iframe, a').count(), 0);

  await page.evaluate(() => localStorage.removeItem('aura-v7-chats'));
  await page.setViewportSize({ width: 1160, height: 850 });
  await page.reload();
  await click(page.getByRole('button', { name: /Open conversations for Browser acceptance/ }));
  await click(page.locator('.chat-thread-item').filter({ hasText: 'Explain a coroutine in a short Markdown answer' }));
  await page.getByRole('heading', { name: 'Concurrency comparison' }).waitFor();
  await click(page.getByRole('button', { name: /Latency explorer/ }));
  await frame.getByRole('heading', { name: 'Latency dashboard' }).waitFor();
  await click(page.getByRole('button', { name: 'Close artifact preview' }));
  await click(page.getByRole('button', { name: 'Run limits' }));
  await page.getByRole('checkbox', { name: 'Local models only' }).check();
  await page.keyboard.press('Escape');
  await composer.fill('Keep this local. Check current information only if permitted.');
  await click(page.getByRole('button', { name: 'Send', exact: true }));
  await page.getByText('Web Search blocked', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Approve Execution' }).count(), 0);
  assert.ok(!unexpected.some(url => url.includes('sandbox.invalid')));

  const fork = page.locator('.chat-message').filter({ has: page.getByRole('heading', { name: 'Coroutine basics' }) });
  await click(fork.getByRole('button', { name: 'Branch from here' }));
  await page.getByText('Branch of Explain a coroutine in a short Markdown answer.', { exact: true }).first().waitFor();
  await page.getByRole('heading', { name: 'Coroutine basics' }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Concurrency comparison' }).count(), 0);

  let sends = 0;
  await page.route('**/v1/chat', async (route) => {
    sends += 1;
    const committed = await route.fetch();
    assert.ok(committed.ok(), await committed.text());
    await route.abort('connectionreset');
  });
  await composer.fill('Recover this branch turn');
  await click(page.getByRole('button', { name: 'Send', exact: true }));
  await page.getByRole('heading', { name: 'Recovered branch response' }).waitFor();
  assert.equal(sends, 1);
  assert.equal(await page.getByText('Recover this branch turn', { exact: true }).count(), 1);
  console.log('Browser acceptance verified a real branch snapshot and recovery after losing the accepted POST response.');
  console.log('Mocked DeepSeek browser acceptance passed for Markdown, tables and code, tools and citations, charts and Mermaid, isolated artifact, reload, and local-only policy.');
} finally {
  await browser?.close();
  await stopServer();
  await rm(storage, { recursive: true, force: true });
}
