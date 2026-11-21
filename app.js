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
  if (cols) for (const c of cols) hr.append(el('th', null, c.replace(/[-_]/g, ' ')));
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
function colTitle(c) {
  return c.replace(/[-_]/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase());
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
// needs no change here. Nothing on the page is a free-text box.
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
    if (o.type === 'choice' ? choiceValues(o).includes(v) : typeof v === 'boolean')
      st.opts[o.id] = v;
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
  return st;
}
function saveProc(cur) { saveJSON('hr-proc-' + cur.p.id, cur.st); }

// A procedure that goes day by day (p.days names the section, as Journey's
// "Day") counts the days here. Generate starts again at day 1; the next day
// keeps every result on the page, as the book keeps them for the region.
function dayCount(st) { return st.day || 1; }
function secTitle(cur, sec) {
  return sec.id === cur.p.days ? `${sec.title} ${dayCount(cur.st)}` : sec.title;
}
function changeDay(cur, by) {
  cur.st.day = Math.max(1, dayCount(cur.st) + by);
  saveProc(cur);
  renderProcedure();
}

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
  PCUR = { p, st: procState(p) };
  PERR = null;
  renderProcedure();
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
  if (fresh.kind === 'activities') return { ...fresh, open: old.open };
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
  const old = new Map((cur.st.sections || []).map(s => [s.id, s]));
  cur.st.sections = d.sections.map(s => mergeSection(old.get(s.id), s));
  cur.st.footnotes = d.footnotes || [];
  cur.st.resolved = d.resolved || {};
  if (cur.p.days) cur.st.day = 1;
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
  cur.st.opts[o.id] = value;
  if (cur.st.resolved) delete cur.st.resolved[o.id];  // a real pick now
  saveProc(cur);
  if (!cur.st.sections) return;
  if (o.regenerate) { await generateProc(cur); return; }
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

  if (!st.sections) return;
  for (const sec of st.sections) v.append(procSectionEl(cur, sec));
  const sum = summaryEl(cur);
  if (sum) v.append(sum);
  for (const f of st.footnotes || []) v.append(el('p', 'b-note pr-foot', f));
}

// The option chips. A choice gets a row of its own (one row per group of
// choices); toggles are gathered into rows by their 'row' label.
function optionControls(cur) {
  const { p, st } = cur;
  const box = el('div', 'pr-opts');
  const toggleRows = new Map();
  for (const o of p.options) {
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
  head.append(el('h3', null, secTitle(cur, sec)));
  if (sec.id === cur.p.days) {
    // Always on show (not only on hover, like ↻): this is how a day starts.
    const tools = el('span', 'pr-day-tools');
    const back = el('button', 'b-tool', '−');
    back.title = 'Previous day';
    back.setAttribute('aria-label', 'Previous day');
    back.disabled = PBUSY || dayCount(cur.st) === 1;
    back.onclick = () => changeDay(cur, -1);
    const next = el('button', 'ghost-btn', 'Next day');
    next.disabled = PBUSY;
    next.onclick = () => changeDay(cur, 1);
    tools.append(back, next);
    head.append(tools);
  }
  // A section chained to the others (a site's rooms, treasure...) changes
  // only with Generate, so it gets no ↻ and its lines no pin / ↻. Nor does
  // the day: nothing in it is rolled.
  if (sec.reroll !== false && sec.id !== cur.p.days) {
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
  if (sec.kind === 'activities') {
    box.append(activityList(cur, sec));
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

// Every outcome picked above, in the page's order: [{owner, name, row}].
function pickedOutcomes(st) {
  const out = [];
  const add = (owner, name, rows) => {
    const row = (rows || []).find(r => r.outcome && r.key === owner.picked);
    if (row) out.push({ owner, name, row, rows });
  };
  for (const sec of st.sections || []) {
    if (sec.kind === 'activities') for (const a of sec.activities) add(a, a.name, a.rows);
    else add(sec, sec.name, sec.rows);
  }
  return out;
}

async function rollOutcome(cur, owner, roll, i) {
  const d = await fetchJSON(
    `/api/procedure/${encodeURIComponent(cur.p.id)}/section/` +
    `${encodeURIComponent(roll.section)}?` + procQuery({ ...cur.st.opts, ...roll.args }));
  owner.rolled = owner.rolled || [];
  owner.rolled[i] = d.section.rows;
  saveProc(cur);
}

// The picked outcomes gathered at the foot of the page. Where an outcome
// calls for a roll on a table, the roll waits here for a click, once for
// each time the text asks for it.
function summaryEl(cur) {
  const picks = pickedOutcomes(cur.st);
  if (!cur.p.summary || !picks.length) return null;
  const box = el('section', 'pr-sec pr-summary');
  const head = el('div', 'pr-sec-head');
  head.append(el('h3', null, cur.p.summary.title));
  box.append(head);
  const src = cur.p.statblocks;
  const cell = (row, label) => cellBox({
    label, value: row.value, worked: row.worked, src,
    mem: diceMem(row, 'dice', row.value, () => saveProc(cur)),
  });
  for (const { owner, name, row, rows } of picks) {
    const item = el('div', 'b-cells seq pr-sum-item');
    item.append(cell(row, `${name} · ${row.label}`));
    const also = row.also && rows.find(r => r.key === row.also);
    if (also) item.append(cell(also, also.label));
    row.rolls.forEach((roll, i) => {
      const got = (owner.rolled || [])[i];
      const group = el('div', 'b-cells seq pr-sum-roll');
      const btn = el('button', got ? 'b-tool' : 'ghost-btn', got ? '↻' : 'Roll');
      if (got) btn.title = 'Reroll';
      btn.disabled = PBUSY;
      btn.onclick = () => procAction(x => rollOutcome(x, owner, roll, i));
      if (!got) {
        const c = el('div', 'b-cell');
        c.append(el('span', 'b-label', roll.label), btn);
        group.append(c);
      } else {
        got.forEach((r, n) => {
          const c = cell(r, r.label);
          if (!n) {
            const tools = el('span', 'b-tools');
            tools.append(btn);
            c.append(tools);
          }
          group.append(c);
        });
      }
      item.append(group);
    });
    box.append(item);
  }
  return box;
}

// A region's journey activities: every activity by name, with the region's
// own word for what it does to it (advantage, disadvantage...). A click
// opens the activity's text; sec.open remembers which one.
function activityList(cur, sec) {
  const wrap = el('div', 'pr-acts');
  const src = cur.p.statblocks;
  const line = (cls, row) => {
    const p = el('p', cls);
    if (row.label) p.append(el('span', 'b-label', row.label));
    p.append(elDice('span', 'b-val', row.value,
                    diceMem(row, 'dice', row.value, () => saveProc(cur)), false, src));
    return p;
  };
  for (const a of sec.activities) {
    const open = sec.open === a.key;
    const item = el('div', 'pr-act' + (open ? ' open' : '') + (a.tone ? ' ' + a.tone : ''));
    const head = el('button', 'pr-act-head');
    head.setAttribute('aria-expanded', String(open));
    head.append(el('span', 'pr-act-name', a.name));
    const picked = a.rows.find(r => r.outcome && r.key === a.picked);
    const tags = el('span', 'pr-act-tags');
    if (picked) tags.append(el('span', 'pr-act-picked', picked.label));
    if (a.mark) tags.append(el('span', 'pr-act-mark', a.mark));
    head.append(tags);
    head.onclick = () => {
      sec.open = open ? null : a.key;
      saveProc(cur);
      renderProcedure();
    };
    item.append(head);
    if (open) {
      const body = el('div', 'pr-act-body');
      if (a.region) body.append(line('pr-act-region', a.region));
      for (const row of a.rows) body.append(line(null, row));
      body.append(outcomeButtons(cur, a, a.rows));
      item.append(body);
    }
    wrap.append(item);
  }
  return wrap;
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
  const { p, st } = cur;
  const out = [`${p.label} — ${p.book} (${p.pages})`];
  for (const sec of st.sections || []) {
    if (sec.kind === 'map') continue;       // the room key lists every exit
    out.push('', secTitle(cur, sec).toUpperCase());
    if (sec.kind === 'tags') {
      for (const t of sec.tags) {
        out.push(t.name + (t.notes ? ': ' + t.notes : ''));
        for (const c of t.columns)
          out.push(`  ${colTitle(c)}: ${(t.options[c] || []).join(' / ')}`);
      }
    } else if (sec.kind === 'activities') {
      if (sec.note) out.push(sec.note);
      for (const a of sec.activities) {
        out.push(a.name + (a.mark ? ': ' + a.mark : ''));
        if (sec.open !== a.key) continue;
        for (const r of [a.region, ...a.rows].filter(Boolean))
          out.push('  ' + (r.label ? r.label + ': ' : '') +
                   plainDice(r.value, diceMem(r, 'dice', r.value, () => {})));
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
  const picks = p.summary ? pickedOutcomes(st) : [];
  if (picks.length) out.push('', p.summary.title.toUpperCase());
  const text = r => plainDice(r.value, diceMem(r, 'dice', r.value, () => {}), r.worked)
    .replace(/\n/g, '\n  ');
  for (const { owner, name, row, rows } of picks) {
    out.push(`${name} · ${row.label}: ${text(row)}`);
    const also = row.also && rows.find(r => r.key === row.also);
    if (also) out.push(`  ${also.label}: ${text(also)}`);
    row.rolls.forEach((roll, i) => {
      const got = (owner.rolled || [])[i];
      if (!got) out.push(`  ${roll.label}`);
      else for (const r of got) out.push(`  ${r.label}: ${text(r)}`);
    });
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
