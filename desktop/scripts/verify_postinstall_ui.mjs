// Run against a disposable Windows install with WebView2 debugging on port 19437.
// The profile must have a seeded QA Project, an expected-session-ids.json file,
// and a QA connected folder pointing at its example-files directory.
import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const [profile, output] = process.argv.slice(2);
assert.ok(profile && output, 'Usage: node verify_postinstall_ui.mjs <QA root> <screenshot directory>');
const root = resolve(profile);
const expected = JSON.parse(await readFile(join(root, 'expected-session-ids.json'), 'utf8'));
const screenshots = resolve(output);
await mkdir(screenshots, { recursive: true });

async function waitFor(operation, description) {
  const deadline = Date.now() + 45_000;
  let last;
  do {
    try {
      const result = await operation();
      if (result) return result;
    } catch (error) {
      last = error;
    }
    await pause(200);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}${last ? ` (${last.message})` : ''}`);
}

const tab = await waitFor(async () => (await (await fetch('http://127.0.0.1:19437/json/list')).json())
  .find((item) => item.type === 'page' && item.url.includes('tauri.localhost')), 'the isolated WebView2 page');
const socket = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((ready, fail) => {
  socket.addEventListener('open', ready, { once: true });
  socket.addEventListener('error', fail, { once: true });
});
let sequence = 0;
const pending = new Map();
socket.addEventListener('message', ({ data }) => {
  const reply = JSON.parse(data);
  const command = pending.get(reply.id);
  if (!command) return;
  pending.delete(reply.id);
  if (reply.error) command.reject(new Error(reply.error.message));
  else command.resolve(reply.result);
});
function cdp(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}
const read = (fn, arg) => evaluate(`(${fn})(${JSON.stringify(arg) ?? ''})`);
const visible = (selector) => read((selector) => Boolean(document.querySelector(selector)?.getClientRects().length), selector);
const click = async (label, scope = 'body') => {
  await waitFor(() => read(({ label, scope }) => {
    const button = [...document.querySelectorAll(`${scope} button`)].find((button) => button.getClientRects().length && !button.disabled &&
      (button.getAttribute('aria-label') === label || button.title === label || button.textContent.trim() === label));
    button?.click();
    return Boolean(button);
  }, { label, scope }), label);
};
const api = (path, method = 'GET') => read(async ({ path, method }) => {
  const token = await window.__TAURI_INTERNALS__.invoke('desktop_api_token');
  const response = await fetch(`http://127.0.0.1:17890${path}`, { method, headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`API ${response.status} for ${path}`);
  return response.status === 204 ? null : response.json();
}, { path, method });
const viewport = async (width, height) => {
  await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await waitFor(() => read(([width, height]) => innerWidth === width && innerHeight === height, [width, height]), `${width} × ${height}`);
};
const shot = async (name) => {
  const result = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(join(screenshots, `${name}.png`), Buffer.from(result.data, 'base64'));
};
const nav = (name) => click(name, '.sidebar-nav--global');
const projectRow = 'Open QA project session in QA Project';

async function verifyComposer(width, height) {
  const measurements = await read(() => {
    const composer = document.querySelector('.chat-composer');
    const input = document.querySelector('.chat-composer__input-row textarea');
    const toolbar = document.querySelector('.chat-composer__toolbar');
    const bounds = composer.getBoundingClientRect();
    const controls = [...composer.querySelectorAll('button')];
    const overflows = controls.filter((control) => {
      const rect = control.getBoundingClientRect();
      return rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || rect.bottom > bounds.bottom + 1;
    });
    return { overflows: overflows.map((control) => control.getAttribute('aria-label')), overflow: toolbar.scrollWidth > toolbar.clientWidth + 1,
      usableInput: input.getBoundingClientRect().width, inputAboveToolbar: input.getBoundingClientRect().bottom <= toolbar.getBoundingClientRect().top };
  });
  assert.deepEqual(measurements.overflows, []);
  assert.equal(measurements.overflow, false);
  assert.equal(measurements.inputAboveToolbar, true);
  assert.ok(measurements.usableInput > 240, JSON.stringify(measurements));
  if (width === 980) {
    const inputHeight = () => read(() => document.querySelector('.chat-composer textarea').getBoundingClientRect().height);
    const setDraft = (text) => read((text) => {
      const input = document.querySelector('.chat-composer textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, text);
    const initial = await inputHeight();
    await setDraft('First line of the synthetic draft.\nSecond line.\nThird line.\nFourth line.');
    await waitFor(async () => (await inputHeight()) > initial + 15, 'composer textarea auto-growth');
    await setDraft('');
  }
  await shot(`composer-${width}x${height}`);
  await click('Message context', '.chat-composer__toolbar');
  const popup = await read(() => {
    const panel = document.querySelector('.composer-context-popover');
    const box = panel.getBoundingClientRect();
    return { portal: panel.parentElement === document.body, width: box.width, height: box.height,
      inViewport: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight,
      onTop: panel.contains(document.elementFromPoint(box.x + 25, box.y + 25)) };
  });
  assert.ok(popup.portal && popup.inViewport && popup.onTop && popup.width <= 375 && popup.height <= 345, JSON.stringify(popup));
  await shot(`context-${width}x${height}`);
  await click('Run limits', '.chat-composer__toolbar');
  assert.equal(await visible('.composer-context-popover'), false);
  assert.equal(await visible('.composer-limits-popover'), true);
  assert.equal(await read(() => {
    const panel = document.querySelector('.composer-limits-popover');
    const box = panel.getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight &&
      panel.contains(document.elementFromPoint(box.x + 25, box.y + 25));
  }), true);
  if (width === 980) await shot('run-limits-980x680');
  await read(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  assert.equal(await visible('.composer-limits-popover'), false);
  console.log(`${width}×${height}: composer controls fit and popovers are on top inside the viewport`);
}

try {
  await waitFor(() => read(() => !!document.querySelector('.sidebar-nav--global') && sessionStorage.getItem('aura:desktop-awaiting-api-ready') !== '1'), 'ready application');
  const sessions = await api('/v1/sessions');
  assert.ok(expected.every((id) => sessions.some((session) => session.id === id)), 'Refusing to modify a profile without the expected QA sessions.');
  await viewport(1440, 900);
  await nav('Conversation');
  await waitFor(() => visible('.conversation-v16__thread-open'), 'session list');
  const before = new Set(sessions.map(({ id }) => id));
  await click('New conversation', '.conversation-v16');
  const created = await waitFor(async () => (await api('/v1/sessions')).find((session) => !before.has(session.id) && session.title === 'New conversation'), 'standalone session creation');
  assert.equal(created.project_name, null);
  await waitFor(() => read(() => document.querySelector('.chat-empty-thread strong')?.textContent === 'Start a conversation'), 'standalone empty state');
  assert.equal(await read(() => {
    const list = document.querySelector('.conversation-v16__all-projects').getBoundingClientRect();
    const pane = document.querySelector('.project-chat-workspace').getBoundingClientRect();
    const heading = document.querySelector('.conversation-v16__all-heading-copy').getBoundingClientRect();
    const create = document.querySelector('.conversation-v16__new');
    return list.right <= pane.left + 1 && Math.abs(list.top - pane.top) < 2 && Math.abs(list.height - pane.height) < 2 &&
      heading.right <= create.getBoundingClientRect().left && create.getBoundingClientRect().width <= 36 &&
      create.textContent.trim() === '' && create.title === 'New conversation' &&
      !document.querySelector('.conversation-v16__notes-toggle');
  }), true, 'Desktop master and detail must be aligned side by side.');
  await shot('conversation-master-detail-1440x900');
  await viewport(980, 680);
  assert.equal(await visible('.conversation-v16__all-projects'), false);
  assert.equal(await visible('.project-chat-workspace'), true);
  await click('Conversations', '.conversation-v16__header');
  assert.equal(await visible('.project-chat-workspace'), false);
  assert.equal(await visible('.conversation-v16__all-projects'), true);
  await viewport(650, 680);
  assert.equal(await read(() => document.querySelector('.conversation-v16__new').textContent.trim()), '');
  assert.equal(await visible('.conversation-v16__new'), true);
  await viewport(980, 680);
  await click(projectRow, '.conversation-v16');
  await waitFor(() => read(() => document.querySelector('.chat-thread__intro h2')?.textContent === 'QA project session'), 'selected project chat');
  await api(`/v1/sessions/${created.id}`, 'DELETE');
  for (const [width, height] of [[1440, 900], [1280, 720], [1024, 768], [980, 680]]) {
    await viewport(width, height);
    await verifyComposer(width, height);
  }

  const fixtures = ['sample.txt', 'sample.md', 'paper.pdf', 'document.docx', 'sheet.xlsx', 'slides.pptx', 'unknown.custom'];
  const examples = join(root, 'example-files');
  const run = Date.now().toString(36);
  for (const fixture of fixtures) {
    const name = `UX Library ${run} ${fixture}`;
    const source = join(examples, name);
    await copyFile(join(examples, `QA ${fixture}`), source);
    const fixtureBytes = await readFile(source);
    await nav('Library');
    await click('Open', '.folder-connection-card');
    await click(`Open ${name}`, '.explorer-list-body');
    await click('Copy to Library', '.file-preview-header');
    const stored = await waitFor(async () => (await api('/v1/workspace/library')).find((item) => item.file_name === name), `Library reference for ${name}`);
    await rename(source, `${source}.held`);
    await nav('Library');
    await click('Reference', '.library-collections');
    const row = `.library-item[data-library-item-id="${stored.id}"]`;
    await waitFor(() => visible(`${row} .library-item__open`), name);
    const savedScroll = await read((row) => {
      const main = document.querySelector('main.workspace');
      main.scrollTop = Math.min(230, main.scrollHeight - main.clientHeight);
      const y = main.scrollTop;
      document.querySelector(`${row} .library-item__open`).click();
      return y;
    }, row);
    await waitFor(() => visible('.file-preview-back'), 'Library back button');
    if (fixture.endsWith('.custom')) {
      assert.equal(await visible('.file-preview-unsupported button'), false);
      assert.equal(await read(() => document.querySelector('.file-preview-unsupported')?.textContent.includes('Kuractus cannot open this file type.')), true);
    } else {
      await click(fixture.endsWith('.pdf') ? 'Open in Windows' : 'Open file', '.file-preview-view');
      const namedCopy = join(root, 'profile', 'Local', 'Kuractus', 'library-open', stored.id, name);
      await waitFor(() => readFile(namedCopy), `Windows open file materialization for ${name}`);
      assert.deepEqual(await readFile(namedCopy), fixtureBytes, 'Opening must use bytes stored in the Library copy.');
      await pause(800);
      assert.equal(await read(() => document.body.innerText.includes('Could not open Library file')), false);
    }
    if (fixture === 'sample.txt') await shot('library-preview-back-980x680');
    await click('Back to Library', '.file-preview-header');
    assert.ok(await visible(`${row}.is-search-focused`));
    assert.equal(await read(() => document.querySelector('.library-collections .is-active').textContent), 'Reference');
    assert.equal(await read((row) => document.querySelector(`${row} .library-item__open`) === document.activeElement, row), true);
    assert.equal(await read(() => document.querySelector('main.workspace').scrollTop), savedScroll);
    console.log(`Library verified: ${name}`);
  }
} finally {
  socket.close();
}
