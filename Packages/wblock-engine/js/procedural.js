/*
 * Procedural and action cosmetic filters for the per-page engine.
 *
 * Input is the `procedural` list from the runtime: JSON strings of
 * adblock-rust's ProceduralOrActionFilter, { selector: [{ type, arg }], action? }.
 * Operator semantics follow uBlock Origin's src/js/contentscript-extra.js (GPL-3.0),
 * including its regex-literal rules and style sanitizing. The JSON shape and the
 * rejection of url()/expression in styles follow brave-core's
 * components/cosmetic_filters/resources/data/procedural_filters.ts (MPL-2.0).
 */
(() => {
  'use strict';

  const DEFAULT_STYLE = 'display: none !important';
  const PSEUDO_ELEMENT = /::?(?:before|after|marker|placeholder|selection|first-line|first-letter|backdrop|file-selector-button)$/i;
  const BAD_STYLE = /image-set\(|url\(|expression|\\|\/\s*\/|\/\*|[{}<>]/i;
  // Pseudo-classes that depend only on tree shape and the selectors they wrap.
  const STRUCTURAL = /^(?:not|is|where|has|matches|nth-(?:last-)?(?:child|of-type)|(?:first|last|only)-(?:child|of-type)|root|scope)$/;

  const now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
  const SHADOW_POLL_MIN_MS = 1000;
  const SHADOW_POLL_MAX_MS = 8000;
  const THROTTLE_MAX_MS = 500;
  const DOC_TEXT_MIN_CANDIDATES = 32;
  const DOC_TEXT_MIN_FILTERS = 4;
  const MERGE_BATCH_MAX = 24;
  const REGEX_LITERAL = /^\/(.+)\/([imu]*)$/;
  const UNSAFE_DOC_TEXT_RE = /[\^$]|\\[bB]|\(\?<?!/;
  const BACKREF = /^\\(?:[1-9]|k)$/;

  const state = {
    filters: [],
    marks: new Map(), // element -> attribute names set by the last pass
    styles: new Map(), // style text -> generated attribute name
    styleEl: null,
    observe: true,
    queued: false,
    timer: null,
    raf: null,
    lastPassAt: 0,
    lastPassCost: 0,
    cleanups: [],
    shadowRoots: new Set(),
    shadowStyles: new Map(),
    shadowProbes: [],
    shadowWatch: false,
    shadowPollTimer: null,
    shadowPollDelay: SHADOW_POLL_MIN_MS,
    observed: false,
    observedRoots: new Set(),
    deps: null,
    styleText: '',
    stylesDirty: false,
    sharedCss: new Set(),
    docCheckCount: 0,
    pass: null,
  };

  const queryDoc = (sel) => {
    const queries = state.pass?.queries;
    if (!queries || !state.sharedCss.has(sel)) return document.querySelectorAll(sel);
    let cached = queries.get(sel);
    if (!cached) {
      cached = Array.from(document.querySelectorAll(sel));
      queries.set(sel, cached);
    }
    return cached;
  };

  const queryDocAll = () => {
    const p = state.pass;
    if (p?.all) return p.all;
    const all = p?.queries.get('*') || Array.from(document.querySelectorAll('*'));
    const filtered = state.styleEl ? all.filter(el => el !== state.styleEl) : all;
    if (p) p.all = filtered;
    return filtered;
  };

  const getText = (el) => {
    const first = el.firstChild;
    if (!first) return '';
    if (first === el.lastChild && first.nodeType === 3) return first.data;
    const cache = state.pass?.text;
    if (!cache) return el.textContent;
    let text = cache.get(el);
    if (text === undefined) {
      text = el.textContent;
      cache.set(el, text);
    }
    return text;
  };

  const getDocText = () => {
    const p = state.pass;
    if (!p) return null;
    if (p.docText === undefined) p.docText = document.documentElement?.textContent ?? '';
    return p.docText;
  };

  const passesDocChecks = (checks, text) => {
    if (text === null) return true;
    const cache = state.pass && (state.pass.docResults || (state.pass.docResults = new Map()));
    for (let i = 0; i < checks.length; i++) {
      const check = checks[i];
      let ok = cache?.get(check);
      if (ok === undefined) {
        ok = check(text);
        cache?.set(check, ok);
      }
      if (!ok) return false;
    }
    return true;
  };

  const getStyle = (el, pseudo) => {
    const p = state.pass;
    if (!p) return getComputedStyle(el, pseudo);
    if (!p.styles) p.styles = new Map();
    let map = p.styles.get(pseudo);
    if (!map) p.styles.set(pseudo, (map = new WeakMap()));
    let style = map.get(el);
    if (!style) {
      style = getComputedStyle(el, pseudo);
      map.set(el, style);
    }
    return style;
  };

  // What the filters can depend on besides tree shape: attribute names, class
  // and id tokens, and text. `any` keeps every attribute and text change.
  const newDeps = () => ({ any: false, text: false, attrs: new Set(), classes: new Set(), ids: new Set() });
  const fold = (s) => (document.compatMode === 'BackCompat' ? s.toLowerCase() : s);

  const trackCss = (sel) => {
    const { deps } = state;
    if (/[\\|]/.test(sel)) return void (deps.any = true);
    const rest = sel.replace(/\[\s*([^\s~|^$*=\]]+)[^\]]*\]/g, (_, name) => {
      deps.attrs.add(name).add(name.toLowerCase());
      return ' ';
    });
    for (const [, kind, name] of rest.matchAll(/([.#]|:+)([^\s.#[\]:>+~,()*|='"]+)/g)) {
      if (kind === '.') deps.classes.add(fold(name));
      else if (kind === '#') deps.ids.add(fold(name));
      else if (!STRUCTURAL.test(name)) deps.any = true;
    }
  };

  const trackOperator = (type, arg) => {
    const { deps } = state;
    if (type === 'css-selector' || type === 'shadow' || (type === 'upward' && !/^\d+$/.test(arg))) trackCss(arg);
    else if (type === 'has-text' || type === 'min-text-length') deps.text = true;
    else if (type === 'watch-attr' || type === 'matches-attr') {
      const names = type === 'matches-attr' ? [nameValue(arg)[0]] : String(arg).split(',').map(s => s.trim()).filter(Boolean);
      if (names.length === 0 || names.some(n => n.startsWith('/'))) deps.any = true;
      for (const n of names) deps.attrs.add(n);
    } else if (/^(?:matches-css|matches-prop|xpath)/.test(type)) deps.any = true;
  };

  // WebKit has no CSS `d` property (#1122), so a style's `d: path("…")` is set as
  // the SVG attribute instead, and set again when the page writes it back.
  const svgPath = (css) => /(?:^|;)\s*d\s*:\s*path\(\s*(["'])([^"']*)\1\s*\)/i.exec(css)?.[2];

  const trackAction = (action) => {
    if (action?.type === 'style' && svgPath(action.arg || '') !== undefined) state.deps.attrs.add('d');
    if (!action || (action.type !== 'remove-attr' && action.type !== 'remove-class')) return;
    const name = unquote(action.arg || '');
    if (action.type === 'remove-attr' && name.startsWith('/')) state.deps.any = true;
    else if (name.startsWith('/')) state.deps.attrs.add('class');
    else if (action.type === 'remove-class') state.deps.classes.add(fold(name));
    else state.deps.attrs.add(name);
  };

  const isWs = (s, i) => {
    const c = s.charCodeAt(i);
    return c === 32 || (c >= 9 && c <= 13) || (c >= 160 && /\s/.test(s[i]));
  };
  const hasToken = (s, tok) => {
    const n = s.length;
    const len = tok.length;
    for (let i = 0; i < n;) {
      while (i < n && isWs(s, i)) i++;
      if (i >= n) break;
      const start = i;
      while (i < n && !isWs(s, i)) i++;
      if (i - start === len && s.startsWith(tok, start)) return true;
    }
    return false;
  };
  const hasMissingWanted = (wanted, from, other) => {
    const n = from.length;
    for (let i = 0; i < n;) {
      while (i < n && isWs(from, i)) i++;
      if (i >= n) break;
      const start = i;
      while (i < n && !isWs(from, i)) i++;
      const tok = from.slice(start, i);
      if (wanted.has(tok) && !hasToken(other, tok)) return true;
    }
    return false;
  };
  const tokensChanged = (wanted, before, after) => {
    if (before === after || !wanted.size) return false;
    const a = before ? fold(before) : '';
    const b = after ? fold(after) : '';
    return a !== b && (hasMissingWanted(wanted, a, b) || hasMissingWanted(wanted, b, a));
  };

  const hasElementNode = (list) => {
    if (!list) return false;
    for (let i = 0; i < list.length; i++) if (list[i].nodeType === 1) return true;
    return false;
  };

  // Attribute and text records outside the tracked dependencies cannot change a result.
  const relevant = (r) => {
    const { deps } = state;
    if (deps.any) return true;
    if (r.type === 'childList') {
      if (deps.text) return true;
      return hasElementNode(r.addedNodes) || hasElementNode(r.removedNodes);
    }
    if (r.type === 'characterData') return deps.text;
    const name = r.attributeName;
    if (deps.attrs.has(name)) return true;
    if (name === 'class') return tokensChanged(deps.classes, r.oldValue, r.target.getAttribute('class'));
    return name === 'id' && tokensChanged(deps.ids, r.oldValue, r.target.getAttribute('id'));
  };

  const observeOptions = () => {
    const { any, text, attrs, classes, ids } = state.deps;
    const options = { childList: true, subtree: true, characterData: any || text };
    if (any) return { ...options, attributes: true };
    const filter = [...attrs];
    if (classes.size) filter.push('class');
    if (ids.size) filter.push('id');
    return filter.length ? { ...options, attributeFilter: filter, attributeOldValue: true } : options;
  };

  const observer = new MutationObserver((records) => {
    if (records.some(relevant)) {
      if (state.shadowWatch) state.shadowPollDelay = SHADOW_POLL_MIN_MS;
      schedule();
    }
  });

  const token = () => 'data-wbe-' + Math.random().toString(36).slice(2, 10);

  const unquote = (s) => {
    const q = s[0];
    return (q === '"' || q === "'") && s.length > 1 && s.endsWith(q) ? s.slice(1, -1) : s;
  };

  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // uBO regexFromString: `/re/flags` is a regex, anything else is a literal substring
  // (whole string when `exact`).
  const toMatcher = (s, exact = false) => {
    if (s === '') return () => true;
    const m = REGEX_LITERAL.exec(s);
    if (m) {
      const re = new RegExp(m[1], m[2]);
      return (v) => re.test(v);
    }
    return exact ? (v) => v === s : (v) => v.includes(s);
  };

  const filter = (pred) => {
    const fn = (els) => els.filter(pred);
    fn.pred = pred;
    return fn;
  };
  const noopOp = (els) => els;
  noopOp.pred = () => true;

  const expand = (fn) => (els) => {
    const out = new Set();
    for (const el of els) for (const x of fn(el)) out.add(x);
    return [...out];
  };

  const xpathNodes = (expr, ctx) => {
    const snap = document.evaluate(expr, ctx, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    const out = [];
    for (let i = 0; i < snap.snapshotLength; i++) {
      const node = snap.snapshotItem(i);
      if (node.nodeType === 1) out.push(node);
    }
    return out;
  };

  const siblingIndex = (el) => {
    let i = 1;
    for (let p = el.previousElementSibling; p; p = p.previousElementSibling) i++;
    return i;
  };

  const relativeQuery = (el, trimmed) => {
    const comb = trimmed[0];
    if (comb === '+' || comb === '~') {
      const parent = el.parentElement;
      return parent ? [parent, `:scope > :nth-child(${siblingIndex(el)}) ${trimmed}`] : null;
    }
    return [el, ':scope ' + trimmed];
  };

  // Mirrors uBO's spath handling: a leading >, + or ~ is relative to each element,
  // a leading space is a descendant search, anything else tests the element itself.
  const cssOp = (arg) => {
    const t = arg.trimStart();
    const comb = t[0];
    if (comb === '>' || comb === '+' || comb === '~' || arg !== t) {
      // querySelectorAll on the parent for +/~ preserves the whole relative chain.
      return expand((el) => {
        const q = relativeQuery(el, t);
        return q ? Array.from(q[0].querySelectorAll(q[1])) : [];
      });
    }
    return filter((el) => el.matches(arg));
  };

  const canPrecheckRegex = (pattern) =>
    !UNSAFE_DOC_TEXT_RE.test(pattern.replace(/\\.|\[(?:\\.|[^\]])*\]/g, (m) => (m === '\\b' || m === '\\B' ? m : '')));

  const makeTextFilter = (match, docCheck) => {
    const fn = filter((el) => match(getText(el)));
    if (docCheck) fn.docCheck = docCheck;
    return fn;
  };

  const hasText = (arg) => {
    const raw = unquote(arg);
    if (raw === '') return makeTextFilter(() => true, null);
    const m = REGEX_LITERAL.exec(raw);
    if (m) {
      const re = new RegExp(m[1], m[2]);
      const match = (v) => re.test(v);
      return makeTextFilter(match, canPrecheckRegex(m[1]) ? match : null);
    }
    const match = (v) => v.includes(raw);
    return makeTextFilter(match, match);
  };

  // uBO compileMatchAttrArgument, shared by matches-attr and matches-prop:
  // `"name"=value`, or one (possibly quoted) `name=value`. The value is null when absent.
  const nameValue = (arg) => {
    const quoted = /^(["'])(.*?)\1=(.*)$/s.exec(arg);
    if (quoted) return [quoted[2], unquote(quoted[3])];
    const whole = unquote(arg);
    const i = whole.indexOf('=');
    return i < 0 ? [whole, null] : [whole.slice(0, i), unquote(whole.slice(i + 1))];
  };

  const matchesAttr = (arg) => {
    const [name, raw] = nameValue(arg);
    const matchValue = raw === null ? null : toMatcher(raw, true);
    if (!REGEX_LITERAL.test(name) && name !== '' && name === name.toLowerCase()) {
      return filter((el) => {
        const v = el.getAttribute(name);
        return v !== null && (!matchValue || matchValue(v));
      });
    }
    const matchKey = toMatcher(name, true);
    return filter((el) =>
      el.getAttributeNames().some((n) => matchKey(n) && (!matchValue || matchValue(el.getAttribute(n)))),
    );
  };

  // uBO compileCSSDeclaration: `[before|after, ]name: value`.
  const matchesCss = (arg) => {
    const prefix = /^([a-z-]+),\s*/.exec(arg);
    const pseudo = prefix ? '::' + prefix[1] : null;
    if (prefix) arg = arg.slice(prefix[0].length);
    const i = arg.indexOf(':');
    if (i < 0) throw new Error('matches-css: expected name: value');
    const name = arg.slice(0, i).trim();
    const match = toMatcher(arg.slice(i + 1).trim(), true);
    return filter((el) => match(getStyle(el, pseudo).getPropertyValue(name)));
  };

  const pathGate = (arg) => {
    const match = toMatcher(unquote(arg).replace(/[^\x00-\x7F]/g, encodeURIComponent));
    return () => match(location.pathname + location.search);
  };

  const minTextLength = (arg) => {
    if (!/^\d+$/.test(arg)) throw new Error('min-text-length: expected integer');
    const min = Number(arg);
    return filter((el) => getText(el).length >= min);
  };

  // uBO upward: an integer climbs that many parents (1-255); otherwise closest() from the parent.
  const upward = (arg) => {
    if (!/^\d+$/.test(arg)) {
      return expand((el) => {
        const p = el.parentElement?.closest(arg);
        return p ? [p] : [];
      });
    }
    const n = Number(arg);
    if (n < 1 || n > 255) throw new Error('upward: out of range');
    return expand((el) => {
      let p = el;
      for (let i = 0; i < n && p; i++) p = p.parentElement;
      return p ? [p] : [];
    });
  };

  const mediaGate = (arg) => {
    const media = matchMedia(arg);
    media.addEventListener('change', schedule);
    state.cleanups.push(() => media.removeEventListener('change', schedule));
    return () => media.matches;
  };

  const matchesProperty = (arg) => {
    const [path, raw] = nameValue(arg);
    const matchValue = raw === null ? null : toMatcher(raw, true);
    // Regex path components may contain dots; split only outside /regex/.
    const parts = path.match(/\/(?:\\.|[^/])+\/|[^.]+/g).map(part =>
      part.startsWith('/') ? toMatcher(part, true) : part);
    const matches = (object, index) => {
      if (index === parts.length) return object !== undefined && (!matchValue || matchValue(String(object)));
      if (object == null) return false;
      const part = parts[index];
      const keys = typeof part === 'string' ? [part] : Object.getOwnPropertyNames(object).filter(part);
      return keys.some(key => {
        try { return matches(object[key], index + 1); } catch { return false; }
      });
    };
    return filter(el => matches(el, 0));
  };

  const others = () => (els) => {
    const targets = els.filter(el => !els.some(parent => parent !== el && parent.contains(el)));
    const keep = new Set(targets);
    const discard = new Set();
    for (let el of targets) {
      for (; el && el !== document.body && el !== document.head; el = el.parentElement) {
        keep.add(el);
        discard.delete(el);
        for (const sibling of el.parentElement?.children || []) {
          if (!keep.has(sibling) && !/^(head|link|meta|script|style)$/.test(sibling.localName)) discard.add(sibling);
        }
      }
    }
    return [...discard];
  };

  const clearShadowPoll = () => {
    if (state.shadowPollTimer !== null) {
      clearTimeout(state.shadowPollTimer);
      state.shadowPollTimer = null;
    }
  };

  const shadowRootsNeedPass = () => {
    for (const root of state.shadowRoots) {
      if (!root.host.isConnected) return true;
    }
    for (const probe of state.shadowProbes) {
      try {
        for (const el of probe()) {
          const root = el.shadowRoot;
          if (root && !state.shadowRoots.has(root)) return true;
        }
      } catch {
        // Ignore transient probe errors; pass() handles dead filters.
      }
    }
    return false;
  };

  const scheduleShadowPoll = () => {
    if (!state.shadowWatch || !state.observe || state.shadowPollTimer !== null) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    state.shadowPollTimer = setTimeout(() => {
      state.shadowPollTimer = null;
      if (!state.shadowWatch || !state.observe) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (shadowRootsNeedPass()) {
        state.shadowPollDelay = SHADOW_POLL_MIN_MS;
        schedule();
      } else {
        state.shadowPollDelay = Math.min(state.shadowPollDelay * 2, SHADOW_POLL_MAX_MS);
      }
      scheduleShadowPoll();
    }, state.shadowPollDelay);
  };

  const startShadowWatch = () => {
    if (state.shadowWatch) return;
    state.shadowWatch = true;
    state.shadowPollDelay = SHADOW_POLL_MIN_MS;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        clearShadowPoll();
      } else if (state.shadowWatch && state.observe) {
        state.shadowPollDelay = SHADOW_POLL_MIN_MS;
        scheduleShadowPoll();
      }
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibility);
      state.cleanups.push(() => document.removeEventListener('visibilitychange', onVisibility));
    }
    state.cleanups.push(clearShadowPoll);
    scheduleShadowPoll();
  };

  const shadow = (arg) => {
    startShadowWatch();
    return expand(el => {
      const root = el.shadowRoot;
      if (!root) return [];
      state.shadowRoots.add(root);
      return Array.from(root.querySelectorAll(arg || '*'));
    });
  };

  const nested = (arg, type) => {
    const run = compileSelector(arg);
    const self = type === 'not' || type === 'is' || type === 'where';
    const negate = type === 'not' || type === 'if-not';
    const fn = filter(el => run.exists(el, self) !== negate);
    if (!negate && run.docChecks.length) fn.docChecks = run.docChecks;
    return fn;
  };

  // Document-level guards that do not depend on candidate elements; checking them
  // first skips DOM queries on non-matching passes and lets a following CSS or
  // XPath operator query directly instead of scanning `document.querySelectorAll('*')`.
  const GATES = new Map([
    ['matches-path', pathGate],
    ['matches-media', mediaGate],
  ]);

  const OPS = new Map([
    ['css-selector', cssOp],
    ['has-text', hasText],
    ['matches-property', matchesProperty],
    ['matches-prop', matchesProperty],
    ['others', others],
    ['shadow', shadow],
    // The shared observer already watches attributes throughout each subtree.
    ['watch-attr', () => noopOp],
    ...['has', 'if', 'if-not', 'not', 'is', 'where'].map(type => [type, arg => nested(arg, type)]),
    ['matches-attr', matchesAttr],
    ['matches-css', matchesCss],
    ['matches-css-after', (a) => matchesCss(`after, ${a}`)],
    ['matches-css-before', (a) => matchesCss(`before, ${a}`)],
    ['min-text-length', minTextLength],
    ['upward', upward],
    ['xpath', (a) => expand((el) => xpathNodes(unquote(a), el))],
  ]);

  // Generated attribute per style text; buffered into state.styleText and flushed once per pass.
  const styleAttr = (css, pseudo = '') => {
    const key = pseudo + css;
    let attr = state.styles.get(key);
    if (attr) return attr;
    attr = token();
    state.styles.set(key, attr);
    state.styleText += `[${attr}]${pseudo}{${css}}\n`;
    state.stylesDirty = true;
    return attr;
  };

  // Returns (el, mark) => void. Hide and style record a mark; the rest act immediately.
  const compileAction = (action, pseudo) => {
    if (!action) return (el, mark) => mark(el, styleAttr(DEFAULT_STYLE));
    const { type, arg } = action;
    switch (type) {
      case 'remove':
        return (el) => el.remove();
      case 'style': {
        if (!arg || BAD_STYLE.test(arg)) throw new Error('style: rejected');
        const d = svgPath(arg);
        return (el, mark) => {
          mark(el, styleAttr(arg, pseudo));
          if (d !== undefined && el.getAttribute('d') !== d) el.setAttribute('d', d);
        };
      }
      case 'remove-attr': {
        const match = toMatcher(unquote(arg), true);
        return (el) => {
          for (const n of el.getAttributeNames()) if (match(n)) el.removeAttribute(n);
        };
      }
      case 'remove-class': {
        const match = toMatcher(unquote(arg), true);
        return (el) => {
          for (const c of Array.from(el.classList)) if (match(c)) el.classList.remove(c);
        };
      }
      default:
        throw new Error('unknown action');
    }
  };

  const buildSelector = (gates, rest, ops) => {
    const head = rest[0];
    const headCss = head?.type === 'css-selector' ? head.arg.trim() : null;
    const headCombinator = headCss !== null && /^[>+~]/.test(headCss);
    const headCssRelative = headCss !== null && (headCombinator || head.arg !== head.arg.trimStart());
    const headXpath = head?.type === 'xpath' ? unquote(head.arg) : null;
    const hasOthers = rest.some((s) => s.type === 'others');
    const hasShadow = rest.some((s) => s.type === 'shadow');
    const docChecks = [];
    if (!hasShadow) {
      for (let i = 0; i < ops.length; i++) {
        if (ops[i].docCheck) docChecks.push(ops[i].docCheck);
        if (ops[i].docChecks) docChecks.push(...ops[i].docChecks);
      }
    }
    const matchesEl = (el, startOp) => {
      let i = startOp;
      for (; i < ops.length; i++) {
        const pred = ops[i].pred;
        if (!pred) break;
        if (!pred(el)) return false;
      }
      if (i === ops.length) return true;
      let els = [el];
      for (; i < ops.length && els.length; i++) els = ops[i](els);
      return els.length !== 0;
    };
    const matchesAny = (candidates, startOp) => {
      for (let i = 0; i < candidates.length; i++) {
        if (matchesEl(candidates[i], startOp)) return true;
      }
      return false;
    };
    const run = (root = document, self = false) => {
      for (let i = 0; i < gates.length; i++) if (!gates[i]()) return [];
      const p = root === document && !hasShadow ? state.pass : null;
      if (p && p.docText !== undefined && docChecks.length
        && (headCss === null || state.docCheckCount >= DOC_TEXT_MIN_FILTERS)
        && !passesDocChecks(docChecks, p.docText)) {
        return [];
      }
      let list;
      let skip = 0;
      if (headCss !== null) {
        if (self) list = headCssRelative ? ops[0]([root]) : (root.matches(headCss) ? [root] : []);
        else if (headCombinator) list = ops[0]([root]);
        else list = root === document ? queryDoc(headCss) : root.querySelectorAll(headCss);
        skip = 1;
      } else if (headXpath !== null) {
        list = xpathNodes(headXpath, root);
        skip = 1;
      } else if (root === document) {
        if (p && docChecks.length && !passesDocChecks(docChecks, getDocText())) return [];
        list = queryDocAll();
      } else {
        list = [root];
      }
      if (!list.length) return [];
      if (p && docChecks.length && state.docCheckCount >= DOC_TEXT_MIN_FILTERS
        && list.length >= DOC_TEXT_MIN_CANDIDATES && !passesDocChecks(docChecks, getDocText())) {
        return [];
      }
      if (skip === ops.length) return list;
      let els;
      if (ops[skip].pred) {
        let end = skip + 1;
        while (end < ops.length && ops[end].pred) end++;
        els = [];
        for (let i = 0; i < list.length; i++) {
          const el = list[i];
          let ok = true;
          for (let j = skip; j < end; j++) {
            if (!ops[j].pred(el)) {
              ok = false;
              break;
            }
          }
          if (ok) els.push(el);
        }
        skip = end;
      } else {
        els = Array.isArray(list) ? list : Array.from(list);
      }
      for (let i = skip; i < ops.length && els.length; i++) els = ops[i](els);
      return els;
    };
    run.headCss = !headCombinator && headCss !== null ? headCss : null;
    run.docChecks = hasShadow ? [] : docChecks;
    run.exists = (root = document, self = false) => {
      for (let i = 0; i < gates.length; i++) if (!gates[i]()) return false;
      if (!hasShadow && docChecks.length && state.pass?.docText !== undefined && state.docCheckCount >= DOC_TEXT_MIN_FILTERS
        && (state.shadowRoots.size === 0 || root === document || root.getRootNode() === document)
        && !passesDocChecks(docChecks, state.pass.docText)) {
        return false;
      }
      if (hasOthers) return run(root, self).length !== 0;
      if (headCss !== null) {
        if (self && !headCssRelative) {
          return root.matches(headCss) && (ops.length === 1 || matchesEl(root, 1));
        }
        if (self || headCombinator) {
          const q = relativeQuery(root, headCss);
          if (!q) return false;
          if (ops.length === 1) return q[0].querySelector(q[1]) !== null;
          return matchesAny(q[0].querySelectorAll(q[1]), 1);
        }
        if (ops.length === 1) return root.querySelector(headCss) !== null;
        const candidates = root === document ? queryDoc(headCss) : root.querySelectorAll(headCss);
        return matchesAny(candidates, 1);
      }
      if (headXpath !== null) {
        const candidates = xpathNodes(headXpath, root);
        return ops.length === 1 ? candidates.length !== 0 : matchesAny(candidates, 1);
      }
      return root === document ? matchesAny(queryDocAll(), 0) : matchesEl(root, 0);
    };
    return run;
  };

  const compileSelector = (selector) => {
    if (!Array.isArray(selector) || selector.length === 0) throw new Error('empty selector');
    const gates = [];
    const rest = [];
    const ops = [];
    for (const step of selector) {
      const { type, arg } = step;
      const makeGate = GATES.get(type);
      const make = makeGate || OPS.get(type);
      if (!make || (typeof arg !== 'string' && !Array.isArray(arg))) throw new Error('bad operator');
      if (arg === '' && type !== 'others' && type !== 'watch-attr' && type !== 'shadow') throw new Error('empty argument');
      const run = make(arg);
      trackOperator(type, arg);
      if (makeGate) {
        gates.push(run);
      } else {
        rest.push(step);
        ops.push(run);
      }
    }
    return buildSelector(gates, rest, ops);
  };

  const hasBackref = (pattern) => {
    let found = false;
    pattern.replace(/\\./g, (m) => {
      if (BACKREF.test(m)) found = true;
      return '';
    });
    return found;
  };

  const parseMergeable = (parsed) => {
    if (!parsed || parsed.action) return null;
    const sel = parsed.selector;
    if (!Array.isArray(sel)) return null;
    let headCss = '';
    let step;
    if (sel.length === 1) {
      step = sel[0];
    } else if (sel.length === 2 && sel[0]?.type === 'css-selector' && typeof sel[0].arg === 'string') {
      const trimmed = sel[0].arg.trim();
      if (!trimmed || /^[>+~]/.test(trimmed)) return null;
      headCss = trimmed;
      step = sel[1];
    } else {
      return null;
    }
    if (step?.type !== 'has-text' || typeof step.arg !== 'string' || step.arg === '') return null;
    const raw = unquote(step.arg);
    if (!raw) return null;
    const m = REGEX_LITERAL.exec(raw);
    if (!m) return { headCss, flags: '', src: escapeRegex(raw), docSafe: true, parsed };
    if (m[2].includes('u') || m[2].includes('m') || hasBackref(m[1])) return null;
    new RegExp(m[1], m[2]);
    return { headCss, flags: m[2], src: `(?:${m[1]})`, docSafe: canPrecheckRegex(m[1]), parsed };
  };

  const compileMergedHasText = (headCss, re, docSafe) => {
    if (headCss) trackCss(headCss);
    state.deps.text = true;
    const match = (v) => re.test(v);
    const textOp = makeTextFilter(match, docSafe ? match : null);
    const rest = headCss
      ? [{ type: 'css-selector', arg: headCss }, { type: 'has-text', arg: '' }]
      : [{ type: 'has-text', arg: '' }];
    const ops = headCss ? [cssOp(headCss), textOp] : [textOp];
    return { dead: false, run: buildSelector([], rest, ops), act: compileAction(undefined) };
  };

  const compileFilter = (json) => {
    let { selector, action } = typeof json === 'string' ? JSON.parse(json) : json;
    // querySelectorAll never matches a pseudo-element, so a style on `a::before`
    // marks what `a` matches and styles the pseudo-element through the mark.
    const last = Array.isArray(selector) ? selector[selector.length - 1] : undefined;
    const pseudo = action?.type === 'style' && last?.type === 'css-selector' && typeof last.arg === 'string'
      ? PSEUDO_ELEMENT.exec(last.arg.trim())?.[0] : undefined;
    if (pseudo) selector = [...selector.slice(0, -1), { ...last, arg: last.arg.trim().slice(0, -pseudo.length) }];
    const compiled = { dead: false, run: compileSelector(selector), act: compileAction(action, pseudo) };
    // Record each shadow host prefix so the shadow poll inspects only hosts instead
    // of running a full procedural pass on every interval.
    if (Array.isArray(selector)) {
      let lastShadow = -1;
      for (let i = 0; i < selector.length; i++) if (selector[i]?.type === 'shadow') lastShadow = i;
      if (lastShadow > 0) {
        try {
          state.shadowProbes.push(compileSelector(selector.slice(0, lastShadow)));
        } catch {
          // Prefix compilation failure falls back to scanning document elements.
          state.shadowProbes.push(() => Array.from(document.querySelectorAll('*')));
        }
      } else if (lastShadow === 0) {
        state.shadowProbes.push(() => Array.from(document.querySelectorAll('*')));
      }
    }
    trackAction(action);
    return compiled;
  };

  const pass = () => {
    const pending = [];
    state.pass = { queries: new Map(), text: new WeakMap(), all: null, styles: null, docText: undefined, docResults: null };
    try {
      for (const f of state.filters) {
        if (f.dead) continue;
        try {
          const els = f.run();
          if (els.length) pending.push(f, els);
        } catch {
          // A filter that fails on this page (bad selector, regex or xpath) cannot start working later.
          f.dead = true;
        }
      }
    } finally {
      state.pass = null;
    }

    const next = new Map();
    let newShadowRoots = null;
    const mark = (el, attr) => {
      const root = el.getRootNode();
      if (root.host && !state.shadowStyles.has(root)) {
        if (!newShadowRoots) newShadowRoots = new Set();
        newShadowRoots.add(root);
      }
      let set = next.get(el);
      if (!set) next.set(el, (set = new Set()));
      set.add(attr);
    };
    for (let i = 0; i < pending.length; i += 2) {
      const f = pending[i];
      const els = pending[i + 1];
      try {
        for (let j = 0; j < els.length; j++) {
          const el = els[j];
          if (el.isConnected) f.act(el, mark);
        }
      } catch {
        f.dead = true;
      }
    }
    if (state.styleText) {
      if (!state.styleEl) {
        state.styleEl = document.createElement('style');
        state.styleEl.textContent = state.styleText;
      } else if (state.stylesDirty) {
        state.styleEl.textContent = state.styleText;
      }
      if (!state.styleEl.isConnected) (document.head || document.documentElement)?.append(state.styleEl);
    }
    if (state.stylesDirty) {
      for (const [root, sheet] of state.shadowStyles) {
        if (root.host.isConnected) sheet.textContent = state.styleText;
      }
      state.stylesDirty = false;
    }
    if (newShadowRoots) {
      for (const root of newShadowRoots) {
        if (!root.host.isConnected || state.shadowStyles.has(root)) continue;
        const sheet = document.createElement('style');
        sheet.textContent = state.styleText;
        root.append(sheet);
        state.shadowStyles.set(root, sheet);
      }
    }
    for (const [el, attrs] of state.marks) {
      const cur = next.get(el);
      for (const a of attrs) if (!cur || !cur.has(a)) el.removeAttribute(a);
    }
    for (const [el, attrs] of next) {
      if (!el.isConnected) {
        next.delete(el);
        continue;
      }
      for (const a of attrs) if (!el.hasAttribute(a)) el.setAttribute(a, '');
    }
    state.marks = next;
    for (const [root, sheet] of state.shadowStyles) {
      if (root.host.isConnected) continue;
      sheet.remove();
      state.shadowStyles.delete(root);
      state.shadowRoots.delete(root);
    }
    // Nonmatching and nonstyling rules discover roots without creating sheets.
    for (const root of state.shadowRoots) {
      if (!root.host.isConnected) state.shadowRoots.delete(root);
    }
  };

  const ensureObserved = (forceReset = false) => {
    if (!state.observe) {
      if (state.observed) {
        observer.disconnect();
        state.observed = false;
        state.observedRoots.clear();
      }
      return;
    }
    let rootsChanged = forceReset || !state.observed;
    if (!rootsChanged) {
      for (const root of state.shadowRoots) {
        if (root.host.isConnected && !state.observedRoots.has(root)) {
          rootsChanged = true;
          break;
        }
      }
    }
    if (!rootsChanged) {
      for (const root of state.observedRoots) {
        if (!state.shadowRoots.has(root) || !root.host.isConnected) {
          rootsChanged = true;
          break;
        }
      }
    }
    if (!rootsChanged) return;
    observer.disconnect();
    state.observedRoots.clear();
    try {
      const options = observeOptions();
      observer.observe(document, options);
      for (const root of state.shadowRoots) {
        if (root.host.isConnected) {
          observer.observe(root, options);
          state.observedRoots.add(root);
        }
      }
      state.observed = true;
    } catch {
      state.observed = false;
      // Non-HTML or disconnected documents may reject MutationObserver.
    }
  };

  // Discards records caused by our own attribute and style writes without
  // tearing down the observer when the watched roots and options have not changed.
  const sync = (forceReobserve = false) => {
    const started = now();
    try {
      pass();
    } catch {
      // Keep the page usable; the next mutation retries.
    } finally {
      observer.takeRecords();
      ensureObserved(forceReobserve);
      state.lastPassCost = Math.max(0, now() - started);
      state.lastPassAt = now();
    }
  };

  const clearScheduledPass = () => {
    state.queued = false;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.raf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(state.raf);
      state.raf = null;
    }
  };

  // Batch bursts of mutations into one pass per frame (or 100 ms if frames are
  // paused), throttled so passes use at most ~10% of wall time (capped at 500 ms).
  const schedule = () => {
    if (state.queued) return;
    state.queued = true;
    const go = () => {
      if (!state.queued) return;
      clearScheduledPass();
      sync(false);
    };
    const cooldown = Math.min(state.lastPassCost * 9, THROTTLE_MAX_MS);
    const wait = state.lastPassAt > 0 ? Math.max(0, state.lastPassAt + cooldown - now()) : 0;
    if (wait > 0) {
      state.timer = setTimeout(go, Math.ceil(wait));
      return;
    }
    if (typeof requestAnimationFrame === 'function') state.raf = requestAnimationFrame(go);
    state.timer = setTimeout(go, 100);
  };

  const apply = (filters, options) => {
    clearScheduledPass();
    for (const cleanup of state.cleanups) cleanup();
    state.cleanups = [];
    state.shadowWatch = false;
    state.shadowPollDelay = SHADOW_POLL_MIN_MS;
    state.shadowProbes = [];
    state.shadowRoots.clear();
    state.filters = [];
    state.sharedCss.clear();
    state.deps = newDeps();
    state.lastPassAt = 0;
    state.lastPassCost = 0;
    const pushFilter = (parsed) => {
      try {
        state.filters.push(compileFilter(parsed));
      } catch {
        // A malformed filter is skipped; the others still apply.
      }
    };
    const mergeBuckets = new Map();
    for (const json of filters || []) {
      try {
        const parsed = typeof json === 'string' ? JSON.parse(json) : json;
        const mergeable = parseMergeable(parsed);
        if (mergeable) {
          const key = `${mergeable.headCss}\0${mergeable.flags}\0${mergeable.docSafe ? 1 : 0}`;
          let bucket = mergeBuckets.get(key);
          if (!bucket) {
            bucket = { headCss: mergeable.headCss, flags: mergeable.flags, docSafe: mergeable.docSafe, entries: [] };
            mergeBuckets.set(key, bucket);
          }
          bucket.entries.push(mergeable);
        } else {
          state.filters.push(compileFilter(parsed));
        }
      } catch {
        // A malformed filter is skipped; the others still apply.
      }
    }
    for (const { headCss, flags, docSafe, entries } of mergeBuckets.values()) {
      for (let i = 0; i < entries.length; i += MERGE_BATCH_MAX) {
        const chunk = entries.slice(i, i + MERGE_BATCH_MAX);
        if (chunk.length === 1) {
          pushFilter(chunk[0].parsed);
          continue;
        }
        try {
          const re = new RegExp(chunk.map((e) => e.src).join('|'), flags);
          state.filters.push(compileMergedHasText(headCss, re, docSafe));
        } catch {
          for (const entry of chunk) pushFilter(entry.parsed);
        }
      }
    }
    const cssCounts = new Map();
    state.docCheckCount = 0;
    for (const f of state.filters) {
      const css = f.run.headCss;
      if (css) {
        cssCounts.set(css, (cssCounts.get(css) || 0) + 1);
        if (f.run.docChecks.length) state.docCheckCount++;
      }
    }
    for (const [css, count] of cssCounts) {
      if (count >= 2) state.sharedCss.add(css);
    }
    state.observe = options?.observe !== false;
    sync(true);
    if (state.shadowWatch) scheduleShadowPoll();
  };

  globalThis.wbeProcedural = { apply };
  return null;
})();
