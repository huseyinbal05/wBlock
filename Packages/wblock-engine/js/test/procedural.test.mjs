import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const SRC = readFileSync(new URL('../procedural.js', import.meta.url), 'utf8');

// Loads procedural.js into a fresh jsdom window so its globals are the page's globals.
const setup = (html, url = 'https://example.com/') => {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  dom.window.eval(SRC);
  const { document } = dom.window;
  return { dom, document, api: dom.window.wbeProcedural, win: dom.window };
};

const op = (type, arg) => ({ type, arg });
const filt = (selector, action) => JSON.stringify(action ? { selector, action } : { selector });
const act = (type, arg) => (arg === undefined ? { type } : { type, arg });

const isHidden = (win, el) => win.getComputedStyle(el).display === 'none';
const isMarked = (el) => [...el.attributes].some((a) => a.name.startsWith('data-wbe-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('css-selector', () => {
  test('first operator hides matches through a generated attribute, not inline style', () => {
    const { document, api, win } = setup('<div id="a" class="ad"></div><div id="b"></div>');
    api.apply([filt([op('css-selector', '.ad')])]);
    const a = document.getElementById('a');
    assert.equal(isHidden(win, a), true);
    assert.equal(a.getAttribute('style'), null);
    assert.equal(isHidden(win, document.getElementById('b')), false);
    assert.equal(document.querySelectorAll('style').length, 1);
  });

  test('leading space is a descendant search from the previous operator', () => {
    const { document, api, win } = setup(
      '<div class="box" id="x"><span class="t" id="in">hi</span></div><span class="t" id="out">hi</span>',
    );
    api.apply([filt([op('css-selector', '.box'), op('has-text', 'hi'), op('css-selector', ' .t')])]);
    assert.equal(isHidden(win, document.getElementById('in')), true);
    assert.equal(isHidden(win, document.getElementById('out')), false);
    assert.equal(isHidden(win, document.getElementById('x')), false);
  });

  test('leading > selects children of the previous match', () => {
    const { document, api, win } = setup(
      '<div class="box"><p id="child"></p><section><p id="grand"></p></section></div>',
    );
    api.apply([filt([op('css-selector', '.box'), op('css-selector', '> p')])]);
    assert.equal(isHidden(win, document.getElementById('child')), true);
    assert.equal(isHidden(win, document.getElementById('grand')), false);
  });

  test('leading + selects only the next element sibling', () => {
    const { document, api, win } = setup(
      '<h2 id="h">x</h2><p id="next"></p><p id="later"></p>',
    );
    api.apply([filt([op('css-selector', 'h2'), op('css-selector', '+ p')])]);
    assert.equal(isHidden(win, document.getElementById('next')), true);
    assert.equal(isHidden(win, document.getElementById('later')), false);
  });

  test('leading ~ selects following siblings only', () => {
    const { document, api, win } = setup(
      '<div id="before" class="c"></div><h2 id="h">x</h2><div id="after" class="c"></div>',
    );
    api.apply([filt([op('css-selector', 'h2'), op('css-selector', '~ .c')])]);
    assert.equal(isHidden(win, document.getElementById('after')), true);
    assert.equal(isHidden(win, document.getElementById('before')), false);
  });

  test('an invalid selector disables only that filter', () => {
    const { document, api, win } = setup('<div id="a" class="ad"></div>');
    api.apply([filt([op('css-selector', '[[[')]), filt([op('css-selector', '.ad')])]);
    assert.equal(isHidden(win, document.getElementById('a')), true);
  });
});

describe('has-text', () => {
  const html = '<p id="hit">Anzeige hier</p><p id="miss">Nachricht</p>';

  test('plain text is a substring match', () => {
    const { document, api, win } = setup(html);
    api.apply([filt([op('css-selector', 'p'), op('has-text', 'Anzeige')])]);
    assert.equal(isHidden(win, document.getElementById('hit')), true);
    assert.equal(isHidden(win, document.getElementById('miss')), false);
  });

  test('regex literal with flags', () => {
    const { document, api, win } = setup(html);
    api.apply([filt([op('css-selector', 'p'), op('has-text', '/ANZEIGE/i')])]);
    assert.equal(isHidden(win, document.getElementById('hit')), true);
    assert.equal(isHidden(win, document.getElementById('miss')), false);
  });

  test('regex alternation', () => {
    const { document, api, win } = setup('<p id="a">Info</p><p id="b">Hallo</p>');
    api.apply([filt([op('css-selector', 'p'), op('has-text', '/Anzeige|Info/')])]);
    assert.equal(isHidden(win, document.getElementById('a')), true);
    assert.equal(isHidden(win, document.getElementById('b')), false);
  });

  test('brackets in plain text are literal', () => {
    const { document, api, win } = setup('<div id="a">x [Anzeige] y</div><div id="b">Anzeige</div>');
    api.apply([filt([op('css-selector', 'div'), op('has-text', '[Anzeige]')])]);
    assert.equal(isHidden(win, document.getElementById('a')), true);
    assert.equal(isHidden(win, document.getElementById('b')), false);
  });

  test('an invalid regex drops only that filter', () => {
    const { document, api, win } = setup('<p id="a">x</p>');
    api.apply([filt([op('css-selector', 'p'), op('has-text', '/(/')]), filt([op('css-selector', 'p')])]);
    assert.equal(isHidden(win, document.getElementById('a')), true);
  });

  test('lazy whole-document pre-check skips unmatched large sets without false negatives', () => {
    const rows = Array.from({ length: 36 }, (_, i) => `<div class="row" id="r${i}"><b>Row</b> <i>${i}</i></div>`).join('');
    const { document, api, win } = setup(rows);
    const desc = Object.getOwnPropertyDescriptor(win.Node.prototype, 'textContent');
    let docTextReads = 0;
    Object.defineProperty(document.documentElement, 'textContent', {
      configurable: true,
      get() {
        docTextReads++;
        return desc.get.call(this);
      },
    });
    let rowTextReads = 0;
    for (const el of document.querySelectorAll('.row')) {
      Object.defineProperty(el, 'textContent', {
        configurable: true,
        get() {
          rowTextReads++;
          return desc.get.call(this);
        },
      });
    }
    let wildcardQueries = 0;
    const realQsa = document.querySelectorAll.bind(document);
    document.querySelectorAll = (sel) => {
      if (sel === '*') wildcardQueries++;
      return realQsa(sel);
    };

    api.apply([
      filt([op('css-selector', '.row'), op('has-text', 'Sponsored')]),
      filt([op('css-selector', '.row'), op('has-text', '/Promoted/i')]),
      filt([op('css-selector', 'div.row'), op('has-text', 'OtherA')]),
      filt([op('css-selector', 'div.row'), op('has-text', '/OtherB/i')]),
      filt([op('has-text', 'MissingGlobal')]),
    ], { observe: false });
    assert.equal(docTextReads, 1);
    assert.equal(rowTextReads, 0);
    assert.equal(wildcardQueries, 0);
    assert.equal(isMarked(document.getElementById('r0')), false);

    // Fewer than 4 non-wildcard filters (realistic SPA case): do not read documentElement.textContent
    const few = setup(Array.from({ length: 40 }, (_, i) => `<div class="few"><b>Row</b> <i>${i}</i></div>`).join(''));
    const fewDesc = Object.getOwnPropertyDescriptor(few.win.Node.prototype, 'textContent');
    let fewDocReads = 0;
    Object.defineProperty(few.document.documentElement, 'textContent', {
      configurable: true,
      get() {
        fewDocReads++;
        return fewDesc.get.call(this);
      },
    });
    few.api.apply([
      filt([op('css-selector', '.few'), op('has-text', 'Sponsored')]),
      filt([op('css-selector', '.few'), op('has-text', '/Promoted/i')]),
    ], { observe: false });
    assert.equal(fewDocReads, 0);

    // Boundary regexes and :shadow() are never skipped even when light-DOM docText is populated
    const edge = setup(`<p id="p1">Ad</p><p id="p2">s</p>${'<p>pad</p>'.repeat(15)}<div id="host"></div>`);
    const shadow = edge.document.getElementById('host').attachShadow({ mode: 'open' });
    shadow.innerHTML = '<span id="sh">ShadowAd</span>';
    const edgeDesc = Object.getOwnPropertyDescriptor(edge.win.Node.prototype, 'textContent');
    let edgeDocReads = 0;
    Object.defineProperty(edge.document.documentElement, 'textContent', {
      configurable: true,
      get() {
        edgeDocReads++;
        return edgeDesc.get.call(this);
      },
    });
    for (const pat of ['/\\bAd\\b/', '/^Ad$/', '/Ad(?!s)/']) {
      edge.api.apply([
        filt([op('has-text', 'TriggerDocText')]),
        filt([op('css-selector', 'p'), op('has-text', pat)]),
        filt([op('css-selector', '#host'), op('shadow', 'span'), op('has-text', 'ShadowAd')]),
      ], { observe: false });
      assert.equal(isMarked(edge.document.getElementById('p1')), true, pat);
      assert.equal(isMarked(edge.document.getElementById('p2')), false, pat);
      assert.equal(isMarked(shadow.getElementById('sh')), true, pat);
    }
    assert.equal(edgeDocReads, 3);
  });

  test('merges compatible same-selector has-text filters while isolating invalid, boundary, and backreference regexes', () => {
    const safeRows = Array.from({ length: 36 }, (_, i) => `<div class="safe" id="sf${i}"><b>x</b><i>${i}</i></div>`).join('');
    const { document, api, win } = setup(
      '<div class="item" id="i1">Buy Now</div>'
      + '<div class="item" id="i2"><span>PROMOTED</span></div>'
      + '<div class="item" id="i3">foo foo</div>'
      + '<div class="item" id="i4">Clean</div>'
      + '<div class="merged" id="m1">Alpha</div>'
      + '<div class="merged" id="m2">Other</div>'
      + '<span id="w1">WildB</span>'
      + safeRows,
    );
    const qsaCounts = new Map();
    const realQsa = document.querySelectorAll.bind(document);
    document.querySelectorAll = (sel) => {
      qsaCounts.set(sel, (qsaCounts.get(sel) || 0) + 1);
      return realQsa(sel);
    };
    let arrayFromCalls = 0;
    const origFrom = win.Array.from;
    win.Array.from = function (...args) {
      arrayFromCalls++;
      return origFrom.apply(this, args);
    };
    const desc = Object.getOwnPropertyDescriptor(win.Node.prototype, 'textContent');
    let docTextReads = 0;
    Object.defineProperty(document.documentElement, 'textContent', {
      configurable: true,
      get() {
        docTextReads++;
        return desc.get.call(this);
      },
    });

    api.apply([
      filt([op('css-selector', '.item'), op('has-text', 'Buy')]),
      filt([op('css-selector', '.item'), op('has-text', 'Sponsored')]),
      filt([op('css-selector', '.item'), op('has-text', '/promoted/i')]),
      filt([op('css-selector', '.item'), op('has-text', '/(/i')]),
      filt([op('css-selector', '.item'), op('has-text', '/(\\w+) \\1/')]),
      filt([op('css-selector', '.merged'), op('has-text', 'Alpha')]),
      filt([op('css-selector', '.merged'), op('has-text', 'Gamma')]),
      filt([op('has-text', 'WildA')]),
      filt([op('has-text', 'WildB')]),
    ], { observe: false });

    assert.equal(isMarked(document.getElementById('i1')), true);
    assert.equal(isMarked(document.getElementById('i2')), true);
    assert.equal(isMarked(document.getElementById('i3')), true);
    assert.equal(isMarked(document.getElementById('i4')), false);
    assert.equal(isMarked(document.getElementById('m1')), true);
    assert.equal(isMarked(document.getElementById('m2')), false);
    assert.equal(isMarked(document.getElementById('w1')), true);
    // Two .merged filters merged into 1 single-use filter: 1 query, no Array.from cache
    assert.equal(qsaCounts.get('.merged'), 1);
    assert.equal(arrayFromCalls, 2); // .item and wildcard *; 0 for .merged

    // Boundary regex on .safe must not disable docText pre-check for safe buckets
    docTextReads = 0;
    api.apply([
      filt([op('css-selector', '.safe'), op('has-text', 'MissingA')]),
      filt([op('css-selector', '.safe'), op('has-text', 'MissingB')]),
      filt([op('css-selector', '.safe'), op('has-text', '/MissingC/i')]),
      filt([op('css-selector', 'div.safe'), op('has-text', 'MissingD')]),
      filt([op('css-selector', 'div.safe'), op('has-text', '/MissingE/i')]),
      filt([op('css-selector', '.safe'), op('has-text', '/^MissingBoundary$/')]),
    ], { observe: false });
    assert.equal(docTextReads, 1);
  });
});

describe('matches-attr', () => {
  test('name-only regex', () => {
    const { document, api, win } = setup('<a id="a" data-ref="1"></a><a id="b" title="x"></a>');
    api.apply([filt([op('css-selector', 'a'), op('matches-attr', '/-h?ref/')])]);
    assert.equal(isHidden(win, document.getElementById('a')), true);
    assert.equal(isHidden(win, document.getElementById('b')), false);
  });

  test('name=value is exact on both sides', () => {
    const { document, api, win } = setup(
      '<div id="a" role="dialog"></div><div id="b" role="dialog-x"></div><div id="c" role="menu"></div>',
    );
    api.apply([filt([op('css-selector', 'div'), op('matches-attr', 'role=dialog')])]);
    assert.equal(isHidden(win, document.getElementById('a')), true);
    assert.equal(isHidden(win, document.getElementById('b')), false);
    assert.equal(isHidden(win, document.getElementById('c')), false);
  });

  test('a fully quoted name=value argument, as uBO reads it', () => {
    for (const arg of ['"role=dialog"', '"role"="dialog"', 'role="dialog"']) {
      const { document, api, win } = setup('<div id="a" role="dialog"></div><div id="b" role="menu"></div>');
      api.apply([filt([op('css-selector', 'div'), op('matches-attr', arg)])]);
      assert.equal(isHidden(win, document.getElementById('a')), true, arg);
      assert.equal(isHidden(win, document.getElementById('b')), false, arg);
    }
  });

  test('value regex', () => {
    const { document, api, win } = setup('<div id="a" data-x="v9"></div><div id="b" data-x="w"></div>');
    api.apply([filt([op('css-selector', 'div'), op('matches-attr', 'data-x=/^v\\d$/')])]);
    assert.equal(isHidden(win, document.getElementById('a')), true);
    assert.equal(isHidden(win, document.getElementById('b')), false);
  });
});

describe('matches-css', () => {
  test('exact value and regex value on computed style', () => {
    const { document, api } = setup(
      '<div id="a" style="display: none"></div><div id="b" style="display: block"></div>',
    );
    api.apply([filt([op('css-selector', 'div'), op('matches-css', 'display: none')])]);
    assert.equal(isMarked(document.getElementById('a')), true);
    assert.equal(isMarked(document.getElementById('b')), false);
    api.apply([filt([op('css-selector', 'div'), op('matches-css', 'display: /^blo/')])]);
    assert.equal(isMarked(document.getElementById('a')), false);
    assert.equal(isMarked(document.getElementById('b')), true);
  });

  test('exact value does not match a substring', () => {
    const { document, api } = setup('<div id="a" style="display: block"></div>');
    api.apply([filt([op('css-selector', 'div'), op('matches-css', 'display: bloc')])]);
    assert.equal(isMarked(document.getElementById('a')), false);
  });

  test('matches-css-before reads the ::before pseudo element', () => {
    const { document, api, win } = setup(
      '<div id="a"></div><div id="b"></div>',
    );
    const real = win.getComputedStyle;
    win.getComputedStyle = (el, pseudo) => {
      if (pseudo !== '::before') return real(el, pseudo);
      return { getPropertyValue: (n) => (el.id === 'a' && n === 'content' ? '"Anzeige"' : '') };
    };
    for (const [type, arg] of [['matches-css-before', 'content:/Anzeige/i'], ['matches-css', 'before, content:/Anzeige/i']]) {
      api.apply([filt([op('css-selector', 'div'), op(type, arg)])]);
      assert.equal(isMarked(document.getElementById('a')), true, arg);
      assert.equal(isMarked(document.getElementById('b')), false, arg);
    }
  });

  test('matches-css-after reads the ::after pseudo element', () => {
    const { document, api, win } = setup('<div id="a"></div>');
    const real = win.getComputedStyle;
    const seen = [];
    win.getComputedStyle = (el, pseudo) => {
      if (pseudo !== '::after') return real(el, pseudo);
      seen.push(pseudo);
      return { getPropertyValue: () => 'x' };
    };
    api.apply([filt([op('css-selector', 'div'), op('matches-css-after', 'content: x')])]);
    assert.deepEqual(seen, ['::after']);
    assert.equal(isMarked(document.getElementById('a')), true);
  });

  test('caches getComputedStyle per element and pseudo within a pass', () => {
    const { document, api, win } = setup('<div id="a" style="display: block; color: red"></div>');
    const real = win.getComputedStyle.bind(win);
    let calls = 0;
    win.getComputedStyle = (el, pseudo) => {
      if (el.id === 'a' && pseudo == null) calls++;
      return real(el, pseudo);
    };
    api.apply([
      filt([op('css-selector', 'div'), op('matches-css', 'display: block'), op('matches-css', 'color: rgb(255, 0, 0)')]),
      filt([op('css-selector', 'div'), op('matches-css', 'display: block')]),
    ], { observe: false });
    assert.equal(calls, 1);
    assert.equal(isMarked(document.getElementById('a')), true);
  });
});

describe('matches-path', () => {
  const url = 'https://example.com/marketplace?tab=1';

  test('applies the chain only when the path matches', () => {
    const on = setup('<div id="a"></div>', url);
    on.api.apply([filt([op('matches-path', '/marketplace'), op('css-selector', 'div')])]);
    assert.equal(isHidden(on.win, on.document.getElementById('a')), true);

    const off = setup('<div id="a"></div>', url);
    off.api.apply([filt([op('matches-path', '/feed'), op('css-selector', 'div')])]);
    assert.equal(isHidden(off.win, off.document.getElementById('a')), false);
  });

  test('matches the query string too', () => {
    const { document, api, win } = setup('<div id="a"></div>', url);
    api.apply([filt([op('matches-path', '/marketplace?tab=1'), op('css-selector', 'div')])]);
    assert.equal(isHidden(win, document.getElementById('a')), true);
  });

  test('skips DOM queries on non-matching paths and queries the CSS selector directly when matching', () => {
    const queries = [];
    const track = (document) => {
      const real = document.querySelectorAll.bind(document);
      document.querySelectorAll = (sel) => {
        queries.push(sel);
        return real(sel);
      };
    };

    const off = setup('<div class="ad" id="a">Ad</div><p>Body</p>', url);
    track(off.document);
    off.api.apply([filt([op('matches-path', '/feed'), op('css-selector', '.ad'), op('has-text', 'Ad')])], { observe: false });
    assert.deepEqual(queries, []);
    assert.equal(isHidden(off.win, off.document.getElementById('a')), false);

    queries.length = 0;
    const on = setup('<div class="ad" id="a">Ad</div><p>Body</p>', url);
    track(on.document);
    on.api.apply([filt([op('matches-path', '/marketplace'), op('css-selector', '.ad'), op('has-text', 'Ad')])], { observe: false });
    assert.deepEqual(queries, ['.ad']);
    assert.equal(isHidden(on.win, on.document.getElementById('a')), true);
  });

  test('skips XPath and wildcard scans when leading matches-path does not match, and evaluates XPath directly when matching', () => {
    const run = (path) => {
      const { document, api, win } = setup('<div id="w"><strong id="s">VPN</strong></div>', url);
      const qsa = [];
      let evals = 0;
      const realQsa = document.querySelectorAll.bind(document);
      const realEval = document.evaluate.bind(document);
      document.querySelectorAll = (sel) => { qsa.push(sel); return realQsa(sel); };
      document.evaluate = (...args) => { evals++; return realEval(...args); };
      api.apply([filt([op('matches-path', path), op('xpath', '//strong[contains(text(),"VPN")]/..')])], { observe: false });
      return { qsa, evals, hidden: isHidden(win, document.getElementById('w')) };
    };

    assert.deepEqual(run('/feed'), { qsa: [], evals: 0, hidden: false });
    assert.deepEqual(run('/marketplace'), { qsa: [], evals: 1, hidden: true });
  });
});

describe('min-text-length', () => {
  test('keeps elements whose text is long enough', () => {
    const { document, api, win } = setup('<div id="short">abc</div><div id="long">abcdefghij</div>');
    api.apply([filt([op('css-selector', 'div'), op('min-text-length', '5')])]);
    assert.equal(isHidden(win, document.getElementById('long')), true);
    assert.equal(isHidden(win, document.getElementById('short')), false);
  });

  test('a non-integer argument drops the filter', () => {
    const { document, api, win } = setup('<div id="a">abc</div>');
    api.apply([filt([op('css-selector', 'div'), op('min-text-length', 'abc')])]);
    assert.equal(isHidden(win, document.getElementById('a')), false);
  });
});

describe('upward', () => {
  const html = '<div id="l2"><div id="l1"><a id="target">x</a></div></div>';

  test('integer climbs that many parents', () => {
    const { document, api, win } = setup(html);
    api.apply([filt([op('css-selector', '#target'), op('upward', '2')])]);
    assert.equal(isHidden(win, document.getElementById('l2')), true);
    assert.equal(isHidden(win, document.getElementById('l1')), false);
    assert.equal(isHidden(win, document.getElementById('target')), false);
  });

  test('climbing past the root yields nothing', () => {
    const { document, api, win } = setup(html);
    api.apply([filt([op('css-selector', '#target'), op('upward', '50')])]);
    assert.equal(isMarked(document.getElementById('l2')), false);
    assert.equal(isHidden(win, document.getElementById('l2')), false);
  });

  test('out-of-range integer drops the filter', () => {
    const { document, api } = setup(html);
    api.apply([filt([op('css-selector', '#target'), op('upward', '0')])]);
    assert.equal(isMarked(document.getElementById('l1')), false);
    assert.equal(isMarked(document.getElementById('l2')), false);
  });

  test('selector finds the nearest ancestor from the parent', () => {
    const { document, api, win } = setup(
      '<section class="wrap" id="w"><div><p id="target">x</p></div></section>',
    );
    api.apply([filt([op('css-selector', '#target'), op('upward', 'section.wrap')])]);
    assert.equal(isHidden(win, document.getElementById('w')), true);
  });
});

describe('xpath', () => {
  test('absolute expression as the first operator', () => {
    const { document, api, win } = setup(
      '<div id="x3"><div id="x2"><div id="x1"><strong>VPN</strong></div></div></div>',
    );
    api.apply([filt([op('xpath', '//strong[contains(text(),"VPN")]/../../..')])]);
    assert.equal(isHidden(win, document.getElementById('x3')), true);
    assert.equal(isHidden(win, document.getElementById('x1')), false);
  });

  test('relative expression evaluated per element in a chain', () => {
    const { document, api, win } = setup(
      '<section id="w"><div><p id="p">Ad</p></div></section><section id="o"><p>News</p></section>',
    );
    api.apply([filt([op('css-selector', 'p'), op('has-text', 'Ad'), op('xpath', '../..')])]);
    assert.equal(isHidden(win, document.getElementById('w')), true);
    assert.equal(isHidden(win, document.getElementById('o')), false);
  });

  test('a quoted expression is unquoted', () => {
    const { document, api, win } = setup('<div id="w"><div id="s"><span>VPN</span></div></div>');
    api.apply([filt([op('xpath', `'//span[contains(text(),"VPN")]/..'`)])]);
    assert.equal(isHidden(win, document.getElementById('s')), true);
    assert.equal(isHidden(win, document.getElementById('w')), false);
  });
});

describe('actions', () => {
  test('remove detaches matches', () => {
    const { document, api } = setup('<div class="banner" id="a"></div><div id="b"></div>');
    api.apply([filt([op('css-selector', '.banner')], act('remove'))]);
    assert.equal(document.getElementById('a'), null);
    assert.ok(document.getElementById('b'));
  });

  test('style adds a rule and marks the element', () => {
    const { document, api, win } = setup('<div id="a"></div>');
    api.apply([filt([op('css-selector', '#a')], act('style', 'height: 1px !important'))]);
    const a = document.getElementById('a');
    assert.equal(isMarked(a), true);
    assert.equal(isHidden(win, a), false);
    assert.equal(a.getAttribute('style'), null);
    assert.match(document.querySelector('style').textContent, /height: 1px !important/);
  });

  test('style sets a d: path() as the attribute and keeps it over page writes', async () => {
    const { document, api } = setup('<svg id="i"><path d="M0 0L9 9"/><path d="M1 1"/></svg>');
    api.apply([filt([op('css-selector', '#i path')], act('style', 'd: path("M2 2L4 4") !important; stroke: currentColor !important'))]);
    const [a, b] = document.querySelectorAll('path');
    assert.equal(a.getAttribute('d'), 'M2 2L4 4');
    assert.equal(b.getAttribute('d'), 'M2 2L4 4');
    assert.equal(isMarked(a), true);
    a.setAttribute('d', 'M0 0L9 9');
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(a.getAttribute('d'), 'M2 2L4 4');
  });

  test('style on a pseudo-element styles it on the elements the rest matches', () => {
    const { document, api } = setup('<main id="a"></main><div class="hero"><div class="box"></div></div>');
    api.apply([
      filt([op('css-selector', 'main::before')], act('style', "content: 'note' !important")),
      filt([op('matches-path', '/'), op('css-selector', 'div.hero > div.box::after')], act('style', 'color: red !important')),
    ]);
    const sheet = document.querySelector('style').textContent;
    assert.equal(isMarked(document.getElementById('a')), true);
    assert.equal(isMarked(document.querySelector('.box')), true);
    assert.match(sheet, /\]::before\{content: 'note' !important\}/);
    assert.match(sheet, /\]::after\{color: red !important\}/);
  });

  test('style with the same text reuses one rule', () => {
    const { document, api } = setup('<div class="s"></div><div class="s"></div>');
    api.apply([filt([op('css-selector', '.s')], act('style', 'color: red'))]);
    assert.equal(document.querySelectorAll('style').length, 1);
    assert.equal(document.querySelector('style').textContent.split('color: red').length, 2);
  });

  test('style rejects url(), expression, escapes and braces', () => {
    for (const bad of ['background: url(x.png)', 'width: expression(1)', 'content: "\\"', 'color: red}body{display:none']) {
      const { document, api } = setup('<div id="a"></div>');
      api.apply([filt([op('css-selector', '#a')], act('style', bad))]);
      assert.equal(isMarked(document.getElementById('a')), false, bad);
    }
  });

  test('remove-attr by exact name and by regex', () => {
    const { document, api } = setup('<div id="a" onclick="1" onmouseover="2" title="t"></div>');
    api.apply([filt([op('css-selector', '#a')], act('remove-attr', 'onclick'))]);
    const a = document.getElementById('a');
    assert.equal(a.hasAttribute('onclick'), false);
    assert.equal(a.hasAttribute('onmouseover'), true);
    api.apply([filt([op('css-selector', '#a')], act('remove-attr', '/^on/'))]);
    assert.equal(a.hasAttribute('onmouseover'), false);
    assert.equal(a.getAttribute('title'), 't');
  });

  test('remove-class by exact name and by regex', () => {
    const { document, api } = setup('<div id="a" class="advert ad-slot keep"></div>');
    api.apply([filt([op('css-selector', '#a')], act('remove-class', 'advert'))]);
    assert.equal(document.getElementById('a').className, 'ad-slot keep');
    api.apply([filt([op('css-selector', '#a')], act('remove-class', '/^ad/'))]);
    assert.equal(document.getElementById('a').className, 'keep');
  });
});

describe('re-application on mutation', () => {
  test('new matching nodes are hidden after a mutation', async () => {
    const { document, api, win } = setup('<div id="root"></div>');
    api.apply([filt([op('css-selector', '.ad')])]);
    const ad = document.createElement('div');
    ad.className = 'ad';
    document.getElementById('root').append(ad);
    await sleep(250);
    assert.equal(isHidden(win, ad), true);
  });

  test('remove re-applies to nodes the page re-inserts', async () => {
    const { document, api } = setup('<div id="root"></div>');
    api.apply([filt([op('css-selector', '.ad')], act('remove'))]);
    const ad = document.createElement('div');
    ad.className = 'ad';
    document.getElementById('root').append(ad);
    await sleep(250);
    assert.equal(ad.isConnected, false);
  });

  test('attribute changes that stop matching restore the element', async () => {
    const { document, api, win } = setup('<div id="a" class="ad"></div>');
    api.apply([filt([op('css-selector', '.ad')])]);
    const a = document.getElementById('a');
    assert.equal(isHidden(win, a), true);
    a.className = 'content';
    await sleep(250);
    assert.equal(isMarked(a), false);
    assert.equal(isHidden(win, a), false);
  });

  test('our own writes do not trigger further passes', async () => {
    const { document, api } = setup('<div class="x">x</div>');
    let scans = 0;
    const real = document.querySelectorAll.bind(document);
    document.querySelectorAll = (sel) => {
      if (sel === '*') scans++;
      return real(sel);
    };
    api.apply([filt([op('has-text', 'x')], act('style', 'color: red'))]);
    await sleep(300);
    assert.equal(scans, 1);
    assert.equal(isMarked(document.querySelector('.x')), true);
    document.querySelector('.x').append('later');
    await sleep(300);
    assert.equal(scans, 2);
  });

  test('attribute and text changes rerun only the filters that can depend on them', async () => {
    const { document, api, win } = setup('<div id="a" class="item">x</div><p id="p" title="t">y</p>');
    let scans = 0;
    const real = document.querySelectorAll.bind(document);
    document.querySelectorAll = (sel) => {
      scans++;
      return real(sel);
    };
    api.apply([
      filt([op('css-selector', 'div.ad'), op('has-text', 'x')]),
      filt([op('css-selector', 'p'), op('matches-attr', 'data-x')]),
    ]);
    const a = document.getElementById('a');
    const p = document.getElementById('p');
    const settle = async () => { const before = scans; await sleep(250); return scans - before; };
    a.classList.add('playing');
    p.title = 'u';
    a.dataset.y = '1';
    assert.equal(await settle(), 0);
    a.classList.add('ad');
    assert.notEqual(await settle(), 0);
    assert.equal(isHidden(win, a), true);
    p.setAttribute('data-x', '');
    assert.notEqual(await settle(), 0);
    assert.equal(isHidden(win, p), true);
    a.firstChild.data = 'z';
    assert.notEqual(await settle(), 0);
    assert.equal(isHidden(win, a), false);
  });

  test('a filter on computed style reruns on any attribute change', async () => {
    const { document, api, win } = setup('<style>.big{width:5px}</style><div id="a"></div>');
    api.apply([filt([op('css-selector', 'div'), op('matches-css', 'width: 5px')])]);
    const a = document.getElementById('a');
    a.className = 'big';
    await sleep(250);
    assert.equal(isHidden(win, a), true);
  });

  test('observe:false applies once without watching', async () => {
    const { document, api, win } = setup('<div id="root"></div>');
    api.apply([filt([op('css-selector', '.ad')])], { observe: false });
    const ad = document.createElement('div');
    ad.className = 'ad';
    document.getElementById('root').append(ad);
    await sleep(250);
    assert.equal(isHidden(win, ad), false);
  });

  test('class and id mutations without tracked token changes do not allocate Sets or rerun passes', async () => {
    const { document, api, win } = setup('<div id="a" class="ad-slot keep"></div><p id="p" class="item"></p>');
    let setCalls = 0;
    const OrigSet = win.Set;
    win.Set = class extends OrigSet {
      constructor(...args) {
        super(...args);
        setCalls++;
      }
    };
    let qsaCount = 0;
    const realQsa = document.querySelectorAll.bind(document);
    document.querySelectorAll = (sel) => {
      qsaCount++;
      return realQsa(sel);
    };

    api.apply([filt([op('css-selector', 'div.ad')]), filt([op('css-selector', '#banner')])]);
    const a = document.getElementById('a');
    const p = document.getElementById('p');
    const setsBefore = setCalls;
    const qsaBefore = qsaCount;

    // Non-matching class/id mutations: identical, extra whitespace, substring-similar, unrelated
    a.setAttribute('class', 'ad-slot keep');
    a.setAttribute('class', '  ad-slot   keep  ');
    a.setAttribute('class', 'ad-slot keep ad-extra');
    a.setAttribute('class', 'keep other');
    p.setAttribute('id', 'p');
    p.setAttribute('id', 'banner-wrap');
    p.setAttribute('id', 'main');
    await sleep(150);

    assert.equal(setCalls, setsBefore);
    assert.equal(qsaCount, qsaBefore);
    assert.equal(isMarked(a), false);
    assert.equal(isMarked(p), false);

    // Adding tracked class and id triggers a pass; deduplicating class does not
    a.setAttribute('class', 'ad ad');
    p.id = 'banner';
    await sleep(150);
    assert.ok(qsaCount > qsaBefore);
    assert.equal(isMarked(a), true);
    assert.equal(isMarked(p), true);

    const setsAfterAdd = setCalls;
    const qsaAfterAdd = qsaCount;
    a.setAttribute('class', 'ad');
    await sleep(150);
    assert.equal(setCalls, setsAfterAdd);
    assert.equal(qsaCount, qsaAfterAdd);

    // Removing tracked class and id triggers a pass and clears marks
    a.classList.remove('ad');
    p.id = 'other';
    await sleep(150);
    assert.ok(qsaCount > qsaAfterAdd);
    assert.equal(isMarked(a), false);
    assert.equal(isMarked(p), false);

    api.apply([], { observe: false });
  });
});

describe('chains and replacement', () => {
  test('operators compose left to right', () => {
    const { document, api, win } = setup(
      '<ul><li id="ad" class="item">Sponsored</li><li id="ok" class="item">Hello</li></ul>',
    );
    api.apply([filt([op('css-selector', 'li.item'), op('has-text', 'Sponsored'), op('upward', 'ul')])]);
    assert.equal(isHidden(win, document.getElementById('ad').parentElement), true);
    assert.equal(isHidden(win, document.getElementById('ok')), false);
  });

  test('the engine style element is never a candidate for later filters', () => {
    const { document, api, win } = setup('<div id="a" class="ad"></div>');
    api.apply([filt([op('css-selector', '.ad')]), filt([op('has-text', 'none !important'), op('css-selector', 'style')], act('remove'))]);
    assert.equal(document.querySelectorAll('style').length, 1);
    assert.equal(isHidden(win, document.getElementById('a')), true);
  });

  test('a later apply replaces the earlier set and clears its marks', () => {
    const { document, api, win } = setup('<div id="a" class="ad"></div>');
    api.apply([filt([op('css-selector', '.ad')])]);
    assert.equal(isHidden(win, document.getElementById('a')), true);
    api.apply([]);
    assert.equal(isMarked(document.getElementById('a')), false);
    assert.equal(isHidden(win, document.getElementById('a')), false);
  });

  test('caches querySelectorAll and textContent within a pass across filters', () => {
    const { document, api, win } = setup(
      '<div class="card" id="c1"><span>Sponsored</span> item</div>'
      + '<div class="card" id="c2"><span>Regular</span> item</div>'
      + '<div class="card" id="leaf">Leaf item</div>',
    );
    const qsaCounts = new Map();
    const realQsa = document.querySelectorAll.bind(document);
    document.querySelectorAll = (sel) => {
      qsaCounts.set(sel, (qsaCounts.get(sel) || 0) + 1);
      return realQsa(sel);
    };

    const cards = Array.from(realQsa('.card'));
    const textReads = new Map();
    const desc = Object.getOwnPropertyDescriptor(win.Node.prototype, 'textContent');
    for (const el of cards) {
      Object.defineProperty(el, 'textContent', {
        configurable: true,
        get() {
          textReads.set(el.id, (textReads.get(el.id) || 0) + 1);
          return desc.get.call(this);
        },
      });
    }

    api.apply([
      filt([op('css-selector', '.card'), op('has-text', 'Sponsored')]),
      filt([op('css-selector', '.card'), op('min-text-length', '50')]),
      filt([op('css-selector', '.card'), op('has-text', 'NeverMatches')]),
      filt([op('has-text', 'NothingHere')]),
      filt([op('min-text-length', '99999')]),
    ], { observe: false });

    assert.equal(qsaCounts.get('.card'), 1);
    assert.equal(qsaCounts.get('*'), 1);
    assert.equal(textReads.get('c1'), 1);
    assert.equal(textReads.get('c2'), 1);
    assert.equal(textReads.get('leaf'), undefined);
    assert.equal(isMarked(document.getElementById('c1')), true);
    assert.equal(isMarked(document.getElementById('c2')), false);
    assert.equal(isMarked(document.getElementById('leaf')), false);
  });

  test('single-use headCss avoids Array.from caching while fused predicates filter directly', () => {
    const { document, api, win } = setup(
      '<div class="solo" data-ok="1" id="s1">Ad</div>'
      + '<div class="solo" data-ok="0" id="s2">Ad</div>'
      + '<div class="shared" id="sh1">xx</div>'
      + '<div class="shared" id="sh2">y</div>',
    );
    const qsaCounts = new Map();
    const realQsa = document.querySelectorAll.bind(document);
    document.querySelectorAll = (sel) => {
      qsaCounts.set(sel, (qsaCounts.get(sel) || 0) + 1);
      return realQsa(sel);
    };
    let arrayFromCalls = 0;
    const origFrom = win.Array.from;
    win.Array.from = function (...args) {
      arrayFromCalls++;
      return origFrom.apply(this, args);
    };

    api.apply([
      filt([op('css-selector', '.solo'), op('has-text', 'Ad'), op('matches-attr', 'data-ok=1')]),
      filt([op('css-selector', '.shared'), op('has-text', 'x')]),
      filt([op('css-selector', '.shared'), op('min-text-length', '2')]),
    ], { observe: false });

    assert.equal(arrayFromCalls, 1);
    assert.equal(qsaCounts.get('.shared'), 1);
    assert.equal(isMarked(document.getElementById('s1')), true);
    assert.equal(isMarked(document.getElementById('s2')), false);
    assert.equal(isMarked(document.getElementById('sh1')), true);
    assert.equal(isMarked(document.getElementById('sh2')), false);
  });

  test('two-phase pass evaluates reads before mutations, skips removed nodes, and batches style writes across passes', () => {
    const { document, api, win } = setup(
      '<div id="host"></div><div id="gone"></div><div id="gone2"></div><div id="a"></div><div id="b"></div>',
    );
    const host = document.getElementById('host');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<span id="sh" class="s1"></span><span id="sh2" class="s2"></span>';

    const events = [];
    const realGetComputedStyle = win.getComputedStyle.bind(win);
    win.getComputedStyle = (el, pseudo) => {
      events.push(`read:${el.id}`);
      return realGetComputedStyle(el, pseudo);
    };
    const origRemove = win.Element.prototype.remove;
    win.Element.prototype.remove = function () {
      events.push(`remove:${this.id}`);
      return origRemove.apply(this, arguments);
    };
    const origSetAttr = win.Element.prototype.setAttribute;
    win.Element.prototype.setAttribute = function (name, value) {
      events.push(`setAttr:${this.id}:${name}`);
      return origSetAttr.apply(this, arguments);
    };
    const styleDesc = Object.getOwnPropertyDescriptor(win.Node.prototype, 'textContent');
    const styleWrites = new Map();
    const origCreateElement = document.createElement.bind(document);
    document.createElement = (tag) => {
      const el = origCreateElement(tag);
      if (tag === 'style') {
        Object.defineProperty(el, 'textContent', {
          configurable: true,
          get() {
            return styleDesc.get.call(this);
          },
          set(v) {
            styleWrites.set(this, (styleWrites.get(this) || 0) + 1);
            events.push('styleWrite');
            return styleDesc.set.call(this, v);
          },
        });
      }
      return el;
    };

    const baseFilters = [
      filt([op('css-selector', '#gone')], act('remove')),
      filt([op('css-selector', '#gone')]),
      filt([op('css-selector', '#gone2')]),
      filt([op('css-selector', '#gone2')], act('remove')),
      filt([op('css-selector', '#a'), op('matches-css', 'display: block')], act('style', 'color: red !important')),
      filt([op('css-selector', '#b'), op('matches-css', 'display: block')], act('style', 'background: blue !important')),
      filt([op('css-selector', '#host'), op('shadow', '.s1')], act('style', 'color: red !important')),
    ];
    api.apply(baseFilters, { observe: false });

    const lastReadIdx = events.findLastIndex((e) => e.startsWith('read:'));
    const firstWriteIdx = events.findIndex((e) => e.startsWith('remove:') || e.startsWith('setAttr:') || e === 'styleWrite');
    assert.ok(lastReadIdx >= 0 && firstWriteIdx > lastReadIdx, `expected all reads before writes: ${events.join(', ')}`);
    assert.equal(document.getElementById('gone'), null);
    assert.equal(document.getElementById('gone2'), null);
    assert.equal(events.filter((e) => e.startsWith('setAttr:gone')).length, 0);

    const headSheet = document.head.querySelector('style');
    const shadowSheet = shadow.querySelector('style');
    assert.equal(styleWrites.get(headSheet), 1);
    assert.equal(styleWrites.get(shadowSheet), 1);
    assert.equal(isMarked(document.getElementById('a')), true);
    assert.equal(isMarked(document.getElementById('b')), true);
    assert.equal(isMarked(shadow.getElementById('sh')), true);

    // Second pass adding new style rules updates existing head and shadow sheets once each
    api.apply([
      ...baseFilters,
      filt([op('css-selector', '#a')], act('style', 'padding: 2px !important')),
      filt([op('css-selector', '#host'), op('shadow', '.s2')], act('style', 'margin: 1px !important')),
    ], { observe: false });
    assert.equal(styleWrites.get(headSheet), 2);
    assert.equal(styleWrites.get(shadowSheet), 2);
    assert.match(shadowSheet.textContent, /margin: 1px !important/);
    assert.equal(isMarked(shadow.getElementById('sh2')), true);
  });
});

describe('malformed input', () => {
  test('never throws and keeps valid filters working', () => {
    const { document, api, win } = setup('<div id="a" class="ad"></div>');
    const bad = [
      'not json',
      '{}',
      '{"selector": []}',
      '{"selector": [{"type": "nope", "arg": "x"}]}',
      '{"selector": [{"type": "css-selector"}]}',
      '{"selector": [{"type": "css-selector", "arg": "p"}], "action": {"type": "explode"}}',
      '{"selector": [{"type": "has-text", "arg": ""}]}',
      '{"selector": [{"type": "css-selector", "arg": ".ad"}], "action": {"type": "style"}}',
      'null',
      42,
      { selector: [{ type: '__proto__', arg: 'x' }] },
    ];
    assert.doesNotThrow(() => api.apply([...bad, filt([op('css-selector', '.ad')])]));
    assert.equal(isHidden(win, document.getElementById('a')), true);
  });

  test('a non-array argument clears filters without throwing', () => {
    const { api } = setup('<div></div>');
    assert.doesNotThrow(() => api.apply(undefined));
    assert.doesNotThrow(() => api.apply('x'));
  });

  test('exposes only wbeProcedural', () => {
    const { win } = setup('');
    assert.deepEqual(Object.keys(win.wbeProcedural), ['apply']);
  });
});

// Real lines from https://ublockorigin.github.io/uAssets/filters/filters.txt, converted by hand
// to the adblock-rust JSON shape. Each entry lists the ids that must be hidden or kept.
describe('real uAssets lines', () => {
  const cases = [
    {
      line: 'sport1.de##strong:has-text(/anzeige/i)',
      filter: { selector: [op('css-selector', 'strong'), op('has-text', '/anzeige/i')] },
      html: '<p><strong id="h">Anzeige</strong></p><strong id="k">News</strong>',
      hidden: ['h'], kept: ['k'],
    },
    {
      line: 'btc-echo.de##.elementor-row:has-text([Anzeige])',
      filter: { selector: [op('css-selector', '.elementor-row'), op('has-text', '[Anzeige]')] },
      html: '<div class="elementor-row" id="h">x [Anzeige]</div><div class="elementor-row" id="k">plain</div>',
      hidden: ['h'], kept: ['k'],
    },
    {
      line: 'web.de##.iba-acceptable:has-text(/Anzeige|Info/)',
      filter: { selector: [op('css-selector', '.iba-acceptable'), op('has-text', '/Anzeige|Info/')] },
      html: '<div class="iba-acceptable" id="h">Info</div><div class="iba-acceptable" id="k">Hallo</div>',
      hidden: ['h'], kept: ['k'],
    },
    {
      line: 'pornhub.*##div.container:style(margin-top: 0px !important)',
      filter: { selector: [op('css-selector', 'div.container')], action: act('style', 'margin-top: 0px !important') },
      html: '<div class="container" id="s"></div>',
      marked: ['s'], kept: ['s'],
    },
    {
      line: 'aranzulla.it##.banner:remove()',
      filter: { selector: [op('css-selector', '.banner')], action: act('remove') },
      html: '<div class="banner" id="h"></div><div id="k"></div>',
      removed: ['h'], kept: ['k'],
    },
    {
      line: 'aranzulla.it##[id^="ad"]:remove()',
      filter: { selector: [op('css-selector', '[id^="ad"]')], action: act('remove') },
      html: '<div id="ad-slot" class="h"></div><div id="header" class="k"></div>',
      removed: ['ad-slot'], kept: ['header'],
    },
    {
      line: 'businesstoday.in###zedoads1:style(height: 1px !important)',
      filter: { selector: [op('css-selector', '#zedoads1')], action: act('style', 'height: 1px !important') },
      html: '<div id="zedoads1"></div><div id="k"></div>',
      marked: ['zedoads1'], kept: ['k'],
    },
    {
      line: 'indiatimes.com##[onclick] p:has-text(/Ad/):xpath(../../..)',
      filter: { selector: [op('css-selector', '[onclick] p'), op('has-text', '/Ad/'), op('xpath', '../../..')] },
      html: '<div onclick="1" id="top"><div id="d3"><div id="d2"><div id="d1"><p>Ad</p></div></div></div></div>',
      hidden: ['d3'], kept: ['top', 'd2'],
    },
    {
      line: 'indiatimes.com##p:matches-css(background-image: /colombia-icon/):xpath(../..)',
      filter: {
        selector: [op('css-selector', 'p'), op('matches-css', 'background-image: /colombia-icon/'), op('xpath', '../..')],
      },
      html: '<div id="w"><div id="d"><p style="background-image: url(/img/colombia-icon.png)"></p></div></div>',
      hidden: ['w'], kept: ['d'],
    },
    {
      line: 'bild.de##div:matches-css-before(content:/Anzeige/i)',
      filter: { selector: [op('css-selector', 'div'), op('matches-css-before', 'content:/Anzeige/i')] },
      html: '<div id="h"></div><div id="k"></div>',
      pseudo: { '::before': { h: '"Anzeige"' } },
      hidden: ['h'], kept: ['k'],
    },
    {
      line: 'pussyspace.com,pussyspace.net##a:matches-attr(/-h?ref/)',
      filter: { selector: [op('css-selector', 'a'), op('matches-attr', '/-h?ref/')] },
      html: '<a id="h" data-ref="1"></a><a id="k" title="x"></a>',
      hidden: ['h'], kept: ['k'],
    },
    {
      line: 'yts.mx##.title ~ a[href] .button:upward(.container > div)',
      filter: {
        selector: [op('css-selector', '.title ~ a[href] .button'), op('upward', '.container > div')],
      },
      html: '<div class="container"><div id="h"><div class="title"></div><a href="#"><span class="button"></span></a></div></div>',
      hidden: ['h'], kept: [],
    },
    {
      line: 'feet9.com##[href^="https://go.cam.feet9.com/"]:upward(3)',
      filter: { selector: [op('css-selector', '[href^="https://go.cam.feet9.com/"]'), op('upward', '3')] },
      html: '<div id="h"><div><div><a href="https://go.cam.feet9.com/x" id="a"></a></div></div></div>',
      hidden: ['h'], kept: ['a'],
    },
    {
      line: 'torlock.*##:xpath(//strong[contains(text(),"VPN")]/../../..)',
      filter: { selector: [op('xpath', '//strong[contains(text(),"VPN")]/../../..')] },
      html: '<div id="h"><div id="x2"><div id="k"><strong>VPN</strong></div></div></div>',
      hidden: ['h'], kept: ['k', 'x2'],
    },
    {
      line: 'mypornstarbook.net##table > tbody > tr:has-text(Advertisement)',
      filter: { selector: [op('css-selector', 'table > tbody > tr'), op('has-text', 'Advertisement')] },
      html: '<table><tbody><tr id="h"><td>Advertisement</td></tr><tr id="k"><td>News</td></tr></tbody></table>',
      hidden: ['h'], kept: ['k'],
    },
    {
      line: 'ccn.com##.widget:has-text(/advert|sponsor/i)',
      filter: { selector: [op('css-selector', '.widget'), op('has-text', '/advert|sponsor/i')] },
      html: '<div class="widget" id="h">Sponsored</div><div class="widget" id="k">Latest</div>',
      hidden: ['h'], kept: ['k'],
    },
    {
      line: 'gamepedia.com###bodyContent:style(width:100%!important)',
      filter: { selector: [op('css-selector', '#bodyContent')], action: act('style', 'width:100%!important') },
      html: '<div id="bodyContent"></div>',
      marked: ['bodyContent'], kept: ['bodyContent'],
    },
    {
      line: "ettv.*##:xpath('//*[contains(text(),\"VPN\")]'):upward(2)",
      filter: { selector: [op('xpath', "'//*[contains(text(),\"VPN\")]'"), op('upward', '2')] },
      html: '<div id="h"><div id="p"><span>VPN</span></div></div>',
      hidden: ['h'], kept: ['p'],
    },
  ];

  for (const c of cases) {
    test(c.line, () => {
      const { document, api, win } = setup(c.html);
      if (c.pseudo) {
        const real = win.getComputedStyle;
        win.getComputedStyle = (el, pseudo) => {
          const v = c.pseudo[pseudo]?.[el.id];
          if (pseudo === null || pseudo === undefined) return real(el, pseudo);
          return { getPropertyValue: (n) => (n === 'content' && v ? v : '') };
        };
      }
      api.apply([JSON.stringify(c.filter)]);
      const byId = (id) => document.getElementById(id);
      for (const id of c.hidden ?? []) assert.equal(isHidden(win, byId(id)), true, `hidden ${id}`);
      for (const id of c.marked ?? []) assert.equal(isMarked(byId(id)), true, `marked ${id}`);
      for (const id of c.removed ?? []) assert.equal(byId(id), null, `removed ${id}`);
      for (const id of c.kept ?? []) {
        assert.ok(byId(id), `kept ${id} exists`);
        assert.equal(isHidden(win, byId(id)), false, `kept ${id}`);
      }
    });
  }
});

describe('compatibility gates', () => {
  test('media conditions restore elements when they stop matching', async () => {
    const { document, api, win } = setup('<div id="ad"></div>');
    const media = new win.EventTarget();
    media.matches = false;
    win.matchMedia = () => media;
    api.apply([filt([op('css-selector', '#ad'), op('matches-media', '(min-width: 1280px)')])]);
    assert.equal(isMarked(document.querySelector('#ad')), false);
    media.matches = true;
    media.dispatchEvent(new win.Event('change'));
    await sleep(150);
    assert.equal(isMarked(document.querySelector('#ad')), true);
    media.matches = false;
    media.dispatchEvent(new win.Event('change'));
    await sleep(150);
    assert.equal(isMarked(document.querySelector('#ad')), false);
  });

  test('property paths support AdGuard regex keys and uBO literal values', () => {
    const { document, api } = setup('<img id="ad"><img id="keep"><img id="throws">');
    document.querySelector('#ad').__reactInstance42 = { props: { type: 'adv' } };
    document.querySelector('#keep').__reactInstance42 = { props: { type: 'article' } };
    Object.defineProperty(document.querySelector('#throws'), '__reactInstance42', { get() { throw Error(); } });
    api.apply([filt([op('css-selector', 'img'), op('matches-property', '"/__reactInstance/.props.type"="adv"')])]);
    assert.equal(isMarked(document.querySelector('#ad')), true);
    assert.equal(isMarked(document.querySelector('#keep')), false);
    assert.equal(isMarked(document.querySelector('#throws')), false);
    for (const arg of ['id=keep', '"id=keep"']) {
      api.apply([filt([op('css-selector', 'img'), op('matches-prop', arg)])]);
      assert.equal(isMarked(document.querySelector('#keep')), true, arg);
      assert.equal(isMarked(document.querySelector('#ad')), false, arg);
    }
  });

  test('others preserves selected subtrees and their ancestors', () => {
    const { document, api } = setup('<main id="parent"><div id="keep"><b id="child"></b></div><aside id="ad"></aside></main><footer id="footer"></footer><script id="script"></script>');
    api.apply([filt([op('css-selector', '#keep, #child'), op('others', '')])]);
    for (const id of ['keep', 'parent', 'child', 'script']) assert.equal(isMarked(document.getElementById(id)), false, id);
    for (const id of ['ad', 'footer']) assert.equal(isMarked(document.getElementById(id)), true, id);
  });

  test('nested chains test descendants and preserve negative matches', () => {
    const { document, api } = setup('<section id="ad"><p>Sponsored</p></section><section id="keep"><p>News</p></section>');
    const nested = [op('css-selector', 'p'), op('has-text', 'Sponsored')];
    api.apply([filt([op('css-selector', 'section'), op('has', nested)])]);
    assert.equal(isMarked(document.querySelector('#ad')), true);
    assert.equal(isMarked(document.querySelector('#keep')), false);
    api.apply([filt([op('css-selector', 'section'), op('if-not', nested)])]);
    assert.equal(isMarked(document.querySelector('#ad')), false);
    assert.equal(isMarked(document.querySelector('#keep')), true);
  });

  test('media conditions skip DOM queries while non-matching and query CSS directly when leading', async () => {
    const { document, api, win } = setup('<div id="ad" class="ad"></div><p>Body</p>');
    const media = new win.EventTarget();
    media.matches = false;
    win.matchMedia = () => media;
    const queries = [];
    const real = document.querySelectorAll.bind(document);
    document.querySelectorAll = (sel) => {
      queries.push(sel);
      return real(sel);
    };
    api.apply([
      filt([op('matches-media', '(min-width: 1280px)'), op('css-selector', '.ad')]),
      filt([op('css-selector', 'p'), op('matches-media', '(min-width: 1280px)')]),
    ]);
    assert.deepEqual(queries, []);
    assert.equal(isMarked(document.querySelector('#ad')), false);
    assert.equal(isMarked(document.querySelector('p')), false);

    media.matches = true;
    media.dispatchEvent(new win.Event('change'));
    await sleep(150);
    assert.deepEqual(queries, ['.ad', 'p']);
    assert.equal(isMarked(document.querySelector('#ad')), true);
    assert.equal(isMarked(document.querySelector('p')), true);

    queries.length = 0;
    media.matches = false;
    media.dispatchEvent(new win.Event('change'));
    await sleep(150);
    assert.deepEqual(queries, []);
    assert.equal(isMarked(document.querySelector('#ad')), false);
    assert.equal(isMarked(document.querySelector('p')), false);
    api.apply([], { observe: false });
  });

  test('watch-attr reapplies removal after attribute mutation', async () => {
    const { document, api } = setup('<button id="button" disabled></button>');
    const button = document.querySelector('button');
    api.apply([filt([op('css-selector', 'button'), op('watch-attr', 'disabled')], act('remove-attr', 'disabled'))]);
    assert.equal(button.hasAttribute('disabled'), false);
    button.setAttribute('disabled', '');
    await sleep(150);
    assert.equal(button.hasAttribute('disabled'), false);
  });

  test(':has() single-op CSS uses querySelector and multi-op short-circuits on first match', () => {
    const { document, api, win } = setup(
      '<section id="s1"><b class="b"></b></section><section id="s2"><i class="i"></i></section>'
      + '<div id="d1"><span id="a1">Ad</span><span id="a2"><b>Later</b><i>!</i></span></div>',
    );
    let candidateQsa = 0;
    const origQsa = win.Element.prototype.querySelectorAll;
    win.Element.prototype.querySelectorAll = function (...args) {
      candidateQsa++;
      return origQsa.apply(this, args);
    };
    api.apply([filt([op('css-selector', 'section'), op('has', [op('css-selector', '.b')])])], { observe: false });
    win.Element.prototype.querySelectorAll = origQsa;
    assert.equal(candidateQsa, 0);
    assert.equal(isMarked(document.getElementById('s1')), true);
    assert.equal(isMarked(document.getElementById('s2')), false);

    let reads = 0;
    const second = document.getElementById('a2');
    const desc = Object.getOwnPropertyDescriptor(win.Node.prototype, 'textContent');
    Object.defineProperty(second, 'textContent', {
      configurable: true,
      get() {
        reads++;
        return desc.get.call(this);
      },
    });
    api.apply(
      [filt([op('css-selector', '#d1'), op('has', [op('css-selector', 'span'), op('has-text', 'Ad')])])],
      { observe: false },
    );
    assert.equal(reads, 0);
    assert.equal(isMarked(document.getElementById('d1')), true);
  });

  test('relative combinators, self-matching nested selectors, and :others() inside :has() work accurately', () => {
    const { document, api } = setup(
      '<div id="adj1"><h2 id="adj_hit">H</h2> text <span class="ad">Ad</span></div>'
      + '<div id="adj2"><h2 id="adj_miss_el">H</h2> text <em>X</em><span class="ad">Ad</span></div>'
      + '<div id="adj3"><h2 id="adj_miss_txt">H</h2> text <span class="ad">Ok</span></div>'
      + '<div id="sib1"><h3 id="sib_hit">H</h3><p>x</p><em>E</em></div>'
      + '<div id="sib2"><em>Before</em><h3 id="sib_miss">H</h3></div>'
      + '<section class="box" id="box_with"><em>E</em></section>'
      + '<section class="box" id="box_without"><span>S</span></section>'
      + '<article id="art_is" class="target">Ad</article>'
      + '<article id="art_where" class="w">x</article>'
      + '<article id="art_not_keep" class="keep">Safe</article>'
      + '<article id="art_not_other" class="keep">Other</article>',
    );
    api.apply([
      filt([op('css-selector', 'h2'), op('has', [op('css-selector', '+ .ad'), op('has-text', 'Ad')])]),
      filt([op('css-selector', 'h3'), op('if', [op('css-selector', '~ em')])]),
      filt([op('css-selector', 'section.box'), op('if-not', [op('css-selector', '> em')])]),
      filt([op('css-selector', 'article'), op('is', [op('css-selector', '.target'), op('has-text', 'Ad')])]),
      filt([op('css-selector', 'article'), op('where', [op('css-selector', '.w')])]),
      filt([op('css-selector', 'article.keep'), op('not', [op('css-selector', '.keep'), op('has-text', 'Safe')])]),
    ], { observe: false });

    assert.equal(isMarked(document.getElementById('adj_hit')), true);
    assert.equal(isMarked(document.getElementById('adj_miss_el')), false);
    assert.equal(isMarked(document.getElementById('adj_miss_txt')), false);
    assert.equal(isMarked(document.getElementById('sib_hit')), true);
    assert.equal(isMarked(document.getElementById('sib_miss')), false);
    assert.equal(isMarked(document.getElementById('box_with')), false);
    assert.equal(isMarked(document.getElementById('box_without')), true);
    assert.equal(isMarked(document.getElementById('art_is')), true);
    assert.equal(isMarked(document.getElementById('art_where')), true);
    assert.equal(isMarked(document.getElementById('art_not_keep')), false);
    assert.equal(isMarked(document.getElementById('art_not_other')), true);

    // Single-op + combinator across text nodes
    const singleAdj = setup(
      '<div><h2 id="a">A</h2> text <span class="ad">Ad</span></div>'
      + '<div><h2 id="b">B</h2> text <em>X</em><span class="ad">Ad</span></div>',
    );
    singleAdj.api.apply([filt([op('css-selector', 'h2'), op('has', [op('css-selector', '+ .ad')])])], { observe: false });
    assert.equal(isMarked(singleAdj.document.getElementById('a')), true);
    assert.equal(isMarked(singleAdj.document.getElementById('b')), false);

    // :has() with :others() falls back to full evaluation
    const withSibling = setup('<main id="m1"><b class="keep">x</b><i class="other">y</i></main>');
    withSibling.api.apply(
      [filt([op('css-selector', 'main'), op('has', [op('css-selector', '.keep'), op('others', '')])])],
      { observe: false },
    );
    assert.equal(isMarked(withSibling.document.getElementById('m1')), true);

    const noSibling = setup('<main id="m2"><b class="keep">x</b></main>');
    noSibling.api.apply(
      [filt([op('css-selector', 'main'), op('has', [op('css-selector', '.keep'), op('others', '')])])],
      { observe: false },
    );
    assert.equal(isMarked(noSibling.document.getElementById('m2')), false);
  });
});
