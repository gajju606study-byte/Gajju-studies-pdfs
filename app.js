// Pdf viewer by Gajju — web/PWA version (iPad, Mac, any modern browser). Fully offline once installed.
import * as pdfjs from './pdf.min.mjs';
import { Annot, Watermark, T, imageFor } from './annot.js';
import { PdfView, MODE, TOOL, SEL, LAYOUT } from './view.js';
import * as ops from './ops.js';
import * as store from './store.js';

const BASE = new URL('./', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = BASE + 'pdf.worker.min.mjs';
const PDF_OPTS = {
  standardFontDataUrl: BASE, wasmUrl: BASE, iccUrl: BASE,
};
const S = store.settings;
const $ = (id) => document.getElementById(id);
const IS_TOUCH_APPLE = /iPad|iPhone/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// ============================================================================ small UI kit

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'style') Object.assign(e.style, v);
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(k));
  return e;
}

let toastT = 0;
function toast(msg, ms = 2300) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('on'), ms);
}

/** buttons: [{label, primary, action}] — action returning false keeps the dialog open. */
function dialog({ title, body, buttons = [{ label: 'OK', primary: true }], onCancel, sticky }) {
  const scrim = el('div', { class: 'scrim' });
  const box = el('div', { class: 'dlg' }, title ? el('h2', { text: title }) : null, el('div', { class: 'body' }, body || ''));
  const close = () => { scrim.remove(); document.removeEventListener('keydown', key, true); chromeKeep(); };
  const key = (e) => { if (e.key === 'Escape' && !sticky) { e.stopPropagation(); close(); onCancel && onCancel(); } };
  const btns = el('div', { class: 'btns' });
  for (const b of buttons) {
    btns.append(el('button', {
      class: b.primary ? 'primary' : '', text: b.label,
      onclick: async () => { const r = b.action ? await b.action() : undefined; if (r !== false) close(); },
    }));
  }
  if (buttons.length) box.append(btns);
  scrim.append(box);
  scrim.addEventListener('pointerdown', (e) => { if (e.target === scrim && !sticky) { close(); onCancel && onCancel(); } });
  document.addEventListener('keydown', key, true);
  $('overlay').append(scrim);
  chromeKeep();
  const f = box.querySelector('input,textarea,select');
  if (f) setTimeout(() => { f.focus(); f.select && f.select(); }, 50);
  return { close, box };
}

function ask(title, value = '', opts = {}) {
  return new Promise(res => {
    const inp = el('input', { type: opts.type || 'text', value, placeholder: opts.placeholder || '' });
    let done = false;
    const ok = () => { done = true; res(inp.value); };
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { d.close(); ok(); } });
    const d = dialog({ title, body: inp, onCancel: () => !done && res(null),
      buttons: [{ label: 'Cancel', action: () => { done = true; res(null); } }, { label: opts.ok || 'OK', primary: true, action: ok }] });
  });
}

function confirmBox(title, msg, okLabel = 'OK') {
  return new Promise(res => dialog({ title, body: msg, onCancel: () => res(false),
    buttons: [{ label: 'Cancel', action: () => res(false) }, { label: okLabel, primary: true, action: () => res(true) }] }));
}

/** items: [{label, action, check}] | {header} */
function menu(items, x, y) {
  const scrim = el('div', { class: 'scrim clear' });
  const m = el('div', { class: 'menu' });
  const close = () => { scrim.remove(); chromeKeep(); };
  for (const it of items) {
    if (!it) continue;
    if (it.header) { m.append(el('div', { class: 'mh', text: it.header })); continue; }
    m.append(el('div', { class: 'mi', onclick: () => { close(); it.action && it.action(); } },
      it.check !== undefined ? el('span', { class: 'ck', text: it.check ? '✓' : '' }) : null, el('span', { text: it.label })));
  }
  scrim.append(m);
  scrim.addEventListener('pointerdown', e => { if (e.target === scrim) close(); });
  $('overlay').append(scrim);
  const r = m.getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(innerWidth - r.width - 8, x)) + 'px';
  m.style.top = Math.max(8, Math.min(innerHeight - r.height - 8, y)) + 'px';
  chromeKeep();
}

let busyD = null;
function busy(msg) {
  if (busyD) { busyD.box.querySelector('.body').textContent = msg; return; }
  busyD = dialog({ body: '⏳ ' + msg, buttons: [], sticky: true });
}
function unbusy() { if (busyD) { busyD.close(); busyD = null; } }

function fail(e) {
  unbusy();
  console.error(e);
  dialog({ title: 'Something went wrong', body: String(e && e.message || e) });
}

const mb = (b) => b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
const stripPdf = (n) => n.replace(/\.pdf$/i, '');
const withPdf = (n) => /\.pdf$/i.test(n) ? n : n + '.pdf';

function download(bytes, name, type = 'application/pdf') {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = el('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function shareFile(blob, name, title) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title }); return true; } catch (e) { if (e.name === 'AbortError') return true; }
  }
  download(blob, name, blob.type);
  return true;
}

// ============================================================================ theme

function applyTheme() {
  const t = S.get('theme');
  const dark = t === 2 || (t === 0 && matchMedia('(prefers-color-scheme: dark)').matches);
  document.body.classList.toggle('dark', dark);
  for (const d of docs) d.pv.setDarkUi(dark);
  return dark;
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

// ============================================================================ home screen

async function renderHome() {
  const lib = (await store.listDocs()).sort((a, b) => b.opened - a.opened);
  const all = lib.filter(m => !m.note), notes = lib.filter(m => m.note);
  const recent = $('recent'), dock = $('dock'), nb = $('notes');
  recent.innerHTML = ''; dock.innerHTML = ''; nb.innerHTML = '';
  $('empty').hidden = all.length > 0;
  recent.hidden = !all.length;
  const now = Date.now();
  // Notes centre
  nb.append(el('div', { class: 'ncard new', onclick: newNoteFullScreen }, el('div', { text: '＋' }), el('div', { class: 'ns', text: 'New note' })));
  for (const m of notes) {
    const card = el('div', { class: 'ncard', onclick: () => openDoc(m.id) },
      el('div', { class: 'ni', text: '📝' }),
      el('div', { class: 'nn', text: stripPdf(m.name) }),
      el('div', { class: 'ns', text: `${m.pages || 1} page${(m.pages || 1) > 1 ? 's' : ''} · ${rel(now - m.opened)}` }));
    card.addEventListener('contextmenu', e => { e.preventDefault(); itemMenu(m, e.clientX, e.clientY); });
    longPress(card, (x, y) => itemMenu(m, x, y));
    nb.append(card);
  }
  for (const m of lib.filter(m => m.note && m.pinned)) {
    const chip = el('div', { class: 'chip', text: '📝 ' + short(stripPdf(m.name)), onclick: () => openDoc(m.id) });
    longPress(chip, (x, y) => itemMenu(m, x, y));
    dock.append(chip);
  }
  for (const m of all) {
    const ago = rel(now - m.opened);
    const row = el('div', { class: 'row', onclick: () => openDoc(m.id) },
      el('div', { class: 'ic', text: m.pinned ? '📌' : '📄' }),
      el('div', { class: 'meta' }, el('div', { class: 'name', text: m.name }),
        el('div', { class: 'sub', text: `Page ${(m.pos ? m.pos[0] : 0) + 1}${m.pages ? ' of ' + m.pages : ''} · ${ago}${m.annots && m.annots.length ? ' · ✏️ ' + m.annots.length : ''}` })),
      el('button', { class: 'more', text: '⋯', onclick: (e) => { e.stopPropagation(); itemMenu(m, e.clientX, e.clientY); } }));
    row.addEventListener('contextmenu', e => { e.preventDefault(); itemMenu(m, e.clientX, e.clientY); });
    longPress(row, (x, y) => itemMenu(m, x, y));
    recent.append(row);
    if (m.pinned) {
      const chip = el('div', { class: 'chip', text: '📄 ' + short(stripPdf(m.name)), onclick: () => openDoc(m.id) });
      chip.addEventListener('contextmenu', e => { e.preventDefault(); itemMenu(m, e.clientX, e.clientY); });
      longPress(chip, (x, y) => itemMenu(m, x, y));
      dock.append(chip);
    }
  }
  $('dockHint').hidden = !!dock.children.length;
}

function rel(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return m + ' min ago';
  const h = Math.round(m / 60);
  if (h < 24) return h + ' h ago';
  const d = Math.round(h / 24);
  return d < 30 ? d + ' d ago' : new Date(Date.now() - ms).toLocaleDateString();
}
const short = (n) => n.length > 22 ? n.slice(0, 20) + '…' : n;

function longPress(node, fn) {
  let t = 0, x = 0, y = 0, fired = false;
  node.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse') return;
    x = e.clientX; y = e.clientY; fired = false;
    t = setTimeout(() => { fired = true; fn(x, y); }, 520);
  });
  node.addEventListener('pointermove', e => { if (Math.hypot(e.clientX - x, e.clientY - y) > 10) clearTimeout(t); });
  node.addEventListener('pointerup', () => clearTimeout(t));
  node.addEventListener('pointercancel', () => clearTimeout(t));
  node.addEventListener('click', e => { if (fired) { e.stopPropagation(); e.preventDefault(); fired = false; } }, true);
}

function itemMenu(m, x, y) {
  menu([
    { label: m.pinned ? 'Remove from dock' : '📌 Keep in dock', action: async () => { m.pinned = !m.pinned; await store.putDoc(m); renderHome(); } },
    { label: '✏️ Rename…', action: () => renameMeta(m) },
    { label: '⬇️ Save a copy (with edits)', action: () => exportMeta(m) },
    { label: '🗑 Remove from library', action: async () => {
      if (!await confirmBox('Remove ' + m.name + '?', 'It will be deleted from this app’s library (your original file is not touched).', 'Remove')) return;
      const open = docs.find(d => d.id === m.id);
      if (open) closeDoc(open);
      await store.removeDoc(m.id); renderHome();
    } },
  ], x, y);
}

async function renameMeta(m) {
  const n = await ask(m.note ? 'Rename note' : 'Rename PDF', stripPdf(m.name), { ok: 'Rename' });
  if (!n || !n.trim()) return;
  m.name = withPdf(n.trim().replace(/[\\/:*?"<>|]/g, '_'));
  await store.putDoc(m);
  const d = docs.find(x => x.id === m.id);
  if (d) { d.meta.name = m.name; updateTitle(); renderTabs(); }
  if (noteDoc && noteDoc.id === m.id) { noteDoc.meta.name = m.name; refreshNoteBtns(); }
  renderHome();
  toast('Renamed to ' + m.name);
}

async function exportMeta(m) {
  try {
    busy('Preparing…');
    const bytes = await store.getBytes(m.id);
    const out = await ops.flatten(bytes, (m.annots || []).map(Annot.fromJSON), Watermark.fromJSON(m.wm));
    unbusy();
    download(out, m.name);
  } catch (e) { fail(e); }
}

// ---------------------------------------------------------------- opening files

async function pickPdfs() {
  if (window.showOpenFilePicker) {
    try {
      const hs = await showOpenFilePicker({ multiple: true, types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] });
      for (const h of hs) await openFile(await h.getFile(), h);
      return;
    } catch (e) { if (e.name === 'AbortError') return; }
  }
  $('filePdf').click();
}

async function openFile(file, handle) {
  try {
    busy('Opening ' + file.name + '…');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length < 5 || String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') { unbusy(); toast(file.name + ' is not a PDF'); return; }
    const id = await store.hashId(bytes);
    let m = await store.getDoc(id);
    if (!m) {
      m = { id, name: file.name || 'document.pdf', pages: 0, opened: Date.now(), pinned: false, pos: [0, 0, 1], annots: [], wm: null };
      await store.putBytes(id, bytes);
      await store.putDoc(m);
    }
    if (handle) await store.putHandle(id, handle);
    unbusy();
    await openDoc(id);
  } catch (e) { fail(e); }
}

// ============================================================================ documents & tabs

class Doc {
  constructor(meta) {
    this.id = meta.id; this.meta = meta;
    this.annots = (meta.annots || []).map(Annot.fromJSON);
    this.wm = Watermark.fromJSON(meta.wm);
    this.undo = []; this.redo = [];
    this.dirty = false; this.encrypted = false; this.loaded = false;
    this.bytes = null; this.pdf = null; this.text = null;
    this.host = el('div', { class: 'host' });
  }
  get name() { return this.meta.name; }
}

const docs = [];
let cur = null;      // the document that tools, undo pill and menus act on (last one touched)
let mainDoc = null;  // the document shown full-screen in the viewer
let noteDoc = null;  // the note floating over it, if any

async function openDoc(id) {
  const open = docs.find(d => d.id === id);
  if (open) { showViewer(); switchTo(open); return; }
  const meta = await store.getDoc(id);
  if (!meta) return toast('File not found in library');
  if (noteDoc && noteDoc.id === id) closeNote();
  if (docs.length && !S.get('tabs')) closeDoc(mainDoc, true);
  const d = new Doc(meta);
  d.pv = new PdfView(d.host, callbacksFor(d));
  d.pv.annots = d.annots;
  d.pv.wm = d.wm;
  d.pv.setDarkUi(document.body.classList.contains('dark'));
  d.pv.setNight(S.get('night'));
  d.pv.layout = S.get('layout');
  d.pv.scribble = S.get('scribble');
  applyToolPrefs(d.pv);
  $('area').prepend(d.host);
  docs.push(d);
  showViewer();
  switchTo(d);
  try {
    busy('Opening…');
    d.bytes = await store.getBytes(id);
    await loadPdf(d, null);
    d.loaded = true;
    meta.opened = Date.now();
    await store.putDoc(meta);
    const p = meta.pos || [0, 0, 1];
    if (p[0] > 0 || p[1] > 0) { d.pv.restore(p[0], p[1], p[2]); if (d === cur) toast('Resumed at page ' + (p[0] + 1)); }
    else if (d.annots.length || d.wm) toast('Your edits are still editable');
    if (!localStorage.getItem('hintLP')) { localStorage.setItem('hintLP', 1); setTimeout(() => toast('Tip: long-press (or right-click) the page for write, draw & select tools', 4500), 1200); }
    unbusy();
  } catch (e) { unbusy(); closeDoc(d, true); if (e && e.name !== 'PasswordCancel') fail(e); }
}

async function loadPdf(d, keepPos, before) {
  const task = pdfjs.getDocument({ data: d.bytes.slice(), ...PDF_OPTS });
  task.onPassword = async (update, reason) => {
    unbusy();
    const pw = await ask(reason === 2 ? 'Wrong password, try again' : d.name + ' is password protected', '', { type: 'password', ok: 'Open' });
    if (pw === null) { task.destroy(); return; }
    d.encrypted = true;
    busy('Unlocking…');
    update(pw);
  };
  let pdf;
  try { pdf = await task.promise; } catch (e) { if (/destroy|cancel/i.test(String(e))) { const x = new Error('cancelled'); x.name = 'PasswordCancel'; throw x; } throw e; }
  const n = pdf.numPages, w = [], h = [];
  for (let i = 1; i <= n; i++) { const vp = (await pdf.getPage(i)).getViewport({ scale: 1 }); w.push(vp.width); h.push(vp.height); }
  const old = d.pdf;
  d.pdf = pdf; d.text = null;
  if (before) before();
  d.pv.setDocument(pdf, w, h, !!keepPos);
  if (keepPos) d.pv.restore(keepPos[0], keepPos[1], keepPos[2]);
  if (old) setTimeout(() => destroyPdf(old), 1000);
  d.meta.pages = n;
  if (d === cur) { updateTitle(); refreshUndo(); }
}

function destroyPdf(p) {
  try { (p.loadingTask && p.loadingTask.destroy ? p.loadingTask.destroy() : p.cleanup && p.cleanup()); } catch (_) {}
}

function callbacksFor(d) {
  return {
    onPageChanged: (p, n) => { if (d === mainDoc) $('pageind') && ($('pageind').textContent = `${p + 1} / ${n}`); savePosSoon(d); },
    onSingleTap: () => { if (d === mainDoc) toggleChrome(); },
    onLongPress: (x, y, hit, cx, cy) => { if (d === cur) longPressMenu(x, y, hit, cx, cy); },
    onAnnotFinished: (a) => addAnnots(d, [a]),
    onEraseAt: (p, x, y) => eraseAt(d, p, x, y),
    onEraseDone: (before, after) => {
      const set = (list) => { d.annots.length = 0; d.annots.push(...list); d.pv.setSelection([]); d.pv.invalidate(); };
      push(d, { undo: () => set(before), redo: () => set(after) });
    },
    onTextAt: (p, x, y) => textDialog(d, p, x, y),
    onAreaDone: () => showAreaActions(true),
    onAreaCleared: () => showAreaActions(false),
    onSelectionChanged: (sel) => { if (d === cur) showItemBar(sel); },
    onItemsTransformed: (items, befores) => changedAnnots(d, items, befores),
    onSelectionFrame: (r) => { if (d === cur) positionItemBar(r); },
    onScribble: (stroke) => scribbleErase(d, stroke),
    onUserActivity: () => pillActivity(),
  };
}

function switchTo(d) {
  const prev = mainDoc;
  if (prev && prev !== d) {
    savePos(prev);
    exitModes();
    prev.host.hidden = true;
    prev.pv.trim();
  }
  mainDoc = d; cur = d;
  syncNoteFocus();
  d.host.hidden = false;
  d.pv.onResize();
  d.pv.invalidate();
  updateTitle(); renderTabs(); refreshUndo();
  wakeLock();
}

function closeDoc(d, silent) {
  if (!d) return;
  savePos(d);
  if (d === cur || d === mainDoc) exitModes();
  flushPersist(d);
  d.pv.destroy();
  d.host.remove();
  if (d.pdf) destroyPdf(d.pdf);
  const i = docs.indexOf(d);
  docs.splice(i, 1);
  if (mainDoc === d) mainDoc = null;
  if (cur === d) cur = noteDoc;
  if (!docs.length) { mainDoc = null; if (!silent) showHome(); return; }
  if (!mainDoc) switchTo(docs[Math.min(i, docs.length - 1)]);
  renderTabs();
}

function renderTabs() {
  const t = $('tabs');
  t.innerHTML = '';
  const show = S.get('tabs') || docs.length > 1;
  t.hidden = !show;
  if (!show) return;
  for (const d of docs) {
    t.append(el('div', { class: 'tab' + (d === mainDoc ? ' on' : ''), onclick: () => switchTo(d) },
      el('span', { text: (d.dirty ? '• ' : '') + d.name }),
      el('button', { text: '✕', title: 'Close tab', onclick: (e) => { e.stopPropagation(); closeDoc(d); } })));
  }
  t.append(el('div', { class: 'tab', onclick: pickPdfs, title: 'Open in new tab' }, el('span', { text: '＋' })));
}

function updateTitle() {
  const d = mainDoc || cur;
  if (!d) return;
  $('title').textContent = (d.dirty ? '• ' : '') + stripPdf(d.name);
  document.title = d.name + ' — Pdf viewer by Gajju';
}

function showViewer() {
  $('home').hidden = true;
  $('viewer').hidden = false;
  showChrome(true);
  requestAnimationFrame(placePill);
}

function showHome() {
  closeNote();
  for (const d of docs) savePos(d);
  $('viewer').hidden = true;
  $('home').hidden = false;
  document.title = 'Pdf viewer by Gajju';
  renderHome();
}

// ---------------------------------------------------------------- persistence of the editable layer

const saveTimers = new Map();
function persistSoon(d) {
  clearTimeout(saveTimers.get(d.id));
  saveTimers.set(d.id, setTimeout(() => persist(d), 600));
}
function flushPersist(d) { if (saveTimers.has(d.id)) { clearTimeout(saveTimers.get(d.id)); saveTimers.delete(d.id); persist(d); } }
function persist(d) {
  d.meta.annots = d.annots.map(a => a.toJSON());
  d.meta.wm = d.wm ? { ...d.wm } : null;
  return store.putDoc(d.meta).catch(e => toast('Storage full? ' + e.message));
}
const posTimers = new Map();
function savePosSoon(d) { clearTimeout(posTimers.get(d.id)); posTimers.set(d.id, setTimeout(() => savePos(d), 1000)); }
function savePos(d) { if (d && d.loaded) { d.meta.pos = d.pv.getPosition(); store.putDoc(d.meta); } }
addEventListener('pagehide', () => docs.forEach(savePos));
document.addEventListener('visibilitychange', () => { if (document.hidden) docs.forEach(savePos); else wakeLock(); });

// ============================================================================ chrome (top bar auto-hide), page indicator, undo pill

let chromeOn = true, chromeT = 0;
function showChrome(on) {
  chromeOn = on;
  $('chrome').classList.toggle('off', !on);
  clearTimeout(chromeT);
  if (on) chromeT = setTimeout(() => { if (!$('overlay').children.length) showChrome(false); else chromeKeep(); }, 3500);
}
function toggleChrome() { showChrome(!chromeOn); if (chromeOn) pillActivity(); }
function chromeKeep() { if (chromeOn) showChrome(true); }

const pageInd = el('div', { class: 'pageind', id: 'pageind', onclick: () => goToDialog() });
const pill = el('div', { id: 'pill', class: 'hide' });
const undoBtn = el('button', { text: '↶', title: 'Undo (⌘Z)' }), redoBtn = el('button', { text: '↷', title: 'Redo (⇧⌘Z)' }), saveBtn = el('button', { text: '💾', title: 'Save (⌘S)' });
pill.append(undoBtn, redoBtn, saveBtn);

function setupPill() {
  $('area').append(pageInd, pill);
  for (const [b, fn] of [[undoBtn, () => doUndo()], [redoBtn, () => doRedo()], [saveBtn, () => save(cur)]]) {
    let sx, sy, ox, oy, drag = false;
    b.addEventListener('pointerdown', e => {
      e.stopPropagation(); e.preventDefault();
      b.setPointerCapture(e.pointerId);
      sx = e.clientX; sy = e.clientY; ox = pill.offsetLeft; oy = pill.offsetTop; drag = false;
      pillHold = true; clearTimeout(pillT);
    });
    b.addEventListener('pointermove', e => {
      if (!b.hasPointerCapture(e.pointerId)) return;
      if (!drag && Math.hypot(e.clientX - sx, e.clientY - sy) > 6) drag = true;
      if (drag) {
        const A = $('area');
        pill.style.left = Math.max(0, Math.min(A.clientWidth - pill.offsetWidth, ox + e.clientX - sx)) + 'px';
        pill.style.top = Math.max(0, Math.min(A.clientHeight - pill.offsetHeight, oy + e.clientY - sy)) + 'px';
      }
    });
    b.addEventListener('pointerup', e => {
      e.stopPropagation();
      pillHold = false;
      if (drag) {
        const A = $('area'), pos = S.get('undoPos');
        pos[orient()] = [pill.offsetLeft / Math.max(1, A.clientWidth - pill.offsetWidth), pill.offsetTop / Math.max(1, A.clientHeight - pill.offsetHeight)];
        S.set('undoPos', pos);
      } else fn();
      pillActivity();
    });
  }
  placePill();
  $('viewer').addEventListener('pointerdown', () => { pillHold = true; pillActivity(); }, true);
  $('viewer').addEventListener('pointerup', () => { pillHold = false; pillActivity(); }, true);
  $('viewer').addEventListener('pointercancel', () => { pillHold = false; pillActivity(); }, true);
}

const orient = () => innerWidth > innerHeight ? 'land' : 'port';
function placePill() {
  if (!$('area').clientWidth) return;
  const A = $('area'), p = (S.get('undoPos') || {})[orient()] || [0.97, 0.86];
  pill.style.left = p[0] * Math.max(0, A.clientWidth - pill.offsetWidth) + 'px';
  pill.style.top = p[1] * Math.max(0, A.clientHeight - pill.offsetHeight) + 'px';
}

let pillT = 0, pillHold = false;
/** The pill appears on any touch when there is something to undo/redo/save, and hides 2 s after the last touch. */
function pillActivity() {
  const has = cur && (cur.undo.length || cur.redo.length || cur.dirty) && S.get('undoShow');
  clearTimeout(pillT);
  if (!has) { pill.classList.add('hide'); return; }
  pill.classList.remove('hide');
  if (!pillHold) pillT = setTimeout(() => pill.classList.add('hide'), 2000);
}

function refreshUndo() {
  undoBtn.classList.toggle('dim', !(cur && cur.undo.length));
  redoBtn.classList.toggle('dim', !(cur && cur.redo.length));
}

// ============================================================================ universal undo / redo

function push(d, action) {
  d.undo.push(action);
  while (d.undo.length > 40) d.undo.shift();
  d.redo = [];
  markDirty(d);
}

function markDirty(d) {
  const was = d.dirty;
  d.dirty = true;
  d.pv.invalidate();
  persistSoon(d);
  if (d === cur) { updateTitle(); refreshUndo(); pillActivity(); }
  if (d === noteDoc) refreshNoteBtns();
  if (!was) renderTabs();
}

async function doUndo(d = cur) {
  if (!d) return;
  const a = d.undo.pop();
  if (!a) return toast('Nothing to undo');
  d.pv.setSelection([]);
  await a.undo();
  d.redo.push(a);
  markDirty(d);
}

async function doRedo(d = cur) {
  if (!d) return;
  const a = d.redo.pop();
  if (!a) return toast('Nothing to redo');
  d.pv.setSelection([]);
  await a.redo();
  d.undo.push(a);
  markDirty(d);
}

function addAnnots(d, items) {
  const add = items.slice();
  d.annots.push(...add);
  push(d, { undo: () => removeFrom(d.annots, add), redo: () => d.annots.push(...add) });
}

function removeFrom(arr, items) { for (const a of items) { const i = arr.indexOf(a); if (i >= 0) arr.splice(i, 1); } }

function removeAnnots(d, items) {
  const gone = items.slice(), idx = gone.map(a => d.annots.indexOf(a));
  removeFrom(d.annots, gone);
  d.pv.setSelection([]);
  push(d, {
    undo: () => gone.forEach((a, i) => d.annots.splice(idx[i] < 0 ? d.annots.length : Math.min(idx[i], d.annots.length), 0, a)),
    redo: () => removeFrom(d.annots, gone),
  });
}

function changedAnnots(d, items, befores) {
  const its = items.slice(), bef = befores.slice(), aft = its.map(a => a.copy());
  push(d, { undo: () => its.forEach((a, i) => a.setFrom(bef[i])), redo: () => its.forEach((a, i) => a.setFrom(aft[i])) });
}

function eraseAt(d, page, x, y) {
  for (let i = d.annots.length - 1; i >= 0; i--) {
    const a = d.annots[i];
    if (a.page === page && a.hit(x, y)) { removeAnnots(d, [a]); return; }
  }
  toast('Nothing to erase here');
}

function scribbleErase(d, stroke) {
  const sb = stroke.bounds(), hit = [];
  for (const a of d.annots) {
    if (a.page !== stroke.page) continue;
    const b = a.bounds();
    const iw = Math.min(b.r, sb.r) - Math.max(b.l, sb.l), ih = Math.min(b.b, sb.b) - Math.max(b.t, sb.t);
    if (iw <= 0 || ih <= 0) continue;
    if (iw * ih / Math.max(1, (b.r - b.l) * (b.b - b.t)) >= 0.3) hit.push(a);
  }
  if (!hit.length) return false;
  removeAnnots(d, hit);
  toast(hit.length === 1 ? 'Erased' : `Erased ${hit.length} items`);
  return true;
}

function setWatermark(d, w) {
  const before = d.wm ? d.wm.copy() : null, after = w ? w.copy() : null;
  const apply = (x) => { d.wm = x ? x.copy() : null; d.pv.wm = d.wm; d.pv.invalidate(); };
  apply(after);
  push(d, { undo: () => apply(before), redo: () => apply(after) });
}

/** Runs a pdf-lib edit on the document, remaps editable items, and records a full undo snapshot. */
async function runDocOp(d, label, fn, remap, doneMsg) {
  if (!d || !d.loaded) return;
  const before = d.bytes, annBefore = d.annots.map(a => a.copy()), pos = d.pv.getPosition();
  try {
    busy(label);
    const after = await fn(before);
    const annAfter = annBefore.map(a => a.copy());
    if (remap) remap(annAfter);
    const apply = async (bytes, anns) => {
      d.bytes = bytes;
      await store.putBytes(d.id, bytes);
      await loadPdf(d, pos, () => { d.annots.length = 0; d.annots.push(...anns.map(a => a.copy())); });
    };
    await apply(after, annAfter);
    push(d, { undo: () => apply(before, annBefore), redo: () => apply(after, annAfter) });
    unbusy();
    toast(typeof doneMsg === 'function' ? doneMsg() : doneMsg || 'Done — undo available', 3500);
  } catch (e) { fail(e); }
}


// ============================================================================ notes (home Notes centre + floating note)

const PAPERS = [['blank', '⬜ Blank'], ['lined', '📏 Lined'], ['grid', '▦ Grid'], ['dots', '⠿ Dotted']];

function choosePaper() {
  return new Promise(res => {
    let done = false;
    const box = el('div', { class: 'presets', style: { flexWrap: 'wrap' } });
    const cancel = () => { if (!done) { done = true; res(null); } };
    const d = dialog({ title: 'New note — paper', body: box, buttons: [{ label: 'Cancel', action: cancel }], onCancel: cancel });
    for (const [k, label] of PAPERS) box.append(el('button', { text: label, style: { minWidth: '45%', outline: S.get('notePaper') === k ? '2px solid var(--accent)' : '' }, onclick: () => { done = true; S.set('notePaper', k); d.close(); res(k); } }));
  });
}

async function createNote(paper) {
  const all = await store.listDocs();
  let n = all.filter(m => m.note).length + 1;
  while (all.some(m => m.name === `Note ${n}.pdf`)) n++;
  const bytes = await ops.notePdf(paper, 1);
  const id = 'note-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const m = { id, name: `Note ${n}.pdf`, pages: 1, opened: Date.now(), pinned: false, pos: [0, 0, 1], annots: [], wm: null, note: true, paper };
  await store.putBytes(id, bytes);
  await store.putDoc(m);
  return m;
}

async function newNoteFullScreen() {
  const paper = await choosePaper();
  if (!paper) return;
  try { const m = await createNote(paper); await openDoc(m.id); toast('Note ready — long-press for write & draw tools'); } catch (e) { fail(e); }
}

async function newNoteFloating() {
  const paper = await choosePaper();
  if (!paper) return;
  try { const m = await createNote(paper); await openNote(m.id); } catch (e) { fail(e); }
}

async function notesMenu(x, y) {
  const notes = (await store.listDocs()).filter(m => m.note).sort((a, b) => b.opened - a.opened).slice(0, 8);
  menu([
    { header: 'Notes — float over this PDF' },
    { label: '＋ New note…', action: newNoteFloating },
    ...notes.map(m => ({ label: (noteDoc && noteDoc.id === m.id ? '✓ ' : '📝 ') + stripPdf(m.name), action: () => openNote(m.id) })),
    noteDoc ? { label: '✏️ Rename this note…', action: () => renameMeta(noteDoc.meta) } : null,
    noteDoc ? { label: '✕ Close floating note', action: closeNote } : null,
  ], x, y);
}

// ---- floating panel

const notePanel = el('div', { class: 'notepanel', hidden: true });
const noteTitle = el('div', { class: 'nt' });
const nUndo = el('button', { text: '↶', title: 'Undo in note' }), nRedo = el('button', { text: '↷', title: 'Redo in note' });
const noteBody = el('div', { class: 'npbody' });
const noteGrip = el('div', { class: 'npgrip', title: 'Resize' });
const noteBubble = el('div', { class: 'notebubble', text: '📝', hidden: true, title: 'Show note' });

function setupNotePanel() {
  const head = el('div', { class: 'nphead' }, noteTitle, nUndo, nRedo,
    el('button', { text: '＋', title: 'Add page', onclick: addNotePage }),
    el('button', { text: '⤢', title: 'Open full screen', onclick: () => { const id = noteDoc && noteDoc.id; closeNote(); if (id) openDoc(id); } }),
    el('button', { text: '–', title: 'Minimise', onclick: () => minimiseNote(true) }),
    el('button', { text: '✕', title: 'Close note', onclick: closeNote }));
  nUndo.onclick = () => noteDoc && doUndo(noteDoc);
  nRedo.onclick = () => noteDoc && doRedo(noteDoc);
  noteTitle.onclick = (e) => notesMenu(e.clientX, e.clientY + 10);
  notePanel.append(head, noteBody, noteGrip);
  $('area').append(notePanel, noteBubble);
  // drag the panel by its header, resize by the corner
  const drag = (handle, onMove) => {
    let sx, sy, g0, moved;
    handle.addEventListener('pointerdown', e => {
      if (e.target.closest('button')) return;
      e.preventDefault(); e.stopPropagation();
      handle.setPointerCapture(e.pointerId);
      sx = e.clientX; sy = e.clientY; moved = false;
      g0 = { x: notePanel.offsetLeft, y: notePanel.offsetTop, w: notePanel.offsetWidth, h: notePanel.offsetHeight, bx: noteBubble.offsetLeft, by: noteBubble.offsetTop };
    });
    handle.addEventListener('pointermove', e => {
      if (!handle.hasPointerCapture(e.pointerId)) return;
      if (Math.hypot(e.clientX - sx, e.clientY - sy) > 5) moved = true;
      if (moved) onMove(g0, e.clientX - sx, e.clientY - sy);
    });
    handle.addEventListener('pointerup', e => { if (handle.hasPointerCapture(e.pointerId)) { handle.releasePointerCapture(e.pointerId); if (moved) saveNoteGeom(); else if (handle === noteBubble) minimiseNote(false); } });
  };
  drag(head, (g, dx, dy) => placeNote(g.x + dx, g.y + dy, g.w, g.h));
  drag(noteGrip, (g, dx, dy) => placeNote(g.x, g.y, g.w + dx, g.h + dy));
  drag(noteBubble, (g, dx, dy) => { const A = $('area'); noteBubble.style.left = Math.max(0, Math.min(A.clientWidth - 52, g.bx + dx)) + 'px'; noteBubble.style.top = Math.max(0, Math.min(A.clientHeight - 52, g.by + dy)) + 'px'; });
  // whichever surface you touch becomes the one the tools, undo pill and item bar act on
  $('area').addEventListener('pointerdown', e => {
    if (noteDoc && notePanel.contains(e.target)) focusDoc(noteDoc);
    else if (mainDoc && mainDoc.host.contains(e.target)) focusDoc(mainDoc);
  }, true);
}

function placeNote(x, y, w, h) {
  const A = $('area'), W = A.clientWidth, H = A.clientHeight;
  w = Math.max(260, Math.min(W - 8, w)); h = Math.max(220, Math.min(H - 8, h));
  x = Math.max(4, Math.min(W - w - 4, x)); y = Math.max(4, Math.min(H - h - 4, y));
  Object.assign(notePanel.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' });
}

function saveNoteGeom() {
  const A = $('area'), g = S.get('noteGeom') || {};
  g[orient()] = [notePanel.offsetLeft / A.clientWidth, notePanel.offsetTop / A.clientHeight, notePanel.offsetWidth / A.clientWidth, notePanel.offsetHeight / A.clientHeight];
  S.set('noteGeom', g);
}

function restoreNoteGeom() {
  const A = $('area'), W = A.clientWidth, H = A.clientHeight;
  const g = (S.get('noteGeom') || {})[orient()] || (W > H ? [0.6, 0.12, 0.38, 0.72] : [0.08, 0.5, 0.84, 0.44]);
  placeNote(g[0] * W, g[1] * H, g[2] * W, g[3] * H);
}

function minimiseNote(on) {
  if (!noteDoc) return;
  if (on) {
    const A = $('area');
    noteBubble.style.left = Math.max(4, Math.min(A.clientWidth - 60, notePanel.offsetLeft + notePanel.offsetWidth - 56)) + 'px';
    noteBubble.style.top = Math.max(4, Math.min(A.clientHeight - 60, notePanel.offsetTop)) + 'px';
  }
  notePanel.hidden = on;
  noteBubble.hidden = !on;
  if (on) {
    if (cur === noteDoc && mainDoc) focusDoc(mainDoc);
  } else { noteDoc.pv.onResize(); noteDoc.pv.invalidate(); }
}

function refreshNoteBtns() {
  if (!noteDoc) return;
  nUndo.classList.toggle('dim', !noteDoc.undo.length);
  nRedo.classList.toggle('dim', !noteDoc.redo.length);
  noteTitle.textContent = '📝 ' + stripPdf(noteDoc.name) + ' ▾';
}

function syncNoteFocus() { notePanel.classList.toggle('focus', !!noteDoc && cur === noteDoc); }

function focusDoc(d) {
  if (!d || cur === d) return;
  if (cur && cur.loaded) cur.pv.setSelection([]);
  showItemBar(null);
  cur = d;
  syncNoteFocus();
  refreshUndo(); pillActivity();
}

async function openNote(id) {
  if (mainDoc && mainDoc.id === id) return toast('This note is already open full screen');
  if (noteDoc && noteDoc.id === id) { minimiseNote(false); return; }
  closeNote();
  const tab = docs.find(d => d.id === id);
  if (tab) closeDoc(tab, true);
  const meta = await store.getDoc(id);
  if (!meta) return toast('Note not found');
  const d = new Doc(meta);
  d.pv = new PdfView(d.host, callbacksFor(d));
  d.pv.annots = d.annots; d.pv.wm = d.wm;
  d.pv.setDarkUi(document.body.classList.contains('dark'));
  d.pv.setNight(S.get('night'));
  d.pv.layout = LAYOUT.CONTINUOUS;
  d.pv.scribble = S.get('scribble');
  applyToolPrefs(d.pv);
  noteBody.append(d.host);
  noteDoc = d;
  notePanel.hidden = false; noteBubble.hidden = true;
  restoreNoteGeom();
  refreshNoteBtns();
  try {
    d.bytes = await store.getBytes(id);
    await loadPdf(d, null);
    d.loaded = true;
    meta.opened = Date.now();
    await store.putDoc(meta);
    const p = meta.pos || [0, 0, 1];
    if (p[0] > 0 || p[1] > 0) d.pv.restore(p[0], p[1], p[2]);
    applyTool(d.pv);
    focusDoc(d);
    if (!localStorage.getItem('hintNote')) { localStorage.setItem('hintNote', 1); toast('Drag the note by its top bar · corner to resize · Pencil writes in whichever you touch', 5000); }
  } catch (e) { closeNote(); fail(e); }
}

function closeNote() {
  const d = noteDoc;
  if (!d) return;
  savePos(d);
  flushPersist(d);
  if (cur === d) { d.pv.setSelection([]); showItemBar(null); cur = mainDoc; }
  noteDoc = null;
  d.pv.destroy();
  d.host.remove();
  if (d.pdf) destroyPdf(d.pdf);
  notePanel.hidden = true; noteBubble.hidden = true;
  syncNoteFocus(); refreshUndo(); pillActivity();
}

async function addNotePage() {
  const d = noteDoc;
  if (!d || !d.loaded) return;
  const paper = d.meta.paper || 'blank';
  await runDocOp(d, 'Adding page…', async b => ops.merge(b, await ops.notePdf(paper, 1)), null, 'Page added');
  d.pv.goToPage(d.pv.count - 1);
}

// ============================================================================ tool bars

let toolbarKind = 0; // 0 none, 1 edit, 2 select
let activeTool = -1, lastTool = T.PEN, lastShape = T.RECT, selShape = SEL.RECT;
let penColor = '#000000', hlColor = '#ffeb3b';
let toolbarEl = null, itemBarEl = null;
const toolBtns = new Map(), areaBtns = [];
const COLORS = ['#000000', '#e53935', '#1e88e5', '#43a047', '#ffeb3b', '#fb8c00', '#8e24aa', '#ffffff', '#808080', '#795548'];
const isPick = (t) => t === TOOL.MOVE || t === TOOL.LASSO;
const isShape = (t) => [T.RECT, T.OVAL, T.LINE, T.ARROW, T.WHITEOUT].includes(t);
const shapeIcon = (t) => ({ [T.OVAL]: '◯', [T.LINE]: '╱', [T.ARROW]: '➚', [T.WHITEOUT]: '⬜' }[t] || '▭');
const currentInk = () => activeTool === T.HIGHLIGHT ? hlColor : penColor;

function tbPos() { return orient() === 'land' ? S.get('tbLand') : S.get('tbPort'); }

function tbBtn(parent, icon, label, fn) {
  const b = el('button', { class: 'tb', title: label, onclick: (e) => fn(e.currentTarget) }, el('span', { class: 'i', text: icon }), el('span', { class: 'l', text: label }));
  parent.append(b);
  return b;
}

function showToolbar(kind) {
  if (toolbarEl) toolbarEl.remove();
  toolbarEl = null; toolbarKind = kind; toolBtns.clear(); areaBtns.length = 0;
  if (!kind) return;
  const pos = ['bottom', 'top', 'left', 'right'][tbPos()];
  const bar = el('div', { class: 'toolbar ' + pos });
  if (kind === 1) {
    toolBtns.set(TOOL.MOVE, tbBtn(bar, '⬚', 'Select', () => selectTool(TOOL.MOVE)));
    toolBtns.set(TOOL.LASSO, tbBtn(bar, '➰', 'Lasso', () => selectTool(TOOL.LASSO)));
    toolBtns.set(T.PEN, tbBtn(bar, '✏️', 'Pen', () => selectTool(T.PEN)));
    toolBtns.set(T.HIGHLIGHT, tbBtn(bar, '🖍', 'Marker', () => selectTool(T.HIGHLIGHT)));
    toolBtns.set(TOOL.TEXT, tbBtn(bar, 'T', 'Text', () => selectTool(TOOL.TEXT)));
    toolBtns.set('shapes', tbBtn(bar, shapeIcon(lastShape), 'Shapes', (b) => shapesMenu(b)));
    toolBtns.set(TOOL.ERASER, tbBtn(bar, '🧽', 'Eraser', () => selectTool(TOOL.ERASER)));
    toolBtns.set(TOOL.LASER, tbBtn(bar, '🔴', 'Laser', () => selectTool(TOOL.LASER)));
    tbBtn(bar, '＋', 'Insert', (b) => insertMenu(b));
    toolBtns.set('style', tbBtn(bar, '●', 'Style', (b) => stylePopup(b)));
    tbBtn(bar, '✔', 'Done', exitModes);
  } else {
    toolBtns.set('s' + SEL.RECT, tbBtn(bar, '▭', 'Box', () => setShape(SEL.RECT)));
    toolBtns.set('s' + SEL.FREE, tbBtn(bar, '✎', 'Lasso', () => setShape(SEL.FREE)));
    toolBtns.set('s' + SEL.OVAL, tbBtn(bar, '◯', 'Oval', () => setShape(SEL.OVAL)));
    areaBtns.push(tbBtn(bar, '🔍', 'Google', async () => googleImage(await cur.pv.cropArea())));
    areaBtns.push(tbBtn(bar, '📋', 'Copy', () => copyImage(cur.pv.cropArea())));
    areaBtns.push(tbBtn(bar, '📤', 'Share', async () => shareImage(await cur.pv.cropArea())));
    areaBtns.push(tbBtn(bar, '🗑', 'Delete', () => { const w = cur.pv.areaAsWhiteout(); if (w) { addAnnots(cur, [w]); cur.pv.clearArea(); toast('Area erased — movable & undoable'); } }));
    areaBtns.push(tbBtn(bar, '✖', 'Clear', () => cur.pv.clearArea()));
    tbBtn(bar, '✔', 'Done', exitModes);
    showAreaActions(cur && cur.pv.hasArea());
  }
  $('area').append(bar);
  toolbarEl = bar;
  refreshMarks();
  showChrome(false); // tools get the whole screen; tap ✔ Done to bring the top bar back
  pill.parentNode && $('area').append(pill);
}

function refreshMarks() {
  for (const [k, b] of toolBtns) {
    let on = false;
    if (k === 'shapes') { on = isShape(activeTool); b.querySelector('.i').textContent = shapeIcon(lastShape); }
    else if (k === 'style') {
      const i = b.querySelector('.i'), l = b.querySelector('.l'), opt = activeTool === TOOL.ERASER || activeTool === TOOL.LASER;
      i.textContent = opt ? '⚙' : '●';
      i.style.color = opt ? '' : currentInk(); i.style.textShadow = opt ? '' : '0 0 1px #888';
      l.textContent = opt ? 'Options' : 'Style';
    }
    else if (typeof k === 'string' && k[0] === 's') on = +k.slice(1) === selShape;
    else on = k === activeTool;
    if (k === TOOL.ERASER) b.querySelector('.l').textContent = S.get('eraserMode') === 'precise' ? 'Precise' : 'Eraser';
    b.classList.toggle('on', on);
  }
}

function showAreaActions(show) { for (const b of areaBtns) b.hidden = !show; }

function enterEdit(tool) {
  if (!cur || !cur.loaded) return;
  cur.pv.clearArea();
  activeTool = -1;
  showToolbar(1);
  selectTool(tool);
}

function enterSelect() {
  if (!cur || !cur.loaded) return;
  activeTool = -1;
  cur.pv.setMode(MODE.SELECT);
  cur.pv.setSelShape(selShape);
  showToolbar(2);
  toast('Drag over the page to select an area');
}

const livePvs = () => [...new Set([mainDoc, noteDoc, cur].filter(d => d && d.loaded).map(d => d.pv))];

function exitModes() {
  activeTool = -1;
  for (const pv of livePvs()) pv.setMode(MODE.VIEW);
  showToolbar(0);
  showItemBar(null);
}

function setShape(s) { selShape = s; cur.pv.setSelShape(s); refreshMarks(); showAreaActions(false); }

function selectTool(t) {
  if (!cur) return;
  if (t === activeTool) { // tap again = deselect
    activeTool = -1;
    for (const pv of livePvs()) pv.setMode(MODE.VIEW);
    refreshMarks();
    showItemBar(null);
    toast('Tool off — scroll & zoom freely');
    return;
  }
  activateTool(t);
}

function activateTool(t) {
  activeTool = t; lastTool = t;
  for (const pv of livePvs()) applyTool(pv);
  refreshMarks();
  if (t === TOOL.MOVE) toast('Tap an item to select · drag to move · corners resize');
  if (t === TOOL.LASSO) toast('Draw a loop around items · then drag inside to move, corners to resize');
  if (t === TOOL.ERASER) toast(S.get('eraserMode') === 'precise' ? 'Precision eraser — rub over just the part to remove (⚙ Options to change)' : 'Stroke eraser — touch a stroke to remove it (⚙ Options for precision mode)', 3000);
  else if (t === TOOL.LASER) toast(`Laser — marks ${S.get('laserMode') === 'blink' ? 'blink' : 'stay'} for ${S.get('laserDur')} s (⚙ Options)`, 3000);
  else if (cur.pv.penSeen && !isPick(t)) toast('Apple Pencil writes, finger scrolls');
}

function applyTool(pv) {
  if (activeTool < 0 || toolbarKind !== 1) { pv.setMode(MODE.VIEW); return; }
  pv.setTool(activeTool);
  pv.setMode(MODE.DRAW);
  pv.color = activeTool === T.HIGHLIGHT ? hlColor : penColor;
  if (cur && pv !== cur.pv) pv.strokeW = cur.pv.strokeW;
}

function shapesMenu(b) {
  const r = b.getBoundingClientRect();
  menu([
    { label: '▭  Box', action: () => { lastShape = T.RECT; activateTool(T.RECT); } },
    { label: '◯  Circle', action: () => { lastShape = T.OVAL; activateTool(T.OVAL); } },
    { label: '╱  Line', action: () => { lastShape = T.LINE; activateTool(T.LINE); } },
    { label: '➚  Arrow', action: () => { lastShape = T.ARROW; activateTool(T.ARROW); } },
    { label: '⬜  Whiteout (cover text)', action: () => { lastShape = T.WHITEOUT; activateTool(T.WHITEOUT); } },
    isShape(activeTool) ? { label: 'Turn off', action: () => selectTool(activeTool) } : null,
  ], r.left, r.top - 240);
}

function insertMenu(b) {
  const r = b.getBoundingClientRect();
  menu([
    { label: '✍️  Signature', action: signatureDialog },
    { label: '🖼  Image', action: () => $('fileInsert').click() },
  ], r.left, r.top - 110);
}

function applyToolPrefs(pv) {
  pv.eraserMode = S.get('eraserMode'); pv.eraserSize = S.get('eraserSize');
  pv.laserMode = S.get('laserMode') === 'blink' ? 'blink' : 'stay'; pv.laserDur = S.get('laserDur');
}

function eraserOptions() {
  const box = el('div'), modes = el('div', { class: 'presets' });
  const mk = (mode, title) => el('button', { text: title, onclick: () => { S.set('eraserMode', mode); docs.forEach(x => applyToolPrefs(x.pv)); paint(); refreshMarks(); } });
  const bStroke = mk('stroke', '🧽 Stroke eraser'), bPrecise = mk('precise', '✏️ Precision eraser');
  modes.append(bStroke, bPrecise);
  const desc = el('div', { class: 'hint' });
  const size = el('input', { type: 'range', min: 4, max: 40, value: S.get('eraserSize') });
  const sizeL = el('div', { class: 'lbl' });
  const dot = el('div', { style: { margin: '6px auto', borderRadius: '50%', border: '1.5px solid var(--muted)' } });
  const paint = () => {
    const p = S.get('eraserMode') === 'precise';
    bStroke.style.outline = p ? '' : '2px solid var(--accent)';
    bPrecise.style.outline = p ? '2px solid var(--accent)' : '';
    desc.textContent = p ? 'Erases only the exact part you rub over — for fixing a letter, a symbol or part of a diagram.' : 'Touch or swipe over a stroke to remove the whole stroke. Only strokes you actually touch are removed, even when they overlap.';
    sizeL.textContent = 'Precision eraser size: ' + size.value + ' px';
    dot.style.width = dot.style.height = size.value * 2 + 'px';
    size.disabled = !p;
  };
  size.addEventListener('input', () => { S.set('eraserSize', +size.value); docs.forEach(x => applyToolPrefs(x.pv)); paint(); });
  box.append(modes, desc, sizeL, size, dot);
  paint();
  dialog({ title: 'Eraser', body: box, buttons: [{ label: 'Done', primary: true }] });
}

function laserOptions() {
  const modes = el('div', { class: 'presets' });
  const mk = (mode, title) => el('button', { text: title, onclick: () => { S.set('laserMode', mode); docs.forEach(x => applyToolPrefs(x.pv)); paint(); } });
  const bStay = mk('stay', '🔴 Stay'), bBlink = mk('blink', '✨ Blink');
  modes.append(bStay, bBlink);
  const desc = el('div', { class: 'hint' });
  const dur = el('input', { type: 'range', min: 1, max: 30, step: 0.5, value: S.get('laserDur') });
  const durL = el('div', { class: 'lbl' });
  const paint = () => {
    const blink = S.get('laserMode') === 'blink';
    bStay.style.outline = blink ? '' : '2px solid var(--accent)';
    bBlink.style.outline = blink ? '2px solid var(--accent)' : '';
    desc.textContent = blink ? 'The laser mark keeps blinking on and off for the set time, then disappears.' : 'The laser mark stays visible for the set time, then disappears.';
    durL.textContent = (blink ? 'Blink for: ' : 'Stay for: ') + (+dur.value).toFixed(1) + ' s';
  };
  dur.addEventListener('input', () => { S.set('laserDur', +dur.value); docs.forEach(x => applyToolPrefs(x.pv)); paint(); });
  paint();
  dialog({ title: 'Laser pointer', body: el('div', {}, modes, desc, durL, dur,
    el('div', { class: 'hint', text: 'Laser marks are never saved into the PDF.' })),
    buttons: [{ label: 'Clear laser marks', action: () => { docs.forEach(x => x.pv.clearLaser()); } }, { label: 'Done', primary: true }] });
}

function stylePopup() {
  if (activeTool === TOOL.ERASER) return eraserOptions();
  if (activeTool === TOOL.LASER) return laserOptions();
  const sel = cur && isPick(activeTool) ? cur.pv.getSelection() : [];
  const box = el('div');
  const sw = el('div', { class: 'swatches' });
  for (const c of COLORS) {
    sw.append(el('div', { class: 'sw' + (c === currentInk() ? ' on' : ''), style: { background: c }, onclick: () => {
      if (sel.length) {
        const its = sel.filter(a => a.type !== T.IMAGE && a.type !== T.WHITEOUT), bef = its.map(a => a.copy());
        its.forEach(a => { a.color = c; });
        if (its.length) changedAnnots(cur, its, bef);
      } else {
        if (activeTool === T.HIGHLIGHT) hlColor = c; else penColor = c;
        for (const pv of livePvs()) pv.color = c;
      }
      refreshMarks(); d.close();
    } }));
  }
  box.append(el('div', { class: 'lbl', text: sel.length ? 'Colour of selection' : 'Colour' }), sw, el('div', { class: 'lbl', text: 'Thickness' }));
  const th = el('div', { class: 'thick' });
  for (const w of [1, 2, 4, 8]) {
    th.append(el('div', { class: cur.pv.strokeW === w ? 'on' : '', onclick: () => { for (const pv of livePvs()) pv.strokeW = w; d.close(); } }, el('i', { style: { height: Math.max(1, w * 1.3) + 'px' } })));
  }
  box.append(th);
  const d = dialog({ title: 'Style', body: box, buttons: [{ label: 'Close' }] });
}

// ---------------------------------------------------------------- text, signature, images

let lastTextSize = 14;
function textDialog(d, page, x, y, existing) {
  const ta = el('textarea', { rows: 3, placeholder: 'Text' });
  ta.value = existing ? existing.text : '';
  const size = el('input', { type: 'number', min: 4, max: 300, value: existing ? Math.round(existing.size) : lastTextSize });
  dialog({ title: existing ? 'Edit text' : 'Add text', body: el('div', {}, ta, el('div', { class: 'lbl', text: 'Font size (pt)' }), size), buttons: [
    { label: 'Cancel' },
    { label: existing ? 'OK' : 'Add', primary: true, action: () => {
      const t = ta.value;
      if (!t.trim()) return;
      const sz = Math.max(4, Math.min(300, +size.value || 14));
      if (existing) {
        const before = existing.copy();
        existing.text = t; existing.size = sz;
        changedAnnots(d, [existing], [before]);
        return;
      }
      lastTextSize = sz;
      const a = new Annot(T.TEXT, page);
      a.text = t; a.size = sz; a.color = penColor; a.add(x, y);
      addAnnots(d, [a]);
    } }] });
}

function signatureDialog() {
  const c = el('canvas', { class: 'sigpad' });
  let pts = [], strokes = [];
  const x = c.getContext('2d');
  const fit = () => { const r = c.getBoundingClientRect(); c.width = r.width * devicePixelRatio; c.height = r.height * devicePixelRatio; redraw(); };
  const redraw = () => {
    x.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    x.clearRect(0, 0, c.width, c.height);
    x.strokeStyle = '#0d2c8a'; x.lineWidth = 3; x.lineCap = x.lineJoin = 'round';
    for (const s of strokes.concat(pts.length ? [pts] : [])) { x.beginPath(); s.forEach(([a, b], i) => i ? x.lineTo(a, b) : x.moveTo(a, b)); x.stroke(); }
  };
  const pos = e => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  c.addEventListener('pointerdown', e => { c.setPointerCapture(e.pointerId); pts = [pos(e)]; });
  c.addEventListener('pointermove', e => { if (pts.length) { pts.push(pos(e)); redraw(); } });
  c.addEventListener('pointerup', () => { if (pts.length) strokes.push(pts); pts = []; redraw(); });
  dialog({ title: 'Draw your signature', body: c, buttons: [
    { label: 'Clear', action: () => { strokes = []; redraw(); return false; } },
    { label: 'Cancel' },
    { label: 'Place', primary: true, action: () => {
      if (!strokes.length) { toast('Sign first'); return false; }
      let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
      for (const s of strokes) for (const [a, bb] of s) { l = Math.min(l, a); t = Math.min(t, bb); r = Math.max(r, a); b = Math.max(b, bb); }
      const pad = 6, k = 3, o = document.createElement('canvas');
      o.width = (r - l + 2 * pad) * k; o.height = (b - t + 2 * pad) * k;
      const ox = o.getContext('2d');
      ox.scale(k, k); ox.translate(pad - l, pad - t);
      ox.strokeStyle = '#0d2c8a'; ox.lineWidth = 3; ox.lineCap = ox.lineJoin = 'round';
      for (const s of strokes) { ox.beginPath(); s.forEach(([a, bb], i) => i ? ox.lineTo(a, bb) : ox.moveTo(a, bb)); ox.stroke(); }
      placeImage(o.toDataURL('image/png'), o.width, o.height, 0.3);
    } }] });
  requestAnimationFrame(fit);
}

function placeImage(src, w0, h0, frac) {
  const d = cur, page = d.pv.currentPage(), [cx, cy] = d.pv.centerOnPage(page);
  const w = d.pv.pw[page] * frac, h = w * h0 / w0;
  const a = new Annot(T.IMAGE, page);
  a.src = src;
  a.pts = [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
  addAnnots(d, [a]);
  if (toolbarKind !== 1) showToolbar(1);
  activateTool(TOOL.MOVE);
  d.pv.setSelection([a]);
}

async function insertImageFile(file) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const src = /png|gif|webp/.test(file.type) ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.9);
    placeImage(src, c.width, c.height, 0.5);
  } catch (e) { fail(e); }
}

// ---------------------------------------------------------------- selected items bar

function showItemBar(items) {
  if (itemBarEl) itemBarEl.remove();
  itemBarEl = null;
  if (!items || !items.length || !cur) return;
  const sel = items.slice(), d = cur;
  const bar = el('div', { class: 'itembar', style: { visibility: 'hidden', left: '0px', top: '0px' } });
  const b = (t, fn) => bar.append(el('button', { text: t, onclick: fn }));
  if (sel.length > 1) b(sel.length + ' items', null);
  b('🔍 Google', async () => googleImage(await d.pv.cropItems()));
  b('📋 Copy image', () => copyImage(d.pv.cropItems()));
  b('📤 Share', async () => shareImage(await d.pv.cropItems()));
  b('🗑 Delete', () => removeAnnots(d, sel));
  if (sel.some(a => a.type !== T.IMAGE && a.type !== T.WHITEOUT)) b('🎨 Colour', stylePopup);
  if (sel.length === 1 && sel[0].type === T.TEXT) b('✏️ Edit', () => textDialog(d, 0, 0, 0, sel[0]));
  b('⧉ Duplicate', () => { const c = sel.map(a => { const x = a.copy(); x.translate(12, 12); return x; }); addAnnots(d, c); d.pv.setSelection(c); });
  b('✖', () => d.pv.setSelection([]));
  $('area').append(bar);
  itemBarEl = bar;
  positionItemBar(d.pv.getSelectionScreenRect());
}

function positionItemBar(r) {
  const bar = itemBarEl;
  if (!bar || !r) return;
  const A = $('area'), w = bar.offsetWidth, h = bar.offsetHeight, m = 8, gap = 18;
  if (cur && cur.host) { // selection inside the floating note: shift from note to screen coordinates
    const hr = cur.host.getBoundingClientRect(), ar = A.getBoundingClientRect(), ox = hr.left - ar.left, oy = hr.top - ar.top;
    if (ox || oy) r = { l: r.l + ox, r: r.r + ox, t: r.t + oy, b: r.b + oy };
  }
  let x = Math.max(m, Math.min(A.clientWidth - w - m, (r.l + r.r) / 2 - w / 2));
  let y = r.t - h - gap;
  if (y < m) y = r.b + gap;
  if (y > A.clientHeight - h - m) y = Math.max(m, Math.min(A.clientHeight - h - m, r.t + gap));
  bar.style.left = x + 'px'; bar.style.top = y + 'px'; bar.style.visibility = 'visible';
}

// ---------------------------------------------------------------- image actions (Google / copy / share)

async function googleImage(blob) {
  if (!blob) return toast('Selection is off screen — scroll it into view');
  if (IS_TOUCH_APPLE && navigator.canShare && navigator.canShare({ files: [new File([blob], 'selection.png', { type: 'image/png' })] })) {
    toast('Choose “Google” (or “Search with Google Lens”) in the share sheet', 3500);
    return shareFile(blob, 'selection.png', 'Search with Google');
  }
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    window.open('https://lens.google.com/', '_blank');
    toast('Image copied — press ⌘V / Ctrl+V on Google Lens to search', 4500);
  } catch (_) {
    shareFile(blob, 'selection.png', 'Search with Google');
  }
}

function copyImage(blobPromise) {
  // Safari needs the ClipboardItem created synchronously inside the tap, with a promise for the data.
  const p = Promise.resolve(blobPromise).then(b => { if (!b) throw new Error('Selection is off screen'); return b; });
  navigator.clipboard.write([new ClipboardItem({ 'image/png': p })])
    .then(() => toast('Image copied'))
    .catch(e => toast('Copy failed: ' + e.message));
}

async function shareImage(blob) {
  if (!blob) return toast('Selection is off screen — scroll it into view');
  shareFile(blob, 'selection.png', 'Selection');
}

// ============================================================================ menus

function longPressMenu(x, y, hit, cx, cy) {
  if (!cur || !cur.loaded) return;
  menu([
    hit ? { label: '⬚ Move / resize this item', action: () => { enterEdit(TOOL.MOVE); cur.pv.setSelection([hit]); } } : null,
    { label: '✏️ Write & draw tools', action: () => enterEdit(isPick(lastTool) ? T.PEN : lastTool) },
    { label: '📝 Notes', action: () => notesMenu(cx, cy) },
    { label: '⬚ Select / move items', action: () => enterEdit(TOOL.MOVE) },
    { label: '➰ Lasso select items', action: () => enterEdit(TOOL.LASSO) },
    { label: '✂️ Select area (Google, copy, share…)', action: enterSelect },
    { label: '🔍 Search text', action: searchDialog },
    { label: '💧 Watermark…', action: watermarkDialog },
    { label: '📄 Go to page…', action: goToDialog },
    { label: '👁 View mode…', action: () => viewMenu(cx, cy) },
  ], cx, cy);
}

function viewMenu(x, y) {
  const l = S.get('layout');
  menu([
    { header: 'View' },
    { label: 'Continuous scroll', check: l === 0, action: () => setLayout(0) },
    { label: 'Single page', check: l === 1, action: () => setLayout(1) },
    { label: 'Two pages side by side', check: l === 2, action: () => setLayout(2) },
    { label: 'Tab mode', check: S.get('tabs'), action: () => { S.set('tabs', !S.get('tabs')); renderTabs(); } },
    { label: 'Dark pages', check: S.get('night'), action: () => { S.set('night', !S.get('night')); docs.forEach(d => d.pv.setNight(S.get('night'))); } },
  ], x, y);
}

function setLayout(l) { S.set('layout', l); docs.forEach(d => d.pv.setLayoutMode(l)); }

function mainMenu(x, y) {
  if (mainDoc) focusDoc(mainDoc);
  if (!cur || !cur.loaded) return;
  const d = cur, cp = d.pv.currentPage();
  menu([
    { label: '👁 View…', action: () => viewMenu(x, y) },
    { label: '📂 Open in new tab…', action: pickPdfs },
    { label: '✏️ Write & draw tools', action: () => enterEdit(isPick(lastTool) ? T.PEN : lastTool) },
    { label: '📝 Notes', action: () => notesMenu(x, y) },
    { label: '✂️ Select area', action: enterSelect },
    { label: '📄 Go to page…', action: goToDialog },
    { label: '📑 Bookmarks / outline', action: outlineDialog },
    { label: d.meta.pinned ? 'Remove from dock' : '📌 Keep in dock', action: async () => { d.meta.pinned = !d.meta.pinned; await store.putDoc(d.meta); toast(d.meta.pinned ? 'Kept in dock' : 'Removed from dock'); } },
    d.meta.note ? { label: '＋ Add note page', action: () => runDocOp(d, 'Adding page…', async b => ops.merge(b, await ops.notePdf(d.meta.paper || 'blank', 1)), null, 'Page added').then(() => d.pv.goToPage(d.pv.count - 1)) } : null,
    { label: '🗂 Page tools…', action: () => pageToolsMenu(x, y) },
    { label: '💧 Watermark…', action: watermarkDialog },
    { label: '📝 Fill form', action: formDialog },
    { label: '🔢 Add page numbers', action: () => runDocOp(d, 'Numbering…', ops.pageNumbers) },
    { label: '🗜 Compress PDF…', action: compressDialog },
    { label: '📋 Copy page text', action: () => copyPageText(d, cp) },
    { label: '🖼 Export page as image', action: () => exportPageImage(d, cp) },
    { label: '✏️ Rename…', action: () => renameMeta(d.meta) },
    { label: '🖨 Print', action: () => printDoc(d) },
    { label: '📤 Share PDF', action: () => sharePdf(d) },
    { label: '💾 Save', action: () => save(d) },
    { label: '⬇️ Save as copy…', action: () => save(d, true) },
    { label: '🧭 Tool bar position…', action: toolbarPosDialog },
    { label: '⚙ Settings…', action: settingsDialog },
  ], x, y);
}

function pageToolsMenu(x, y) {
  const d = cur, cp = d.pv.currentPage(), n = d.pv.count;
  const sizes = () => ({ w: d.pv.pw.slice(), h: d.pv.ph.slice() });
  const rot = (deg, all) => { const s = sizes(); runDocOp(d, 'Rotating…', b => ops.rotate(b, all ? [...Array(n).keys()] : [cp], deg), l => l.forEach(a => { if (all || a.page === cp) a.rotatePage(deg, s.w[a.page], s.h[a.page]); })); };
  menu([
    { header: 'Page ' + (cp + 1) + ' of ' + n },
    { label: '↻ Rotate page right', action: () => rot(90, false) },
    { label: '↺ Rotate page left', action: () => rot(270, false) },
    { label: '↻ Rotate all pages', action: () => rot(90, true) },
    { label: '➕ Insert blank page after', action: () => runDocOp(d, 'Inserting…', b => ops.insertBlank(b, cp), l => l.forEach(a => { if (a.page > cp) a.page++; })) },
    { label: '↕ Move this page to…', action: async () => {
      const v = await ask(`Move page ${cp + 1} to position (1–${n})`, '', { type: 'number' });
      const to = parseInt(v, 10) - 1;
      if (isNaN(to) || to < 0 || to >= n || to === cp) return;
      const order = [...Array(n).keys()].filter(i => i !== cp);
      order.splice(to, 0, cp);
      const newIdx = []; order.forEach((old, i) => { newIdx[old] = i; });
      runDocOp(d, 'Moving…', b => ops.movePage(b, cp, to), l => l.forEach(a => { a.page = newIdx[a.page]; }));
    } },
    { label: '🗑 Delete this page', action: () => deleteOp(d, [cp]) },
    { label: '🗑 Delete pages…', action: async () => { const l = parseRange(await ask('Pages to delete (e.g. 2-4, 7)', String(cp + 1)), n); if (l) deleteOp(d, l); } },
    { label: '📤 Extract pages to new PDF…', action: async () => {
      const l = parseRange(await ask('Pages to extract (e.g. 1-3, 5)', String(cp + 1)), n);
      if (!l) return;
      try { busy('Extracting…'); const flat = await ops.flatten(d.bytes, d.annots, d.wm); const out = await ops.extract(flat, l); unbusy(); download(out, stripPdf(d.name) + '_pages.pdf'); } catch (e) { fail(e); }
    } },
    { label: '📎 Append another PDF…', action: () => $('fileMerge').click() },
  ], x, y);
}

function deleteOp(d, pages) {
  if (pages.length >= d.pv.count) return toast("Can't delete every page");
  runDocOp(d, 'Deleting…', b => ops.deletePages(b, pages), l => {
    for (let i = l.length - 1; i >= 0; i--) {
      const a = l[i];
      if (pages.includes(a.page)) { l.splice(i, 1); continue; }
      a.page -= pages.filter(p => p < a.page).length;
    }
  });
}

function parseRange(s, n) {
  if (!s) return null;
  const out = [];
  for (const part of s.split(',')) {
    const [a, b] = part.split('-').map(x => parseInt(x.trim(), 10));
    if (isNaN(a)) continue;
    const lo = Math.min(a, isNaN(b) ? a : b), hi = Math.max(a, isNaN(b) ? a : b);
    for (let i = lo; i <= hi; i++) if (i >= 1 && i <= n && !out.includes(i - 1)) out.push(i - 1);
  }
  if (!out.length) { toast("Couldn't read that page list"); return null; }
  return out;
}

async function goToDialog() {
  if (!cur || !cur.loaded) return;
  const v = await ask(`Go to page (1–${cur.pv.count})`, '', { type: 'number', ok: 'Go' });
  const p = parseInt(v, 10);
  if (p >= 1 && p <= cur.pv.count) cur.pv.goToPage(p - 1);
}

// ---------------------------------------------------------------- text: search, copy, outline

async function pageTexts(d) {
  if (!d.text) {
    d.text = [];
    for (let i = 1; i <= d.pdf.numPages; i++) {
      const tc = await (await d.pdf.getPage(i)).getTextContent();
      d.text.push(tc.items.map(it => it.str + (it.hasEOL ? '\n' : '')).join(''));
    }
  }
  return d.text;
}

async function searchDialog() {
  if (!cur || !cur.loaded) return;
  const d = cur, q = await ask('Search document', '', { placeholder: 'Find text', ok: 'Search' });
  if (!q || !q.trim()) return;
  busy('Searching…');
  try {
    const texts = await pageTexts(d), ql = q.toLowerCase(), list = el('div');
    let hits = 0;
    texts.forEach((t, i) => {
      const flat = t.replace(/\s+/g, ' '), tl = flat.toLowerCase();
      let idx = tl.indexOf(ql), count = 0, snip = null;
      while (idx >= 0) {
        if (!snip) { const a = Math.max(0, idx - 30), b = Math.min(flat.length, idx + q.length + 40); snip = (a ? '…' : '') + flat.slice(a, b) + (b < flat.length ? '…' : ''); }
        count++; idx = tl.indexOf(ql, idx + ql.length);
      }
      if (count) { hits++; list.append(el('div', { class: 'list-item', text: `Page ${i + 1}  (${count})\n${snip}`, onclick: () => { dd.close(); d.pv.goToPage(i); } })); }
    });
    unbusy();
    if (!hits) return toast('No matches (scanned pages have no text)');
    const dd = dialog({ title: `${hits} pages match “${q}”`, body: list, buttons: [{ label: 'Close' }] });
  } catch (e) { fail(e); }
}

async function copyPageText(d, cp) {
  const t = (await pageTexts(d))[cp] || '';
  if (!t.trim()) return toast('No text on this page (it may be a scan)');
  await navigator.clipboard.writeText(t);
  toast(`Page ${cp + 1} text copied`);
}

async function outlineDialog() {
  const d = cur;
  try {
    const o = await d.pdf.getOutline();
    if (!o || !o.length) return toast('This PDF has no bookmarks');
    const list = el('div'), walk = (items, depth) => {
      for (const it of items) {
        list.append(el('div', { class: 'list-item', style: { paddingLeft: 4 + depth * 18 + 'px' }, text: it.title, onclick: async () => {
          dd.close();
          try {
            let dest = it.dest;
            if (typeof dest === 'string') dest = await d.pdf.getDestination(dest);
            if (!dest) return;
            const ref = dest[0], idx = typeof ref === 'number' ? ref : await d.pdf.getPageIndex(ref);
            d.pv.goToPage(idx);
          } catch (_) {}
        } }));
        if (it.items && it.items.length) walk(it.items, depth + 1);
      }
    };
    walk(o, 0);
    const dd = dialog({ title: 'Bookmarks', body: list, buttons: [{ label: 'Close' }] });
  } catch (e) { fail(e); }
}

// ---------------------------------------------------------------- watermark

function watermarkDialog() {
  if (!cur || !cur.loaded) return;
  const d = cur, original = d.wm ? d.wm.copy() : null, w = d.wm ? d.wm.copy() : new Watermark();
  const text = el('input', { type: 'text', value: w.text });
  const size = el('input', { type: 'range', min: 3, max: 48, value: Math.round(w.sizeFrac * 100) });
  const op = el('input', { type: 'range', min: 5, max: 100, value: Math.round(w.opacity * 100) });
  const sizeL = el('div', { class: 'lbl' }), opL = el('div', { class: 'lbl' });
  const angle = el('select', {}, ...['Diagonal', 'Horizontal', 'Vertical'].map((n, i) => el('option', { value: i, text: n })));
  angle.value = w.angleMode;
  const bold = el('input', { type: 'checkbox' }); bold.checked = w.bold;
  const sw = el('div', { class: 'swatches' });
  const paint = () => sw.querySelectorAll('.sw').forEach(s => s.classList.toggle('on', s.dataset.c === w.color));
  for (const c of COLORS) sw.append(el('div', { class: 'sw', 'data-c': c, style: { background: c }, onclick: () => { w.color = c; paint(); preview(); } }));
  const preview = () => {
    w.text = text.value; w.sizeFrac = size.value / 100; w.opacity = op.value / 100; w.angleMode = +angle.value; w.bold = bold.checked;
    sizeL.textContent = `Size: ${size.value}%`; opL.textContent = `Opacity: ${op.value}%`;
    d.pv.wm = w.text.trim() ? w : null; d.pv.invalidate();
  };
  [text, size, op, angle, bold].forEach(i => i.addEventListener('input', preview));
  paint(); preview();
  const restore = () => { d.pv.wm = original; d.pv.invalidate(); };
  const buttons = [{ label: 'Cancel', action: restore }];
  if (original) buttons.push({ label: 'Remove', action: () => { d.wm = original; setWatermark(d, null); } });
  buttons.push({ label: 'Apply', primary: true, action: () => { preview(); d.wm = original; setWatermark(d, w.text.trim() ? w : null); } });
  dialog({ title: 'Watermark (all pages)', onCancel: restore, buttons,
    body: el('div', {}, text, sizeL, size, opL, op, el('div', { class: 'lbl', text: 'Colour' }), sw, el('div', { class: 'lbl', text: 'Angle' }), angle, el('label', {}, bold, 'Bold')) });
}

// ---------------------------------------------------------------- forms

async function formDialog() {
  const d = cur;
  try {
    busy('Reading form…');
    const fields = await ops.getFields(d.bytes);
    unbusy();
    if (!fields.length) return toast('No fillable fields. Use Write tools → Text to type on the page instead.', 4000);
    const box = el('div'), inputs = new Map();
    for (const f of fields) {
      box.append(el('div', { class: 'lbl', text: f.name }));
      let inp;
      if (f.kind === 'check') { inp = el('input', { type: 'checkbox' }); inp.checked = f.value; box.append(el('label', {}, inp, 'Checked')); }
      else if (f.kind === 'choice') { inp = el('select', {}, el('option', { value: '', text: '—' }), ...f.options.map(o => el('option', { value: o, text: o }))); inp.value = f.value; box.append(inp); }
      else { inp = el('input', { type: 'text', value: f.value }); box.append(inp); }
      inputs.set(f.name, inp);
    }
    dialog({ title: 'Fill form', body: box, buttons: [{ label: 'Cancel' }, { label: 'Apply', primary: true, action: () => {
      const vals = {};
      for (const [k, i] of inputs) vals[k] = i.type === 'checkbox' ? i.checked : i.value;
      runDocOp(d, 'Filling form…', b => ops.setFields(b, vals));
    } }] });
  } catch (e) { fail(e); }
}

// ---------------------------------------------------------------- compression (preview + sliders + estimate)

async function compressDialog() {
  const d = cur;
  if (!d || !d.loaded) return;
  let sc;
  try { busy('Analysing images…'); sc = await ops.scanImages(d.bytes, d.pv.currentPage()); unbusy(); } catch (e) { return fail(e); }
  if (!sc.images.length || !sc.sample) return toast('Nothing to compress — this PDF has no large images (text and drawings are already compact).', 4500);
  const before = el('canvas'), after = el('canvas');
  const fig = (c, t) => el('figure', {}, el('div', { text: t }), c);
  let detail = true, afterImg = null;
  const toggle = el('button', { class: 'link-btn', text: 'Showing: zoomed detail · tap for whole image', onclick: () => { detail = !detail; toggle.textContent = detail ? 'Showing: zoomed detail · tap for whole image' : 'Showing: whole image · tap for zoomed detail'; show(); } });
  const q = el('input', { type: 'range', min: 10, max: 95, value: 65 }), sz = el('input', { type: 'range', min: 500, max: 3000, step: 100, value: 1500 });
  const qL = el('div', { class: 'lbl' }), sL = el('div', { class: 'lbl' }), est = el('div', { style: { fontWeight: 600, padding: '10px 0 2px' } });
  const presets = el('div', { class: 'presets' });
  for (const [n, qq, ss] of [['Best quality', 80, 2000], ['Balanced', 65, 1500], ['Smallest', 45, 1000]])
    presets.append(el('button', { text: n, onclick: () => { q.value = qq; sz.value = ss; recompute(); } }));
  const src = sc.sample;
  const show = () => {
    if (!afterImg) return;
    for (const [cv, img] of [[before, src], [after, afterImg]]) {
      const k = img.width / src.width;
      let sx = 0, sy = 0, sw = img.width, sh = img.height;
      if (detail) { const side = Math.min(src.width, src.height) / 3; sx = (src.width / 2 - side / 2) * k; sy = (src.height / 2 - side / 2) * k; sw = sh = side * k; }
      cv.width = 300; cv.height = 300;
      const x = cv.getContext('2d');
      x.imageSmoothingEnabled = !detail;
      x.fillStyle = '#808080'; x.fillRect(0, 0, 300, 300);
      const f = Math.min(300 / sw, 300 / sh), dw = sw * f, dh = sh * f;
      x.drawImage(img, sx, sy, sw, sh, (300 - dw) / 2, (300 - dh) / 2, dw, dh);
    }
  };
  let gen = 0, timer = 0;
  const recompute = () => {
    qL.textContent = `Quality: ${q.value}%`;
    sL.textContent = `Max image size: ${sz.value} px (≈ ${Math.round(sz.value / 11.69)} dpi on A4)`;
    est.textContent = 'Estimating…';
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const my = ++gen, maxSide = +sz.value, k = Math.min(1, maxSide / Math.max(sc.sampleW, sc.sampleH));
      const tw = Math.min(src.width, Math.max(1, Math.round(sc.sampleW * k))), th = Math.min(src.height, Math.max(1, Math.round(sc.sampleH * k)));
      const c = document.createElement('canvas'); c.width = tw; c.height = th;
      const cx = c.getContext('2d'); cx.imageSmoothingQuality = 'high'; cx.drawImage(src, 0, 0, tw, th);
      const jpg = await ops.jpegBytes(c, q.value / 100);
      if (my !== gen) return;
      const bpp = jpg.length / (tw * th);
      let total = sc.fileSize - sc.imageBytes;
      for (const im of sc.images) { const ki = Math.min(1, maxSide / Math.max(im.w, im.h)), e = im.w * ki * im.h * ki * bpp; total += e < im.len * 0.9 ? e : im.len; }
      afterImg = await createImageBitmap(new Blob([jpg], { type: 'image/jpeg' }));
      show();
      const pct = Math.round(100 - 100 * total / sc.fileSize);
      est.textContent = `Size: ${mb(sc.fileSize)} → ~${mb(total)}` + (pct > 0 ? `  (−${pct}%)` : '  (no gain)');
    }, 200);
  };
  q.addEventListener('input', recompute); sz.addEventListener('input', recompute);
  recompute();
  dialog({ title: 'Compress PDF', body: el('div', {},
    el('div', { class: 'preview' }, fig(before, 'Before'), fig(after, 'After')), toggle, presets, qL, q, sL, sz, est,
    el('div', { class: 'hint', text: 'Only photos and scanned images are compressed; text stays sharp. The estimate is approximate. Undo is available; Save to keep it.' })),
    buttons: [{ label: 'Cancel' }, { label: 'Compress', primary: true, action: () => {
      let res = null;
      runDocOp(d, 'Compressing…', async b => { res = await ops.compress(b, +sz.value, q.value / 100); res.from = b.length; return res.bytes; }, null,
        () => res.count ? `Compressed ${res.count} image(s): ${mb(res.from)} → ${mb(res.bytes.length)}. Save to keep it.` : 'No image got smaller at these settings — try lower quality or size');
    } }] });
}

// ---------------------------------------------------------------- save, share, print, export

async function flatBytes(d) {
  try { return await ops.flatten(d.bytes, d.annots, d.wm); }
  catch (e) {
    if (!(e instanceof ops.EncryptedError)) throw e;
    unbusy();
    if (!await confirmBox('Password-protected PDF', 'The web version can’t edit protected PDFs directly. Save an image-based copy instead? (Looks the same with your edits, but text won’t be selectable.)', 'Save image copy')) return null;
    busy('Rendering pages…');
    return rasterPdf(d);
  }
}

async function renderPageImage(d, i, width, type = 'image/jpeg', q = 0.9) {
  const page = await d.pdf.getPage(i + 1), vp1 = page.getViewport({ scale: 1 }), k = width / vp1.width;
  const c = document.createElement('canvas');
  c.width = Math.round(vp1.width * k); c.height = Math.round(vp1.height * k);
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  await page.render({ canvas: c, viewport: page.getViewport({ scale: k }) }).promise;
  x.scale(k, k);
  await Promise.all(d.annots.filter(a => a.page === i && a.type === T.IMAGE).map(a => imageFor(a.src).decode().catch(() => {})));
  if (d.wm) d.wm.draw(x, vp1.width, vp1.height);
  for (const a of d.annots) if (a.page === i) a.draw(x);
  const blob = await new Promise(r => c.toBlob(r, type, q));
  return { blob, w: vp1.width, h: vp1.height };
}

async function rasterPdf(d) {
  const doc = await window.PDFLib.PDFDocument.create();
  for (let i = 0; i < d.pdf.numPages; i++) {
    const { blob, w, h } = await renderPageImage(d, i, Math.min(2000, (await d.pdf.getPage(i + 1)).getViewport({ scale: 200 / 72 }).width));
    const img = await doc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
    doc.addPage([w, h]).drawImage(img, { x: 0, y: 0, width: w, height: h });
  }
  return doc.save();
}

async function save(d, asCopy) {
  if (!d || !d.loaded) return;
  try {
    busy('Saving…');
    const out = await flatBytes(d);
    if (!out) return unbusy();
    let handle = asCopy ? null : await store.getHandle(d.id);
    if (handle) {
      try {
        if ((await handle.queryPermission({ mode: 'readwrite' })) !== 'granted' && (await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') handle = null;
        else { const w = await handle.createWritable(); await w.write(out); await w.close(); }
      } catch (_) { handle = null; }
    }
    if (!handle && asCopy && window.showSaveFilePicker) {
      try {
        const h = await showSaveFilePicker({ suggestedName: d.name, types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] });
        const w = await h.createWritable(); await w.write(out); await w.close();
        handle = h;
      } catch (e) { if (e.name === 'AbortError') return unbusy(); }
    }
    if (!handle) download(out, d.name);
    unbusy();
    d.dirty = false;
    updateTitle(); renderTabs(); pillActivity();
    toast(handle ? 'Saved' : IS_TOUCH_APPLE ? 'Saved to Files → Downloads (edits stay editable here)' : 'Downloaded ' + d.name + ' (edits stay editable here)', 3500);
  } catch (e) { fail(e); }
}

async function sharePdf(d) {
  try {
    busy('Preparing…');
    const out = await flatBytes(d);
    unbusy();
    if (out) shareFile(new Blob([out], { type: 'application/pdf' }), d.name, d.name);
  } catch (e) { fail(e); }
}

async function exportPageImage(d, cp) {
  try {
    busy('Rendering page…');
    const { blob } = await renderPageImage(d, cp, 2000, 'image/png');
    unbusy();
    shareFile(blob, `${stripPdf(d.name)}_p${cp + 1}.png`, 'Page image');
  } catch (e) { fail(e); }
}

async function printDoc(d) {
  try {
    const box = $('print');
    box.innerHTML = '';
    for (let i = 0; i < d.pdf.numPages; i++) {
      busy(`Preparing page ${i + 1} of ${d.pdf.numPages}…`);
      const { blob } = await renderPageImage(d, i, 1400);
      box.append(el('img', { src: URL.createObjectURL(blob) }));
    }
    unbusy();
    await Promise.all([...box.querySelectorAll('img')].map(i => i.decode().catch(() => {})));
    window.print();
    setTimeout(() => { box.querySelectorAll('img').forEach(i => URL.revokeObjectURL(i.src)); box.innerHTML = ''; }, 60000);
  } catch (e) { fail(e); }
}

// ============================================================================ settings

function toolbarPosDialog() {
  const key = orient() === 'land' ? 'tbLand' : 'tbPort';
  menu([{ header: `Tool bar position (${orient() === 'land' ? 'landscape' : 'portrait'})` },
    ...['Bottom', 'Top', 'Left side', 'Right side'].map((n, i) => ({ label: n, check: S.get(key) === i, action: () => { S.set(key, i); if (toolbarKind) showToolbar(toolbarKind); else enterEdit(isPick(lastTool) ? T.PEN : lastTool); } }))],
  innerWidth / 2 - 120, innerHeight / 3);
}

function settingsDialog() {
  const radio = (name, labels, val) => el('div', {}, ...labels.map((l, i) => { const r = el('input', { type: 'radio', name, value: i }); r.checked = i === val; return el('label', {}, r, l); }));
  const check = (label, val) => { const c = el('input', { type: 'checkbox' }); c.checked = val; return [el('label', {}, c, label), c]; };
  const sel = (labels, val) => { const s = el('select', {}, ...labels.map((l, i) => el('option', { value: i, text: l }))); s.value = val; return s; };
  const POS = ['Bottom', 'Top', 'Left side', 'Right side'];
  const theme = radio('theme', ['Follow system', 'Light', 'Dark'], S.get('theme'));
  const layout = radio('layout', ['Continuous scroll', 'Single page', 'Two pages side by side'], S.get('layout'));
  const [tabsL, tabs] = check('Tab mode (open several PDFs at once)', S.get('tabs'));
  const [nightL, night] = check('Dark pages (invert PDF colours)', S.get('night'));
  const [keepL, keep] = check('Keep screen on while reading', S.get('keepOn'));
  const [scrL, scr] = check('Scribble to erase (zig-zag over your edits with Pen/Marker)', S.get('scribble'));
  const [undoL, undo] = check('Show floating undo / redo / save (drag to move)', S.get('undoShow'));
  const [resetL, reset] = check('Reset its position', false);
  const port = sel(POS, S.get('tbPort')), land = sel(POS, S.get('tbLand'));
  const body = el('div', {},
    el('div', { class: 'lbl', text: 'App theme' }), theme,
    el('div', { class: 'lbl', text: 'Page view' }), layout, tabsL, nightL, keepL, scrL,
    el('div', { class: 'lbl', text: 'Tool bar position' }), el('div', { text: 'Portrait' }), port, el('div', { text: 'Landscape', style: { marginTop: '6px' } }), land,
    el('div', { class: 'lbl', text: 'Undo / redo buttons' }), undoL, resetL,
    el('p', { class: 'hint', text: 'With an Apple Pencil, the Pencil writes and your finger scrolls automatically. Fully offline — “Google” on a selection is the only thing that goes online.' }),
    el('div', { class: 'quote', text: '“Protect Mother Earth as you protect your Mother”' }, el('small', { text: 'Quote by Gajju' })));
  dialog({ title: 'Settings', body, buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: () => {
    S.set('theme', +theme.querySelector('input:checked').value);
    S.set('layout', +layout.querySelector('input:checked').value);
    S.set('tabs', tabs.checked); S.set('night', night.checked); S.set('keepOn', keep.checked); S.set('scribble', scr.checked);
    S.set('undoShow', undo.checked); S.set('tbPort', +port.value); S.set('tbLand', +land.value);
    if (reset.checked) S.set('undoPos', {});
    applyTheme();
    docs.forEach(d => { d.pv.setLayoutMode(S.get('layout')); d.pv.setNight(S.get('night')); d.pv.scribble = S.get('scribble'); });
    renderTabs(); placePill(); wakeLock();
    if (toolbarKind) showToolbar(toolbarKind);
  } }] });
}

// ============================================================================ misc platform glue

let lock = null;
async function wakeLock() {
  try {
    if (S.get('keepOn') && !$('viewer').hidden && !document.hidden && 'wakeLock' in navigator) { if (!lock) lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => { lock = null; }); }
    else if (lock) { await lock.release(); lock = null; }
  } catch (_) {}
}

function keyboard(e) {
  if (e.target.closest && e.target.closest('input,textarea,select')) return;
  if ($('overlay').children.length) return;
  const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
  if (mod && k === 'o') { e.preventDefault(); pickPdfs(); return; }
  if ($('viewer').hidden || !cur) return;
  const pv = cur.pv;
  if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); }
  else if (mod && k === 'y') { e.preventDefault(); doRedo(); }
  else if (mod && k === 's') { e.preventDefault(); save(cur); }
  else if (mod && k === 'f') { e.preventDefault(); searchDialog(); }
  else if (mod && (k === '=' || k === '+')) { e.preventDefault(); pv.zoomTo(pv.zoom * 1.25, pv.W / 2, pv.H / 2); }
  else if (mod && k === '-') { e.preventDefault(); pv.zoomTo(pv.zoom / 1.25, pv.W / 2, pv.H / 2); }
  else if (mod && k === '0') { e.preventDefault(); pv.zoomTo(1, pv.W / 2, pv.H / 2); }
  else if (k === 'escape') exitModes();
  else if ((k === 'delete' || k === 'backspace') && pv.getSelection().length) removeAnnots(cur, pv.getSelection());
  else if (pv.layout !== LAYOUT.CONTINUOUS && (k === 'arrowright' || k === 'arrowleft' || k === 'pagedown' || k === 'pageup')) {
    const step = pv.layout === LAYOUT.TWO ? 2 : 1, fwd = k === 'arrowright' || k === 'pagedown';
    pv.goToPage(pv.currentPage() + (fwd ? step : -step));
  } else if (k === 'arrowdown' || k === 'arrowup' || k === 'pagedown' || k === 'pageup' || k === ' ') {
    e.preventDefault();
    const dy = (k === 'arrowdown' ? 60 : k === 'arrowup' ? -60 : (k === 'pageup' || (k === ' ' && e.shiftKey)) ? -pv.H * 0.9 : pv.H * 0.9);
    pv.animateTo(pv.sx, Math.max(0, pv.sy + dy), 160);
  } else if (k === 'home') pv.goToPage(0);
  else if (k === 'end') pv.goToPage(pv.count - 1);
}

function setup() {
  applyTheme();
  setupPill();
  setupNotePanel();
  $('btnOpen').onclick = pickPdfs;
  $('btnImages').onclick = () => $('fileImg').click();
  $('btnSettings').onclick = settingsDialog;
  $('btnClear').onclick = async () => {
    if (!await confirmBox('Clear history?', 'Removes all PDFs from the library except docked ones. Your notes are kept.', 'Clear')) return;
    for (const m of await store.listDocs()) if (!m.pinned && !m.note && !docs.find(d => d.id === m.id)) await store.removeDoc(m.id);
    renderHome();
  };
  $('btnHome').onclick = showHome;
  $('btnSearch').onclick = () => { if (mainDoc) focusDoc(mainDoc); searchDialog(); };
  $('btnNote').onclick = (e) => { const r = e.currentTarget.getBoundingClientRect(); notesMenu(r.right - 240, r.bottom + 4); };
  $('btnNewNote').onclick = newNoteFullScreen;
  $('btnNewNote2').onclick = newNoteFullScreen;
  $('btnMenu').onclick = (e) => { const r = e.currentTarget.getBoundingClientRect(); mainMenu(r.right - 240, r.bottom + 4); };
  $('filePdf').onchange = async (e) => { for (const f of [...e.target.files]) await openFile(f); e.target.value = ''; };
  $('fileImg').onchange = async (e) => {
    const files = [...e.target.files]; e.target.value = '';
    if (!files.length) return;
    try { busy(`Building PDF from ${files.length} image(s)…`); const bytes = await ops.imagesToPdf(files); unbusy(); await openFile(new File([bytes], 'Images.pdf', { type: 'application/pdf' })); } catch (err) { fail(err); }
  };
  $('fileMerge').onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f || !cur) return;
    const other = new Uint8Array(await f.arrayBuffer());
    runDocOp(cur, 'Merging…', b => ops.merge(b, other));
  };
  $('fileInsert').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f && cur) insertImageFile(f); };
  document.addEventListener('keydown', keyboard);
  addEventListener('resize', () => { placePill(); if (noteDoc && !notePanel.hidden) restoreNoteGeom(); if (toolbarKind) showToolbar(toolbarKind); if (cur) showItemBar(cur.pv.getSelection()); });

  // drag & drop PDFs anywhere (Mac)
  addEventListener('dragover', e => e.preventDefault());
  addEventListener('drop', async e => {
    e.preventDefault();
    for (const it of [...(e.dataTransfer.items || [])]) {
      if (it.kind !== 'file') continue;
      const h = it.getAsFileSystemHandle ? await it.getAsFileSystemHandle().catch(() => null) : null;
      const f = it.getAsFile();
      if (f && /pdf$/i.test(f.type || f.name)) await openFile(f, h && h.kind === 'file' ? h : null);
    }
  });
  // "Open with" when installed in Chrome/Edge on Mac
  if ('launchQueue' in window) launchQueue.setConsumer(async p => { for (const h of p.files || []) await openFile(await h.getFile(), h); });

  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
  renderHome();
}

setup();
window.__app = { docs: () => docs, cur: () => cur, mainDoc: () => mainDoc, noteDoc: () => noteDoc, openNote, closeNote, addNotePage, minimiseNote, openFile, save, flatBytes, store, ops, T, TOOL, MODE, enterEdit, addAnnots, Annot, doUndo, doRedo, runDocOp, setLayout };
