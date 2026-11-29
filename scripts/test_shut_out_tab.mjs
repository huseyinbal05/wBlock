// Run: node scripts/test_shut_out_tab.mjs
// Safari shuts the extension out of the tab it shows after a profile switch
// or a switch into or out of Private Browsing.
// That page moves to a new tab, but a replacement never moves again.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); } });
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
};

const load = (file, { probe = null, allowed = true, refused = true } = {}) => {
  const created = [];
  const removed = [];
  const sentMessages = [];
  let messageListener = null;
  const browser = {
    runtime: {
      onMessage: { addListener(fn) { messageListener = fn; } }, onInstalled: event(), onStartup: event(),
      sendNativeMessage: async () => ({ ok: true, rules: [], userScripts: [] })
    },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    tabs: {
      query: async () => [],
      get: async id => ({ id, url: 'https://example.com/' }),
      sendMessage: async (_tabId, msg) => { sentMessages.push(msg); if (!probe) throw new Error('Could not establish connection'); return probe; },
      create: async props => { created.push(props); return { id: 100 + created.length, ...props }; },
      remove: async id => { removed.push(id); },
      onUpdated: event(), onActivated: event(), onCreated: event(), onRemoved: event()
    },
    permissions: { contains: async () => allowed },
    scripting: {
      executeScript: async () => {
        if (refused) throw new Error('Invalid call to scripting.executeScript(). Could not execute script on this tab.');
        return [{ result: true }];
      }
    },
    action: {
      enable: async () => {}, disable: async () => {}, setIcon: async () => {}, setPopup: async () => {},
      setTitle: async () => {}, setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}
    },
    i18n: { getMessage: () => '' }
  };
  new Function('browser', 'window', 'self', readFileSync(new URL(file, root), 'utf8'))(browser, globalThis, globalThis);
  const complete = async tab => {
    for (const listener of browser.tabs.onUpdated.listeners) listener(tab.id, { status: 'complete' }, tab);
    await settle();
  };
  const loading = tab => {
    for (const listener of browser.tabs.onUpdated.listeners) listener(tab.id, { status: 'loading' }, tab);
  };
  const notifyTopFrame = async (tab, msg = { type: 'InitContentScript' }) => {
    if (messageListener) messageListener(msg, { tab, frameId: 0, url: tab.url }, () => {});
    await settle();
  };
  return { created, removed, sentMessages, complete, loading, notifyTopFrame };
};

const tab = { id: 7, index: 2, active: true, windowId: 1, url: 'https://example.com/page' };

for (const file of ['extension-src/background.js', 'wBlock Scripts (iOS)/Resources/background.js']) {
  {
    const page = load(file);
    await settle();
    await page.complete(tab);
    assert.deepEqual(page.created, [{ url: tab.url, index: 3, active: true, windowId: 1 }], `${file}: a shut-out page moves to a new tab`);
    assert.deepEqual(page.removed, [7], `${file}: the shut-out tab closes`);
    await page.complete({ ...tab, id: 8 });
    assert.equal(page.created.length, 2, `${file}: the tab shut out by a later switch moves too`);
    await page.complete({ ...tab, id: 102 });
    assert.equal(page.created.length, 2, `${file}: a replacement that is shut out too stays put`);
    await page.complete({ ...tab, id: 9 });
    assert.equal(page.created.length, 2, `${file}: a site Safari refuses for good is left alone`);
    await page.complete({ ...tab, id: 10, url: 'https://other.example/' });
    assert.equal(page.created.length, 3, `${file}: other sites still move`);
  }
  for (const [label, options] of [
    ['content scripts answered', { probe: { ok: true } }],
    ['site not allowed', { allowed: false }],
    ['executeScript accepted', { refused: false }]
  ]) {
    const page = load(file, options);
    await settle();
    await page.complete(tab);
    assert.equal(page.created.length + page.removed.length, 0, `${file}: ${label} leaves the tab alone`);
  }
  {
    const page = load(file);
    await settle();
    await page.complete({ ...tab, url: 'about:blank' });
    assert.equal(page.created.length, 0, `${file}: non-web pages are left alone`);
  }
  {
    const page = load(file);
    await settle();
    await page.complete({ ...tab, incognito: true, windowId: 9 });
    assert.deepEqual(page.created, [{ url: tab.url, index: 3, active: true, windowId: 9 }], `${file}: a shut-out private tab reopens in its own private window`);
  }
  {
    const page = load(file);
    await settle();
    await page.notifyTopFrame(tab);
    await page.complete(tab);
    assert.equal(page.sentMessages.filter(m => m?.type === 'wblock:pageSupportProbe').length, 0,
      `${file}: active top-frame content script skips redundant pageSupportProbe`);
    assert.equal(page.created.length, 0, `${file}: tab with top-frame message is not replaced`);
    page.loading(tab);
    await page.notifyTopFrame(tab, { action: 'wblock:getCleanURL', url: tab.url });
    await page.complete(tab);
    assert.equal(page.sentMessages.filter(m => m?.type === 'wblock:pageSupportProbe').length, 1,
      `${file}: status: loading clears top-frame activity and late non-init messages do not suppress probe`);
    assert.equal(page.created.length, 1, `${file}: shut-out reload after loading replaces the tab`);
  }
}

console.log('All shut-out tab checks passed');
