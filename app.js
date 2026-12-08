const $ = sel => document.querySelector(sel);

// Small DOM helper: element with class and text. Text goes in via
// textContent, so table content can never be mistaken for HTML.
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function loadJSON(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
  catch (e) { return fallback; }
}
function saveJSON(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
}

// ---------- state ----------
let TABLES = [];              // flat index from /api/tables
let BUNDLES = [];             // bundle spec objects, in print order
let TMETA = {};               // table id -> {title, shape, columns}
let TBYID = new Map();        // table id -> its /api/tables entry
let COLLS = [];               // your collections, from collections.json
let COLLS_ERR = null;         // why they couldn't be loaded; editing is off

// Each browse mode is just a pair of fields to group the flat index by.
// Adding a future mode = one more line here.
const MODES = {
  category: { label: 'Category', levels: ['category', 'subcategory'] },
  source:   { label: 'Source',   levels: ['publisher', 'book'] },
};
// q: the search box. While it holds text the sidebar lists matching tables
// instead of the tab's own list; the tab keeps its place underneath.
const state = { mode: 'category', lv1: null, lv2: null, bundleOpen: null,
                procOpen: null, q: '' };

let HISTORY = loadJSON('hr-history', []);   // newest first
const HISTORY_CAP = 200;

// ---------- where the answers come from ----------
// Started with `python app.py`, every /api/... call goes to that server. In
// the browser version (made by scripts/build_static.py, which sets
// OPEN_ROLLER_STATIC in the page) there is no server: the same Python runs in
// this browser, in a worker, and the calls go to it instead. Everything below
// this section asks through api() and can't tell the two apart.
const STATIC = window.OPEN_ROLLER_STATIC || null;
const COLLS_KEY = 'hr-collections';   // the browser version's collections.json
let PY = null;                        // the worker, once the first call is made
let PY_ERROR = null;                  // why Python could not start
let PY_CALLS = 0;
const PY_WAITING = new Map();         // call number -> what is waiting for it

function api(url, opts) {
  return STATIC ? pyCall(url, opts) : fetch(url, opts);
}

// What to show when a call got no answer at all.
function noAnswer() {
  return STATIC ? (PY_ERROR || 'Python is not running') : 'Server not running';
}

function pyFailed(why) {
  PY_ERROR = 'Could not start: ' + why;
  for (const w of PY_WAITING.values()) w.reject(new TypeError(PY_ERROR));
  PY_WAITING.clear();
}

function pyStart() {
  const worker = new Worker(STATIC.worker, { type: 'module' });
  worker.onerror = e => pyFailed(e.message || 'the worker did not load');
  worker.onmessage = e => {
    const m = e.data;
    if (m.type === 'failed') return pyFailed(m.error);
    if (m.type === 'ready') {         // how long the start took, for the curious
      STATIC.started = { ms: Math.round(performance.now()), marks: m.marks,
                         downloads: m.downloads, log: m.log };
      return;
    }
    const w = PY_WAITING.get(m.id);
    PY_WAITING.delete(m.id);
    if (!w) return;
    if (m.failed) return w.reject(new TypeError(m.failed));
    // A saved list of collections is kept by this browser, as text, and
    // handed back to Python the next time the page opens.
    if (w.saving && m.status === 200) {
      try {
        localStorage.setItem(COLLS_KEY, JSON.stringify(JSON.parse(m.text).collections));
      } catch (err) {
        m.status = 500;
        m.text = JSON.stringify({ error: 'this browser would not store them' });
      }
    }
    w.resolve(new Response(m.text, {
      status: m.status, headers: { 'Content-Type': 'application/json' } }));
  };
  let saved = null;
  try { saved = localStorage.getItem(COLLS_KEY); } catch (e) {}
  const full = u => new URL(u, location.href).href;
  worker.postMessage({ type: 'init', pyodide: full(STATIC.pyodide),
                       bundle: full(STATIC.bundle), collections: saved });
  return worker;
}

// The same promise a call to the server gives: a Response with the status
// and the JSON.
function pyCall(url, opts = {}) {
  return new Promise((resolve, reject) => {
    if (PY_ERROR) return reject(new TypeError(PY_ERROR));
    if (!PY) PY = pyStart();
    const method = opts.method || 'GET';
    const id = ++PY_CALLS;
    PY_WAITING.set(id, { resolve, reject,
      saving: method === 'PUT' && url === '/api/collections' });
    PY.postMessage({ type: 'call', id, method, url, body: opts.body,
                     contentType: (opts.headers || {})['Content-Type'] });
  });
}

// ---------- boot ----------
async function init() {
  buildModeTabs();
  wireChrome();
  renderFeed();
  renderOracle();
  loadOracles();
  if (STATIC) $('#corpus-note').textContent = 'Loading';
  let d;
  try {
    const r = await api('/api/tables');
    d = await r.json();
  } catch (e) {
    $('#corpus-note').textContent = noAnswer();
    return;
  }
  TABLES = d.tables;
  TBYID = new Map(TABLES.map(t => [t.id, t]));
  for (const t of TABLES) t.find = findWords(t);
  $('#corpus-note').textContent = `${TABLES.length} tables`;
  loadCredits();
  await loadColls();
  try {
    const rb = await api('/api/bundles');
    const db = await rb.json();
    BUNDLES = db.bundles || [];
    TMETA = db.tableMeta || {};
    STRUCTURE = db.structure || null;
    CHLABELS = db.chapterLabels || {};
  } catch (e) { /* no bundles: the tab simply doesn't appear */ }
  try {
    const rp = await api('/api/procedures');
    PROCS = (await rp.json()).procedures || [];
  } catch (e) { /* no procedures: the tab simply doesn't appear */ }
  try {
    const rs = await api('/api/statblocks');
    let items = {};
    try { items = (await (await api('/api/items')).json()).sources || {}; }
    catch (e) { /* no item cards: only monsters are linked */ }
    const sb = await rs.json();
    CARD_USES = sb.uses || {};
    buildStatMatchers(sb.sources || {}, items, sb.aliases || {});
    renderFeed();                      // history drawn before the names arrived
  } catch (e) { /* no stat blocks: names simply stay plain text */ }
  renderStatPins();
  const view = loadJSON('hr-view', null);
  if (view && (view.mode === 'bundles' ? BUNDLES.length
             : view.mode === 'procedures' ? PROCS.length
             : view.mode === 'collections' || MODES[view.mode])) {
    state.mode = view.mode;
    state.lv1 = view.lv1;
    state.lv2 = view.lv2;
  }
  // Unless something was typed while the tables were loading.
  if (view && view.q && !state.q) {
    state.q = view.q;
    $('#search').value = view.q;
    $('#search-clear').hidden = false;
  }
  buildModeTabs();
  renderBrowse();
  if (view && view.bundleOpen &&
      BUNDLES.some(b => b.id === view.bundleOpen)) openBundle(view.bundleOpen);
  else if (view && view.procOpen &&
      PROCS.some(p => p.id === view.procOpen)) openProcedure(view.procOpen);
}

// ----- Credits: the app's name, and each source's own credit line -----
async function loadCredits() {
  let d;
  try { d = await (await api('/api/credits')).json(); } catch (e) { return; }
  if (d.name) { document.title = d.name; $('#app-name').textContent = d.name; }
  const box = $('#credits');
  box.replaceChildren();
  const head = el('div', 'credits-head');
  head.append(el('h2', null, 'Credits'));
  const close = el('button', 'ghost-btn', 'Close');
  close.onclick = () => box.close();
  head.append(close);
  box.append(head);
  for (const s of d.sources || []) {
    const item = el('section', 'credit');
    item.append(el('h3', null, s.book || s.id));
    item.append(el('p', 'credit-meta',
      [s.publisher, s.license, `${s.tables} tables`].filter(Boolean).join(' · ')));
    if (s.credit) item.append(el('p', null, s.credit));
    box.append(item);
  }
  if (d.icons) {                        // the page's own icons
    const item = el('section', 'credit');
    item.append(el('h3', null, 'Icons'));
    item.append(el('p', 'credit-meta', [d.icons.name, d.icons.publisher, d.icons.license]
      .filter(Boolean).join(' · ')));
    if (d.icons.credit) item.append(el('p', null, d.icons.credit));
    box.append(item);
  }
  $('#credits-btn').onclick = () => { if (!box.open) box.showModal(); };
  box.onclick = e => { if (e.target === box) box.close(); };  // click outside
}

function wireChrome() {
  const themeBtn = $('#theme-toggle');
  const syncLabel = () => {
    themeBtn.textContent =
      document.documentElement.classList.contains('dark') ? 'Light' : 'Dark';
  };
  syncLabel();
  themeBtn.onclick = () => {
    const dark = document.documentElement.classList.toggle('dark');
    try { localStorage.setItem('hr-theme', dark ? 'dark' : 'light'); } catch (e) {}
    syncLabel();
  };
  $('#clear-history').onclick = () => {
    if (HISTORY.length && confirm('Clear the roll history?')) {
      HISTORY = [];
      saveJSON('hr-history', HISTORY);
      renderFeed();
    }
  };
  const box = $('#search');
  box.oninput = () => setQuery(box.value);
  box.onkeydown = e => { if (e.key === 'Escape' && box.value) setQuery(''); };
  $('#search-clear').onclick = () => { setQuery(''); box.focus(); };
  $('#backdrop').onclick = closeFlyout;
  $('#oracle-btn').onclick = rollOracle;
  $('#oracle-btn').oncontextmenu = e => {
    e.preventDefault();
    if ($('#oracle-menu').hidden) openOracleMenu(); else closeOracleMenu();
  };
  // On touch screens the oracle list stays up until a tap elsewhere.
  document.addEventListener('click', e => {
    if (e.target.closest('#oracle')) return;
    $('#oracle').classList.remove('open');
    closeOracleMenu();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      closeMenu(); closeFlyout(); $('#oracle').classList.remove('open');
      closeOracleMenu();
      hideStatCard();
    }
  });
  wireStatCards();
  // The Add menu closes on any click outside it, or when its row moves.
  document.addEventListener('click', closeMenu);
  $('#list').addEventListener('scroll', closeMenu);
  window.addEventListener('resize', closeMenu);
}

function buildModeTabs() {
  const bar = $('#modes');
  bar.replaceChildren();
  const tabs = Object.entries(MODES).map(([key, m]) => [key, m.label, 1]);
  // Tabs that only appear when the server has something to put in them
  // (Collections always shows, so there is somewhere to start one).
  tabs.push(['collections', 'Collections', 1],
            ['bundles', 'Bundles', BUNDLES.length],
            ['procedures', 'Procedures', PROCS.length]);
  for (const [key, label, n] of tabs) {
    if (!n) continue;
    // No tab is underlined while search results fill the list.
    const on = key === state.mode && !state.q;
    const b = el('button', 'mode' + (on ? ' active' : ''), label);
    b.onclick = () => {
      state.mode = key;
      state.lv1 = state.lv2 = null;
      if (state.q) { setQuery(''); return; }
      buildModeTabs();
      renderBrowse();
    };
    bar.append(b);
  }
}

// ---------- browse ----------
function crumbLink(label, onclick) {
  const a = el('a', 'crumb', label);
  a.href = '#';
  a.onclick = e => { e.preventDefault(); onclick(); };
  return a;
}

function groupCounts(items, field) {
  const m = new Map();
  for (const t of items) m.set(t[field], (m.get(t[field]) || 0) + 1);
  return [...m.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
}

function renderBrowse() {
  closeMenu();
  saveView();
  if (state.q) { renderSearch(); return; }
  const crumbs = $('#crumbs');
  // The two outline tabs need no breadcrumb: the active tab names them.
  crumbs.hidden = state.mode === 'bundles' || state.mode === 'procedures';
  if (state.mode === 'bundles') { renderBundleNav(); return; }
  if (state.mode === 'procedures') { renderProcNav(); return; }
  if (state.mode === 'collections') { renderCollectionNav(); return; }
  const [f1, f2] = MODES[state.mode].levels;
  const list = $('#list');
  crumbs.replaceChildren();
  list.replaceChildren();

  crumbs.append(crumbLink('All', () => {
    state.lv1 = state.lv2 = null; renderBrowse();
  }));
  if (state.lv1) {
    crumbs.append(el('span', 'sep', '›'));
    crumbs.append(crumbLink(state.lv1, () => { state.lv2 = null; renderBrowse(); }));
  }
  if (state.lv2) {
    crumbs.append(el('span', 'sep', '›'));
    crumbs.append(el('span', 'crumb here', state.lv2));
  }

  if (!state.lv1) {
    for (const [name, count] of groupCounts(TABLES, f1))
      list.append(navRow(name, count, () => { state.lv1 = name; renderBrowse(); }));
  } else {
    const inLv1 = TABLES.filter(t => t[f1] === state.lv1);
    if (!state.lv2) {
      for (const [name, count] of groupCounts(inLv1, f2))
        list.append(navRow(name, count, () => { state.lv2 = name; renderBrowse(); }));
    } else {
      for (const t of inLv1.filter(t => t[f2] === state.lv2))
        list.append(tableRow(t));
    }
  }
}

function navRow(name, count, onclick) {
  const li = el('li', 'row');
  li.append(el('span', 'name', name), el('span', 'count', String(count)));
  li.onclick = onclick;
  return li;
}

// Inside a collection (`coll`) a row offers Remove; everywhere else, Add.
function tableRow(t, coll) {
  const li = el('li', 'row');
  const main = el('div', 'main');
  main.append(el('span', 't-title', t.title));
  // Source mode already names the book in the breadcrumb (search results don't).
  if (state.mode !== 'source' || state.q) main.append(el('span', 't-sub', t.book));
  li.append(main);
  li.append(coll ? removeButton(coll, t.id) : addButton(t));
  if (t.rollable) li.append(miniRollButton(t));
  li.onclick = () => openFlyout(t.id);
  return li;
}

function miniRollButton(t) {
  const b = el('button', 'roll-mini', 'Roll');
  b.onclick = e => { e.stopPropagation(); doRoll(t); };
  return b;
}

// ---------- search ----------
// Every word typed must start a word in the table's title, book, publisher,
// category, subcategory or tags: "tav" finds Tavern, "elf" doesn't find Shelf.
// Tables whose titles hold more of the words come first, then A-Z.
function words(s) {
  return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/['’]/g, '')
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

// Book initials: "The Lazy GM's Resource Document" also answers to lgrd,
// "System Reference Document 5.2.1" to srd521, and a book with a colon in its
// name to the initials of the part after it as well.
function initials(book) {
  const out = [];
  for (const part of [book, ...book.split(':').slice(1)]) {
    const w = words(part);
    if (w[0] === 'the') w.shift();
    if (w.length > 1)
      out.push(w.map(x => /^(\d+|[ivx]+)$/.test(x) ? x : x[0]).join(''));
  }
  return out;
}

function findWords(t) {
  // Tags are namespace:value; only the value is worth matching.
  const tags = (t.tags || []).map(tag => tag.slice(tag.indexOf(':') + 1));
  return {
    title: words(t.title),
    rest: [t.book, t.publisher, t.category, t.subcategory, ...tags]
      .flatMap(words).concat(initials(t.book)),
  };
}

// A typed word plus its singular, so "taverns" also finds Tavern.
function forms(w) {
  const out = [w];
  if (w.length > 4 && w.endsWith('ies')) out.push(w.slice(0, -3) + 'y');
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) {
    out.push(w.slice(0, -1));
    if (/(ch|sh|x|ss|z)es$/.test(w)) out.push(w.slice(0, -2));
  }
  return out;
}

function searchTables(q) {
  const typed = words(q).map(forms);
  if (!typed.length) return [];
  const has = (list, fs) => list.some(w => fs.some(f => w.startsWith(f)));
  const hits = [];
  for (const t of TABLES) {
    let inTitle = 0;
    const all = typed.every(fs => {
      if (has(t.find.title, fs)) { inTitle++; return true; }
      return has(t.find.rest, fs);
    });
    if (all) hits.push([inTitle, t]);
  }
  return hits.sort((a, b) => b[0] - a[0]).map(h => h[1]);
}

function renderSearch() {
  const hits = searchTables(state.q);
  const crumbs = $('#crumbs');
  crumbs.hidden = false;
  crumbs.replaceChildren(el('span', 'crumb here', hits.length
    ? `${hits.length} table${hits.length === 1 ? '' : 's'}` : 'No tables match'));
  $('#list').replaceChildren(...hits.map(t => tableRow(t)));
}

function setQuery(text) {
  state.q = text.trim() ? text : '';
  const box = $('#search');
  if (box.value !== text) box.value = text;
  $('#search-clear').hidden = !text;
  buildModeTabs();
  renderBrowse();
  $('#list').scrollTop = 0;
}

// ---------- rolling & history ----------
async function doRoll(t) {
  const entry = { id: t.id, title: t.title, book: t.book,
                  publisher: t.publisher, ts: Date.now() };
  try {
    const r = await api('/api/roll/' + encodeURIComponent(t.id));
    const d = await r.json();
    if (r.ok) entry.result = d.result;
    else entry.error = d.error || ('HTTP ' + r.status);
  } catch (e) {
    entry.error = noAnswer();
  }
  HISTORY.unshift(entry);
  if (HISTORY.length > HISTORY_CAP) HISTORY.length = HISTORY_CAP;
  saveJSON('hr-history', HISTORY);
  renderFeed();
}

function renderFeed() {
  const feed = $('#feed');
  feed.replaceChildren();
  $('#feed-empty').hidden = HISTORY.length > 0 || !!state.bundleOpen ||
                            !!state.procOpen;
  for (const h of HISTORY) feed.append(rollCard(h));
}

function rollCard(h) {
  const li = el('li', 'roll-card' + (h.error ? ' error' : ''));
  if (h.error) li.append(el('div', 'roll-result', h.error));
  else li.append(elDice('div', 'roll-result', h.result,
    diceMem(h, 'dice', h.result, () => saveJSON('hr-history', HISTORY)),
    false, statSource(h.id)));
  const src = el('div', 'roll-src');
  const a = el('a', null, h.title);
  a.onclick = () => openFlyout(h.id);
  src.append(a, el('span', null, ` · ${h.book}`));
  li.append(src);
  return li;
}

// ---------- dice in text ----------
// Dice in a result are drawn as boxes: click one to roll it, click the number
// to roll again. Two kinds: the tables' own {{2d6}} (the server leaves them
// unrolled), and dice written out - "1d4", "d20", "D%", "2d8+4", "1d6 x 10".
// Written dice can't be glued to a letter or digit on either side.
// What may follow either kind and join its box: any "+ 2" / "- 1", then one
// "x 10" / "× 1,000". A "+ 2" only counts when it isn't the start of another
// dice ("1d6 + 2d4" is two boxes) or of a range ("roll 1d6 - 1-2: ...").
const DICE_TAIL =
  String.raw`(?:\s*[-+−–]\s*\d+(?![\p{L}\p{N}]|\s*[-–]\s*\d))*` +
  String.raw`(?:\s*[x×*]\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?![\p{L}\p{N}]))?`;
const DICE_RE = new RegExp(
  String.raw`\{\{(\d+d\d+(?:[+-]\d+)?)\}\}(${DICE_TAIL})` + '|' +
  String.raw`(?<![\p{L}\p{N}_{])(\d*d(?:\d+|%)${DICE_TAIL})(?![\p{L}\p{N}_}])`,
  'giu');
const DICE_PARTS =
  /^(\d*)d(\d+|%)((?:\s*[-+−–]\s*\d+)*)(?:\s*[x×*]\s*([\d,]+))?$/i;

// "2d6 x 10" -> {n: 2, sides: 6, add: 0, mult: 10}; null if it isn't dice.
function parseDice(formula) {
  const m = DICE_PARTS.exec(formula);
  if (!m) return null;
  const n = m[1] ? +m[1] : 1, sides = m[2] === '%' ? 100 : +m[2];
  if (n < 1 || n > 999 || sides < 2 || sides > 100000) return null;
  let add = 0;
  for (const k of m[3].matchAll(/([-+−–])\s*(\d+)/g))
    add += (k[1] === '+' ? 1 : -1) * +k[2];
  return { n, sides, add, mult: m[4] ? +m[4].replace(/,/g, '') : 1 };
}

// 7000 -> "7,000", the way the books print it.
const diceNum = v => v.toLocaleString('en-US');

function rollDice(d) {
  let total = d.add;
  for (let i = 0; i < d.n; i++) total += 1 + Math.floor(Math.random() * d.sides);
  return total * d.mult;
}

// Lowest and highest possible result.
function diceRange(d) {
  return [(d.n + d.add) * d.mult, (d.n * d.sides + d.add) * d.mult];
}

// Every dice in `text`, in order: {start, end, raw, formula, die}.
// `tablesOnly` keeps just the {{...}} kind: a procedure row that reports
// dice it has already rolled ("2d6 rolled 6 ...") passes it, so those stay text.
function findDice(text, tablesOnly) {
  const out = [];
  for (const m of String(text).matchAll(DICE_RE)) {
    if (tablesOnly && !m[1]) continue;
    const formula = m[1] ? m[1] + m[2] : m[3], die = parseDice(formula);
    if (die) out.push({ start: m.index, end: m.index + m[0].length,
                        raw: m[0], formula, die });
  }
  return out;
}

// Clicked values live on the record that owns the text (a history entry, a
// bundle line, a procedure row) under `key`, next to the text they belong
// to, so a rerolled line starts with fresh boxes.
function diceMem(owner, key, text, save) {
  const mine = () => owner[key] && owner[key].t === text;
  return {
    get: i => (mine() ? owner[key].v[i] : undefined),
    set: (i, val) => {
      if (!mine()) owner[key] = { t: text, v: {} };
      owner[key].v[i] = val;
      save();
    },
  };
}

// The text as nodes, each dice a box. Without `mem` a click isn't remembered.
// `src`: the source whose monsters' names become stat block links (see
// "stat blocks" below); leave it out and names stay plain text.
function diceText(text, mem, tablesOnly, src) {
  text = String(text);
  const frag = document.createDocumentFragment();
  const words = (from, to) => frag.append(...statLinks(text, from, to, src));
  let last = 0;
  findDice(text, tablesOnly).forEach((d, i) => {
    if (d.start > last) words(last, d.start);
    frag.append(diceBox(d, mem, i));
    last = d.end;
  });
  if (last < text.length) words(last, text.length);
  return frag;
}

function elDice(tag, cls, text, mem, tablesOnly, src) {
  const n = el(tag, cls);
  n.append(diceText(text, mem, tablesOnly, src));
  return n;
}

// The box holds plain text - the formula, then the rolled number - so it
// selects and copies like the words around it. Its width comes from CSS:
// an unseen ::before carries the formula and the widest possible result
// (data-f, data-wide), so the box is the same size before and after a click.
function diceBox(d, mem, i) {
  const b = el('span', 'dice', d.formula);
  b.setAttribute('role', 'button');
  b.tabIndex = 0;
  const [lo, hi] = diceRange(d.die).map(diceNum);
  b.dataset.f = d.formula;
  b.dataset.wide = lo.length > hi.length ? lo : hi;
  const show = v => {
    b.textContent = diceNum(v);
    b.title = d.formula;
  };
  const kept = mem ? mem.get(i) : undefined;
  if (kept !== undefined) show(kept);
  const roll = e => {
    e.stopPropagation();
    const v = rollDice(d.die);
    show(v);
    b.classList.remove('flash');
    void b.offsetWidth;                 // restart the flash on every click
    b.classList.add('flash');
    if (mem) mem.set(i, v);
  };
  b.onclick = roll;
  b.onkeydown = e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    roll(e);
  };
  return b;
}

// The text as it reads on the page: a clicked dice as its number, an
// unclicked one as its formula.
function plainDice(text, mem, tablesOnly) {
  text = String(text);
  let out = '', last = 0;
  findDice(text, tablesOnly).forEach((d, i) => {
    const v = mem ? mem.get(i) : undefined;
    out += text.slice(last, d.start) + (v !== undefined ? diceNum(v) : d.formula);
    last = d.end;
  });
  return out + text.slice(last);
}

// ---------- stat blocks ----------
// A source that has stat blocks (the server lists them: A5E's
// monsters) gets its monsters' names drawn as links in ITS OWN results:
// hover for a compact stat card, pin the card to keep it on the page. Other
// books' results are never linked - the same word there is that book's
// creature, not this one's.
let STATS = {};                   // source -> {re, names: Map(loose form -> {kind, name, shy})}
const STAT_BLOCKS = new Map();    // 'source/name' -> promise of the block
let STATPINS = loadJSON('hr-statpins', []);   // [{src, name, kind, x, y}], back to front
// Names that are also everyday words in rules text. They link only where the
// text is naming a creature ("37: Scout", "Spy (Cutthroat Variant)"), not in
// "checks made to Scout".
const STAT_SHY = new Set(['scout', 'guard', 'shadow', 'solar', 'noble',
                          'veteran', 'nightmare', 'mimic', 'crusher']);
// "Will-o-Wisp" and "Will-O’-Wisp" are the same name: case and apostrophes aside.
const statLoose = s => s.toLowerCase().replace(/['’]/g, '');

// Whose cards a table's results open: the server's list (book -> card source).
// A5E opens its own; the other 5e books open the D&D SRD 5.2.1's.
let CARD_USES = {};
function statSource(tableId) {
  const book = Object.keys(CARD_USES).find(s => String(tableId).startsWith(s + '.'));
  return book && STATS[CARD_USES[book]] ? CARD_USES[book] : undefined;
}

// The name and its plurals ("wolf" -> "wolves"), by its last word.
function nameForms(name) {
  const m = /^(.*?)([A-Za-z]+)$/.exec(name);
  if (!m) return [name];
  const head = m[1], w = m[2], lw = w.toLowerCase(), out = [name];
  if (/[^aeiou]y$/.test(lw)) out.push(head + w.slice(0, -1) + 'ies');
  else if (/(s|x|z|ch|sh)$/.test(lw)) out.push(head + w + 'es');
  else if (/[^f]fe?$/.test(lw)) out.push(head + w.replace(/fe?$/, 'ves'));
  else if (lw.endsWith('man')) out.push(head + w.slice(0, -2) + 'en');
  if (!lw.endsWith('s')) out.push(head + w + 's');
  return out;
}

// `sources`: {source: [monster names]}. `items`: {source: {names, shy}} - the
// source's magic items and equipment, linked the same way (a monster wins a
// name they share). An item's one-word everyday names ("Rope", "Chest") are
// shy like STAT_SHY: linked only where the text is naming the thing.
// `aliases`: {source: {older name: monster name}} - an older book's name for a
// monster ("Kobold") opens the card of the one it became ("Kobold Warrior").
function buildStatMatchers(sources, items, aliases) {
  STATS = {};
  items = items || {};
  aliases = aliases || {};
  for (const src of new Set([...Object.keys(sources), ...Object.keys(items)])) {
    const names = new Map(), forms = [];
    const add = (name, kind, shy, opens) => {
      for (const f of nameForms(name))
        if (!names.has(statLoose(f))) {
          names.set(statLoose(f), { kind, name: opens || name, shy });
          forms.push(f);
        }
    };
    for (const name of sources[src] || [])
      add(name, 'monster', STAT_SHY.has(name.toLowerCase()));
    for (const [old, name] of Object.entries(aliases[src] || {}))
      add(old, 'monster', STAT_SHY.has(old.toLowerCase()), name);
    const it = items[src] || { names: [], shy: [] };
    const shy = new Set(it.shy.map(s => s.toLowerCase()));
    for (const name of it.names) add(name, 'item', shy.has(name.toLowerCase()));
    // Longest first, so "Giant Wolf Spider" wins over "Wolf".
    const alts = forms.sort((a, b) => b.length - a.length)
      .map(f => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/['’]/g, "['’]?"));
    if (alts.length)
      STATS[src] = { names, re: new RegExp(
        String.raw`(?<![\p{L}\p{N}])(?:${alts.join('|')})(?![\p{L}\p{N}])`, 'giu') };
  }
}

// text[from:to] as nodes, the source's monsters' names as links.
function statLinks(text, from, to, src) {
  const seg = text.slice(from, to), st = src && STATS[src];
  if (!st) return [seg];
  const out = [];
  let last = 0;
  for (const m of seg.matchAll(st.re)) {
    const hit = st.names.get(statLoose(m[0]));
    if (!hit) continue;
    if (hit.shy &&
        !(/(^|[:;(,/]|\bor|\d)\s*$/.test(text.slice(0, from + m.index)) &&
          /^\s*($|[;,()/.]|or\b)/.test(text.slice(from + m.index + m[0].length))))
      continue;
    if (m.index > last) out.push(seg.slice(last, m.index));
    const a = el('span', 'mon', m[0]);
    a.dataset.src = src;
    a.dataset.name = hit.name;
    a.dataset.kind = hit.kind;
    a.tabIndex = 0;
    out.push(a);
    last = m.index + m[0].length;
  }
  if (last < seg.length) out.push(seg.slice(last));
  return out;
}

// What a card shows: a monster's stat block, or (kind 'item') an item as
// {kind: 'magic' | 'equipment', item}.
function statBlock(src, name, kind) {
  const item = kind === 'item', k = (item ? 'item:' : '') + src + '/' + name;
  if (!STAT_BLOCKS.has(k))
    STAT_BLOCKS.set(k, fetchJSON(`/api/${item ? 'item' : 'statblock'}/` +
                                 `${encodeURIComponent(src)}/${encodeURIComponent(name)}`)
      .then(d => (item ? d : d.block))
      .catch(e => { STAT_BLOCKS.delete(k); throw e; }));
  return STAT_BLOCKS.get(k);
}

// An item's card: a magic item's type line and crafting components, or a
// piece of equipment's kind, cost and weight; then what the book says of it.
function itemCardEl(d, tools) {
  const it = d.item, card = el('div', 'stat-card item-card');
  const head = el('div', 'sc-head');
  head.append(el('span', 'sc-name', it.name));
  if (d.kind === 'equipment') head.append(el('span', 'sc-cr', it.cost));
  if (d.kind === 'spell')
    head.append(el('span', 'sc-cr', it.level === 'Cantrip' ? 'Cantrip' : 'Level ' + it.level));
  const tl = el('span', 'sc-tools');
  tl.append(...tools);
  head.append(tl);
  const body = el('div', 'sc-body');
  const line = (label, text) => {
    const p = el('p', 'sc-item');
    if (label) p.append(el('b', null, label + ' '));
    p.append(diceText(text));
    body.append(p);
  };
  const has = v => v && v !== '-' && v !== '—';
  if (d.kind === 'magic') {
    body.append(el('div', 'sc-type', it.type));
    if (has(it['crafting-components'])) line('Crafting components', it['crafting-components']);
    body.append(el('hr', 'sc-rule'));
  } else if (d.kind === 'spell') {
    body.append(el('div', 'sc-type', it.school + ' · ' + it.classes));
    line('Casting time', it['casting-time']);
    line('Range', it.range);
    line('Components', it.components);
    line('Duration', it.duration);
    body.append(el('hr', 'sc-rule'));
  } else {
    body.append(el('div', 'sc-type',
      it.kind + (has(it.weight) ? ' · ' + it.weight : '')));
    if (has(it.details)) line('', it.details);
  }
  if (has(it.description))
    for (const para of it.description.split('\n')) line('', para);
  card.append(head, body);
  return card;
}
const cardEl = (data, kind, tools) =>
  (kind === 'item' ? itemCardEl : statCardEl)(data, tools);
// The name a pinned card goes by: one card per item, however a result spelt it.
const cardName = (data, kind, name) => (kind === 'item' ? data.item.name : name);

// One line of a stat block: its opening label in bold, its dice clickable.
const STAT_FIELD = /^(Proficiency Bonus|Proficiency|Maneuver DC|Saving Throws|Saves|Skills|Damage \w+|Condition Immunities|Vulnerabilities|Resistances|Immunities|Gear|Senses|Languages)\s/;
const STAT_LABEL = /^[^.!?:(]{1,70}(?:\([^)]*\))?[.!](?=\s|$)/;
function statLine(text, field) {
  const p = el('p', 'sc-item');
  const m = (field ? STAT_FIELD : STAT_LABEL).exec(text);
  const cut = m ? m[0].trimEnd().length : 0;
  if (cut) p.append(el('b', null, text.slice(0, cut)));
  p.append(diceText(text.slice(cut)));
  return p;
}

const STAT_SECTIONS = [['traits', null], ['actions', 'Actions'],
                       ['bonus-actions', 'Bonus actions'], ['reactions', 'Reactions'],
                       ['legendary-actions', 'Legendary actions']];
// The card. `tools` are the buttons in its top-right corner.
function statCardEl(b, tools) {
  const card = el('div', 'stat-card');
  const head = el('div', 'sc-head');
  head.append(el('span', 'sc-name', b.name),
              el('span', 'sc-cr', `CR ${b.challenge} · ${b.xp} XP`));
  const tl = el('span', 'sc-tools');
  tl.append(...tools);
  head.append(tl);
  const body = el('div', 'sc-body');
  body.append(el('div', 'sc-type', b.type));
  const vital = el('p', 'sc-item');
  // Initiative and a saves line are the D&D SRD 5.2.1's; A5E has neither.
  for (const [k, v] of [['AC', b.ac], ['Initiative', b.initiative], ['HP', b.hp],
                        ['Speed', b.speed]]) {
    if (!v) continue;
    if (vital.childNodes.length) vital.append(' · ');
    vital.append(el('b', null, k + ' '), diceText(v));
  }
  body.append(vital);
  const abil = el('div', 'sc-abil');
  for (const k of ['str', 'dex', 'con', 'int', 'wis', 'cha']) {
    const c = el('span');
    c.append(el('b', null, k.toUpperCase()), ' ' + b[k]);
    abil.append(c);
  }
  body.append(abil);
  if (b.saves) body.append(statLine('Saves ' + b.saves, true));
  for (const line of b.stats.split('\n')) body.append(statLine(line, true));
  for (const [key, title] of STAT_SECTIONS) {
    if (!b[key] || b[key] === '-') continue;
    if (title) body.append(el('div', 'sc-sec', title));
    else body.append(el('hr', 'sc-rule'));
    for (const line of b[key].split('\n')) body.append(statLine(line, false));
  }
  card.append(head, body);
  return card;
}

// ----- the hover card -----
let STAT_HOVER = null;            // {card, anchor, src, name}
let STAT_TIMER = null;
function hideStatCard() {
  clearTimeout(STAT_TIMER);
  if (STAT_HOVER) STAT_HOVER.card.remove();
  STAT_HOVER = null;
}
function statLater(fn, ms) {
  clearTimeout(STAT_TIMER);
  STAT_TIMER = setTimeout(fn, ms);
}

// Keep a card inside the window.
function clampCard(card, x, y) {
  const w = card.offsetWidth, h = card.offsetHeight;
  x = Math.max(6, Math.min(x, window.innerWidth - w - 6));
  y = Math.max(6, Math.min(y, window.innerHeight - h - 6));
  card.style.left = x + 'px';
  card.style.top = y + 'px';
  return [x, y];
}

async function showStatCard(anchor) {
  const { src, name } = anchor.dataset, kind = anchor.dataset.kind || 'monster';
  if (STAT_HOVER && STAT_HOVER.anchor === anchor) return;
  let block;
  try { block = await statBlock(src, name, kind); } catch (e) { return; }
  if (!anchor.isConnected) return;
  hideStatCard();
  const pin = el('button', 'b-tool', 'pin');
  pin.title = 'Keep this card on the page';
  const card = cardEl(block, kind, [pin]);
  card.classList.add('hover');
  document.body.append(card);
  // Under the word; above it when there's no room below; beside it when
  // there's room for neither, so the card never covers the word.
  const r = anchor.getBoundingClientRect();
  const w = card.offsetWidth, h = card.offsetHeight;
  const below = r.bottom + 6, above = r.top - h - 6;
  let at;
  if (below + h <= window.innerHeight - 6) at = [r.left, below];
  else if (above >= 6) at = [r.left, above];
  else at = [r.right + 8 + w <= window.innerWidth - 6 ? r.right + 8 : r.left - w - 8,
             r.top - h / 2];
  const [x, y] = clampCard(card, at[0], at[1]);
  STAT_HOVER = { card, anchor, src, name };
  card.onmouseenter = () => clearTimeout(STAT_TIMER);
  card.onmouseleave = () => statLater(hideStatCard, 250);
  pin.onclick = () => {
    const as = cardName(block, kind, name);
    STATPINS = STATPINS.filter(p => !(p.src === src && p.name === as &&
                                      (p.kind || 'monster') === kind));
    STATPINS.push({ src, name: as, kind, x, y });
    saveJSON('hr-statpins', STATPINS);
    hideStatCard();
    renderStatPins();
  };
}

function wireStatCards() {
  document.addEventListener('mouseover', e => {
    const a = e.target.closest && e.target.closest('.mon');
    if (a) statLater(() => showStatCard(a), 180);
  });
  document.addEventListener('mouseout', e => {
    if (e.target.closest && e.target.closest('.mon')) statLater(hideStatCard, 250);
  });
  // A tap (touch screens) or Enter on the name shows the card too; a click
  // anywhere else puts it away.
  document.addEventListener('click', e => {
    const a = e.target.closest('.mon');
    if (a) { clearTimeout(STAT_TIMER); showStatCard(a); }
    else if (STAT_HOVER && !e.target.closest('.stat-card.hover')) hideStatCard();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.classList && e.target.classList.contains('mon'))
      showStatCard(e.target);
  });
  window.addEventListener('resize', () => {
    for (const c of document.querySelectorAll('#stat-pins .stat-card'))
      clampCard(c, c.offsetLeft, c.offsetTop);
  });
}

// ----- pinned cards -----
// They sit in their own layer over every view, so changing tab, opening a
// procedure or reloading the page leaves them where they were put, until
// their × is clicked. Drag one by its heading.
async function renderStatPins() {
  let layer = $('#stat-pins');
  if (!layer) {
    layer = el('div');
    layer.id = 'stat-pins';
    document.body.append(layer);
  }
  const cards = [];
  for (const p of STATPINS) {
    let block;
    try { block = await statBlock(p.src, p.name, p.kind); } catch (e) { continue; }
    const x = el('button', 'b-tool sc-close', '×');
    x.title = 'Close';
    x.setAttribute('aria-label', 'Close ' + p.name);
    const card = cardEl(block, p.kind, [x]);
    card.classList.add('pinned');
    x.onclick = () => {
      STATPINS = STATPINS.filter(q => q !== p);
      saveJSON('hr-statpins', STATPINS);
      card.remove();
    };
    dragCard(card, p);
    cards.push([card, p]);
  }
  layer.replaceChildren(...cards.map(c => c[0]));
  for (const [card, p] of cards) {
    [p.x, p.y] = clampCard(card, p.x, p.y);
    card.style.zIndex = ++STAT_Z;
  }
}
let STAT_Z = 0;                    // stacking order inside the pinned layer

function dragCard(card, p) {
  const head = card.querySelector('.sc-head');
  let grab = null;                 // pointer offset inside the card while dragging
  // The card last touched is on top. Done with z-index, not by moving the
  // card in the page: moving it mid-click would swallow a click on its ×.
  const front = () => {
    if (STATPINS[STATPINS.length - 1] !== p)
      STATPINS = STATPINS.filter(q => q !== p).concat(p);
    card.style.zIndex = ++STAT_Z;
  };
  card.addEventListener('pointerdown', front);
  head.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.target.closest('button')) return;
    grab = [e.clientX - card.offsetLeft, e.clientY - card.offsetTop];
    head.setPointerCapture(e.pointerId);
    card.classList.add('dragging');
    e.preventDefault();
  });
  head.addEventListener('pointermove', e => {
    if (grab) [p.x, p.y] = clampCard(card, e.clientX - grab[0], e.clientY - grab[1]);
  });
  const drop = () => {
    if (!grab) return;
    grab = null;
    card.classList.remove('dragging');
    saveJSON('hr-statpins', STATPINS);
  };
  head.addEventListener('pointerup', drop);
  head.addEventListener('pointercancel', drop);
}

// ---------- flyout ----------
async function openFlyout(id) {
  let t;
  try {
    const r = await api('/api/table/' + encodeURIComponent(id));
    t = await r.json();
    if (!r.ok) throw new Error(t.error || ('HTTP ' + r.status));
  } catch (e) {
    alert('Could not load that table: ' + e.message);
    return;
  }

  const f = $('#flyout');
  f.replaceChildren();

  const close = el('button', 'fly-close', '×');
  close.onclick = closeFlyout;
  f.append(close);

  const title = el('h2', null, t.title);
  title.title = t.id;
  f.append(title);
  const unit = t.shape === 'composite' ? 'parts' : 'rows';
  f.append(el('p', 'meta',
    [t.book, t.dice, `${t.rows} ${unit}`].filter(Boolean).join(' · ')));
  if (t.notes) f.append(elDice('p', 'notes', t.notes));

  if (t.rollable) {
    const btn = el('button', 'roll-btn', 'Roll');
    btn.onclick = () => doRoll(t);
    f.append(btn);
  } else {
    const gate = el('p', 'gate');
    const need = ((t.requires && t.requires.missing) || [])
      .map(x => '{' + x + '}').join(', ');
    const parents = (t.requires && t.requires.parents) || [];
    gate.append(document.createTextNode(
      `Needs ${need || 'input'}` + (parents.length ? ' — roll ' : '.')));
    parents.forEach((p, i) => {
      if (i) gate.append(document.createTextNode(' or '));
      gate.append(tableLink(p.id, p.title));
    });
    f.append(gate);
  }

  if (t.shape === 'composite') f.append(...compositeContents(t));
  else f.append(...entryContents(t));

  $('#backdrop').hidden = false;
  f.hidden = false;
  f.scrollTop = 0;
}

function tableLink(id, label) {
  const a = el('a', 'tbl-link', label);
  a.onclick = () => openFlyout(id);
  return a;
}

// The full entry list for simple / ranged / multi-column / nested tables.
function entryContents(t) {
  const wrap = el('div', 'entries-wrap');
  const table = el('table', 'entries');
  const hr = el('tr');
  hr.append(el('th', null, t.dice || 'Roll'));
  const cols = t.columns || null;
  if (cols) for (const c of cols) hr.append(el('th', null, colTitle(c)));
  else hr.append(el('th', null, 'Result'));
  const thead = el('thead');
  thead.append(hr);
  table.append(thead);

  const tbody = el('tbody');
  for (const e of t.entries) {
    const tr = el('tr');
    tr.append(el('td', 'roll-no', String(e.roll)));
    if (cols) {
      for (const c of cols) tr.append(elDice('td', null, (e.results || {})[c] || ''));
    } else {
      const td = el('td');
      if (e.result !== undefined) td.append(diceText(e.result));
      if (e.rollOn) {
        if (e.result !== undefined) td.append(document.createTextNode(' '));
        td.append(tableLink(e.rollOn, '→ ' + (e.rollOnTitle || e.rollOn)));
      }
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);
  return [wrap];
}

// What a composite table is made of, one line per component.
function compositeContents(t) {
  const ol = el('ol', 'comps');
  for (const c of t.components) {
    const li = el('li');
    li.append(el('strong', null, c.label), document.createTextNode(' → '));
    if (c.rollOnTitle) li.append(tableLink(c.rollOn, c.rollOnTitle));
    else li.append(el('code', 'raw', c.rollOn));
    const extras = [];
    if (c.column) extras.push(c.column);
    if (c.dice) extras.push(c.dice);
    if (c.repeat) extras.push(`× ${c.repeat}`);
    if (c.unique) extras.push(c.unique === true ? 'unique' : `unique: ${c.unique}`);
    if (extras.length) li.append(el('span', 'comp-extra', ' (' + extras.join(', ') + ')'));
    ol.append(li);
  }
  const parts = [ol];
  if (t.template) parts.push(el('p', 'tmpl', t.template));
  return parts;
}

// ---------- fractal adventure seeds ----------
// Roll the d100 index for a premise, then click any capitalised component to
// roll that component's own seed table and nest the result into the slot.
// Recursive: every nested premise has clickable components of its own.
async function rollFractalRoot(b, st) {
  const r = await api('/api/fractal/root');
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || 'premise roll failed');
  st.tree = { slot: d.slot, table: d.table, text: d.text, kids: {} };
  saveBundleState(b.id, st);
}

// "enemy" -> matches Enemy and Enemies. Built from the slots the server
// discovered, so a new seed table needs no change here.
function slotMatcher(b) {
  const lookup = {}, forms = [];
  for (const s of b.slots || []) {
    const cap = s.name.charAt(0).toUpperCase() + s.name.slice(1);
    const plural = cap.endsWith('y') ? cap.slice(0, -1) + 'ies' : cap + 's';
    lookup[cap] = lookup[plural] = s.name;
    forms.push(plural, cap);          // plural first so it wins the match
  }
  return { lookup, re: new RegExp('(?<![A-Za-z])(' + forms.join('|') + ')(?![a-z])', 'g') };
}

function renderFractal(b, st) {
  const box = el('div', 'fx');
  if (!st.tree) {
    box.append(el('p', 'empty', 'No premise yet.'));
    return box;
  }
  box.append(fractalNode(b, st, st.tree, null, null));
  return box;
}

// One premise. `parent`/`key` are null for the root; for a nested premise they
// say which slot of which node this elaborates, so it can be rerolled/dropped.
function fractalNode(b, st, node, parent, key) {
  const wrap = el('div', 'fx-node');
  const head = el('div', 'fx-head');
  head.append(el('span', 'fx-src', node.table));
  if (parent) {
    const tools = el('span', 'b-tools');
    const rr = el('button', 'b-tool', '↻');
    rr.title = 'Reroll';
    rr.onclick = async () => {
      const d = await fetchSeed(node.slot);
      parent.kids[key] = { slot: d.slot, table: d.table, text: d.text, kids: {} };
      saveBundleState(b.id, st);
      renderBundle(b);
    };
    const rm = el('button', 'b-tool', '×');
    rm.title = 'Remove';
    rm.onclick = () => {
      delete parent.kids[key];
      saveBundleState(b.id, st);
      renderBundle(b);
    };
    tools.append(rr, rm);
    head.append(tools);
  }
  wrap.append(head);

  const { lookup, re } = slotMatcher(b);
  const line = el('div', 'fx-text');
  let last = 0, m, i = 0;
  re.lastIndex = 0;
  while ((m = re.exec(node.text)) !== null) {
    if (m.index > last)
      line.append(document.createTextNode(node.text.slice(last, m.index)));
    const idx = i++;
    const slot = lookup[m[1]];
    const open = !!(node.kids && node.kids[idx]);
    const chip = el('button', 'fx-slot' + (open ? ' open' : ''), m[1]);
    chip.onclick = async () => {
      if (node.kids[idx]) return;
      const d = await fetchSeed(slot);
      node.kids[idx] = { slot: d.slot, table: d.table, text: d.text, kids: {} };
      saveBundleState(b.id, st);
      renderBundle(b);
    };
    line.append(chip);
    last = m.index + m[1].length;
  }
  if (last < node.text.length)
    line.append(document.createTextNode(node.text.slice(last)));
  wrap.append(line);

  const kids = Object.keys(node.kids || {}).map(Number).sort((a, c) => a - c);
  if (kids.length) {
    const nest = el('div', 'fx-kids');
    for (const k of kids)
      nest.append(fractalNode(b, st, node.kids[k], node, k));
    wrap.append(nest);
  }
  return wrap;
}

async function fetchSeed(slot) {
  const r = await api('/api/fractal/slot/' + encodeURIComponent(slot));
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || 'seed roll failed');
  return d;
}

function closeFlyout() {
  $('#flyout').hidden = true;
  $('#backdrop').hidden = true;
}

// ================= Collections (your own lists of tables) =================
// Saved on the server in collections.json, so they don't depend on the
// browser. The page always sends the whole list back. (The browser version
// has no server to keep the file: there this browser keeps it, see pyStart.)
async function loadColls() {
  try {
    const r = await api('/api/collections');
    // A server started before Collections existed serves the new page only.
    if (r.status === 404) throw new Error('restart the app to turn them on');
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
    COLLS = d.collections;
    COLLS_ERR = null;
  } catch (e) {
    COLLS = [];
    COLLS_ERR = 'Collections unavailable: ' + e.message;
  }
}

// Saves run one after another, so a slow one can't land after a newer one.
let COLLS_SAVING = Promise.resolve();
function saveColls() {
  COLLS_SAVING = COLLS_SAVING.then(putColls);
  return COLLS_SAVING;
}
async function putColls() {
  try {
    const r = await api('/api/collections', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ collections: COLLS }) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
  } catch (e) {
    alert('Could not save collections: ' + e.message);
    await loadColls();          // show what is really saved
    renderBrowse();
  }
}

function makeColl(name) {
  return { id: 'c-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
           name, tables: [] };
}

// Swap `node` for a one-line name box: Enter keeps it, Esc drops it.
// `except` is the collection being renamed, so its own name isn't "taken".
function editName(node, initial, except, done) {
  const inp = el('input', 'coll-name');
  inp.value = initial;
  inp.maxLength = 100;
  inp.placeholder = 'Name';
  inp.onclick = e => e.stopPropagation();
  inp.oninput = () => inp.setCustomValidity('');
  inp.onkeydown = e => {
    e.stopPropagation();
    if (e.key === 'Escape') { done(null); return; }
    if (e.key !== 'Enter') return;
    const name = inp.value.trim();
    if (!name) { done(null); return; }
    if (COLLS.some(c => c !== except && c.name.toLowerCase() === name.toLowerCase())) {
      inp.setCustomValidity('Name taken');
      inp.reportValidity();
      return;
    }
    done(name);
  };
  node.replaceWith(inp);
  inp.focus();
  inp.select();
}

// ----- sidebar: the list of collections, then one collection's tables -----
function renderCollectionNav() {
  const crumbs = $('#crumbs'), list = $('#list');
  const scroll = list.scrollTop;       // a reorder shouldn't jump to the top
  crumbs.replaceChildren();
  list.replaceChildren();
  const c = COLLS.find(x => x.id === state.lv1);
  if (!c) state.lv1 = null;
  crumbs.append(crumbLink('All', () => { state.lv1 = null; renderBrowse(); }));
  if (COLLS_ERR) { list.append(el('li', 'coll-note', COLLS_ERR)); return; }

  if (!c) {
    if (!COLLS.length) list.append(el('li', 'coll-note', 'No collections yet.'));
    COLLS.forEach((x, i) => {
      const li = navRow(x.name, x.tables.length, () => { state.lv1 = x.id; renderBrowse(); });
      makeSortable(li, COLLS, i);
      list.append(li);
    });
    const add = el('li', 'coll-add');
    const nb = el('button', 'ghost-btn', 'New collection');
    nb.onclick = () => editName(nb, '', null, name => {
      if (name) { COLLS.push(makeColl(name)); saveColls(); }
      renderBrowse();
    });
    add.append(nb);
    list.append(add);
    list.scrollTop = scroll;
    return;
  }

  const here = el('span', 'crumb here', c.name);
  crumbs.append(el('span', 'sep', '›'), here);
  const tools = el('span', 'crumb-tools');
  const ren = el('button', 'ghost-btn', 'Rename');
  ren.onclick = () => editName(here, c.name, c, name => {
    if (name && name !== c.name) { c.name = name; saveColls(); }
    renderBrowse();
  });
  const del = el('button', 'ghost-btn', 'Delete');
  del.onclick = () => {
    if (!confirm(`Delete "${c.name}"?`)) return;
    COLLS.splice(COLLS.indexOf(c), 1);
    state.lv1 = null;
    saveColls();
    renderBrowse();
  };
  tools.append(ren, del);
  crumbs.append(tools);

  if (!c.tables.length)
    list.append(el('li', 'coll-note', 'Empty. Hover a table and click Add.'));
  c.tables.forEach((id, i) => {
    const t = TBYID.get(id);
    const li = t ? tableRow(t, c) : missingRow(c, id);
    makeSortable(li, c.tables, i);
    list.append(li);
  });
  list.scrollTop = scroll;
}

// A table the data no longer has (an import may have renamed its id).
function missingRow(c, id) {
  const li = el('li', 'row missing');
  const main = el('div', 'main');
  main.append(el('span', 't-title', id), el('span', 't-sub', 'not in the data'));
  li.append(main, removeButton(c, id));
  return li;
}

function removeButton(c, id) {
  const b = el('button', 'roll-mini row-tool', 'Remove');
  b.onclick = e => {
    e.stopPropagation();
    c.tables.splice(c.tables.indexOf(id), 1);
    saveColls();
    renderBrowse();
  };
  return b;
}

// ----- drag a row to reorder: the collection list, or one collection -----
let DRAG = null;   // {arr, from}
function makeSortable(li, arr, i) {
  li.draggable = true;
  const after = e => {
    const r = li.getBoundingClientRect();
    return e.clientY > r.top + r.height / 2;
  };
  li.addEventListener('dragstart', e => {
    closeMenu();
    DRAG = { arr, from: i };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(i));
    li.classList.add('dragging');
  });
  li.addEventListener('dragend', () => {
    DRAG = null;
    li.classList.remove('dragging');
    clearDropMarks();
  });
  li.addEventListener('dragover', e => {
    if (!DRAG || DRAG.arr !== arr) return;
    e.preventDefault();
    clearDropMarks();
    li.classList.add(after(e) ? 'drop-after' : 'drop-before');
  });
  li.addEventListener('drop', e => {
    if (!DRAG || DRAG.arr !== arr) return;
    e.preventDefault();
    const from = DRAG.from;
    let to = after(e) ? i + 1 : i;
    if (from < to) to--;
    DRAG = null;
    clearDropMarks();
    if (to === from) return;
    arr.splice(to, 0, ...arr.splice(from, 1));
    saveColls();
    renderBrowse();
  });
}
function clearDropMarks() {
  for (const n of document.querySelectorAll('.drop-before, .drop-after'))
    n.classList.remove('drop-before', 'drop-after');
}

// ----- the Add menu on a table row: tick the collections it belongs to -----
let MENU = null;   // the open menu: {box, btn}
function closeMenu() {
  if (!MENU) return;
  MENU.box.remove();
  MENU.btn.classList.remove('open');
  MENU = null;
}

function addButton(t) {
  const b = el('button', 'roll-mini row-tool', 'Add');
  b.onclick = e => {
    e.stopPropagation();
    if (MENU && MENU.btn === b) { closeMenu(); return; }
    closeMenu();
    const box = el('div', 'coll-menu');
    box.onclick = e => e.stopPropagation();
    MENU = { box, btn: b };
    b.classList.add('open');
    document.body.append(box);
    fillAddMenu(box, t);
  };
  return b;
}

function fillAddMenu(box, t) {
  box.replaceChildren();
  if (COLLS_ERR) {
    box.append(el('p', 'coll-note', COLLS_ERR));
    placeMenu(box);
    return;
  }
  for (const c of COLLS) {
    const lab = el('label', 'coll-opt');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = c.tables.includes(t.id);
    cb.onchange = () => {
      if (cb.checked) { if (!c.tables.includes(t.id)) c.tables.push(t.id); }
      else c.tables.splice(c.tables.indexOf(t.id), 1);
      saveColls();
    };
    lab.append(cb, el('span', null, c.name));
    box.append(lab);
  }
  const nb = el('button', 'coll-new', 'New collection…');
  nb.onclick = () => editName(nb, '', null, name => {
    if (name) {
      const c = makeColl(name);
      c.tables.push(t.id);
      COLLS.push(c);
      saveColls();
    }
    if (MENU && MENU.box === box) fillAddMenu(box, t);
  });
  box.append(nb);
  placeMenu(box);
}

// Under the Add button, right edges lined up; above it if there's no room.
function placeMenu(box) {
  if (!MENU) return;
  const r = MENU.btn.getBoundingClientRect();
  const h = box.offsetHeight, w = box.offsetWidth;
  const below = r.bottom + 4 + h <= innerHeight - 8;
  box.style.top = (below ? r.bottom + 4 : Math.max(8, r.top - 4 - h)) + 'px';
  box.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + 'px';
}

// ================= Bundles (a book's roll-together groups) =================
// Everything below is driven by /api/bundles; no table or bundle ids in code.
const THEN_PREFIX = 'one-click:';

let STRUCTURE = null;   // the book's part/chapter outline
let CHLABELS = {};      // chapter slug -> the book's own chapter label

// Fold the bundles into the sidebar outline: one top group, then a section
// per theme with optional named subgroups. Order and membership come from
// a structure file, so re-grouping is a data edit, not a code change.
function bundleOutline() {
  const byId = new Map(BUNDLES.map(b => [b.id, b]));
  const placed = new Set();
  const sections = [];
  for (const sec of (STRUCTURE && STRUCTURE.sections) || []) {
    const rows = [];
    for (const entry of sec.bundles || []) {
      const b = byId.get(entry.id);
      if (!b) continue;                    // listed but no longer a bundle
      placed.add(entry.id);
      rows.push({ bundle: b, subgroup: entry.subgroup || null });
    }
    if (rows.length) sections.push({ name: sec.name, note: sec.note, rows });
  }
  // Anything the outline doesn't mention still gets shown, grouped by the
  // book's own chapter label so it is obvious what needs filing.
  const leftovers = BUNDLES.filter(b => !placed.has(b.id))
    .map(b => ({ bundle: b, subgroup: CHLABELS[b.chapter] || b.chapter }));
  if (leftovers.length) {
    sections.push({ name: (STRUCTURE && STRUCTURE.fallbackSection) || 'Other',
                    rows: leftovers });
  }
  return sections;
}

function bundleState(id) { return loadJSON('hr-bundle-' + id, null); }
function saveBundleState(id, st) { saveJSON('hr-bundle-' + id, st); }

// Remember where the user was, so a reload lands back on the same view.
function saveView() {
  saveJSON('hr-view', { mode: state.mode, lv1: state.lv1, lv2: state.lv2,
                        bundleOpen: state.bundleOpen, procOpen: state.procOpen,
                        q: state.q });
}

function chapterTitle(slug) {
  return slug.split('-')
    .map(w => w === 'gm' ? 'GM' : w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}
const COL_ABBREVIATIONS = ['ac', 'cr', 'dc', 'gp', 'hd', 'hp', 'xp'];
function colTitle(c) {
  // Game abbreviations show in capitals: 'save-dc' -> 'Save DC'.
  return c.split(/[-_ ]/).map(w => COL_ABBREVIATIONS.includes(w) ? w.toUpperCase()
    : w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

// ----- sidebar list: chapters, with grouped bundles kept together -----
function renderBundleNav() {
  const list = $('#list');
  list.replaceChildren();

  const sections = bundleOutline();
  const groupName = (STRUCTURE && STRUCTURE.group) || 'Bundles';
  const groupOpen = !loadJSON('hr-grp-collapsed', false);

  const top = el('li', 'b-source b-collapsible');
  top.append(el('span', 'caret', groupOpen ? '▾' : '▸'),
             el('span', 'b-collapsible-name', groupName));
  top.onclick = () => { saveJSON('hr-grp-collapsed', groupOpen); renderBundleNav(); };
  list.append(top);
  if (!groupOpen) return;

  const shut = loadJSON('hr-sec-collapsed', {});
  for (const sec of sections) {
    const open = !shut[sec.name];
    const head = el('li', 'b-chapter b-collapsible');
    head.append(el('span', 'caret', open ? '▾' : '▸'),
                el('span', 'b-collapsible-name', sec.name));
    head.onclick = () => {
      shut[sec.name] = open;
      saveJSON('hr-sec-collapsed', shut);
      renderBundleNav();
    };
    list.append(head);
    if (!open) continue;
    let lastSub = null;
    for (const row of sec.rows) {
      // A named subgroup from the outline, or the spec's own 'group' field.
      const sub = row.subgroup || row.bundle.group || null;
      if (sub && sub !== lastSub) list.append(el('li', 'b-group', sub));
      lastSub = sub;
      list.append(bundleRow(row.bundle));
    }
  }
}

function bundleRow(b) {
  const li = el('li', 'row');
  const main = el('div', 'main');
  main.append(el('span', 't-title', b.label));
  li.append(main);
  li.onclick = () => openBundle(b.id);
  return li;
}

// ----- unit list: what one spread rolls, in the author's print order -----
// Driven by which fields a bundle actually carries, not by its 'kind':
// two bundles are kind 'one-roll' yet also carry 'branches', and their
// branch tables would otherwise be dropped. 'tables' keeps its print order
// first, then the chosen branch, its extras, and anything in 'always'.
// Key by table id + occurrence so shared lines keep their state when the
// branch changes (branch lengths differ between branches).
function bundleUnits(b, branch) {
  let ids = [...(b.tables || [])];
  if (b.branches) {
    const br = branch || Object.keys(b.branches)[0];
    ids = [...ids, ...(b.branches[br] || []), ...((b.extras || {})[br] || [])];
  }
  ids = [...ids, ...(b.always || [])];
  const seen = {};
  return ids.map(tid => {
    seen[tid] = (seen[tid] || 0) + 1;
    return { key: tid + '#' + seen[tid], tableId: tid };
  });
}

// Lines that survive a branch switch: the general tables and 'always',
// i.e. everything not specific to the branch being left behind.
function branchIndependentIds(b) {
  return new Set([...(b.tables || []), ...(b.always || [])]);
}

async function rollLine(tableId) {
  const r = await api('/api/bundle-line/' + encodeURIComponent(tableId));
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
  return d;
}
async function tryLine(tableId) {
  try { return await rollLine(tableId); }
  catch (e) { return { type: 'single', value: e.message }; }
}

// ----- open / roll -----
async function openBundle(id) {
  const b = BUNDLES.find(x => x.id === id);
  if (!b) return;
  // Only one of the two panes shows at a time.
  state.procOpen = null;
  PCUR = null;
  $('#proc-view').hidden = true;
  state.bundleOpen = id;
  saveView();
  let st = bundleState(id);
  // State saved by an earlier version has no per-tag option lists; redraw.
  if (st && b.kind === 'two-tag' &&
      !(st.tags && st.tags[0] && st.tags[0].options)) st = null;
  if (!st) {
    st = { branch: b.branches ? Object.keys(b.branches)[0] : null,
           lines: {}, tags: null, tagPins: [false, false], tree: null };
    await rollBundle(b, st, false);
  }
  renderBundle(b);
}

function closeBundle() {
  state.bundleOpen = null;
  saveView();
  $('#bundle-view').hidden = true;
  $('#history-head').hidden = false;
  $('#feed').hidden = false;
  $('#feed-empty').hidden = HISTORY.length > 0;
}

async function rollBundle(b, st, respectPins) {
  if (b.kind === 'two-tag') {
    await drawTags(b, st, respectPins);
    return;
  }
  if (b.kind === 'fractal') {
    await rollFractalRoot(b, st);
    return;
  }
  for (const u of bundleUnits(b, st.branch)) {
    const cur = st.lines[u.key];
    if (respectPins && cur && cur.pinned) continue;
    st.lines[u.key] = { result: await tryLine(u.tableId),
                        pinned: !!(cur && cur.pinned) };
  }
  saveBundleState(b.id, st);
}

async function switchBranch(b, st, name) {
  st.branch = name;
  const keep = branchIndependentIds(b);
  const next = {};
  for (const u of bundleUnits(b, name)) {
    if (keep.has(u.tableId) && st.lines[u.key]) next[u.key] = st.lines[u.key];
    else next[u.key] = { result: await tryLine(u.tableId), pinned: false };
  }
  st.lines = next;
  saveBundleState(b.id, st);
  renderBundle(b);
}

// ----- two-tag: only the tag pair is rolled; every option is then listed -----
async function drawTags(b, st, respectPins) {
  const pins = (respectPins && st.tagPins) || [false, false];
  if (st.tags && pins[0] && pins[1]) return;          // nothing to redraw
  if (st.tags && (pins[0] || pins[1])) {
    // One tag is pinned: draw a fresh partner for it.
    const keep = pins[0] ? 0 : 1;
    const r = await api('/api/bundle-tag/' + encodeURIComponent(b.id) +
                          '?exclude=' + encodeURIComponent(st.tags[keep].name));
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || 'tag draw failed');
    st.tags[keep ? 0 : 1] = d.tag;
  } else {
    const r = await api('/api/bundle-tags/' + encodeURIComponent(b.id));
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || 'tag draw failed');
    st.tags = d.tags;
    st.tagPins = [false, false];
  }
  saveBundleState(b.id, st);
}

// ----- rendering -----
function renderBundle(b) {
  const st = bundleState(b.id) || {};
  $('#history-head').hidden = true;
  $('#feed').hidden = true;
  $('#feed-empty').hidden = true;
  const v = $('#bundle-view');
  v.hidden = false;
  v.replaceChildren();

  const back = el('a', 'crumb', '← History');
  back.href = '#';
  back.onclick = e => { e.preventDefault(); closeBundle(); };
  v.append(back);

  const h = el('h2', null, b.label);
  if (b.evidence === 'structural') h.append(el('span', 'chip', 'inferred'));
  v.append(h);
  v.append(el('p', 'b-instruction', b.instruction));

  const bar = el('div', 'b-bar');
  const rr = el('button', 'roll-btn b-reroll',
                b.kind === 'fractal' ? 'New premise' : 'Reroll');
  rr.onclick = async () => { await rollBundle(b, st, true); renderBundle(b); };
  bar.append(rr);
  if (b.kind === 'two-tag') {
    const nt = el('button', 'ghost-btn', 'New pair');
    nt.onclick = async () => {
      st.tagPins = [false, false];
      await drawTags(b, st, false);
      renderBundle(b);
    };
    bar.append(nt);
  }
  if (b.branches) {
    const seg = el('div', 'b-branches');
    for (const name of Object.keys(b.branches)) {
      const btn = el('button', 'mode' + (name === st.branch ? ' active' : ''), name);
      btn.onclick = () => switchBranch(b, st, name);
      seg.append(btn);
    }
    bar.append(seg);
  }
  v.append(bar);

  v.append(b.kind === 'two-tag' ? renderTwoTag(b, st)
         : b.kind === 'fractal' ? renderFractal(b, st)
         : renderCells(b, st));

  if (b.then && b.then.startsWith(THEN_PREFIX)) {
    const target = BUNDLES.find(x => x.id === b.then.slice(THEN_PREFIX.length));
    if (target) {
      const tb = el('button', 'ghost-btn b-then', 'Next: ' + target.label);
      tb.onclick = () => openBundle(target.id);
      v.append(tb);
    }
  }
}

function renderCells(b, st) {
  const wrap = el('div', 'b-cells ' + (b.kind === 'sequence' ? 'seq' : 'grid'));
  for (const u of bundleUnits(b, st.branch)) {
    const line = st.lines[u.key];
    if (!line || !line.result) continue;
    const meta = TMETA[u.tableId] || {};
    const title = meta.title || line.result.title || '(unknown table)';
    if (line.result.type === 'row') {
      for (const cell of line.result.cells)
        wrap.append(cellEl(b, st, u, title + ' — ' + colTitle(cell.column),
                           cell.value, 'dice_' + cell.column));
    } else {
      wrap.append(cellEl(b, st, u, title, line.result.value, 'dice'));
    }
  }
  return wrap;
}

// `diceKey`: where on the line this cell's clicked dice are kept.
function cellEl(b, st, u, label, value, diceKey) {
  const line = st.lines[u.key];
  return cellBox({
    label, value, pinned: line.pinned,
    mem: diceMem(line, diceKey, value, () => saveBundleState(b.id, st)),
    onPin: () => { line.pinned = !line.pinned; saveBundleState(b.id, st); renderBundle(b); },
    onReroll: async () => {
      line.result = await tryLine(u.tableId);
      saveBundleState(b.id, st);
      renderBundle(b);
    },
  });
}

// A pin toggle: pinned lines survive a full reroll.
function pinButton(pinned, onclick) {
  const b = el('button', 'b-tool' + (pinned ? ' on' : ''), pinned ? 'unpin' : 'pin');
  b.onclick = onclick;
  return b;
}

// One labelled line with pin and ↻, shared by bundles and procedures.
// Without onPin/onReroll it is a plain line (part of a chained result).
// `mem` keeps the line's clicked dice (see diceMem). `worked`: the line
// reports dice already rolled, so only the tables' own {{...}} get a box.
function cellBox({ label, value, pinned, mem, worked, src, onPin, onReroll }) {
  const c = el('div', 'b-cell' + (pinned ? ' pinned' : ''));
  const body = el('div', 'b-body');
  body.append(el('span', 'b-label', label),
              elDice('span', 'b-val', value, mem, worked, src));
  c.append(body);
  if (!onPin && !onReroll) return c;
  const tools = el('span', 'b-tools');
  const rr = el('button', 'b-tool', '↻');
  rr.title = 'Reroll';
  rr.onclick = onReroll;
  tools.append(pinButton(pinned, onPin), rr);
  c.append(tools);
  return c;
}

// Only the tag pair is rolled. Every option the author printed for each
// element is then listed, so the pair can be read as a whole.
function renderTwoTag(b, st) {
  const box = el('div', 'tt');
  if (!st.tags) {
    box.append(el('p', 'empty', 'No tags drawn yet.'));
    return box;
  }
  box.append(tagGrid(st.tags, st.tagPins, i => {
    st.tagPins = st.tagPins || [false, false];
    st.tagPins[i] = !st.tagPins[i];
    saveBundleState(b.id, st);
    renderBundle(b);
  }));
  return box;
}

// The two tags side by side, every printed option listed per element.
// Shared by the two-tag bundles and the procedures' tag sections.
function tagGrid(tags, pins, onPin) {
  const grid = el('div', 'tt-grid');
  grid.append(el('div', 'tt-corner', ''));
  tags.forEach((t, i) => {
    const pinned = (pins || [])[i];
    const head = el('div', 'tt-head' + (pinned ? ' pinned' : ''));
    const row = el('div', 'tt-head-row');
    row.append(el('strong', 'tt-name', t.name), pinButton(pinned, () => onPin(i)));
    head.append(row);
    if (t.notes) head.append(el('div', 'tt-notes', t.notes));
    grid.append(head);
  });

  for (const c of tags[0].columns) {
    grid.append(el('div', 'tt-el', colTitle(c)));
    for (const t of tags) {
      const cell = el('div', 'tt-opts');
      cell.dataset.tag = t.name;   // labels the cell in the stacked layout
      const ul = el('ul');
      for (const v of (t.options[c] || [])) ul.append(el('li', null, v));
      cell.append(ul);
      grid.append(cell);
    }
  }
  return grid;
}

// ================= Procedures (a book's steps, one card out) =================
// Everything below is driven by /api/procedures: the options, the section
// order and the result are all described by the server, so a new procedure
// needs no change here, apart from the Journey, which has a view of its own.
// Nothing on the page is a free-text box; a number box takes whole numbers.
let PROCS = [];          // procedure specs, in sidebar order
const PROC_V = 2;        // bump when the saved procedure state changes shape
let PCUR = null;         // the open procedure: {p, st}
let PBUSY = false;       // a request is in flight; buttons are disabled
let PERR = null;         // the last request's error, shown under the buttons

function choiceValues(o) {
  return o.groups.flatMap(g => g.choices.map(c => c.value));
}
function procDefaults(p) {
  return Object.fromEntries(p.options.map(o => [o.id, o.default]));
}

// Saved state, checked against the current spec: unknown options fall back
// to their defaults and sections the procedure no longer has are dropped.
function procState(p) {
  const saved = loadJSON('hr-proc-' + p.id, null);
  const st = { v: PROC_V, opts: procDefaults(p), sections: null, footnotes: [] };
  if (!saved || (saved.v !== PROC_V && saved.v !== 1)) return st;
  for (const o of p.options) {
    const v = (saved.opts || {})[o.id];
    const fits = o.type === 'choice' ? choiceValues(o).includes(v)
      : o.type === 'number' ? Number.isInteger(v) && v >= o.min && v <= o.max
      : typeof v === 'boolean';
    if (fits) st.opts[o.id] = v;
  }
  if (Array.isArray(saved.sections))
    st.sections = saved.sections.filter(s => p.sectionOrder.includes(s.id));
  // A result saved before dice became clickable (v1) is kept as it reads:
  // the server rolled its dice back then, so what is left stays text.
  if (saved.v === 1)
    for (const s of st.sections || []) for (const r of s.rows || []) r.worked = true;
  st.footnotes = saved.footnotes || [];
  st.resolved = saved.resolved || {};
  if (Number.isInteger(saved.day) && saved.day > 0) st.day = saved.day;
  if (Array.isArray(saved.party))
    st.party = saved.party.map(a => (a && typeof a === 'object' ? a : {}));
  // The Journey's Play: pins, the days picked for encounters, what is open.
  if (Array.isArray(saved.pins))
    st.pins = saved.pins.filter(x => x && typeof x.key === 'string' && Number.isInteger(x.start));
  if (saved.encDay && typeof saved.encDay === 'object') st.encDay = saved.encDay;
  for (const k of ['open', 'dayInfo']) if (typeof saved[k] === 'string') st[k] = saved[k];
  for (const k of ['setupOpen', 'showOff']) if (typeof saved[k] === 'boolean') st[k] = saved[k];
  return st;
}
function saveProc(cur) { saveJSON('hr-proc-' + cur.p.id, cur.st); }

// The day a procedure that goes day by day has got to (the Journey's).
function dayCount(st) { return st.day || 1; }

function procQuery(opts) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(opts))
    q.set(k, typeof v === 'boolean' ? (v ? '1' : '0') : v);
  return q.toString();
}
async function fetchJSON(url) {
  let r;
  try { r = await api(url); }
  catch (e) { throw new Error(noAnswer()); }
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
  return d;
}
// A single-section request also sends what any Random choice rolled at the
// last Generate ('resolved'), so e.g. a court's problems reroll for the same
// kind of court rather than a freshly rolled one.
function sectionURL(cur, sid) {
  return `/api/procedure/${encodeURIComponent(cur.p.id)}/section/` +
         `${encodeURIComponent(sid)}?` +
         procQuery({ ...cur.st.opts, ...(cur.st.resolved || {}) });
}

// Put a freshly fetched section in its place: replace it, insert it in the
// procedure's order, or - when the server says it's now switched off (null)
// - remove it. keepPins: carry pinned lines over (not after a new choice,
// where an old pinned line would contradict the pick).
function placeSection(cur, sid, sec, keepPins) {
  const list = cur.st.sections.filter(s => s.id !== sid);
  if (sec) {
    const old = cur.st.sections.find(s => s.id === sid);
    list.push(old && keepPins ? mergeSection(old, sec) : sec);
    const order = cur.p.sectionOrder;
    list.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  }
  cur.st.sections = list;
}

// ----- sidebar: one collapsible group per book -----
function renderProcNav() {
  const list = $('#list');
  list.replaceChildren();
  const books = new Map();
  for (const p of PROCS) {
    if (!books.has(p.book)) books.set(p.book, []);
    books.get(p.book).push(p);
  }
  const shut = loadJSON('hr-proc-collapsed', {});
  for (const [book, ps] of books) {
    const open = !shut[book];
    const top = el('li', 'b-source b-collapsible');
    top.append(el('span', 'caret', open ? '▾' : '▸'),
               el('span', 'b-collapsible-name', book));
    top.onclick = () => {
      shut[book] = open;
      saveJSON('hr-proc-collapsed', shut);
      renderProcNav();
    };
    list.append(top);
    if (!open) continue;
    for (const p of ps) {
      const li = el('li', 'row');
      const main = el('div', 'main');
      main.append(el('span', 't-title', p.label));
      li.append(main);
      li.onclick = () => openProcedure(p.id);
      list.append(li);
    }
  }
}

// ----- open / close -----
// Opening shows the remembered options and the last result; it never rolls
// on its own, so the options can be checked before the first Generate.
function openProcedure(id) {
  const p = PROCS.find(x => x.id === id);
  if (!p) return;
  state.bundleOpen = null;             // only one of the two panes at a time
  $('#bundle-view').hidden = true;
  state.procOpen = id;
  saveView();
  const cur = PCUR = { p, st: procState(p), live: {} };
  PERR = null;
  renderProcedure();
  // The live sections are there before any Generate (nothing in them is rolled).
  if ((p.live || []).length)
    loadLive(cur).then(renderProcedure, e => { PERR = e.message; renderProcedure(); });
}

function closeProcedure() {
  state.procOpen = null;
  PCUR = null;
  saveView();
  $('#proc-view').hidden = true;
  $('#history-head').hidden = false;
  $('#feed').hidden = false;
  $('#feed-empty').hidden = HISTORY.length > 0;
}

// Run one server round-trip with the buttons disabled, then redraw.
async function procAction(fn) {
  const cur = PCUR;
  if (PBUSY || !cur) return;
  PBUSY = true;
  PERR = null;
  renderProcedure();
  try { await fn(cur); }
  catch (e) { PERR = e.message; }
  finally {
    PBUSY = false;
    renderProcedure();
  }
}

// ----- rolling -----
// Keep what is pinned. Rows are matched by key; for tags, the pinned tag
// stays and the fresh pair supplies a partner (the pair is always distinct,
// so one of the two differs from the pinned tag).
function mergeSection(old, fresh) {
  if (!old || old.kind !== fresh.kind || fresh.kind === 'map') return fresh;
  if (fresh.kind === 'tags') {
    const pins = old.tagPins || [false, false];
    if (pins[0] && pins[1]) return old;
    const i = pins[0] ? 0 : pins[1] ? 1 : -1;
    if (i < 0) return fresh;
    const tags = [];
    tags[i] = old.tags[i];
    tags[1 - i] = fresh.tags.find(t => t.name !== old.tags[i].name);
    return { ...fresh, tags, tagPins: pins };
  }
  const keep = new Map((old.rows || []).filter(r => r.pinned).map(r => [r.key, r]));
  return { ...fresh, rows: fresh.rows.map(r => keep.get(r.key) || r) };
}

async function generateProc(cur) {
  const d = await fetchJSON(`/api/procedure/${encodeURIComponent(cur.p.id)}?` +
                            procQuery(cur.st.opts));
  if (cur.p.view === 'journey') resetPlay(cur);   // while the old results can still be undone
  const old = new Map((cur.st.sections || []).map(s => [s.id, s]));
  cur.st.sections = d.sections.map(s => mergeSection(old.get(s.id), s));
  cur.st.footnotes = d.footnotes || [];
  cur.st.resolved = d.resolved || {};
  saveProc(cur);
}

// A section's ↻: a fresh copy of that section, keeping its pins.
async function rerollSection(cur, sid) {
  const d = await fetchJSON(sectionURL(cur, sid));
  placeSection(cur, sid, d.section, true);
  saveProc(cur);
}

function lineValue(d) {
  return d.type === 'row'
    ? d.cells.map(c => colTitle(c.column) + ': ' + c.value).join('\n')
    : d.value;
}

// A line's ↻ rerolls it even when pinned (as in bundles), keeping the pin.
// "section" rows (e.g. one class column of a multi-column table) come back
// through their section, since a plain table roll would return every column.
async function rerollRow(cur, sid, key) {
  const sec = cur.st.sections.find(s => s.id === sid);
  const idx = sec.rows.findIndex(r => r.key === key);
  const row = sec.rows[idx];
  let fresh;
  if (row.reroll === 'line') {
    // Fresh table text: its dice are live even if the old line's weren't.
    fresh = { ...row, value: lineValue(await rollLine(row.tableId)), worked: false };
  } else {
    const d = await fetchJSON(sectionURL(cur, sid));
    fresh = d.section.rows.find(r => r.key === key) || row;
  }
  sec.rows[idx] = { ...fresh, pinned: !!row.pinned };
  saveProc(cur);
}

// Changing an option redoes only the part it affects, like a bundle branch.
// An option the whole result hangs on (a site's room count) regenerates it,
// keeping pinned lines.
async function setChoice(cur, o, value) {
  // Another region (or tier) is another journey: its results go, so ask first.
  if (o.regenerate && cur.st.sections && cur.p.view === 'journey' && !newJourneyOK(cur)) return;
  cur.st.opts[o.id] = value;
  if (cur.st.resolved) delete cur.st.resolved[o.id];  // a real pick now
  saveProc(cur);
  await loadLive(cur);
  if (!cur.st.sections) return;
  if (o.regenerate) { await generateProc(cur); return; }
  if (o.redo === 'treasure') { await redoTreasure(cur); return; }
  // 'keep' (a count of encounters): what is already there stays, and only
  // the sections the new pick adds or takes away change.
  for (const sid of o.sections || (o.section ? [o.section] : [])) {
    const d = await fetchJSON(sectionURL(cur, sid));
    const old = cur.st.sections.find(s => s.id === sid);
    placeSection(cur, sid, o.keep && old && d.section ? old : d.section,
                 false);                               // a new pick drops its pins
  }
  saveProc(cur);
}

// A toggle adds, removes or redraws the sections it names; the server says
// which (a switched-off section comes back as null).
async function setToggle(cur, o) {
  cur.st.opts[o.id] = !cur.st.opts[o.id];
  const ids = o.sections || (o.section ? [o.section] : []);
  saveProc(cur);
  await loadLive(cur);
  if (!cur.st.sections) return;
  if (o.regenerate) { await generateProc(cur); return; }
  for (const sid of ids)
    placeSection(cur, sid, (await fetchJSON(sectionURL(cur, sid))).section, true);
  saveProc(cur);
}

function anyPins(st) {
  return (st.sections || []).some(s =>
    (s.rows || []).some(r => r.pinned) || (s.tagPins || []).some(Boolean));
}
function unpinAll(cur) {
  for (const s of cur.st.sections || []) {
    for (const r of s.rows || []) r.pinned = false;
    if (s.tagPins) s.tagPins = [false, false];
  }
  saveProc(cur);
}

// ----- rendering -----
function renderProcedure() {
  if (!PCUR) return;
  const cur = PCUR, { p, st } = cur;
  $('#history-head').hidden = true;
  $('#feed').hidden = true;
  $('#feed-empty').hidden = true;
  $('#bundle-view').hidden = true;
  const v = $('#proc-view');
  v.hidden = false;
  v.replaceChildren();

  const back = el('a', 'crumb', '← History');
  back.href = '#';
  back.onclick = e => { e.preventDefault(); closeProcedure(); };
  v.append(back);

  v.append(el('h2', null, p.label));
  v.append(el('p', 'b-seed', `${p.book} · ${p.pages}`));
  if (p.view === 'journey') { renderJourney(cur, v); return; }
  // Only a sentence quoted from the book goes here; most procedures have none.
  if (p.instruction) v.append(el('p', 'b-instruction', p.instruction));
  v.append(optionControls(cur));

  const bar = el('div', 'b-bar');
  const go = el('button', 'roll-btn b-reroll', 'Generate');
  go.disabled = PBUSY;
  go.onclick = () => procAction(generateProc);
  bar.append(go);
  if (anyPins(st)) {
    const up = el('button', 'ghost-btn', 'Unpin all');
    up.disabled = PBUSY;
    up.onclick = () => { unpinAll(cur); renderProcedure(); };
    bar.append(up);
  }
  if (st.sections) {
    const cp = el('button', 'ghost-btn', 'Copy');
    cp.onclick = async () => {
      cp.textContent = (await copyText(procText(cur))) ? 'Copied' : 'Copy failed';
      setTimeout(() => { cp.textContent = 'Copy'; }, 1500);
    };
    bar.append(cp);
  }
  if (PBUSY) bar.append(el('span', 'pr-busy', 'Rolling…'));
  v.append(bar);
  if (PERR) v.append(el('p', 'pr-error', PERR));

  for (const sec of st.sections || []) v.append(procSectionEl(cur, sec));
  for (const f of st.footnotes || []) v.append(el('p', 'b-note pr-foot', f));
}

// The option chips. A choice gets a row of its own (one row per group of
// choices); toggles are gathered into rows by their 'row' label.
function optionControls(cur) {
  const { p, st } = cur;
  const box = el('div', 'pr-opts');
  const toggleRows = new Map();
  const groupsDone = row => box.append(row);
  for (const o of p.options) {
    // 'shownFrom': [option, n] - only while that option is n or more (an
    // encounter's kind, for as many encounters as are asked for).
    if (o.shownFrom && Number(st.opts[o.shownFrom[0]]) < o.shownFrom[1]) continue;
    if (o.type === 'number') {
      // A whole number within the option's bounds; anything else goes back.
      const row = el('label', 'pr-opt-row');
      row.append(el('span', 'pr-opt-label', o.label));
      const box = el('input', 'pr-number');
      Object.assign(box, { type: 'number', min: o.min, max: o.max, step: 1,
                           value: st.opts[o.id], disabled: PBUSY, inputMode: 'numeric' });
      box.onchange = () => {
        const v = Math.round(Number(box.value));
        if (!Number.isFinite(v) || box.value === '') { box.value = st.opts[o.id]; return; }
        procAction(x => setChoice(x, o, Math.min(o.max, Math.max(o.min, v))));
      };
      row.append(box);
      groupsDone(row);
      continue;
    }
    if (o.type === 'choice') {
      const row = el('div', 'pr-opt-row');
      const label = el('span', 'pr-opt-label', o.label);
      if (o.hint) label.title = o.hint;
      row.append(label);
      const groups = el('div', 'pr-groups');
      if (o.display === 'select') {
        // A long list (e.g. 17 treasure lines) as one dropdown, not chips.
        const sel = el('select', 'pr-select');
        sel.setAttribute('aria-label', o.label);
        if (o.hint) sel.title = o.hint;
        sel.disabled = PBUSY;
        for (const c of o.groups.flatMap(g => g.choices)) {
          const opt = el('option', null, c.label);
          opt.value = c.value;
          opt.selected = st.opts[o.id] === c.value;
          sel.append(opt);
        }
        sel.onchange = () => procAction(x => setChoice(x, o, sel.value));
        groups.append(sel);
        row.append(groups);
        box.append(row);
        continue;
      }
      for (const g of o.groups) {
        const line = el('div', 'pr-choices');
        if (g.label) line.append(el('span', 'pr-group-label', g.label));
        for (const c of g.choices) {
          const on = st.opts[o.id] === c.value;
          const btn = el('button', 'mode' + (on ? ' active' : ''), c.label);
          btn.setAttribute('aria-pressed', String(on));
          btn.disabled = PBUSY;
          btn.onclick = () => procAction(x => setChoice(x, o, c.value));
          line.append(btn);
        }
        groups.append(line);
      }
      row.append(groups);
      box.append(row);
      continue;
    }
    let chips = toggleRows.get(o.row);
    if (!chips) {
      const row = el('div', 'pr-opt-row');
      row.append(el('span', 'pr-opt-label', o.row));
      chips = el('div', 'pr-choices');
      row.append(chips);
      box.append(row);
      toggleRows.set(o.row, chips);
    }
    const on = !!st.opts[o.id];
    const btn = el('button', 'mode' + (on ? ' active' : ''), o.label);
    btn.setAttribute('aria-pressed', String(on));
    btn.title = o.hint || '';
    btn.disabled = PBUSY;
    btn.onclick = () => procAction(x => setToggle(x, o));
    chips.append(btn);
  }
  return box;
}

function procSectionEl(cur, sec) {
  const box = el('section', 'pr-sec pr-' + sec.kind);
  const head = el('div', 'pr-sec-head');
  head.append(el('h3', null, sec.title));
  // A section chained to the others (a site's rooms, treasure...) changes
  // only with Generate, so it gets no ↻ and its lines no pin / ↻.
  if (sec.reroll !== false) {
    const tools = el('span', 'b-tools');
    const rr = el('button', 'b-tool', '↻');
    rr.title = 'Reroll section';
    rr.disabled = PBUSY;
    rr.onclick = () => procAction(x => rerollSection(x, sec.id));
    tools.append(rr);
    head.append(tools);
  }
  box.append(head);
  // The book's own sentence on when this part happens and how long it lasts.
  if (sec.rule) box.append(el('p', 'pr-sec-rule', sec.rule));
  if (sec.note) box.append(el('p', 'pr-sec-note', sec.note));

  if (sec.kind === 'map') {
    box.append(mapEl(sec));
    return box;
  }
  if (sec.kind === 'tags') {
    box.append(tagGrid(sec.tags, sec.tagPins, i => {
      sec.tagPins = sec.tagPins || [false, false];
      sec.tagPins[i] = !sec.tagPins[i];
      saveProc(cur);
      renderProcedure();
    }));
    return box;
  }
  const wrap = el('div', 'b-cells seq');
  for (const row of sec.rows) {
    const mem = diceMem(row, 'dice', row.value, () => saveProc(cur));
    const src = cur.p.statblocks;       // set by a procedure whose book has stat blocks
    if (!row.reroll) {
      wrap.append(cellBox({ label: row.label, value: row.value, mem,
                            worked: row.worked, src }));
      continue;
    }
    wrap.append(cellBox({
      label: row.label, value: row.value, pinned: row.pinned, mem, src,
      onPin: () => { row.pinned = !row.pinned; saveProc(cur); renderProcedure(); },
      onReroll: () => procAction(x => rerollRow(x, sec.id, row.key)),
    }));
  }
  box.append(wrap);
  box.append(outcomeButtons(cur, sec, sec.rows));
  return box;
}

// The degrees of success an entry lists, as buttons: one at a time, and a
// second click takes it off again. `owner` (an activity, or an encounter's
// section) keeps the pick, and the rolls made for it in the summary.
function outcomeButtons(cur, owner, rows) {
  const line = el('div', 'pr-choices pr-outcomes');
  for (const r of rows.filter(r => r.outcome)) {
    const on = owner.picked === r.key;
    const btn = el('button', 'mode' + (on ? ' active' : ''), r.label);
    btn.setAttribute('aria-pressed', String(on));
    btn.onclick = () => {
      owner.picked = on ? null : r.key;
      owner.rolled = [];
      saveProc(cur);
      renderProcedure();
    };
    line.append(btn);
  }
  return line;
}

// A roll an outcome asks for ("roll on the Boons and Discoveries table"):
// the table's section, at the tier the outcome names, kept by its owner.
async function rollOutcome(cur, owner, roll, i) {
  const d = await fetchJSON(
    `/api/procedure/${encodeURIComponent(cur.p.id)}/section/` +
    `${encodeURIComponent(roll.section)}?` + procQuery({ ...cur.st.opts, ...roll.args }));
  owner.rolled = owner.rolled || [];
  owner.rolled[i] = d.section.rows;
  saveProc(cur);
}

// ----- the party's journey activities (a 'live' section) -----
// There from the start, before any Generate, and fetched again whenever an
// option changes, so it always matches the region and tier picked. Who
// undertakes which activity is set in the Journey's Setup (st.party).
const PARTY_START = 4;
const NONE = '—';

function liveSections(cur) {
  return (cur.p.live || []).map(sid => (cur.live || {})[sid]).filter(Boolean);
}
async function loadLive(cur) {
  for (const sid of cur.p.live || []) {
    cur.live = cur.live || {};
    cur.live[sid] = (await fetchJSON(sectionURL(cur, sid))).section;   // null: off here
  }
}
function partySize(st) { return Number(st.opts.pcs) || PARTY_START; }   // Number of PCs
function party(st) {                    // the adventurers on show, oldest first
  if (!Array.isArray(st.party)) st.party = [];
  while (st.party.length < partySize(st)) st.party.push({});
  return st.party.slice(0, partySize(st));
}
function advName(i) { return `PC ${i + 1}`; }

function selectEl(label, choices, value, onChange) {
  const sel = el('select', 'pr-select');
  sel.setAttribute('aria-label', label);
  for (const c of choices) {
    const o = el('option', null, c.label);
    o.value = c.value;
    o.selected = c.value === value;
    o.disabled = !!c.disabled;
    sel.append(o);
  }
  sel.disabled = PBUSY;
  sel.onchange = () => onChange(sel.value);
  return sel;
}

// ================= The Journey: Setup, then Play =================
// The Journey has a view of its own (spec view "journey"). Setup holds every
// choice: the options, and who in the party undertakes which activity. Play
// shows what was rolled in as few words as possible: the day, the region and
// its weather (the same for the whole journey), what is pinned, then a card
// for each encounter, activity and reward. A click opens a card: its details,
// its result (Success, Critical Failure...), the rolls that result asks for,
// and a pin. A pin lasts the journey, or as many days as its own text says
// (the Narrator can change that), counted from the day it happened; on the
// days outside that span it is set aside, and back when the day comes round.
//
// The icons are Font Awesome Free 6 (Solid), CC BY 4.0, taken from
// allsvgicons.com and credited under Credits and in the README; only their
// drawing is kept here. name -> [width, height, path].
const ICONS = {
  "bed": [640, 512, "M32 32c17.7 0 32 14.3 32 32v256h224V160c0-17.7 14.3-32 32-32h224c53 0 96 43 96 96v224c0 17.7-14.3 32-32 32s-32-14.3-32-32v-32H64v32c0 17.7-14.3 32-32 32S0 465.7 0 448V64c0-17.7 14.3-32 32-32m144 96a80 80 0 1 1 0 160a80 80 0 1 1 0-160"],
  "binoculars": [512, 512, "M128 32h32c17.7 0 32 14.3 32 32v32H96V64c0-17.7 14.3-32 32-32m64 96v320c0 17.7-14.3 32-32 32H32c-17.7 0-32-14.3-32-32v-59.1c0-34.6 9.4-68.6 27.2-98.3C40.9 267.8 49.7 242.4 53 216l7.5-60c2-16 15.6-28 31.8-28h99.8zm227.8 0c16.1 0 29.8 12 31.8 28l7.4 60c3.3 26.4 12.1 51.8 25.8 74.6c17.8 29.7 27.2 63.7 27.2 98.3V448c0 17.7-14.3 32-32 32H352c-17.7 0-32-14.3-32-32V128zM320 64c0-17.7 14.3-32 32-32h32c17.7 0 32 14.3 32 32v32h-96zm-32 64v160h-64V128z"],
  "bowl-food": [512, 512, "M0 192c0-35.3 28.7-64 64-64h1.6C73 91.5 105.3 64 144 64c15 0 29 4.1 40.9 11.2C198.2 49.6 225.1 32 256 32s57.8 17.6 71.1 43.2C339 68.1 353 64 368 64c38.7 0 71 27.5 78.4 64h1.6c35.3 0 64 28.7 64 64c0 11.7-3.1 22.6-8.6 32H8.6C3.1 214.6 0 203.7 0 192m0 91.4C0 268.3 12.3 256 27.4 256h457.1c15.1 0 27.4 12.3 27.4 27.4c0 70.5-44.4 130.7-106.7 154.1l-1.7 14.5c-2 16-15.6 28-31.8 28H140.2c-16.1 0-29.8-12-31.8-28l-1.8-14.4C44.4 414.1 0 353.9 0 283.4"],
  "bullseye": [512, 512, "M448 256a192 192 0 1 0-384 0a192 192 0 1 0 384 0M0 256a256 256 0 1 1 512 0a256 256 0 1 1-512 0m256 80a80 80 0 1 0 0-160a80 80 0 1 0 0 160m0-224a144 144 0 1 1 0 288a144 144 0 1 1 0-288m-32 144a32 32 0 1 1 64 0a32 32 0 1 1-64 0"],
  "calendar-day": [448, 512, "M128 0c17.7 0 32 14.3 32 32v32h128V32c0-17.7 14.3-32 32-32s32 14.3 32 32v32h48c26.5 0 48 21.5 48 48v48H0v-48c0-26.5 21.5-48 48-48h48V32c0-17.7 14.3-32 32-32M0 192h448v272c0 26.5-21.5 48-48 48H48c-26.5 0-48-21.5-48-48zm80 64c-8.8 0-16 7.2-16 16v96c0 8.8 7.2 16 16 16h96c8.8 0 16-7.2 16-16v-96c0-8.8-7.2-16-16-16z"],
  "check": [448, 512, "M438.6 105.4c12.5 12.5 12.5 32.8 0 45.3l-256 256c-12.5 12.5-32.8 12.5-45.3 0l-128-128c-12.5-12.5-12.5-32.8 0-45.3s32.8-12.5 45.3 0L160 338.7l233.4-233.3c12.5-12.5 32.8-12.5 45.3 0z"],
  "chevron-down": [512, 512, "M233.4 406.6c12.5 12.5 32.8 12.5 45.3 0l192-192c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0L256 338.7L86.6 169.4c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3l192 192z"],
  "chevron-left": [320, 512, "M9.4 233.4c-12.5 12.5-12.5 32.8 0 45.3l192 192c12.5 12.5 32.8 12.5 45.3 0s12.5-32.8 0-45.3L77.3 256L246.6 86.6c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0l-192 192z"],
  "chevron-right": [320, 512, "M310.6 233.4c12.5 12.5 12.5 32.8 0 45.3l-192 192c-12.5 12.5-32.8 12.5-45.3 0s-12.5-32.8 0-45.3L242.7 256L73.4 86.6c-12.5-12.5-12.5-32.8 0-45.3s32.8-12.5 45.3 0l192 192z"],
  "circle-info": [512, 512, "M256 512a256 256 0 1 0 0-512a256 256 0 1 0 0 512m-40-176h24v-64h-24c-13.3 0-24-10.7-24-24s10.7-24 24-24h48c13.3 0 24 10.7 24 24v88h8c13.3 0 24 10.7 24 24s-10.7 24-24 24h-80c-13.3 0-24-10.7-24-24s10.7-24 24-24m40-208a32 32 0 1 1 0 64a32 32 0 1 1 0-64"],
  "cloud-rain": [512, 512, "M96 320c-53 0-96-43-96-96c0-42.5 27.6-78.6 65.9-91.2c-1.2-6.7-1.9-13.7-1.9-20.8C64 50.1 114.1 0 176 0c43.1 0 80.5 24.3 99.2 60c14.7-17.1 36.5-28 60.8-28c44.2 0 80 35.8 80 80c0 5.5-.6 10.8-1.6 16h1.6c53 0 96 43 96 96s-43 96-96 96zm-6.8 52c1.3-2.5 3.9-4 6.8-4s5.4 1.5 6.8 4l35.1 64.6c4.1 7.5 6.2 15.8 6.2 24.3v3c0 26.5-21.5 48-48 48s-48-21.5-48-48v-3c0-8.5 2.1-16.9 6.2-24.3zm160 0c1.3-2.5 3.9-4 6.8-4s5.4 1.5 6.8 4l35.1 64.6c4.1 7.5 6.2 15.8 6.2 24.3v3c0 26.5-21.5 48-48 48s-48-21.5-48-48v-3c0-8.5 2.1-16.9 6.2-24.3zm124.9 64.6l35.1-64.6c1.3-2.5 3.9-4 6.8-4s5.4 1.5 6.8 4l35.1 64.6c4.1 7.5 6.2 15.8 6.2 24.3v3c0 26.5-21.5 48-48 48s-48-21.5-48-48v-3c0-8.5 2.1-16.9 6.2-24.3z"],
  "cloud": [640, 512, "M0 336c0 79.5 64.5 144 144 144h368c70.7 0 128-57.3 128-128c0-61.9-44-113.6-102.4-125.4c4.1-10.7 6.4-22.4 6.4-34.6c0-53-43-96-96-96c-19.7 0-38.1 6-53.3 16.2C367 64.2 315.3 32 256 32c-88.4 0-160 71.6-160 160c0 2.7.1 5.4.2 8.1C40.2 219.8 0 273.2 0 336"],
  "comments": [640, 512, "M208 352c114.9 0 208-78.8 208-176S322.9 0 208 0S0 78.8 0 176c0 38.6 14.7 74.3 39.6 103.4c-3.5 9.4-8.7 17.7-14.2 24.7c-4.8 6.2-9.7 11-13.3 14.3c-1.8 1.6-3.3 2.9-4.3 3.7c-.5.4-.9.7-1.1.8l-.2.2C1 327.2-1.4 334.4.8 340.9S9.1 352 16 352c21.8 0 43.8-5.6 62.1-12.5c9.2-3.5 17.8-7.4 25.2-11.4C134.1 343.3 169.8 352 208 352m240-176c0 112.3-99.1 196.9-216.5 207c24.3 74.4 104.9 129 200.5 129c38.2 0 73.9-8.7 104.7-23.9c7.5 4 16 7.9 25.2 11.4c18.3 6.9 40.3 12.5 62.1 12.5c6.9 0 13.1-4.5 15.2-11.1s-.2-13.8-5.8-17.9l-.2-.2c-.2-.2-.6-.4-1.1-.8c-1-.8-2.5-2-4.3-3.7c-3.6-3.3-8.5-8.1-13.3-14.3c-5.5-7-10.7-15.4-14.2-24.7c24.9-29 39.6-64.7 39.6-103.4c0-92.8-84.9-168.9-192.6-175.5c.4 5.1.6 10.3.6 15.5z"],
  "copy": [448, 512, "M208 0h124.1C344.8 0 357 5.1 366 14.1L433.9 82c9 9 14.1 21.2 14.1 33.9V336c0 26.5-21.5 48-48 48H208c-26.5 0-48-21.5-48-48V48c0-26.5 21.5-48 48-48M48 128h80v64H64v256h192v-32h64v48c0 26.5-21.5 48-48 48H48c-26.5 0-48-21.5-48-48V176c0-26.5 21.5-48 48-48"],
  "dice-d20": [512, 512, "m48.7 125.8l53.2 31.9c7.8 4.7 17.8 2 22.2-5.9l77.5-139.7c3-5.4-.9-12.1-7.1-12.1c-1.6 0-3.2.5-4.6 1.4l-142 97.4c-9.6 6.6-9.2 20.9.8 26.9zM16 171.7v123.5c0 8 10.4 11 14.7 4.4l60-92c5-7.6 2.6-17.8-5.2-22.5L40.2 158c-10.6-6.4-24.2 1.3-24.2 13.7M310.4 12.1L388 151.7c4.4 7.9 14.5 10.6 22.2 5.9l53.2-31.9c10-6 10.4-20.3.8-26.9L322.1 1.4c-1.4-.9-3-1.4-4.6-1.4c-6.2 0-10.1 6.7-7.1 12.1M496 171.7c0-12.4-13.6-20.1-24.2-13.7l-45.3 27.2c-7.8 4.7-10.1 14.9-5.2 22.5l60 92c4.3 6.7 14.7 3.6 14.7-4.4V171.8zm-49.3 246l-160.6 18.9c-8.1.9-14.1 7.8-14.1 15.9v52.8c0 3.7 3 6.8 6.8 6.8c.8 0 1.6-.1 2.4-.4l172.7-64c6.1-2.2 10.1-8 10.1-14.5c0-9.3-8.1-16.5-17.3-15.4zM233.2 512c3.7 0 6.8-3 6.8-6.8v-52.6c0-8.1-6.1-14.9-14.1-15.9l-160.6-19c-9.2-1.1-17.3 6.1-17.3 15.4c0 6.5 4 12.3 10.1 14.5l172.7 64c.8.3 1.6.4 2.4.4M41.7 382.9l170.9 20.2c7.8.9 13.4-7.5 9.5-14.3l-85.7-150c-5.9-10.4-20.7-10.8-27.3-.8L30.2 358.2c-6.5 9.9-.3 23.3 11.5 24.7m439.6-24.8l-78.4-120c-6.5-10-21.4-9.6-27.3.8l-85.4 149.6c-3.9 6.8 1.6 15.2 9.5 14.3l170.1-20c11.8-1.4 18-14.7 11.5-24.6zm-216.9 11l78.4-137.2c6.1-10.7-1.6-23.9-13.9-23.9H183.2c-12.3 0-20 13.3-13.9 23.9l78.4 137.2c3.7 6.4 13 6.4 16.7 0m-90-193.1h163.2c12.2 0 19.9-13.1 14-23.8l-80-144c-2.8-5.1-8.2-8.2-14-8.2h-3.2c-5.8 0-11.2 3.2-14 8.2l-80 144c-5.9 10.7 1.8 23.8 14 23.8"],
  "dice": [640, 512, "M274.9 34.3c-28.1-28.1-73.7-28.1-101.8 0L34.3 173.1c-28.1 28.1-28.1 73.7 0 101.8l138.8 138.8c28.1 28.1 73.7 28.1 101.8 0l138.8-138.8c28.1-28.1 28.1-73.7 0-101.8zM200 224a24 24 0 1 1 48 0a24 24 0 1 1-48 0M96 200a24 24 0 1 1 0 48a24 24 0 1 1 0-48m128 176a24 24 0 1 1 0-48a24 24 0 1 1 0 48m128-176a24 24 0 1 1 0 48a24 24 0 1 1 0-48m-128-80a24 24 0 1 1 0-48a24 24 0 1 1 0 48m96 328c0 35.3 28.7 64 64 64h192c35.3 0 64-28.7 64-64V256c0-35.3-28.7-64-64-64H461.7c11.6 36 3.1 77-25.4 105.5L320 413.8zm160-120a24 24 0 1 1 0 48a24 24 0 1 1 0-48"],
  "dragon": [640, 512, "m352 124.5l-51.9-13c-6.5-1.6-11.3-7.1-12-13.8s2.8-13.1 8.7-16.1l40.8-20.4l-43.2-32.4c-5.5-4.1-7.8-11.3-5.6-17.9S297.1 0 304 0h160c30.2 0 58.7 14.2 76.8 38.4l57.6 76.8c6.2 8.3 9.6 18.4 9.6 28.8c0 26.5-21.5 48-48 48h-21.5c-17 0-33.3-6.7-45.3-18.7L480 160h-32v21.5c0 24.8 12.8 47.9 33.8 61.1l106.6 66.6c32.1 20.1 51.6 55.2 51.6 93.1c0 60.6-49.1 109.7-109.8 109.7H32.3c-3.3 0-6.6-.4-9.6-1.4c-9.2-2.8-16.7-9.6-20.3-18.5C1 488.7.2 485.2 0 481.4c-.2-3.7.3-7.3 1.3-10.7c2.8-9.2 9.6-16.7 18.6-20.4c3-1.2 6.2-2 9.5-2.2L433.3 412c8.3-.7 14.7-7.7 14.7-16.1c0-4.3-1.7-8.4-4.7-11.4l-44.4-44.4c-30-30-46.9-70.7-46.9-113.1zm160-52.2v-.6zm-1.3 7.4l-46.4-11.6q-.3 1.95-.3 3.9c0 13.3 10.7 24 24 24c10.6 0 19.5-6.8 22.7-16.3m-379.8 36.8c16.3-14.5 40.4-16.2 58.5-4.1l130.6 87v27.5c0 32.8 8.4 64.8 24 93H112c-6.7 0-12.7-4.2-15-10.4s-.5-13.3 4.6-17.7l69.4-59.5l-152.6 23.5c-7 1.1-13.9-2.6-16.9-9S0 232.7 5.3 228z"],
  "gem": [512, 512, "M116.7 33.8c4.5-6.1 11.7-9.8 19.3-9.8h240c7.6 0 14.8 3.6 19.3 9.8l112 152c6.8 9.2 6.1 21.9-1.5 30.4l-232 256c-4.5 5-11 7.9-17.8 7.9s-13.2-2.9-17.8-7.9l-232-256c-7.7-8.5-8.3-21.2-1.5-30.4zm38.5 39.8c-3.3 2.5-4.2 7-2.1 10.5l57.4 95.6L63.3 192c-4.1.3-7.3 3.8-7.3 8s3.2 7.6 7.3 8l192 16h1.3l192-16c4.1-.3 7.3-3.8 7.3-8s-3.2-7.6-7.3-8l-147.1-12.2l57.4-95.6c2.1-3.5 1.2-8.1-2.1-10.5s-7.9-2-10.7 1L256 172.2l-90.1-97.6c-2.8-3-7.4-3.4-10.7-1"],
  "gift": [512, 512, "m190.5 68.8l34.8 59.2H152c-22.1 0-40-17.9-40-40s17.9-40 40-40h2.2c14.9 0 28.8 7.9 36.3 20.8M64 88c0 14.4 3.5 28 9.6 40H32c-17.7 0-32 14.3-32 32v64c0 17.7 14.3 32 32 32h448c17.7 0 32-14.3 32-32v-64c0-17.7-14.3-32-32-32h-41.6c6.1-12 9.6-25.6 9.6-40c0-48.6-39.4-88-88-88h-2.2c-31.9 0-61.5 16.9-77.7 44.4L256 85.5l-24.1-41C215.7 16.9 186.1 0 154.2 0H152c-48.6 0-88 39.4-88 88m336 0c0 22.1-17.9 40-40 40h-73.3l34.8-59.2c7.6-12.9 21.4-20.8 36.3-20.8h2.2c22.1 0 40 17.9 40 40M32 288v176c0 26.5 21.5 48 48 48h144V288zm256 224h144c26.5 0 48-21.5 48-48V288H288z"],
  "hourglass-half": [384, 512, "M32 0C14.3 0 0 14.3 0 32s14.3 32 32 32v11c0 42.4 16.9 83.1 46.9 113.1l67.8 67.9l-67.8 67.9C48.9 353.9 32 394.6 32 437v11c-17.7 0-32 14.3-32 32s14.3 32 32 32h320c17.7 0 32-14.3 32-32s-14.3-32-32-32v-11c0-42.4-16.9-83.1-46.9-113.1L237.3 256l67.9-67.9c30-30 46.9-70.7 46.9-113.1V64c17.7 0 32-14.3 32-32s-14.3-32-32-32zm64 75V64h192v11c0 19-5.6 37.4-16 53H112c-10.3-15.6-16-34-16-53m16 309c3.5-5.3 7.6-10.3 12.1-14.9l67.9-67.8l67.9 67.9c4.6 4.6 8.6 9.6 12.1 14.9z"],
  "mountain-sun": [640, 512, "M560 160a80 80 0 1 0 0-160a80 80 0 1 0 0 160M55.9 512h523c33.8 0 61.1-27.4 61.1-61.1c0-11.2-3.1-22.2-8.9-31.8l-132-216.3C495 196.1 487.8 192 480 192s-15 4.1-19.1 10.7l-48.2 79L286.8 81c-6.6-10.6-18.3-17-30.8-17s-24.1 6.4-30.8 17L8.6 426.4C3 435.3 0 445.6 0 456.1C0 487 25 512 55.9 512"],
  "person-hiking": [384, 512, "M192 48a48 48 0 1 1 96 0a48 48 0 1 1-96 0m51.3 182.7L224.2 307l49.7 49.7c9 9 14.1 21.2 14.1 33.9V480c0 17.7-14.3 32-32 32s-32-14.3-32-32v-82.7l-73.9-73.9c-15.8-15.8-22.2-38.6-16.9-60.3l20.4-84c8.3-34.1 42.7-54.9 76.7-46.4c19 4.8 35.6 16.4 46.4 32.7l28.4 42.6H336v-24c0-13.3 10.7-24 24-24s24 10.7 24 24v304c0 13.3-10.7 24-24 24s-24-10.7-24-24V272h-39.4c-16 0-31-8-39.9-21.4l-13.3-20zM81.1 471.9L117.3 334c3 4.2 6.4 8.2 10.1 11.9l41.9 41.9l-26.4 100.3c-4.5 17.1-22 27.3-39.1 22.8s-27.3-22-22.8-39.1zm55.5-346l-35.2 140.6c-3 12.1-14.9 19.9-27.2 17.9l-47.9-8c-14-2.3-22.9-16.3-19.2-30L31.9 155c9.5-34.8 41.1-59 77.2-59h4.2c15.6 0 27.1 14.7 23.3 29.8z"],
  "person-walking": [320, 512, "M160 48a48 48 0 1 1 96 0a48 48 0 1 1-96 0m-33.5 151.3c-1 .4-1.9.8-2.9 1.2l-8 3.5c-16.4 7.3-29 21.2-34.7 38.2l-2.6 7.8c-5.6 16.8-23.7 25.8-40.5 20.2S12 246.5 17.6 229.7l2.6-7.8c11.4-34.1 36.6-61.9 69.4-76.5l8-3.5c20.8-9.2 43.3-14 66.1-14c44.6 0 84.8 26.8 101.9 67.9l15.4 36.9l21.4 10.7c15.8 7.9 22.2 27.1 14.3 42.9s-27.1 22.2-42.9 14.3L247 287.3c-10.3-5.2-18.4-13.8-22.8-24.5l-9.6-23l-19.3 65.5l49.5 54c5.4 5.9 9.2 13 11.2 20.8l23 92.1c4.3 17.1-6.1 34.5-23.3 38.8s-34.5-6.1-38.8-23.3l-22-88.1l-70.7-77.1c-14.8-16.1-20.3-38.6-14.7-59.7l16.9-63.5zM68.7 398l25-62.4c2.1 3 4.5 5.8 7 8.6l40.7 44.4l-14.5 36.2c-2.4 6-6 11.5-10.6 16.1l-61.7 61.7c-12.5 12.5-32.8 12.5-45.3 0s-12.5-32.8 0-45.3z"],
  "play": [384, 512, "M73 39c-14.8-9.1-33.4-9.4-48.5-.9S0 62.6 0 80v352c0 17.4 9.4 33.4 24.5 41.9S58.2 482 73 473l288-176c14.3-8.7 23-24.2 23-41s-8.7-32.2-23-41z"],
  "rotate-right": [512, 512, "M463.5 224h8.5c13.3 0 24-10.7 24-24V72c0-9.7-5.8-18.5-14.8-22.2S461.9 48.1 455 55l-41.6 41.6c-87.6-86.5-228.7-86.2-315.8 1c-87.5 87.5-87.5 229.3 0 316.8s229.3 87.5 316.8 0c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0c-62.5 62.5-163.8 62.5-226.3 0s-62.5-163.8 0-226.3c62.2-62.2 162.7-62.5 225.3-1L327 183c-6.9 6.9-8.9 17.2-5.2 26.2S334.3 224 344 224z"],
  "skull": [512, 512, "M416 398.9c58.5-41.1 96-104.1 96-174.9C512 100.3 397.4 0 256 0S0 100.3 0 224c0 70.7 37.5 133.8 96 174.9V464c0 26.5 21.5 48 48 48h48v-48c0-8.8 7.2-16 16-16s16 7.2 16 16v48h64v-48c0-8.8 7.2-16 16-16s16 7.2 16 16v48h48c26.5 0 48-21.5 48-48zM96 256a64 64 0 1 1 128 0a64 64 0 1 1-128 0m256-64a64 64 0 1 1 0 128a64 64 0 1 1 0-128"],
  "sliders": [512, 512, "M0 416c0 17.7 14.3 32 32 32h54.7c12.3 28.3 40.5 48 73.3 48s61-19.7 73.3-48H480c17.7 0 32-14.3 32-32s-14.3-32-32-32H233.3c-12.3-28.3-40.5-48-73.3-48s-61 19.7-73.3 48H32c-17.7 0-32 14.3-32 32m128 0a32 32 0 1 1 64 0a32 32 0 1 1-64 0m192-160a32 32 0 1 1 64 0a32 32 0 1 1-64 0m32-80c-32.8 0-61 19.7-73.3 48H32c-17.7 0-32 14.3-32 32s14.3 32 32 32h246.7c12.3 28.3 40.5 48 73.3 48s61-19.7 73.3-48H480c17.7 0 32-14.3 32-32s-14.3-32-32-32h-54.7c-12.3-28.3-40.5-48-73.3-48m-160-48a32 32 0 1 1 0-64a32 32 0 1 1 0 64m73.3-64C253 35.7 224.8 16 192 16s-61 19.7-73.3 48H32C14.3 64 0 78.3 0 96s14.3 32 32 32h86.7c12.3 28.3 40.5 48 73.3 48s61-19.7 73.3-48H480c17.7 0 32-14.3 32-32s-14.3-32-32-32z"],
  "smog": [640, 512, "M32 144c0 79.5 64.5 144 144 144h123.3c22.6 19.9 52.2 32 84.7 32s62.1-12.1 84.7-32H496c61.9 0 112-50.1 112-112S557.9 64 496 64c-10.7 0-21 1.5-30.8 4.3C443.8 27.7 401.1 0 352 0c-32.6 0-62.4 12.2-85.1 32.3C242.1 12.1 210.5 0 176 0C96.5 0 32 64.5 32 144m584 224H280c-13.3 0-24 10.7-24 24s10.7 24 24 24h336c13.3 0 24-10.7 24-24s-10.7-24-24-24m-64 96H440c-13.3 0-24 10.7-24 24s10.7 24 24 24h112c13.3 0 24-10.7 24-24s-10.7-24-24-24m-192 0H24c-13.3 0-24 10.7-24 24s10.7 24 24 24h336c13.3 0 24-10.7 24-24s-10.7-24-24-24m-136-72c0-13.3-10.7-24-24-24H96c-13.3 0-24 10.7-24 24s10.7 24 24 24h104c13.3 0 24-10.7 24-24"],
  "snowflake": [448, 512, "M224 0c17.7 0 32 14.3 32 32v30.1l15-15c9.4-9.4 24.6-9.4 33.9 0s9.4 24.6 0 33.9l-49 49v70.3l61.4-35.8L335 98.4c3.4-12.8 16.6-20.4 29.4-17s20.4 16.6 17 29.4l-5.2 19.3l23.6-13.8c15.3-8.9 34.9-3.7 43.8 11.5s3.8 34.9-11.5 43.8l-25.3 14.8l21.7 5.8c12.8 3.4 20.4 16.6 17 29.4s-16.6 20.4-29.4 17l-67.7-18.1l-60.9 35.5l60.9 35.5l67.7-18.1c12.8-3.4 26 4.2 29.4 17s-4.2 26-17 29.4l-21.7 5.8l25.3 14.8c15.3 8.9 20.4 28.5 11.5 43.8s-28.5 20.4-43.8 11.5l-23.6-13.8l5.2 19.3c3.4 12.8-4.2 26-17 29.4s-26-4.2-29.4-17l-17.7-66.1l-61.3-35.8V382l49 49c9.4 9.4 9.4 24.6 0 33.9s-24.6 9.4-33.9 0l-15-15V480c0 17.7-14.3 32-32 32s-32-14.3-32-32v-30.1l-15 15c-9.4 9.4-24.6 9.4-33.9 0s-9.4-24.6 0-33.9l49-49v-70.3l-61.4 35.8l-17.7 66.1c-3.4 12.8-16.6 20.4-29.4 17s-20.4-16.6-17-29.4l5.2-19.3l-23.8 13.7c-15.3 8.9-34.9 3.7-43.8-11.5s-3.7-34.9 11.5-43.8l25.3-14.8l-21.7-5.8c-12.8-3.4-20.4-16.6-17-29.4s16.6-20.4 29.4-17l67.7 18.1l61-35.4l-60.9-35.5l-67.7 18.1c-12.8 3.4-26-4.2-29.4-17s4.2-26 17-29.4l21.7-5.8l-25.3-14.8C.6 162.7-4.5 143.1 4.4 127.9s28.5-20.4 43.8-11.5l23.6 13.8l-5.2-19.3c-3.4-12.8 4.2-26 17-29.4s26 4.2 29.4 17l17.7 66.1l61.3 35.7V130l-49-49c-9.4-9.4-9.4-24.6 0-33.9s24.6-9.4 33.9 0l15 15L192 32c0-17.7 14.3-32 32-32"],
  "star": [576, 512, "M316.9 18c-5.3-11-16.5-18-28.8-18s-23.4 7-28.8 18L195 150.3L51.4 171.5c-12 1.8-22 10.2-25.7 21.7s-.7 24.2 7.9 32.7L137.8 329l-24.6 145.7c-2 12 3 24.2 12.9 31.3s23 8 33.8 2.3l128.3-68.5l128.3 68.5c10.8 5.7 23.9 4.9 33.8-2.3s14.9-19.3 12.9-31.3L438.5 329l104.2-103.1c8.6-8.5 11.7-21.2 7.9-32.7s-13.7-19.9-25.7-21.7l-143.7-21.2z"],
  "sun": [512, 512, "M361.5 1.2c5 2.1 8.6 6.6 9.6 11.9L391 121l107.9 19.8c5.3 1 9.8 4.6 11.9 9.6s1.5 10.7-1.6 15.2L446.9 256l62.3 90.3c3.1 4.5 3.7 10.2 1.6 15.2s-6.6 8.6-11.9 9.6L391 391l-19.9 107.9c-1 5.3-4.6 9.8-9.6 11.9s-10.7 1.5-15.2-1.6L256 446.9l-90.3 62.3c-4.5 3.1-10.2 3.7-15.2 1.6s-8.6-6.6-9.6-11.9L121 391L13.1 371.1c-5.3-1-9.8-4.6-11.9-9.6s-1.5-10.7 1.6-15.2L65.1 256L2.8 165.7c-3.1-4.5-3.7-10.2-1.6-15.2s6.6-8.6 11.9-9.6L121 121l19.9-107.9c1-5.3 4.6-9.8 9.6-11.9s10.7-1.5 15.2 1.6L256 65.1l90.3-62.3c4.5-3.1 10.2-3.7 15.2-1.6M160 256a96 96 0 1 1 192 0a96 96 0 1 1-192 0m224 0a128 128 0 1 0-256 0a128 128 0 1 0 256 0"],
  "temperature-high": [512, 512, "M416 64a32 32 0 1 1 0 64a32 32 0 1 1 0-64m0 128a96 96 0 1 0 0-192a96 96 0 1 0 0 192M96 112c0-26.5 21.5-48 48-48s48 21.5 48 48v164.5c0 17.3 7.1 31.9 15.3 42.5c10.5 13.6 16.7 30.5 16.7 49c0 44.2-35.8 80-80 80s-80-35.8-80-80c0-18.5 6.2-35.4 16.7-48.9c8.2-10.7 15.3-25.3 15.3-42.6zM144 0C82.1 0 32 50.2 32 112v164.4c0 .1-.1.3-.2.6c-.2.6-.8 1.6-1.7 2.8C11.2 304.2 0 334.8 0 368c0 79.5 64.5 144 144 144s144-64.5 144-144c0-33.2-11.2-63.8-30.1-88.1c-.9-1.2-1.5-2.2-1.7-2.8c-.1-.3-.2-.5-.2-.6V112C256 50.2 205.9 0 144 0m0 416c26.5 0 48-21.5 48-48c0-20.9-13.4-38.7-32-45.3V112c0-8.8-7.2-16-16-16s-16 7.2-16 16v210.7c-18.6 6.6-32 24.4-32 45.3c0 26.5 21.5 48 48 48"],
  "thumbtack": [384, 512, "M32 32C32 14.3 46.3 0 64 0h256c17.7 0 32 14.3 32 32s-14.3 32-32 32h-29.5l11.4 148.2c36.7 19.9 65.7 53.2 79.5 94.7l1 3c3.3 9.8 1.6 20.5-4.4 28.8S362.3 352 352 352H32c-10.3 0-19.9-4.9-26-13.3s-7.7-19.1-4.4-28.8l1-3c13.8-41.5 42.8-74.8 79.5-94.7L93.5 64H64c-17.7 0-32-14.3-32-32m128 352h64v96c0 17.7-14.3 32-32 32s-32-14.3-32-32z"],
  "triangle-exclamation": [512, 512, "M256 32c14.2 0 27.3 7.5 34.5 19.8l216 368c7.3 12.4 7.3 27.7.2 40.1S486.3 480 472 480H40c-14.3 0-27.6-7.7-34.7-20.1s-7-27.8.2-40.1l216-368C228.7 39.5 241.8 32 256 32m0 128c-13.3 0-24 10.7-24 24v112c0 13.3 10.7 24 24 24s24-10.7 24-24V184c0-13.3-10.7-24-24-24m32 224a32 32 0 1 0-64 0a32 32 0 1 0 64 0"],
  "users": [640, 512, "M144 0a80 80 0 1 1 0 160a80 80 0 1 1 0-160m368 0a80 80 0 1 1 0 160a80 80 0 1 1 0-160M0 298.7C0 239.8 47.8 192 106.7 192h42.7c15.9 0 31 3.5 44.6 9.7c-1.3 7.2-1.9 14.7-1.9 22.3c0 38.2 16.8 72.5 43.3 96H21.3C9.6 320 0 310.4 0 298.7M405.3 320h-.7c26.6-23.5 43.3-57.8 43.3-96c0-7.6-.7-15-1.9-22.3c13.6-6.3 28.7-9.7 44.6-9.7h42.7c58.9 0 106.7 47.8 106.7 106.7c0 11.8-9.6 21.3-21.3 21.3H405.4zM224 224a96 96 0 1 1 192 0a96 96 0 1 1-192 0m-96 261.3c0-73.6 59.7-133.3 133.3-133.3h117.3c73.7 0 133.4 59.7 133.4 133.3c0 14.7-11.9 26.7-26.7 26.7H154.6c-14.7 0-26.7-11.9-26.7-26.7z"],
  "xmark": [384, 512, "M342.6 150.6c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0L192 210.7L86.6 105.4c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3L146.7 256L41.4 361.4c-12.5 12.5-12.5 32.8 0 45.3s32.8 12.5 45.3 0L192 301.3l105.4 105.3c12.5 12.5 32.8 12.5 45.3 0s12.5-32.8 0-45.3L237.3 256z"],
};

function icon(name, cls) {
  const d = ICONS[name];
  const s = svgEl('svg', { viewBox: `0 0 ${d[0]} ${d[1]}`, class: 'ic' + (cls ? ' ' + cls : ''),
                           'aria-hidden': 'true', focusable: 'false' });
  s.append(svgEl('path', { d: d[2], fill: 'currentColor' }));
  return s;
}

const ENC_ICON = { monster: 'dragon', challenge: 'triangle-exclamation',
                   social: 'comments', scenery: 'binoculars' };
const RESULT_ICON = { 'critical-failure': 'skull', failure: 'xmark',
                      success: 'check', 'critical-success': 'star' };
const RESULT_TONE = { 'critical-failure': 'bad', failure: 'bad',
                      success: 'good', 'critical-success': 'good' };
const DAY_ICON = { 'forced-march': 'person-walking', havens: 'bed', supply: 'bowl-food' };

function weatherIcon(text) {
  const t = String(text).toLowerCase();
  if (/snow/.test(t)) return 'snowflake';
  if (/rain/.test(t)) return 'cloud-rain';
  if (/mist|fog/.test(t)) return 'smog';
  if (/clear|sun/.test(t)) return 'sun';
  if (/warm|hot/.test(t)) return 'temperature-high';
  return 'cloud';
}

// ----- the journey's days -----
function travelTime(cur) { return Number(cur.st.opts.days) || 1; }
function today(cur) { return Math.min(dayCount(cur.st), travelTime(cur)); }
function setDay(cur, d) {
  cur.st.day = Math.min(travelTime(cur), Math.max(1, d));
  saveProc(cur);
  renderProcedure();
}
// Change Travel Time (Days) by n, within the option's bounds. -> the change made.
function moveTravelTime(cur, n) {
  const o = cur.p.options.find(x => x.type === 'number');
  const was = travelTime(cur);
  cur.st.opts[o.id] = Math.min(o.max, Math.max(o.min, was + n));
  return travelTime(cur) - was;
}
function secOf(cur, id) { return (cur.st.sections || []).find(s => s.id === id); }
function encounters(cur) { return (cur.st.sections || []).filter(s => s.card); }
// The day an encounter happens on: the Narrator's pick, else the encounters
// spread evenly over the journey.
function encDay(cur, sec) {
  const list = encounters(cur), D = travelTime(cur);
  const set = (cur.st.encDay || {})[sec.id];
  const spread = Math.round((list.indexOf(sec) + 1) * D / (list.length + 1));
  return Math.min(D, Math.max(1, set || spread));
}

// ----- pins -----
function pinList(st) { return st.pins || (st.pins = []); }
function pinOn(pin, day) {
  return day >= pin.start && (pin.lasts == null || day < pin.start + pin.lasts);
}
function pinSpan(pin) {
  if (pin.lasts == null) return `From day ${pin.start}`;
  return pin.lasts === 1 ? `Day ${pin.start}`
                         : `Days ${pin.start}–${pin.start + pin.lasts - 1}`;
}
// A pin keeps its own copy of the text, so it stays as it was when pinned.
function jrPinButton(cur, key, make) {
  const on = pinList(cur.st).some(p => p.key === key);
  const b = el('button', 'jr-tool' + (on ? ' on' : ''));
  b.append(icon('thumbtack'), el('span', null, on ? 'Pinned' : 'Pin'));
  b.setAttribute('aria-pressed', String(on));
  b.onclick = () => {
    const list = pinList(cur.st), at = list.findIndex(p => p.key === key);
    if (at >= 0) list.splice(at, 1);
    else list.push({ key, ...make() });
    saveProc(cur);
    renderProcedure();
  };
  return b;
}
function plainRows(rows) {
  return rows.filter(Boolean)
    .map(r => (r.label ? r.label + ': ' : '') + plainDice(r.value, null, r.worked)).join('\n');
}

// ----- small parts -----
function badge(text, tone, iconName) {
  const b = el('span', 'jr-badge' + (tone ? ' ' + tone : ''));
  if (iconName) b.append(icon(iconName));
  b.append(el('span', null, text));
  return b;
}
function jrButton(iconName, text, onclick, cls = '') {
  const b = el('button', 'jr-tool' + (cls ? ' ' + cls : ''));
  b.append(icon(iconName));
  if (text) b.append(el('span', null, text));
  b.disabled = PBUSY;
  b.onclick = onclick;
  return b;
}
// Travel time an outcome costs or saves ("lose a day of travel"): one click
// puts it on Travel Time (Days), a second takes it off. `holder` remembers.
function travelButton(cur, holder, key, n) {
  const done = (holder.travel || {})[key];
  const sign = n > 0 ? '+' : '−';
  const b = jrButton('hourglass-half', `Travel Time ${sign}${Math.abs(n)}`, () => {
    holder.travel = holder.travel || {};
    if (done) { moveTravelTime(cur, -done); delete holder.travel[key]; }
    else holder.travel[key] = moveTravelTime(cur, n);
    saveProc(cur);
    renderProcedure();
  }, done ? 'on' : '');
  b.setAttribute('aria-pressed', String(!!done));
  return b;
}
function undoTravel(cur, holder) {
  for (const n of Object.values(holder.travel || {})) moveTravelTime(cur, -n);
  holder.travel = {};
}

// A card: a head that opens it (icon, a small line, a name, badges), and the
// details under it while open. Only one card is open at a time (st.open).
function jrCard(cur, id, { iconName, kicker, name, badges = [], cls = '' }, detail) {
  const open = cur.st.open === id;
  const card = el('div', 'jr-card' + (open ? ' open' : '') + (cls ? ' ' + cls : ''));
  const head = el('button', 'jr-card-head');
  head.setAttribute('aria-expanded', String(open));
  head.append(icon(iconName, 'jr-card-icon'));
  const words = el('span', 'jr-card-words');
  if (kicker) words.append(el('span', 'jr-kicker', kicker));
  words.append(el('span', 'jr-name', name));
  head.append(words);
  if (badges.length) {
    const b = el('span', 'jr-badges');
    b.append(...badges);
    head.append(b);
  }
  head.onclick = () => { cur.st.open = open ? null : id; saveProc(cur); renderProcedure(); };
  card.append(head);
  if (open && detail) {
    const body = el('div', 'jr-detail');
    detail(body);
    card.append(body);
  }
  return card;
}
function rowsEl(cur, rows) {
  const wrap = el('div', 'b-cells seq');
  for (const r of rows) wrap.append(cellBox({
    label: r.label, value: r.value, worked: r.worked, src: cur.p.statblocks,
    mem: diceMem(r, 'dice', r.value, () => saveProc(cur)) }));
  return wrap;
}

// The result of a check or a challenge, and what follows from it. `ctx`:
// key (for pins), title, from (what the pin hangs on) and start (its day).
function resultEl(cur, owner, rows, ctx) {
  const outs = rows.filter(r => r.outcome);
  if (!outs.length) return null;
  const box = el('div', 'jr-result');
  const line = el('div', 'jr-outs');
  for (const r of outs) {
    const on = owner.picked === r.key;
    const b = el('button', `jr-out ${RESULT_TONE[r.key]}` + (on ? ' on' : ''));
    b.append(icon(RESULT_ICON[r.key]), el('span', null, r.label));
    b.setAttribute('aria-pressed', String(on));
    b.onclick = () => {
      undoTravel(cur, owner);                   // what the last result cost goes with it
      owner.picked = on ? null : r.key;
      owner.rolled = [];
      saveProc(cur);
      renderProcedure();
    };
    line.append(b);
  }
  box.append(line);
  const row = outs.find(r => r.key === owner.picked);
  if (!row) return box;
  const also = row.also && rows.find(r => r.key === row.also);
  const src = cur.p.statblocks;
  const text = (r, key) => {
    const p = el('p', 'jr-result-text');
    if (r !== row) p.append(el('span', 'b-label', r.label));
    p.append(elDice('span', 'b-val', r.value, diceMem(owner, key, r.value, () => saveProc(cur)),
                    false, src));
    return p;
  };
  box.append(text(row, 'dice'));
  if (also) box.append(text(also, 'alsoDice'));
  const tools = el('div', 'jr-tools');
  if (row.perDay) tools.append(badge(`${travelTime(cur)} days`, '', 'calendar-day'));
  if (row.travel) tools.append(travelButton(cur, owner, row.key, row.travel));
  tools.append(jrPinButton(cur, `${ctx.key}:${row.key}`, () => ({
    from: ctx.from, title: `${ctx.title} · ${row.label}`, start: ctx.start(),
    text: plainRows([{ value: row.value }, also]), lasts: row.lasts || null })));
  box.append(tools);
  row.rolls.forEach((roll, i) => box.append(rollEl(cur, owner, row, roll, i, ctx)));
  return box;
}

// One roll a result asks for (Boons and Discoveries): a button, then what it
// rolled, with its own pin and any travel time it saves.
function rollEl(cur, owner, row, roll, i, ctx) {
  const got = (owner.rolled || [])[i];
  const box = el('div', 'jr-roll');
  const btn = jrButton(got ? 'rotate-right' : 'dice-d20', got ? '' : roll.label,
                       () => procAction(x => rollOutcome(x, owner, roll, i)));
  if (got) { btn.title = 'Reroll'; btn.setAttribute('aria-label', `Reroll ${roll.label}`); }
  if (!got) { box.append(btn); return box; }
  box.append(rowsEl(cur, got));
  const tools = el('div', 'jr-tools');
  const travel = got.find(r => r.travel);
  if (travel) tools.append(travelButton(cur, owner, `roll${i}`, travel.travel));
  tools.append(jrPinButton(cur, `${ctx.key}:${row.key}:roll${i}`, () => ({
    from: ctx.from, title: `${ctx.title} · ${got[0].label}`, start: ctx.start(),
    text: plainRows(got), lasts: (got.find(r => r.lasts) || {}).lasts || null })), btn);
  box.append(tools);
  return box;
}

// ----- Setup -----
function plural(n, one, many) { return `${n} ${Number(n) === 1 ? one : many}`; }
function setupEl(cur) {
  const { st } = cur;
  const open = !st.sections || st.setupOpen !== false;
  const box = el('section', 'jr-block jr-setup');
  const head = el('button', 'jr-block-head');
  head.setAttribute('aria-expanded', String(open));
  head.append(icon('sliders'), el('h3', null, 'Setup'));
  if (!open) {                          // closed: what was set, in one line
    const reg = cur.p.options.find(o => o.id === 'region');
    const name = reg.groups[0].choices.find(c => c.value === st.opts.region);
    head.append(el('span', 'jr-setup-line', [name && name.label, `Tier ${st.opts.tier}`,
      plural(travelTime(cur), 'day', 'days'), plural(st.opts.count, 'encounter', 'encounters'),
      plural(partySize(st), 'PC', 'PCs'), `Level ${st.opts.level}`].filter(Boolean).join(' · ')));
  }
  head.append(icon(open ? 'chevron-down' : 'chevron-right', 'jr-caret'));
  head.disabled = !st.sections;          // nothing to show instead before Generate
  head.onclick = () => { st.setupOpen = !open; saveProc(cur); renderProcedure(); };
  box.append(head);
  if (open) {
    const body = el('div', 'jr-block-body');
    body.append(optionControls(cur));
    const party = partySetupEl(cur);
    if (party) body.append(party);
    box.append(body);
  }
  const bar = el('div', 'b-bar');
  const go = el('button', 'roll-btn b-reroll');
  go.append(icon('dice'), el('span', null, 'Generate'));
  go.disabled = PBUSY;
  go.onclick = () => { if (newJourneyOK(cur)) procAction(generateProc); };
  bar.append(go);
  if (st.sections) {
    const cp = el('button', 'ghost-btn');
    const say = t => cp.replaceChildren(icon('copy'), el('span', null, t));
    say('Copy');
    cp.onclick = async () => {
      say((await copyText(journeyText(cur))) ? 'Copied' : 'Copy failed');
      setTimeout(() => say('Copy'), 1500);
    };
    bar.append(cp);
  }
  if (PBUSY) bar.append(el('span', 'pr-busy', 'Rolling…'));
  box.append(bar);
  return box;
}

// Who undertakes which journey activity. The results are picked in Play.
function partySetupEl(cur) {
  const sec = liveSections(cur)[0];
  if (!sec) return null;
  const { st } = cur;
  const box = el('div', 'jr-party');
  const head = el('div', 'jr-party-head');
  head.append(icon('person-hiking'), el('span', 'pr-opt-label', sec.title));
  box.append(head);
  if (sec.note) box.append(el('p', 'pr-sec-note', sec.note));
  const grid = el('div', 'jr-party-grid');
  party(st).forEach((adv, i) => {
    const row = el('label', 'jr-adv');
    row.append(el('span', 'jr-adv-name', advName(i)), selectEl(`${advName(i)}: ${sec.title}`,
      [{ value: '', label: NONE },
       ...sec.activities.map(x => ({
         value: x.key, label: x.mark ? `${x.name} · ${x.mark}` : x.name,
         disabled: x.mark === 'not possible' && x.key !== adv.activity }))],
      adv.activity || '',
      v => {
        undoTravel(cur, adv);
        adv.activity = v || null; adv.picked = null; adv.rolled = [];
        saveProc(cur);
        renderProcedure();
      }));
    grid.append(row);
  });
  box.append(grid);
  return box;
}

// Anything picked, rolled, pinned or counted goes with a new journey: ask first.
function hasPlay(st) {
  return pinList(st).length || dayCount(st) > 1 ||
    (st.sections || []).some(s => s.picked) || (st.party || []).some(a => a.picked);
}
function newJourneyOK(cur) {
  return !hasPlay(cur.st) ||
    confirm('Start a new journey? The results, pins and day count of this one are cleared.');
}
// A new journey: day 1, nothing picked or pinned, and any travel time the
// last one's results added taken back off.
function resetPlay(cur) {
  const { st } = cur;
  for (const s of st.sections || []) undoTravel(cur, s);
  for (const a of st.party || []) { undoTravel(cur, a); a.picked = null; a.rolled = []; }
  st.day = 1;
  st.pins = [];
  st.encDay = {};
  st.open = null;
  st.dayInfo = null;
  st.setupOpen = false;
}

// ----- Play -----
function playEl(cur) {
  const box = el('section', 'jr-block jr-play');
  const head = el('div', 'jr-block-head');
  head.append(icon('play'), el('h3', null, 'Play'));
  box.append(head);
  box.append(dayBarEl(cur));
  box.append(placeEl(cur));
  const pins = pinnedEl(cur);
  if (pins) box.append(pins);
  box.append(cardGroup('Encounters', encounters(cur).map(s => encounterCard(cur, s))));
  const acts = activityCards(cur);
  if (acts.length) box.append(cardGroup(liveSections(cur)[0].title, acts));
  return box;
}
function cardGroup(title, cards) {
  const g = el('div', 'jr-group');
  g.append(el('h4', 'jr-group-title', title));
  const grid = el('div', 'jr-cards');
  grid.append(...cards);
  g.append(grid);
  return g;
}

// The day: back, forward, or straight to a day; a dot for each day of the
// journey, ringed where an encounter falls. Under it, what each day asks for
// (Forced March, Resting and Havens, Tracking Supply), a click away.
function dayBarEl(cur) {
  const { st } = cur;
  const D = travelTime(cur), day = today(cur);
  const box = el('div', 'jr-daybar');
  const line = el('div', 'jr-day-line');
  const prev = jrButton('chevron-left', '', () => setDay(cur, day - 1));
  prev.disabled = day <= 1;
  prev.title = 'Previous day';
  prev.setAttribute('aria-label', 'Previous day');
  const next = jrButton('chevron-right', '', () => setDay(cur, day + 1));
  next.disabled = day >= D;
  next.title = 'Next day';
  next.setAttribute('aria-label', 'Next day');
  const now = el('span', 'jr-day');
  now.append(icon('calendar-day'), el('strong', null, `Day ${day}`), el('span', 'jr-of', `of ${D}`));
  line.append(prev, now, next);
  const busy = new Set(encounters(cur).map(s => encDay(cur, s)));
  const dots = el('div', 'jr-dots');
  for (let d = 1; d <= D; d++) {
    const b = el('button', 'jr-dot' + (d === day ? ' on' : d < day ? ' past' : '') +
                           (busy.has(d) ? ' enc' : ''));
    b.title = `Day ${d}` + (busy.has(d) ? ' · Encounter' : '');
    b.setAttribute('aria-label', b.title);
    b.onclick = () => setDay(cur, d);
    dots.append(b);
  }
  line.append(dots);
  box.append(line);
  const rules = secOf(cur, 'day');
  if (rules) {
    const chips = el('div', 'jr-day-rules');
    for (const r of rules.rows) {
      const on = st.dayInfo === r.key;
      const b = jrButton(DAY_ICON[r.key] || 'circle-info', r.label, () => {
        st.dayInfo = on ? null : r.key; saveProc(cur); renderProcedure();
      }, on ? 'on' : '');
      b.setAttribute('aria-expanded', String(on));
      chips.append(b);
    }
    box.append(chips);
    const shown = rules.rows.find(r => r.key === st.dayInfo);
    if (shown) box.append(el('p', 'jr-day-text', shown.value));
  }
  return box;
}

// The region and its weather: the same for the whole journey.
function placeEl(cur) {
  const grid = el('div', 'jr-cards jr-place');
  const reg = secOf(cur, 'region');
  if (reg) {
    const [name, tier] = reg.title.split(' · ');
    const dc = reg.rows.find(r => r.key === 'dc');
    grid.append(jrCard(cur, 'region', {
      iconName: 'mountain-sun', name, cls: 'big',
      badges: [badge(tier), dc && badge(`DC ${dc.value}`, '', 'bullseye')].filter(Boolean),
    }, body => {
      if (reg.note) body.append(el('p', 'pr-sec-note', reg.note));
      body.append(rowsEl(cur, reg.rows.filter(r => r.key !== 'dc')));
    }));
  }
  const wx = secOf(cur, 'weather');
  if (wx) {
    const w = wx.rows[0];
    grid.append(jrCard(cur, 'weather', {
      iconName: weatherIcon(w.value), kicker: wx.title, name: w.value, cls: 'big',
      badges: cur.st.opts.winter ? [badge('Winter', '', 'snowflake')] : [],
    }, body => {
      if (wx.rule) body.append(el('p', 'pr-sec-rule', wx.rule));
      const tools = el('div', 'jr-tools');
      if (w.tableId) tools.append(jrButton('rotate-right', 'Reroll',
                                           () => procAction(x => rerollSection(x, 'weather'))));
      tools.append(jrPinButton(cur, 'weather', () => ({
        from: 'weather', title: wx.title, text: w.value, start: 1, lasts: null })));
      body.append(tools);
    }));
  }
  return grid;
}

// What is pinned, in effect on this day; the rest set aside under a count.
function pinnedEl(cur) {
  const { st } = cur;
  const list = pinList(st), day = today(cur);
  if (!list.length) return null;
  const box = el('div', 'jr-pins');
  const head = el('div', 'jr-pins-head');
  head.append(icon('thumbtack'), el('h4', null, cur.p.summary.title));
  box.append(head);
  const on = list.filter(p => pinOn(p, day)), off = list.filter(p => !pinOn(p, day));
  for (const p of on) box.append(pinRow(cur, p, false));
  if (off.length) {
    const more = el('button', 'jr-more');
    more.append(icon(st.showOff ? 'chevron-down' : 'chevron-right'),
                el('span', null, `${off.length} not in effect on day ${day}`));
    more.onclick = () => { st.showOff = !st.showOff; saveProc(cur); renderProcedure(); };
    box.append(more);
    if (st.showOff) for (const p of off) box.append(pinRow(cur, p, true));
  }
  return box;
}
function pinRow(cur, pin, off) {
  const D = travelTime(cur);
  const row = el('div', 'jr-pin' + (off ? ' off' : ''));
  const main = el('div', 'jr-pin-main');
  main.append(el('span', 'jr-pin-title', pin.title));
  const text = el('button', 'jr-pin-text' + (pin.open ? ' open' : ''), pin.text);
  text.title = pin.open ? 'Show less' : 'Show all';
  text.onclick = () => { pin.open = !pin.open; saveProc(cur); renderProcedure(); };
  main.append(text);
  const side = el('div', 'jr-pin-side');
  const spans = [...new Set([...Array.from({ length: D }, (_, n) => n + 1),
                             ...(pin.lasts ? [pin.lasts] : [])])].sort((a, b) => a - b);
  side.append(el('span', 'jr-pin-span', pinSpan(pin)), selectEl(`${pin.title}: how long`,
    [{ value: '', label: 'Journey' },
     ...spans.map(n => ({ value: String(n), label: n === 1 ? '1 day' : `${n} days` }))],
    pin.lasts == null ? '' : String(pin.lasts),
    v => { pin.lasts = v ? Number(v) : null; saveProc(cur); renderProcedure(); }));
  const x = jrButton('xmark', '', () => {
    cur.st.pins = pinList(cur.st).filter(p => p !== pin);
    saveProc(cur);
    renderProcedure();
  });
  x.title = 'Unpin';
  x.setAttribute('aria-label', 'Unpin');
  side.append(x);
  row.append(main, side);
  return row;
}

// An encounter: what kind, on which day, and what was met. Open, it has the
// whole entry, the day it happens on, its result, and a pin.
function encounterCard(cur, sec) {
  const { st } = cur;
  const day = encDay(cur, sec), n = sec.id.split('-')[1];
  const kind = sec.title.split(' · ')[1];
  const picked = (sec.rows.find(r => r.outcome && r.key === sec.picked) || null);
  const badges = picked ? [badge(picked.label, RESULT_TONE[picked.key], RESULT_ICON[picked.key])] : [];
  if (treasureShown(sec) && sec.treasure.found) badges.push(badge(sec.treasure.band, '', 'gem'));
  // A monster or a challenge is named in a few words; a meeting or a sight
  // takes a sentence, so its kind names it instead.
  const short = ['monster', 'challenge'].includes(sec.card.kind) ? sec.card.name : kind;
  const ctx = { key: sec.id, from: sec.id, title: `Encounter ${n} · ${short}`,
                start: () => encDay(cur, sec) };
  return jrCard(cur, sec.id, {
    iconName: ENC_ICON[sec.card.kind], kicker: `Day ${day} · ${kind}`, name: sec.card.name,
    badges, cls: day === today(cur) ? 'today' : '',
  }, body => {
    const tools = el('div', 'jr-tools');
    const when = el('label', 'jr-when');
    when.append(icon('calendar-day'), selectEl(`Encounter ${n}: Day`,
      Array.from({ length: travelTime(cur) }, (_, d) => ({ value: String(d + 1), label: `Day ${d + 1}` })),
      String(day), v => {
        st.encDay = st.encDay || {};
        st.encDay[sec.id] = Number(v);
        for (const p of pinList(st)) if (p.from === sec.id) p.start = Number(v);
        saveProc(cur);
        renderProcedure();
      }));
    tools.append(when, jrButton('rotate-right', 'Reroll', () => procAction(async x => {
      undoTravel(x, sec);
      await rerollSection(x, sec.id);
    })));
    if (!sec.rows.some(r => r.outcome))  // no result to pin: the encounter itself
      tools.append(jrPinButton(cur, sec.id, () => ({
        from: sec.id, title: `Encounter ${n} · ${kind}`, start: encDay(cur, sec),
        text: plainRows(sec.rows), lasts: 1 })));
    body.append(tools);
    if (sec.rule) body.append(el('p', 'pr-sec-rule', sec.rule));
    body.append(rowsEl(cur, sec.rows.filter(r => !r.outcome)));
    const result = resultEl(cur, sec, sec.rows, ctx);
    if (result) body.append(result);
    if (treasureShown(sec)) body.append(treasureEl(cur, sec, ctx));
  });
}

// Each adventurer's journey activity: the check is made at the start of the
// region, and its result applies while the party remains there (day 1 on).
function activityCards(cur) {
  const sec = liveSections(cur)[0];
  if (!sec) return [];
  const byKey = new Map(sec.activities.map(a => [a.key, a]));
  const out = [];
  party(cur.st).forEach((adv, i) => {
    const a = byKey.get(adv.activity);
    if (!a) return;
    const picked = a.rows.find(r => r.outcome && r.key === adv.picked);
    const badges = [a.mark && badge(a.mark, a.tone),
                    picked && badge(picked.label, RESULT_TONE[picked.key], RESULT_ICON[picked.key])]
      .filter(Boolean);
    const ctx = { key: `adv-${i}:${a.key}`, from: `adv-${i}`,
                  title: `${advName(i)} · ${a.name}`, start: () => 1 };
    out.push(jrCard(cur, `adv-${i}`, {
      iconName: 'person-hiking', kicker: advName(i), name: a.name, badges,
    }, body => {
      if (a.region) body.append(el('p', 'pr-sec-note', a.region.value));
      for (const r of a.rows.filter(r => !r.outcome))
        body.append(el('p', 'jr-check', plainDice(r.value, null, false)));
      const result = resultEl(cur, adv, a.rows, ctx);
      if (result) body.append(result);
    }));
  });
  return out;
}

// An encounter's treasure, as the server worked it out from its Challenge
// Rating, the party's Average Character Level and Number of PCs. A monster's
// is there from the start; an exploration challenge's once it is overcome
// (a Success or Critical Success picked).
function treasureShown(sec) {
  return !!sec.treasure &&
    (sec.card.kind !== 'challenge' || ['success', 'critical-success'].includes(sec.picked));
}
const HOARD_KEYS = ['coins', 'wealth', 'magic'];
function treasureEl(cur, sec, ctx) {
  const t = sec.treasure;
  const box = el('div', 'jr-treasure');
  const head = el('div', 'jr-treasure-head');
  head.append(icon('gem'), el('h4', null, t.title));
  box.append(head, rowsEl(cur, t.rows));
  const tools = el('div', 'jr-tools');
  tools.append(jrButton('rotate-right', 'Reroll', () => procAction(x => redoTreasure(x, [sec]))));
  if (t.found)
    tools.append(jrPinButton(cur, `${sec.id}:treasure`, () => ({
      from: sec.id, title: `${ctx.title} · ${t.title}`, start: encDay(cur, sec),
      text: plainRows(t.rows.filter(r => HOARD_KEYS.includes(r.key))), lasts: null })));
  box.append(tools);
  return box;
}
// Ask the server for these encounters' treasure again (all of them by default).
async function redoTreasure(cur, secs = encounters(cur)) {
  for (const sec of secs.filter(s => s.cr)) {
    const d = await fetchJSON(`/api/procedure/${encodeURIComponent(cur.p.id)}/section/enc-treasure?` +
                              procQuery({ ...cur.st.opts, cr: sec.cr, kind: sec.card.kind }));
    sec.treasure = d.section.treasure;
  }
  saveProc(cur);
}

function renderJourney(cur, v) {
  v.append(setupEl(cur));
  if (PERR) v.append(el('p', 'pr-error', PERR));
  if (cur.st.sections) v.append(playEl(cur));
}

// The journey as plain text, for pasting into notes.
function journeyText(cur) {
  const { p, st } = cur;
  const out = [`${p.label} — ${p.book} (${p.pages})`];
  const reg = secOf(cur, 'region'), wx = secOf(cur, 'weather');
  if (reg) out.push('', reg.title.toUpperCase(),
                    ...reg.rows.map(r => `${r.label}: ${plainDice(r.value, null, r.worked)}`));
  if (wx) out.push(`Weather: ${wx.rows[0].value}`);
  out.push(`Day ${today(cur)} of ${travelTime(cur)}`);
  const day = today(cur);
  const pins = pinList(st).filter(x => pinOn(x, day));
  if (pins.length) {
    out.push('', p.summary.title.toUpperCase());
    for (const x of pins) out.push(`${x.title} (${pinSpan(x)}): ${x.text.replace(/\n/g, '\n  ')}`);
  }
  const result = (owner, rows) => {
    const r = rows.find(x => x.outcome && x.key === owner.picked);
    return r ? ` · ${r.label}: ${plainDice(r.value, diceMem(owner, 'dice', r.value, () => {}), false)}` : '';
  };
  const encs = encounters(cur);
  if (encs.length) out.push('', 'ENCOUNTERS');
  for (const s of encs) {
    out.push(`Day ${encDay(cur, s)} · ${s.title}: ${s.card.name}${result(s, s.rows)}`);
    if (treasureShown(s))
      out.push(`  ${s.treasure.title}`, ...s.treasure.rows.map(r =>
        `    ${r.label}: ${plainDice(r.value, null, r.worked).replace(/\n/g, '\n      ')}`));
  }
  const sec = liveSections(cur)[0];
  if (sec) {
    const byKey = new Map(sec.activities.map(a => [a.key, a]));
    const lines = party(st).map((adv, i) => {
      const a = byKey.get(adv.activity);
      return a && `${advName(i)} · ${a.name}${result(adv, a.rows)}`;
    }).filter(Boolean);
    if (lines.length) out.push('', sec.title.toUpperCase(), ...lines);
  }
  return out.join('\n');
}

// ----- a site map: numbered rooms on a grid, joined by their doors -----
// Drawn as SVG coloured from the page's own variables, so it follows the
// light/dark theme. Each room also says what's in it in words (not colour
// alone), and the room key lists every exit in text.
const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs, text) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v);
  if (text !== undefined) n.textContent = text;
  return n;
}

function mapEl(sec) {
  const CELL = 74, PAD = 34, R = 17;
  const shape = sec.outline || [];
  const xs = [...sec.rooms.map(r => r.x), ...shape.map(p => p[0])];
  const ys = [...sec.rooms.map(r => r.y), ...shape.map(p => p[1])];
  const x0 = Math.min(...xs), y0 = Math.min(...ys);
  const w = (Math.max(...xs) - x0) * CELL + PAD * 2;
  const h = (Math.max(...ys) - y0) * CELL + PAD * 2 + 16;   // + entrance mark
  const at = r => [PAD + (r.x - x0) * CELL, PAD + (r.y - y0) * CELL];
  const byN = new Map(sec.rooms.map(r => [r.n, r]));
  const s = svgEl('svg', {
    viewBox: `0 0 ${w} ${h}`, class: 'pr-map-svg', role: 'img',
    'aria-label': `Map of ${sec.rooms.length} rooms; the room key lists every exit`,
  });
  // Shrink to fit the pane, but not below 70% (then it scrolls sideways).
  s.style.width = '100%';
  s.style.maxWidth = w + 'px';
  s.style.minWidth = Math.round(w * 0.7) + 'px';
  if (sec.outline && sec.outline.length > 2) {         // the site's shape
    const pts = sec.outline.map(([x, y]) => at({ x, y }).join(',')).join(' ');
    s.append(svgEl('polygon', { points: pts, class: 'pr-outline' }));
  }
  for (const [a, b, kind] of sec.edges) {
    const [x1, y1] = at(byN.get(a)), [x2, y2] = at(byN.get(b));
    s.append(svgEl('line', { x1, y1, x2, y2,
                             class: 'pr-edge' + (kind === 'loop' ? ' added' : '') }));
  }
  for (const r of sec.rooms) {
    const [cx, cy] = at(r);
    const kind = r.contents.toLowerCase();
    const g = svgEl('g', { class: `pr-node c-${r.style || kind}` +
                                  (r.n === sec.entrance ? ' entrance' : '') +
                                  (r.boss ? ' boss' : '') });
    g.append(svgEl('title', {}, `${r.n} · ${r.name} — ${r.contents}` +
      (r.treasure ? `; treasure ${r.sp.toLocaleString()} sp` +
                    (r.major ? ' (major trove)' : '') : '')));
    g.append(svgEl('circle', { cx, cy, r: R }));
    g.append(svgEl('text', { x: cx, y: cy, class: 'pr-num' }, String(r.n)));
    g.append(svgEl('text', { x: cx, y: cy + R + 11, class: 'pr-kind' }, kind));
    if (r.treasure)
      g.append(svgEl('text', { x: cx + R - 3, y: cy - R + 3, class: 'pr-loot' },
                     r.major ? '◆◆' : '◆'));
    if (r.boss)
      g.append(svgEl('text', { x: cx - R - 1, y: cy - R + 4, class: 'pr-star' }, '★'));
    if (r.n === sec.entrance)
      g.append(svgEl('text', { x: cx, y: cy + R + 25, class: 'pr-entry' },
                     'entrance'));
    s.append(g);
  }
  const box = el('div');
  const scroll = el('div', 'pr-map-wrap');
  scroll.append(s);
  if (sec.legend) box.append(scroll, el('p', 'pr-legend', sec.legend));
  else box.append(scroll);
  return box;
}

// Put text on the clipboard. Some browsers refuse the modern clipboard API;
// the fallback copies from a throwaway off-screen element that is removed
// straight away (never shown, never editable).
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) { /* fall through */ }
  const ta = el('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
  ta.remove();
  return ok;
}

// The whole result as plain text, for pasting into notes.
function procText(cur) {
  if (cur.p.view === 'journey') return journeyText(cur);
  const { p, st } = cur;
  const out = [`${p.label} — ${p.book} (${p.pages})`];
  for (const sec of st.sections || []) {
    if (sec.kind === 'map') continue;       // the room key lists every exit
    out.push('', sec.title.toUpperCase());
    if (sec.kind === 'tags') {
      for (const t of sec.tags) {
        out.push(t.name + (t.notes ? ': ' + t.notes : ''));
        for (const c of t.columns)
          out.push(`  ${colTitle(c)}: ${(t.options[c] || []).join(' / ')}`);
      }
    } else {
      // Dice as they read on the page: the number if clicked, else the formula.
      for (const r of sec.rows) {
        const shown = plainDice(r.value, diceMem(r, 'dice', r.value, () => {}),
                                r.worked);
        out.push(`${r.label}: ${shown.replace(/\n/g, '\n  ')}`);
      }
    }
  }
  if ((st.footnotes || []).length) out.push('', ...st.footnotes);
  return out.join('\n');
}

// ================= Oracle dice (bottom right, on every view) =================
// A click rolls the picked oracle (the server's ORACLES: the Ironsworn SRD's
// Action and Theme, Combat Action, Pay the Price) and adds the result to this
// list, never to History. A right click on the dice picks another oracle; the
// first one is picked again whenever the page opens. All of them share the one
// list, oldest first, so the newest sits right above the dice.
let ORACLE = loadJSON('hr-oracle', { rolls: [] });
let ORACLE_SETS = [];      // [{id, name, labels}] from the server
let ORACLE_SET = null;     // the picked one's id
const ORACLE_CAP = 50;
const ORACLE_FIRST = 'Action and Theme';   // rolls saved before there was a choice

async function loadOracles() {
  try {
    const r = await api('/api/oracles');
    if (r.ok) ORACLE_SETS = (await r.json()).oracles || [];
  } catch (e) {}
  if (ORACLE_SETS.length) pickOracle(ORACLE_SETS[0].id);
}

function oracleName() {
  const o = ORACLE_SETS.find(o => o.id === ORACLE_SET);
  return o ? o.name : ORACLE_FIRST;
}

function pickOracle(id) {
  ORACLE_SET = id;
  $('#oracle-btn').setAttribute('aria-label', 'Roll ' + oracleName());
  renderOracle();
}

function closeOracleMenu() {
  $('#oracle-menu').hidden = true;
  $('#oracle').classList.remove('picking');
}

function openOracleMenu() {
  const menu = $('#oracle-menu');
  menu.replaceChildren();
  if (!ORACLE_SETS.length)
    menu.append(el('p', 'coll-note', 'Restart the app to pick an oracle'));
  for (const o of ORACLE_SETS) {
    const b = el('button', 'oracle-opt', o.name);
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', o.id === ORACLE_SET ? 'true' : 'false');
    b.onclick = () => { pickOracle(o.id); closeOracleMenu(); };
    menu.append(b);
  }
  menu.hidden = false;
  $('#oracle').classList.add('picking');
}

async function rollOracle() {
  closeOracleMenu();
  $('#oracle').classList.add('open');       // touch screens: keep the list up
  const btn = $('#oracle-btn');
  btn.classList.remove('rolling');
  void btn.offsetWidth;                     // restart the wobble on every click
  btn.classList.add('rolling');
  const row = { ts: Date.now(), name: oracleName() };
  try {
    const r = await api('/api/oracle' +
      (ORACLE_SET ? '?set=' + encodeURIComponent(ORACLE_SET) : ''));
    const d = await r.json().catch(() => ({}));
    // An HTML 404 means a server started before the oracle existed.
    if (!r.ok) throw new Error(d.error || (r.status === 404
      ? 'Restart the app to turn the oracle on' : 'HTTP ' + r.status));
    row.vals = d.results.map(x => x.value);
  } catch (e) {
    row.error = e instanceof TypeError ? noAnswer() : e.message;
  }
  ORACLE.rolls.push(row);
  if (ORACLE.rolls.length > ORACLE_CAP)
    ORACLE.rolls.splice(0, ORACLE.rolls.length - ORACLE_CAP);
  saveJSON('hr-oracle', ORACLE);
  renderOracle();
}

function renderOracle() {
  const box = $('#oracle-box');
  box.replaceChildren();
  const head = el('div', 'oracle-head');
  head.append(el('span', null, oracleName()));
  box.append(head);
  if (!ORACLE.rolls.length) {
    box.append(el('p', 'oracle-empty', 'Click the dice.'));
    return;
  }
  const clear = el('button', 'ghost-btn', 'Clear');
  clear.onclick = () => {
    if (!confirm('Clear the oracle rolls?')) return;
    ORACLE.rolls = [];
    saveJSON('hr-oracle', ORACLE);
    renderOracle();
  };
  head.append(clear);
  const list = el('ol', 'oracle-list');
  let run = null;                           // the oracle the row above came from
  ORACLE.rolls.forEach((o, i) => {
    const name = o.name || ORACLE_FIRST;
    if (name !== run) list.append(el('li', 'oracle-label', name));
    run = name;
    const li = el('li', 'oracle-row' + (o.error ? ' error' : '') +
                        (!o.error && o.vals.length === 1 ? ' one' : '') +
                        (i === ORACLE.rolls.length - 1 ? ' newest' : ''));
    if (o.error) li.append(el('span', null, o.error));
    else for (const v of o.vals) li.append(el('span', null, v));
    list.append(li);
  });
  box.append(list);
  box.scrollTop = box.scrollHeight;
}

init();
