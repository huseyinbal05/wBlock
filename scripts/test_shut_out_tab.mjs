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
  const browser = {
    runtime: {
      onMessage: event(), onInstalled: event(), onStartup: event(),
      sendNativeMessage: async () => ({ ok: true, rules: [], userScripts: [] })
    },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    tabs: {
      query: async () => [],
      get: async id => ({ id, url: 'https://example.com/' }),
      sendMessage: async () => { if (!probe) throw new Error('Could not establish connection'); return probe; },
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
  const updated = async (tab, changeInfo) => {
    for (const listener of browser.tabs.onUpdated.listeners) listener(tab.id, changeInfo, tab);
    await settle();
  };
  const remove = async tabId => {
    for (const listener of browser.tabs.onRemoved.listeners) listener(tabId);
    await settle();
  };
  const initFrame = async tab => {
    const fn = browser.runtime.onMessage.listeners[0];
    await new Promise(resolve => fn({ type: 'InitContentScript' }, { url: tab.url, frameId: 0, tab }, resolve));
    await settle();
  };
  return { created, removed, complete, updated, remove, initFrame };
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
    // Reusing a closed replacement tab ID does not permanently blacklist its origin.
    const page = load(file);
    await settle();
    await page.complete(tab);
    assert.equal(page.created.length, 1);
    await page.remove(101);
    await page.complete({ ...tab, id: 101 });
    assert.equal(page.created.length, 2, `${file}: tabs.onRemoved clears replacementTabs so reused tab IDs are not misclassified`);
  }
  {
    // SPA URL changes must not wipe contentScriptSeenByTab; status=loading does.
    const page = load(file);
    await settle();
    await page.initFrame(tab);
    await page.updated({ ...tab, url: 'https://example.com/spa' }, { url: 'https://example.com/spa' });
    await page.complete({ ...tab, url: 'https://example.com/spa' });
    assert.equal(page.created.length, 0, `${file}: SPA url update preserves contentScriptSeenByTab`);
    await page.updated({ ...tab, url: 'https://example.com/next' }, { status: 'loading' });
    await page.complete({ ...tab, url: 'https://example.com/next' });
    assert.equal(page.created.length, 1, `${file}: status=loading clears contentScriptSeenByTab`);
  }
}

console.log('All shut-out tab checks passed');
