// PDF page view on a <canvas>: continuous / single / two-page layouts, flicker-free zoom
// (fixed base image per page + sharp "detail" patch of the visible area), finger / mouse /
// trackpad / Apple Pencil input, drawing tools, select & lasso move/resize, area selection.
import { Annot, T, distTo, eraseSplit } from './annot.js';

export const MODE = { VIEW: 0, DRAW: 1, SELECT: 2 };
export const TOOL = { ERASER: 100, TEXT: 101, MOVE: 102, LASSO: 103, LASER: 104 };
export const SEL = { RECT: 0, FREE: 1, OVAL: 2 };
export const LAYOUT = { CONTINUOUS: 0, SINGLE: 1, TWO: 2 };
export const MAX_ZOOM = 20;

const GAP = 10;
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const PIXEL_BUDGET = IS_IOS ? 26e6 : 70e6; // canvas memory is tight on iPad Safari

function freeCanvas(c) { if (c) { c.width = 0; c.height = 0; } }

// Pencil state shared by every view on screen (PDF + floating note), so a palm resting on one
// surface is rejected while the Pencil writes on the other.
const PEN = { down: new Set(), upAt: 0 };
const VIEWS = new Set();

export class PdfView {
  /** cb: callbacks object (see app.js) */
  constructor(host, cb) {
    this.host = host;
    this.cb = cb;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'pdfcanvas';
    host.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    // "wet ink" layer: the stroke being written, laser and eraser cursor are drawn here,
    // so the page underneath is never redrawn while the Pencil moves (no lag, no flicker).
    this.wet = document.createElement('canvas');
    this.wet.className = 'wetcanvas';
    host.appendChild(this.wet);
    this.wctx = this.wet.getContext('2d', { desynchronized: true }) || this.wet.getContext('2d');
    this.wetRaf = 0;
    this.predicted = [];
    this.ignored = new Set();          // palm / finger pointers rejected while the Pencil is down
    this.eraserMode = 'stroke';        // 'stroke' | 'precise'
    this.eraserSize = 14;              // screen px radius for the precision eraser
    this.laser = []; this.laserTip = null; this.laserMode = 'stay'; this.laserDur = 3.5;
    this.cursor = null;
    this.dpr = Math.max(1, window.devicePixelRatio || 1);
    this.W = 0; this.H = 0;

    this.pdf = null; this.gen = 0; this.count = 0;
    this.pw = []; this.ph = []; this.px = []; this.py = [];
    this.docW = 1; this.docH = 1; this.fs = 1; this.cellW = 1;
    this.layout = LAYOUT.CONTINUOUS;
    this.zoom = 1; this.sx = 0; this.sy = 0;

    this.pages = new Map();       // i -> PDFPageProxy promise
    this.base = new Map();        // i -> {c, gen}  (LRU by insertion order)
    this.details = new Map();     // i -> {c, reg, scale, gen}
    this.queue = []; this.pending = new Set(); this.busy = false;
    this.detailTimer = 0; this.detailToken = 0;
    this.vis = [];

    this.night = false; this.bg = '#dadada';
    this.annots = []; this.wm = null;
    this.mode = MODE.VIEW; this.tool = T.PEN; this.color = '#000000'; this.strokeW = 2;
    this.drawing = null;
    this.sel = []; this.dragBefore = null; this.dragMode = 0; this.lasso = null; this.lassoPage = 0;
    this.selShape = SEL.RECT; this.area = null; // {path:[x,y,...], bounds, done}
    this.scribble = true;
    this.penSeen = false;

    this.pointers = new Map(); this.gesture = null; this.pinch = null;
    this.anim = 0; this.reported = -1; this.lastPos = null; this.pendingRestore = null;
    this.lastTap = null; this.tapTimer = 0; this.lpTimer = 0;
    this.raf = 0;

    this.bindInput();
    VIEWS.add(this);
    this.ro = new ResizeObserver(() => this.onResize());
    this.ro.observe(host);
  }

  destroy() {
    VIEWS.delete(this);
    for (const [id, q] of this.pointers) if (q.type === 'pen') PEN.down.delete(id);
    this.ro.disconnect();
    this.trim();
    this.canvas.remove();
  }

  // ================================================================ document

  setDocument(pdf, w, h, keepStale) {
    const same = keepStale && w.length === this.count;
    this.pdf = pdf;
    this.gen++;
    this.pages.clear();
    if (!same) { for (const v of this.base.values()) freeCanvas(v.c); this.base.clear(); }
    for (const v of this.details.values()) freeCanvas(v.c);
    this.details.clear();
    this.queue = []; this.pending.clear();
    this.count = w.length; this.pw = w; this.ph = h;
    this.px = new Array(this.count).fill(0); this.py = new Array(this.count).fill(0);
    this.reported = -1;
    this.relayout();
    this.invalidate();
  }

  page(i) {
    let p = this.pages.get(i);
    if (!p) { p = this.pdf.getPage(i + 1); this.pages.set(i, p); }
    return p;
  }

  trim() {
    for (const v of this.base.values()) freeCanvas(v.c);
    for (const v of this.details.values()) freeCanvas(v.c);
    this.base.clear(); this.details.clear(); this.queue = []; this.pending.clear();
  }

  setLayoutMode(l) {
    if (l === this.layout) return;
    const p = this.count && this.W ? this.currentPage() : 0;
    this.layout = l; this.zoom = 1;
    this.details.clear();
    this.relayout();
    this.goToPage(p);
  }

  setNight(n) {
    this.night = n;
    this.canvas.style.filter = this.wet.style.filter = n ? 'invert(1) hue-rotate(180deg)' : '';
    this.invalidate();
  }

  setDarkUi(dark) { this.bg = dark ? '#121212' : '#dadada'; this.invalidate(); }

  setMode(m) {
    this.mode = m; this.drawing = null;
    if (!(m === MODE.DRAW && this.tool === TOOL.LASER)) this.clearLaser();
    if (m !== MODE.SELECT) this.clearArea();
    if (m !== MODE.DRAW || !this.isPick()) this.setSelection([]);
    this.invalidate();
  }

  setTool(t) {
    this.tool = t;
    if (t !== TOOL.LASER) this.clearLaser();
    if (!this.isPick()) this.setSelection([]);
    this.invalidate();
  }

  setSelShape(s) { this.selShape = s; this.clearArea(); }

  isPaged() { return this.layout !== LAYOUT.CONTINUOUS; }
  cells() { return this.layout === LAYOUT.TWO ? Math.ceil(this.count / 2) : this.count; }
  isPick() { return this.tool === TOOL.MOVE || this.tool === TOOL.LASSO; }
  isTapTool() { return this.mode === MODE.DRAW && this.tool === TOOL.TEXT; }

  // ================================================================ geometry

  onResize() {
    const r = this.host.getBoundingClientRect();
    const W = Math.round(r.width), H = Math.round(r.height);
    if (!W || !H) return;
    const keep = this.pendingRestore || this.lastPos;
    this.pendingRestore = null;
    this.dpr = Math.max(1, window.devicePixelRatio || 1);
    this.W = W; this.H = H;
    this.canvas.width = Math.round(W * this.dpr);
    this.canvas.height = Math.round(H * this.dpr);
    this.canvas.style.width = W + 'px';
    this.canvas.style.height = H + 'px';
    this.wet.width = this.canvas.width; this.wet.height = this.canvas.height;
    this.wet.style.width = W + 'px'; this.wet.style.height = H + 'px';
    for (const v of this.details.values()) freeCanvas(v.c);
    this.details.clear();
    this.relayout();
    if (keep && this.count) this.restore(keep[0], keep[1], keep[2]);
    this.draw();
  }

  relayout() {
    const { W, H } = this;
    if (!this.count || !W || !H) return;
    let maxW = 1, maxH = 1;
    for (let i = 0; i < this.count; i++) { maxW = Math.max(maxW, this.pw[i]); maxH = Math.max(maxH, this.ph[i]); }
    if (this.layout === LAYOUT.CONTINUOUS) {
      this.fs = W / maxW; this.docW = maxW;
      let y = GAP;
      for (let i = 0; i < this.count; i++) { this.px[i] = (maxW - this.pw[i]) / 2; this.py[i] = y; y += this.ph[i] + GAP; }
      this.docH = y;
    } else if (this.layout === LAYOUT.SINGLE) {
      this.fs = Math.min(W / (maxW + 2 * GAP), H / (maxH + 2 * GAP));
      this.cellW = W / this.fs;
      const cellH = H / this.fs;
      for (let i = 0; i < this.count; i++) { this.px[i] = i * this.cellW + (this.cellW - this.pw[i]) / 2; this.py[i] = (cellH - this.ph[i]) / 2; }
      this.docW = this.count * this.cellW; this.docH = cellH;
    } else {
      this.fs = Math.min(W / (2 * maxW + 3 * GAP), H / (maxH + 2 * GAP));
      this.cellW = W / this.fs;
      const cellH = H / this.fs;
      for (let i = 0; i < this.count; i++) {
        const mid = Math.floor(i / 2) * this.cellW + this.cellW / 2;
        if (i % 2 === 0) this.px[i] = i === this.count - 1 ? mid - this.pw[i] / 2 : mid - GAP / 2 - this.pw[i];
        else this.px[i] = mid + GAP / 2;
        this.py[i] = (cellH - this.ph[i]) / 2;
      }
      this.docW = this.cells() * this.cellW; this.docH = cellH;
    }
    this.zoom = Math.max(this.minZoom(), this.zoom);
    this.clamp();
  }

  minZoom() { return this.isPaged() ? 1 : 0.5; }
  scale() { return this.fs * this.zoom; }
  ox(s) { const c = this.docW * s; return c < this.W ? (this.W - c) / 2 : 0; }
  oy(s) { const c = this.docH * s; return c < this.H ? (this.H - c) / 2 : 0; }

  clamp() {
    const s = this.scale(), cw = this.docW * s, ch = this.docH * s;
    this.sx = cw <= this.W ? 0 : Math.max(0, Math.min(this.sx, cw - this.W));
    this.sy = ch <= this.H ? 0 : Math.max(0, Math.min(this.sy, ch - this.H));
  }

  left(i, s) { return this.ox(s) + this.px[i] * s - this.sx; }
  top(i, s) { return this.oy(s) + this.py[i] * s - this.sy; }
  pageRect(i, s) { const l = this.left(i, s), t = this.top(i, s); return { l, t, r: l + this.pw[i] * s, b: t + this.ph[i] * s }; }

  pageAtScreen(x, y) {
    if (!this.count) return -1;
    const s = this.scale();
    let best = 0, bestD = Infinity;
    const [from, to] = this.isPaged() ? [0, this.count - 1] : [Math.max(0, this.pageAtDocY((y + this.sy - this.oy(s)) / s) - 1), Math.min(this.count - 1, this.pageAtDocY((y + this.sy - this.oy(s)) / s) + 1)];
    for (let i = from; i <= to; i++) {
      const l = this.left(i, s), t = this.top(i, s), r = l + this.pw[i] * s, b = t + this.ph[i] * s;
      const dx = x < l ? l - x : x > r ? x - r : 0, dy = y < t ? t - y : y > b ? y - b : 0;
      const d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; best = i; if (!d) break; }
    }
    return best;
  }

  toPage(p, x, y) { const s = this.scale(); return [(x - this.left(p, s)) / s, (y - this.top(p, s)) / s]; }

  zoomTo(z, fx, fy) {
    z = Math.max(this.minZoom(), Math.min(MAX_ZOOM, z));
    const s0 = this.scale(), dX = (fx + this.sx - this.ox(s0)) / s0, dY = (fy + this.sy - this.oy(s0)) / s0;
    this.zoom = z;
    const s1 = this.scale();
    this.sx = dX * s1 + this.ox(s1) - fx;
    this.sy = dY * s1 + this.oy(s1) - fy;
    this.clamp();
    this.invalidate();
  }

  pageAtDocY(y) {
    let lo = 0, hi = this.count - 1, ans = 0;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (this.py[m] <= y) { ans = m; lo = m + 1; } else hi = m - 1; }
    return ans;
  }

  currentPage() { return this.count ? this.pageAtScreen(this.W / 2, this.H / 2) : 0; }

  getPosition() {
    if (!this.count || !this.W) return this.lastPos || [0, 0, 1];
    if (this.isPaged()) return [this.currentPage(), 0, this.zoom];
    const s = this.scale(), dy = (this.sy - this.oy(s)) / s, p = this.pageAtDocY(dy);
    return [p, Math.max(0, Math.min(1, (dy - this.py[p]) / (this.ph[p] + GAP))), this.zoom];
  }

  restore(page, frac, z) {
    if (!this.count || !this.W) { this.pendingRestore = [page, frac, z]; return; }
    page = Math.max(0, Math.min(this.count - 1, page));
    this.zoom = Math.max(this.minZoom(), Math.min(MAX_ZOOM, z || 1));
    if (this.isPaged()) { this.zoom = 1; this.goToPage(page); return; }
    this.sy = (this.py[page] + frac * (this.ph[page] + GAP)) * this.scale();
    this.clamp();
    this.invalidate();
  }

  goToPage(page) {
    if (!this.count) return;
    page = Math.max(0, Math.min(this.count - 1, page));
    if (!this.W) { this.pendingRestore = [page, 0, this.zoom]; return; }
    this.stopAnim();
    const s = this.scale();
    if (this.isPaged()) { this.sx = (this.layout === LAYOUT.TWO ? Math.floor(page / 2) : page) * this.cellW * s; this.sy = 0; }
    else this.sy = (this.py[page] - GAP / 2) * s;
    this.clamp();
    this.invalidate();
  }

  // ---------------------------------------------------------------- animation (fling / snap)

  stopAnim() { if (this.anim) cancelAnimationFrame(this.anim); this.anim = 0; }

  animateTo(tx, ty, dur = 240) {
    this.stopAnim();
    const x0 = this.sx, y0 = this.sy, t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 3);
      this.sx = x0 + (tx - x0) * e; this.sy = y0 + (ty - y0) * e;
      this.clamp(); this.draw();
      this.anim = k < 1 ? requestAnimationFrame(step) : 0;
      if (!this.anim) this.invalidate();
    };
    this.anim = requestAnimationFrame(step);
  }

  fling(vx, vy) { // px per ms
    if (this.isPaged() && this.zoom < 1.02) {
      const cw = this.cellW * this.scale(), base = this.sx / cw;
      let c = Math.abs(vx) < 0.2 ? Math.round(base) : vx < 0 ? Math.floor(base) + 1 : Math.ceil(base) - 1;
      c = Math.max(0, Math.min(this.cells() - 1, c));
      this.animateTo(c * cw, this.sy);
      return;
    }
    this.stopAnim();
    let last = performance.now();
    const step = (t) => {
      const dt = Math.min(40, t - last); last = t;
      this.sx -= vx * dt; this.sy -= vy * dt;
      const f = Math.pow(0.995, dt);
      vx *= f; vy *= f;
      const bx = this.sx, by = this.sy;
      this.clamp();
      if (bx !== this.sx) vx = 0;
      if (by !== this.sy) vy = 0;
      this.draw();
      this.anim = Math.hypot(vx, vy) > 0.02 ? requestAnimationFrame(step) : 0;
      if (!this.anim) this.invalidate();
    };
    this.anim = requestAnimationFrame(step);
  }

  snapIfPaged() {
    if (!this.isPaged() || this.zoom > 1.02 || !this.count) return;
    const cw = this.cellW * this.scale(), c = Math.max(0, Math.min(this.cells() - 1, Math.round(this.sx / cw)));
    if (Math.abs(c * cw - this.sx) > 1) this.animateTo(c * cw, this.sy, 220);
  }

  // ================================================================ rendering

  invalidate() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.draw(); });
  }

  baseTarget(i) {
    const w = this.pw[i] * this.fs * this.dpr, h = this.ph[i] * this.fs * this.dpr;
    const k = Math.min(1, 2560 / Math.max(w, h), Math.sqrt(4.5e6 / Math.max(1, w * h)));
    return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
  }

  ensureBase(i) {
    if (i < 0 || i >= this.count) return;
    const [tw] = this.baseTarget(i), b = this.base.get(i);
    if (b && b.gen === this.gen && Math.abs(b.c.width - tw) <= tw * 0.15) {
      this.base.delete(i); this.base.set(i, b); // LRU touch
      return;
    }
    this.enqueue({ kind: 'base', i, gen: this.gen });
  }

  enqueue(job) {
    const key = job.kind + job.i;
    if (this.pending.has(key)) return;
    this.pending.add(key);
    if (job.kind === 'base') this.queue.unshift(job); else this.queue.push(job);
    this.pump();
  }

  async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        this.pending.delete(job.kind + job.i);
        if (job.gen !== this.gen || !this.pdf) continue;
        if (job.kind === 'base') {
          if (!this.vis.length || job.i < this.vis[0] - 1 || job.i > this.vis[this.vis.length - 1] + 1) continue;
          await this.renderBase(job.i, job.gen);
        } else {
          if (job.tok !== this.detailToken) continue;
          await this.renderDetail(job);
        }
      }
    } catch (e) { console.warn(e); }
    this.busy = false;
  }

  async renderBase(i, gen) {
    const [tw, th] = this.baseTarget(i);
    const c = document.createElement('canvas');
    c.width = tw; c.height = th;
    const x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, tw, th);
    try {
      const page = await this.page(i);
      const vp = page.getViewport({ scale: tw / this.pw[i] });
      await page.render({ canvas: c, viewport: vp }).promise;
    } catch (e) { if (gen === this.gen) console.warn('render', i, e); }
    if (gen !== this.gen) { freeCanvas(c); return; }
    const old = this.base.get(i);
    this.base.delete(i);
    if (old) freeCanvas(old.c);
    this.base.set(i, { c, gen });
    this.evict();
    this.invalidate();
  }

  evict() {
    let px = 0;
    for (const v of this.base.values()) px += v.c.width * v.c.height;
    for (const v of this.details.values()) px += v.c.width * v.c.height;
    const visible = new Set(this.vis);
    for (const [k, v] of this.base) {
      if (px <= PIXEL_BUDGET) break;
      if (visible.has(k)) continue;
      px -= v.c.width * v.c.height;
      freeCanvas(v.c);
      this.base.delete(k);
    }
  }

  visibleRegion(i, s) {
    const l = this.left(i, s), t = this.top(i, s), r = l + this.pw[i] * s, b = t + this.ph[i] * s;
    const vl = Math.max(0, l), vt = Math.max(0, t), vr = Math.min(this.W, r), vb = Math.min(this.H, b);
    if (vr <= vl || vb <= vt) return null;
    return { l: (vl - l) / s, t: (vt - t) / s, r: (vr - l) / s, b: (vb - t) / s };
  }

  needsDetail(i, s) {
    if (this.zoom <= 1.15) return false;
    const reg = this.visibleRegion(i, s);
    if (!reg) return false;
    const d = this.details.get(i);
    return !d || d.gen !== this.gen || Math.abs(d.scale - s) / s > 0.05 ||
      reg.l < d.reg.l - 0.5 || reg.t < d.reg.t - 0.5 || reg.r > d.reg.r + 0.5 || reg.b > d.reg.b + 0.5;
  }

  requestDetails() {
    if (!this.pdf || this.pinch || this.anim) return;
    const tok = ++this.detailToken, s = this.scale();
    for (const i of this.vis) {
      if (!this.needsDetail(i, s)) continue;
      const reg = this.visibleRegion(i, s);
      if (!reg) continue;
      let bw = (reg.r - reg.l) * s * this.dpr, bh = (reg.b - reg.t) * s * this.dpr;
      const k = Math.min(1, 4096 / bw, 4096 / bh, Math.sqrt(16e6 / (bw * bh)));
      bw = Math.max(1, Math.ceil(bw * k)); bh = Math.max(1, Math.ceil(bh * k));
      this.pending.delete('detail' + i);
      this.enqueue({ kind: 'detail', i, gen: this.gen, tok, reg, s, bw, bh });
    }
  }

  async renderDetail(job) {
    const { i, reg, s, bw, bh, gen } = job;
    const c = document.createElement('canvas');
    c.width = bw; c.height = bh;
    const x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, bw, bh);
    try {
      const page = await this.page(i);
      const k = bw / (reg.r - reg.l);
      const vp = page.getViewport({ scale: k, offsetX: -reg.l * k, offsetY: -reg.t * k });
      await page.render({ canvas: c, viewport: vp }).promise;
    } catch (e) { freeCanvas(c); return; }
    if (gen !== this.gen || this.zoom <= 1.05) { freeCanvas(c); return; }
    const old = this.details.get(i);
    if (old) freeCanvas(old.c);
    this.details.set(i, { c, reg, scale: s, gen });
    this.invalidate();
  }

  collectVisible() {
    const s = this.scale();
    this.vis = [];
    let from = 0, to = this.count - 1;
    if (!this.isPaged()) {
      from = Math.max(0, this.pageAtDocY((this.sy - this.oy(s)) / s));
      to = Math.min(this.count - 1, this.pageAtDocY((this.sy + this.H - this.oy(s)) / s));
    }
    for (let i = from; i <= to; i++) {
      const l = this.left(i, s), t = this.top(i, s);
      if (l > this.W || t > this.H || l + this.pw[i] * s < 0 || t + this.ph[i] * s < 0) continue;
      this.vis.push(i);
    }
  }

  draw() {
    const ctx = this.ctx, d = this.dpr;
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.fillStyle = this.night ? '#ededed' : this.bg;
    ctx.fillRect(0, 0, this.W, this.H);
    if (!this.count || !this.W) return;
    this.sel = this.sel.filter(a => this.annots.includes(a));
    this.collectVisible();
    this.drawPages(ctx, true);

    if (this.area && this.area.path.length >= 4) this.strokePath(ctx, this.area.path, !!this.area.done);
    if (this.lasso && this.lasso.length >= 4) this.strokePath(ctx, this.lasso, false);
    if (this.sel.length && this.mode === MODE.DRAW && this.isPick()) {
      const r = this.selScreenRect();
      this.drawHandles(ctx, r);
      this.cb.onSelectionFrame && this.cb.onSelectionFrame(r);
    }

    for (const k of [...this.details.keys()]) {
      if (this.zoom <= 1.05 || !this.vis.includes(k)) { freeCanvas(this.details.get(k).c); this.details.delete(k); }
    }
    if (this.zoom > 1.15 && !this.pinch && !this.anim) {
      const s = this.scale();
      if (this.vis.some(i => this.needsDetail(i, s))) {
        clearTimeout(this.detailTimer);
        this.detailTimer = setTimeout(() => this.requestDetails(), 140);
      }
    }
    this.drawWet();
    this.lastPos = this.getPosition();
    const cp = this.currentPage();
    if (cp !== this.reported) { this.reported = cp; this.cb.onPageChanged && this.cb.onPageChanged(cp, this.count); }
  }

  drawPages(ctx, requestRenders) {
    const s = this.scale();
    for (const i of this.vis) {
      const r = this.pageRect(i, s), w = r.r - r.l, h = r.b - r.t;
      ctx.fillStyle = 'rgba(0,0,0,0.13)';
      ctx.fillRect(r.l + 2, r.t + 3, w, h);
      ctx.fillStyle = '#fff';
      ctx.fillRect(r.l, r.t, w, h);
      const b = this.base.get(i);
      if (b) ctx.drawImage(b.c, r.l, r.t, w, h);
      const dt = this.details.get(i);
      if (dt && dt.gen === this.gen) {
        ctx.drawImage(dt.c, r.l + dt.reg.l * s, r.t + dt.reg.t * s, (dt.reg.r - dt.reg.l) * s, (dt.reg.b - dt.reg.t) * s);
      }
      ctx.save();
      ctx.beginPath(); ctx.rect(r.l, r.t, w, h); ctx.clip();
      ctx.translate(r.l, r.t); ctx.scale(s, s);
      if (this.wm) this.wm.draw(ctx, this.pw[i], this.ph[i]);
      const repaint = () => this.invalidate();
      for (const a of this.annots) if (a.page === i) a.draw(ctx, repaint);
      ctx.restore();
      if (requestRenders) this.ensureBase(i);
    }
    if (requestRenders && this.vis.length) {
      const a = this.vis[0] - 1, z = this.vis[this.vis.length - 1] + 1;
      if (a >= 0 && !this.base.has(a)) this.ensureBase(a);
      if (z < this.count && !this.base.has(z)) this.ensureBase(z);
    }
  }

  strokePath(ctx, p, closed) {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(p[0], p[1]);
    for (let i = 2; i + 1 < p.length; i += 2) ctx.lineTo(p[i], p[i + 1]);
    if (closed) ctx.closePath();
    ctx.fillStyle = 'rgba(33,150,243,0.2)';
    ctx.fill();
    ctx.setLineDash([7, 4]);
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#2196f3';
    ctx.stroke();
    ctx.restore();
  }

  drawHandles(ctx, r0) {
    const r = { l: r0.l - 4, t: r0.t - 4, r: r0.r + 4, b: r0.b + 4 };
    ctx.save();
    ctx.setLineDash([7, 4]);
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#2196f3';
    ctx.strokeRect(r.l, r.t, r.r - r.l, r.b - r.t);
    ctx.setLineDash([]);
    for (const [x, y] of [[r.l, r.t], [r.r, r.t], [r.r, r.b], [r.l, r.b]]) {
      ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI * 2);
      ctx.fillStyle = '#fff'; ctx.fill(); ctx.stroke();
    }
    ctx.restore();
  }

  // ================================================================ input

  bindInput() {
    const c = this.canvas;
    c.addEventListener('pointerdown', e => this.onDown(e));
    c.addEventListener('pointermove', e => this.onMove(e));
    c.addEventListener('pointerup', e => this.onUp(e));
    c.addEventListener('pointercancel', e => this.onUp(e, true));
    // a lost pointer must never stay "down" (a stuck Pencil would block every finger afterwards)
    c.addEventListener('lostpointercapture', e => { if (this.pointers.has(e.pointerId)) this.onUp(e, true); });
    window.addEventListener('pointerup', e => { if (this.pointers.has(e.pointerId)) this.onUp(e); });
    c.addEventListener('wheel', e => this.onWheel(e), { passive: false });
    // iOS: stop Safari's own scroll / magnifier / double-tap zoom from interfering with the Pencil
    const stop = (e) => { if (e.cancelable) e.preventDefault(); };
    c.addEventListener('touchstart', stop, { passive: false });
    c.addEventListener('touchmove', stop, { passive: false });
    c.addEventListener('touchend', stop, { passive: false });
    c.addEventListener('contextmenu', e => {
      e.preventDefault();
      const p = this.local(e);
      if (this.mode === MODE.VIEW || this.isPick()) this.cb.onLongPress && this.cb.onLongPress(p[0], p[1], this.hitAt(p[0], p[1]), e.clientX, e.clientY);
    });
    // Safari trackpad pinch (Mac) & stop page zoom on iPad
    let g0 = 1;
    c.addEventListener('gesturestart', e => { e.preventDefault(); g0 = this.zoom; });
    c.addEventListener('gesturechange', e => {
      e.preventDefault();
      if (this.pointers.size) return; // touch pinch is handled by pointer events
      const p = this.local(e);
      this.zoomTo(g0 * e.scale, p[0], p[1]);
    });
    c.addEventListener('gestureend', e => { e.preventDefault(); this.snapIfPaged(); this.invalidate(); });
  }

  local(e) {
    const r = this.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  onWheel(e) {
    e.preventDefault();
    this.stopAnim();
    const [x, y] = this.local(e);
    const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.H : 1;
    if (e.ctrlKey || e.metaKey) { this.zoomTo(this.zoom * Math.exp(-e.deltaY * k * 0.01), x, y); this.cb.onUserActivity && this.cb.onUserActivity(); return; }
    if (this.isPaged() && this.zoom < 1.02) {
      this.wheelAcc = (this.wheelAcc || 0) + (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * k;
      clearTimeout(this.wheelT);
      this.wheelT = setTimeout(() => { this.wheelAcc = 0; }, 250);
      if (Math.abs(this.wheelAcc) > 60 && !this.anim) {
        const cw = this.cellW * this.scale();
        const c = Math.max(0, Math.min(this.cells() - 1, Math.round(this.sx / cw) + (this.wheelAcc > 0 ? 1 : -1)));
        this.wheelAcc = 0;
        this.animateTo(c * cw, this.sy, 220);
      }
      return;
    }
    this.sx += e.deltaX * k; this.sy += e.deltaY * k;
    this.clamp(); this.invalidate();
  }

  penDown() { return PEN.down.size > 0; }

  /** The Pencil just landed (here or on another view): resting hand contacts are palms. */
  dropTouches() {
    for (const [id, p] of [...this.pointers]) {
      if (p.type !== 'touch') continue;
      this.ignored.add(id);
      this.pointers.delete(id);
    }
    if (this.pinch) { this.pinch = null; }
    if (this.gesture && this.gesture.type === 'touch') {
      // undo any nudge a resting hand gave the page just before the Pencil landed
      const g0 = this.gesture;
      if (g0.kind === 'pan' && performance.now() - g0.t0 < 3000 && this.zoom === g0.zoom0) { this.sx = g0.sx0; this.sy = g0.sy0; this.clamp(); this.invalidate(); }
      this.cancelGesture();
    }
  }

  onDown(e) {
    e.preventDefault();
    const [x, y] = this.local(e);
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // ---- palm rejection: while the Pencil is on the glass, every finger/palm contact is ignored,
    // and a palm that was already resting is dropped the moment the Pencil lands.
    // A touch that lands while the Pencil is down (or within 250 ms of lifting it between words) is the palm.
    // Fingers are never rejected by contact size: iPadOS reports ordinary fingertips as ~40-60 px wide.
    if (e.pointerType === 'touch' && (this.penDown() || performance.now() - PEN.upAt < 250)) { this.ignored.add(e.pointerId); return; }
    if (e.pointerType === 'pen') {
      this.penSeen = true;
      PEN.down.add(e.pointerId);
      for (const v of VIEWS) { v.penSeen = true; v.dropTouches(); }
    }
    try { this.canvas.setPointerCapture(e.pointerId); } catch (_) {}
    this.stopAnim();
    this.pointers.set(e.pointerId, { x, y, type: e.pointerType });
    this.cb.onUserActivity && this.cb.onUserActivity();

    if (this.pointers.size === 2) { this.cancelGesture(); this.startPinch(); return; }
    if (this.pointers.size > 2) return;

    // With an Apple Pencil in use, fingers scroll and the Pencil writes.
    const fingerPans = this.penSeen && e.pointerType === 'touch' && this.mode !== MODE.VIEW;
    const g = { id: e.pointerId, type: e.pointerType, x0: x, y0: y, x, y, t0: performance.now(), moved: false, samples: [[performance.now(), x, y]], sx0: this.sx, sy0: this.sy, zoom0: this.zoom };
    const barrelEraser = e.pointerType === 'pen' && (e.buttons & 32); // Surface-style pen eraser end
    if (barrelEraser && this.mode !== MODE.SELECT) {
      g.kind = 'erase';
      this.eraseDown(x, y);
    } else if (this.mode === MODE.VIEW || fingerPans || this.isTapTool()) {
      g.kind = 'pan';
      if (this.mode === MODE.VIEW) {
        clearTimeout(this.lpTimer);
        this.lpTimer = setTimeout(() => {
          if (this.gesture === g && !g.moved) {
            g.kind = 'none';
            const r = this.canvas.getBoundingClientRect();
            this.cb.onLongPress && this.cb.onLongPress(x, y, this.hitAt(x, y), x + r.left, y + r.top);
          }
        }, 520);
      }
    } else if (this.mode === MODE.SELECT) {
      g.kind = 'area';
      this.clearArea();
      this.area = { path: [x, y], x0: x, y0: y, done: false };
    } else if (this.isPick()) {
      g.kind = 'pick';
      this.pickDown(x, y);
      if (this.dragMode === 3) g.kind = 'pan';
    } else if (this.tool === TOOL.ERASER) {
      g.kind = 'erase';
      this.eraseDown(x, y);
    } else if (this.tool === TOOL.LASER) {
      g.kind = 'laser';
      this.laserDown(x, y);
    } else {
      g.kind = 'draw';
      this.drawDown(x, y, e);
    }
    this.gesture = g;
  }

  onMove(e) {
    if (this.ignored.has(e.pointerId)) return;
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    const [x, y] = this.local(e);
    p.x = x; p.y = y;
    if (this.pinch) { this.updatePinch(); return; }
    const g = this.gesture;
    if (!g || g.id !== e.pointerId) return;
    const dx = x - g.x, dy = y - g.y;
    if (!g.moved && Math.hypot(x - g.x0, y - g.y0) > (e.pointerType === 'touch' ? 8 : 4)) { g.moved = true; clearTimeout(this.lpTimer); }
    g.x = x; g.y = y;
    g.samples.push([performance.now(), x, y]);
    if (g.samples.length > 6) g.samples.shift();
    switch (g.kind) {
      case 'pan':
        if (g.moved) { this.sx -= dx; this.sy -= dy; this.clamp(); this.invalidate(); }
        break;
      case 'area': this.areaMove(x, y); break;
      case 'pick': this.pickMove(x, y); break;
      case 'draw': {
        // every hardware sample (up to 240 Hz on Apple Pencil), not just one per frame
        let evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
        if (!evs.length) evs = [e];
        for (const ev of evs) { const q = this.local(ev); this.drawMove(q[0], q[1], ev); }
        // where the Pencil is about to be (shown only on the wet layer, replaced next frame)
        this.predicted = [];
        if (e.getPredictedEvents) for (const ev of e.getPredictedEvents()) this.predicted.push(this.local(ev));
        this.invalidateWet();
        break;
      }
      case 'erase': this.eraseMove(x, y); break;
      case 'laser': this.laserMove(x, y); break;
    }
  }

  onUp(e, cancel) {
    if (this.ignored.has(e.pointerId)) { this.ignored.delete(e.pointerId); return; }
    if (!this.pointers.has(e.pointerId)) return;
    if (this.pointers.get(e.pointerId).type === 'pen') { PEN.down.delete(e.pointerId); PEN.upAt = performance.now(); }
    this.pointers.delete(e.pointerId);
    clearTimeout(this.lpTimer);
    if (this.pinch) {
      if (this.pointers.size < 2) {
        this.pinch = null;
        this.gesture = null;
        this.snapIfPaged();
        this.invalidate();
      }
      return;
    }
    const g = this.gesture;
    this.gesture = null;
    if (!g || g.id !== e.pointerId) return;
    const [x, y] = this.local(e);
    switch (g.kind) {
      case 'pan': {
        if (!g.moved && !cancel) { this.onTap(x, y); return; }
        const s0 = g.samples[0], s1 = g.samples[g.samples.length - 1], dt = s1[0] - s0[0];
        if (dt > 0 && dt < 120 && performance.now() - s1[0] < 60) this.fling((s1[1] - s0[1]) / dt, (s1[2] - s0[2]) / dt);
        else this.snapIfPaged();
        break;
      }
      case 'area': this.areaUp(x, y); break;
      case 'pick': this.pickUp(); break;
      // iPadOS sometimes cancels a Pencil stroke mid-way (palm, edge gesture): keep what was written
      case 'draw': this.drawUp(); break;
      case 'erase': this.eraseUp(); break;
      case 'laser': this.laserUp(); break;
    }
  }

  cancelGesture() {
    const g = this.gesture;
    clearTimeout(this.lpTimer);
    if (g) {
      if (g.kind === 'draw') { if (g.type === 'pen') this.drawUp(); else { this.drawing = null; this.invalidateWet(); } }
      if (g.kind === 'erase') this.eraseUp();
      if (g.kind === 'laser') this.laserUp();
      if (g.kind === 'area' && this.area && !this.area.done) this.clearArea();
      if (g.kind === 'pick') {
        if (this.dragMode === 1 || this.dragMode === 2) this.finishDrag();
        this.lasso = null; this.dragMode = 0;
      }
    }
    this.gesture = null;
    this.invalidate();
  }

  startPinch() {
    const [a, b] = [...this.pointers.values()];
    this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
    if (this.area && this.area.done) this.clearArea();
  }

  updatePinch() {
    const [a, b] = [...this.pointers.values()];
    if (!a || !b) return;
    const d = Math.hypot(a.x - b.x, a.y - b.y) || 1, cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    this.zoomTo(this.zoom * d / this.pinch.d, cx, cy);
    this.sx += this.pinch.cx - cx; this.sy += this.pinch.cy - cy;
    this.clamp();
    this.pinch.d = d; this.pinch.cx = cx; this.pinch.cy = cy;
    this.invalidate();
  }

  onTap(x, y) {
    if (this.isTapTool()) { this.tapTool(x, y); return; }
    if (this.mode === MODE.DRAW && this.isPick()) { this.setSelection([]); return; }
    const now = performance.now();
    if (this.lastTap && now - this.lastTap.t < 300 && Math.hypot(x - this.lastTap.x, y - this.lastTap.y) < 30) {
      clearTimeout(this.tapTimer);
      this.lastTap = null;
      if (this.mode === MODE.VIEW) {
        this.zoomTo(this.zoom < 1.6 ? 2.5 : 1, x, y);
        if (this.zoom < 1.02) this.snapIfPaged();
      }
      return;
    }
    this.lastTap = { t: now, x, y };
    clearTimeout(this.tapTimer);
    this.tapTimer = setTimeout(() => { this.lastTap = null; if (this.mode === MODE.VIEW) this.cb.onSingleTap && this.cb.onSingleTap(); }, 300);
  }

  tapTool(x, y) {
    const p = this.pageAtScreen(x, y);
    if (p < 0) return;
    const [qx, qy] = this.toPage(p, x, y);
    if (this.tool === TOOL.TEXT) this.cb.onTextAt(p, qx, qy);
    else this.cb.onEraseAt(p, qx, qy);
  }

  // ---------------------------------------------------------------- drawing

  /** Pen pressure: real Apple Pencil pressure, or a gentle speed-based taper for finger / mouse. */
  pressureOf(ev, x, y) {
    if (ev && ev.pointerType === 'pen' && ev.pressure > 0) return Math.min(1, ev.pressure);
    const now = performance.now(), last = this.lastPt;
    if (!last) return 0.5;
    const v = Math.hypot(x - last[0], y - last[1]) / Math.max(1, now - last[2]); // px per ms
    return Math.max(0.3, Math.min(0.62, 0.62 - v * 0.08));
  }

  drawDown(x, y, ev) {
    const p = this.pageAtScreen(x, y);
    if (p < 0) return;
    const [qx, qy] = this.toPage(p, x, y);
    const a = new Annot(this.tool === T.WHITEOUT ? T.RECT : this.tool, p);
    a.color = this.tool === T.WHITEOUT ? '#9e9e9e' : this.color;
    a.width = this.tool === T.HIGHLIGHT ? this.strokeW * 6 : this.strokeW;
    this.realPressure = !!(ev && ev.pointerType === 'pen' && ev.pressure > 0);
    this.lastPt = [x, y, performance.now()];
    if (a.type === T.PEN) {
      a.pr = [];
      const pr = this.pressureOf(ev, x, y);
      this.prSmooth = pr;
      a.add(qx, qy, pr); a.add(qx, qy, pr);
    } else { a.add(qx, qy); a.add(qx, qy); }
    this.drawing = a;
    this.predicted = [];
    this.invalidateWet();
  }

  drawMove(x, y, ev) {
    const a = this.drawing;
    if (!a) return;
    if (a.isTwoPoint()) { const [qx, qy] = this.toPage(a.page, x, y); a.setEnd(qx, qy); this.invalidateWet(); return; }
    this.tail = [x, y];
    const last = this.lastPt;
    // keep ~1 screen px between stored points (denser only adds noise, never detail)
    if (last && Math.hypot(x - last[0], y - last[1]) < 1) return;
    const [qx, qy] = this.toPage(a.page, x, y);
    if (a.type === T.PEN) {
      const raw = this.pressureOf(ev, x, y);
      this.prSmooth = this.prSmooth * 0.7 + raw * 0.3; // pressure changes gradually, so the edge stays clean
      if (a.pts.length === 4 && a.pts[0] === a.pts[2] && a.pts[1] === a.pts[3]) { a.pts.length = 2; a.pr.length = 1; }
      a.add(qx, qy, this.prSmooth);
    } else a.add(qx, qy);
    this.lastPt = [x, y, performance.now()];
  }

  drawUp() {
    let a = this.drawing;
    this.drawing = null;
    this.predicted = [];
    this.lastPt = null;
    if (!a) { this.invalidateWet(); return; }
    // the stroke ends exactly where the Pencil lifted, even if that last move was under 1 px
    if (this.tail && (a.type === T.PEN || a.type === T.HIGHLIGHT) && this.lastPt && (this.tail[0] !== this.lastPt[0] || this.tail[1] !== this.lastPt[1])) {
      const [ex, ey] = this.toPage(a.page, this.tail[0], this.tail[1]);
      if (a.type === T.PEN) a.add(ex, ey, a.pr[a.pr.length - 1]); else a.add(ex, ey);
    }
    this.tail = null;
    if (a.type === T.PEN && !this.realPressure && a.pr && a.pr.length > 6) {
      // natural taper at both ends for finger / mouse writing
      const n = a.pr.length, k = [0.55, 0.7, 0.85];
      for (let i = 0; i < 3; i++) { a.pr[i] *= k[i]; a.pr[n - 1 - i] *= k[i]; }
      a.invalidate();
    }
    if (this.tool === T.WHITEOUT && a.pts.length >= 4) {
      const [x0, y0, x1, y1] = a.pts, l = Math.min(x0, x1), t = Math.min(y0, y1), r = Math.max(x0, x1), b = Math.max(y0, y1);
      const w = new Annot(T.WHITEOUT, a.page);
      w.width = 0; w.pts = [l, t, r, t, r, b, l, b];
      a = w;
    }
    if (a.valid()) {
      if (this.scribble && a.isScribble() && this.cb.onScribble && this.cb.onScribble(a)) { this.invalidate(); return; }
      this.cb.onAnnotFinished(a);
    }
    this.invalidate();
  }

  // ---------------------------------------------------------------- wet layer (live stroke, laser, eraser cursor)

  invalidateWet() {
    if (this.wetRaf) return;
    this.wetRaf = requestAnimationFrame(() => { this.wetRaf = 0; this.drawWet(); });
  }

  drawWet() {
    const ctx = this.wctx, d = this.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.wet.width, this.wet.height);
    if (!this.count || !this.W) return;
    ctx.setTransform(d, 0, 0, d, 0, 0);
    const s = this.scale();
    const a = this.drawing;
    if (a) {
      const l = this.left(a.page, s), t = this.top(a.page, s);
      ctx.save();
      ctx.translate(l, t); ctx.scale(s, s);
      if (this.predicted.length && a.type === T.PEN) {
        const tmp = a.copy();
        const last = tmp.pr[tmp.pr.length - 1];
        for (const [px, py] of this.predicted) { const [qx, qy] = this.toPage(a.page, px, py); tmp.add(qx, qy, last); }
        tmp.draw(ctx);
      } else a.draw(ctx);
      ctx.restore();
    }
    // laser trails (page coordinates, so they stay on the content while scrolling)
    if (this.laser.length) {
      const now = performance.now();
      let animating = false;
      this.laser = this.laser.filter(L => {
        // 'stay': solid for the set time, then a short fade.  'blink': flashes on/off for the set time.
        let alpha = 1;
        if (L.end) {
          const age = (now - L.end) / 1000;
          if (age > this.laserDur) alpha = 1 - (age - this.laserDur) / 0.4;
          if (alpha <= 0) return false;
          if (this.laserMode === 'blink' && age <= this.laserDur && Math.floor(age / 0.35) % 2 === 1) alpha = 0;
          animating = true;
        }
        if (alpha === 0) return true;
        const pl = this.left(L.page, s), pt = this.top(L.page, s), p = L.pts;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.lineCap = ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(pl + p[0] * s, pt + p[1] * s);
        for (let i = 2; i + 1 < p.length; i += 2) ctx.lineTo(pl + p[i] * s, pt + p[i + 1] * s);
        if (p.length === 2) ctx.lineTo(pl + p[0] * s + 0.1, pt + p[1] * s);
        ctx.shadowColor = 'rgba(255,0,0,0.95)'; ctx.shadowBlur = 14;
        ctx.strokeStyle = 'rgba(255,40,40,0.95)'; ctx.lineWidth = 5; ctx.stroke();
        ctx.shadowBlur = 0; ctx.strokeStyle = 'rgba(255,225,225,0.95)'; ctx.lineWidth = 1.6; ctx.stroke();
        ctx.restore();
        return true;
      });
      if (animating || this.laserTip) this.invalidateWet();
    }
    if (this.laserTip) {
      const [x, y] = this.laserTip;
      ctx.save();
      ctx.shadowColor = 'rgba(255,0,0,1)'; ctx.shadowBlur = 18;
      ctx.fillStyle = '#ff2020';
      ctx.beginPath(); ctx.arc(x, y, 6, 0, Math.PI * 2); ctx.fill();
      ctx.shadowBlur = 0; ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(x, y, 2.2, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
    if (this.cursor) {
      const { x, y, r } = this.cursor;
      ctx.save();
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.35)'; ctx.fill();
      ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(0,0,0,0.6)'; ctx.stroke();
      ctx.restore();
    }
  }

  // ---------------------------------------------------------------- eraser (stroke / precision)

  eraserRadius() { return this.eraserMode === 'precise' ? this.eraserSize : 10; }

  eraseDown(x, y) {
    this.eraseBefore = this.annots.slice();
    this.eraseChanged = false;
    this.erasePage = this.pageAtScreen(x, y);
    this.lastErase = [x, y];
    this.eraseAlong(x, y, x, y);
  }

  eraseMove(x, y) {
    const [x0, y0] = this.lastErase;
    this.eraseAlong(x0, y0, x, y);
    this.lastErase = [x, y];
  }

  eraseAlong(x0, y0, x1, y1) {
    const R = this.eraserRadius();
    this.cursor = { x: x1, y: y1, r: R };
    const p = this.pageAtScreen(x1, y1);
    if (p >= 0) {
      const s = this.scale(), r = R / s;
      // sample the eraser's path so fast swipes never skip over thin strokes
      const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / Math.max(2, R / 2)));
      const path = [];
      for (let k = 0; k <= steps; k++) path.push(...this.toPage(p, x0 + (x1 - x0) * k / steps, y0 + (y1 - y0) * k / steps));
      if (this.eraserMode === 'precise') {
        for (let i = this.annots.length - 1; i >= 0; i--) {
          const a = this.annots[i];
          if (a.page !== p) continue;
          const pieces = eraseSplit(a, path, r);
          if (pieces === null) continue;
          this.annots.splice(i, 1, ...pieces);
          this.eraseChanged = true;
        }
      } else {
        for (let i = this.annots.length - 1; i >= 0; i--) {
          const a = this.annots[i];
          if (a.page !== p) continue;
          let hit = false;
          for (let k = 0; k < path.length && !hit; k += 2) hit = distTo(a, path[k], path[k + 1]) <= r;
          if (hit) { this.annots.splice(i, 1); this.eraseChanged = true; }
        }
      }
      if (this.eraseChanged) this.invalidate();
    }
    this.invalidateWet();
  }

  eraseUp() {
    this.cursor = null;
    this.invalidateWet();
    if (this.eraseChanged && this.cb.onEraseDone) this.cb.onEraseDone(this.eraseBefore, this.annots.slice());
    this.eraseChanged = false;
    this.eraseBefore = null;
  }

  // ---------------------------------------------------------------- laser pointer

  laserDown(x, y) {
    const p = this.pageAtScreen(x, y);
    if (p < 0) return;
    this.laserCur = { page: p, pts: this.toPage(p, x, y), end: null };
    this.laser.push(this.laserCur);
    this.laserTip = [x, y];
    this.invalidateWet();
  }

  laserMove(x, y) {
    const L = this.laserCur;
    if (!L) return;
    L.pts.push(...this.toPage(L.page, x, y));
    this.laserTip = [x, y];
    this.invalidateWet();
  }

  laserUp() {
    if (this.laserCur) this.laserCur.end = performance.now();
    this.laserCur = null;
    this.laserTip = null;
    this.invalidateWet();
  }

  clearLaser() {
    this.laser = []; this.laserCur = null; this.laserTip = null;
    if (this.wctx) this.invalidateWet();
  }

  // ---------------------------------------------------------------- select / lasso / move / resize

  hitAt(x, y) {
    const p = this.pageAtScreen(x, y);
    if (p < 0) return null;
    const [qx, qy] = this.toPage(p, x, y);
    for (const a of this.sel) if (a.page === p && a.hit(qx, qy)) return a;
    for (let i = this.annots.length - 1; i >= 0; i--) { const a = this.annots[i]; if (a.page === p && a.hit(qx, qy)) return a; }
    return null;
  }

  setSelection(items) {
    if (items.length === this.sel.length && items.every((a, i) => a === this.sel[i])) return;
    this.sel = items.slice();
    this.cb.onSelectionChanged && this.cb.onSelectionChanged(this.sel.slice());
    this.invalidate();
  }

  getSelection() { return this.sel.slice(); }

  groupBounds(items) {
    let u = null;
    for (const a of items) {
      const b = a.bounds();
      u = u ? { l: Math.min(u.l, b.l), t: Math.min(u.t, b.t), r: Math.max(u.r, b.r), b: Math.max(u.b, b.b) } : b;
    }
    return u || { l: 0, t: 0, r: 0, b: 0 };
  }

  selScreenRect() {
    const s = this.scale(), b = this.groupBounds(this.sel), pg = this.sel[0].page;
    const l = this.left(pg, s), t = this.top(pg, s);
    return { l: l + b.l * s, t: t + b.t * s, r: l + b.r * s, b: t + b.b * s };
  }

  getSelectionScreenRect() { return this.sel.length ? this.selScreenRect() : null; }

  handleAt(x, y) {
    if (!this.sel.length) return -1;
    const r = this.selScreenRect(), pts = [[r.l - 4, r.t - 4], [r.r + 4, r.t - 4], [r.r + 4, r.b + 4], [r.l - 4, r.b + 4]];
    for (let i = 0; i < 4; i++) if (Math.hypot(x - pts[i][0], y - pts[i][1]) < 26) return i;
    return -1;
  }

  insideSel(x, y) {
    if (!this.sel.length) return false;
    const r = this.selScreenRect();
    return x >= r.l - 6 && x <= r.r + 6 && y >= r.t - 6 && y <= r.b + 6;
  }

  startDrag(x, y) {
    this.dragBefore = this.sel.map(a => a.copy());
    [this.q0x, this.q0y] = this.toPage(this.sel[0].page, x, y);
    this.dragChanged = false;
  }

  pickDown(x, y) {
    this.dragMode = 0;
    const h = this.handleAt(x, y);
    if (h >= 0) {
      const b = this.groupBounds(this.sel), c = [[b.l, b.t], [b.r, b.t], [b.r, b.b], [b.l, b.b]];
      [this.ancX, this.ancY] = c[(h + 2) % 4];
      [this.c0x, this.c0y] = c[h];
      this.startDrag(x, y);
      this.dragMode = 2;
      return;
    }
    const hit = this.hitAt(x, y);
    if ((hit && this.sel.includes(hit)) || this.insideSel(x, y)) { this.startDrag(x, y); this.dragMode = 1; return; }
    if (hit && this.tool === TOOL.MOVE) { this.setSelection([hit]); this.startDrag(x, y); this.dragMode = 1; return; }
    this.lassoPage = this.pageAtScreen(x, y);
    this.lasso = [x, y];
    this.dragMode = 5;
    this.invalidate();
  }

  pickMove(x, y) {
    if (this.dragMode === 5) { this.lasso.push(x, y); this.invalidate(); return; }
    if (!this.sel.length || !this.dragBefore) return;
    const [qx, qy] = this.toPage(this.sel[0].page, x, y);
    if (this.dragMode === 1) {
      const dx = qx - this.q0x, dy = qy - this.q0y;
      this.sel.forEach((a, i) => { a.setFrom(this.dragBefore[i]); a.translate(dx, dy); });
      if (Math.abs(dx) + Math.abs(dy) > 0.5) this.dragChanged = true;
    } else if (this.dragMode === 2) {
      let kx = Math.abs(this.c0x - this.ancX) < 1 ? 1 : (qx - this.ancX) / (this.c0x - this.ancX);
      let ky = Math.abs(this.c0y - this.ancY) < 1 ? 1 : (qy - this.ancY) / (this.c0y - this.ancY);
      if (this.sel.length > 1 || this.sel[0].keepsAspect()) { const k = Math.max(0.05, (kx + ky) / 2); kx = ky = k; }
      else { kx = Math.max(0.05, kx); ky = Math.max(0.05, ky); }
      this.sel.forEach((a, i) => { a.setFrom(this.dragBefore[i]); a.scaleFrom(this.dragBefore[i], this.ancX, this.ancY, kx, ky); });
      this.dragChanged = true;
    }
    this.invalidate();
  }

  pickUp() {
    if (this.dragMode === 5) {
      const p = this.lasso;
      let l = Infinity, r = -Infinity, t = Infinity, b = -Infinity;
      for (let i = 0; i + 1 < p.length; i += 2) { l = Math.min(l, p[i]); r = Math.max(r, p[i]); t = Math.min(t, p[i + 1]); b = Math.max(b, p[i + 1]); }
      const picked = (r - l) + (b - t) < 30 ? [] : this.itemsInLasso();
      this.lasso = null;
      this.setSelection(picked);
    } else this.finishDrag();
    this.dragMode = 0;
    this.invalidate();
  }

  finishDrag() {
    if ((this.dragMode === 1 || this.dragMode === 2) && this.dragChanged && this.sel.length && this.dragBefore)
      this.cb.onItemsTransformed(this.sel.slice(), this.dragBefore);
    this.dragBefore = null; this.dragChanged = false;
  }

  itemsInLasso() {
    const out = [], lp = this.lasso;
    if (!lp || lp.length < 6) return out;
    const poly = [];
    for (let i = 0; i + 1 < lp.length; i += 2) poly.push(...this.toPage(this.lassoPage, lp[i], lp[i + 1]));
    for (const a of this.annots) {
      if (a.page !== this.lassoPage) continue;
      let pick;
      if ([T.TEXT, T.IMAGE, T.RECT, T.OVAL].includes(a.type)) {
        const b = a.bounds();
        pick = inPoly(poly, (b.l + b.r) / 2, (b.t + b.b) / 2);
      } else {
        let inside = 0, total = 0;
        for (let k = 0; k + 1 < a.pts.length; k += 2) { total++; if (inPoly(poly, a.pts[k], a.pts[k + 1])) inside++; }
        pick = total > 0 && inside * 2 >= total;
      }
      if (pick) out.push(a);
    }
    return out;
  }

  // ---------------------------------------------------------------- area selection (Google / copy / share)

  areaMove(x, y) {
    const a = this.area;
    if (!a) return;
    if (this.selShape === SEL.FREE) a.path.push(x, y);
    else {
      const l = Math.min(a.x0, x), t = Math.min(a.y0, y), r = Math.max(a.x0, x), b = Math.max(a.y0, y);
      if (this.selShape === SEL.RECT) a.path = [l, t, r, t, r, b, l, b];
      else {
        a.path = [];
        for (let k = 0; k < 64; k++) { const t2 = Math.PI * 2 * k / 64; a.path.push((l + r) / 2 + (r - l) / 2 * Math.cos(t2), (t + b) / 2 + (b - t) / 2 * Math.sin(t2)); }
      }
    }
    this.invalidate();
  }

  areaUp(x, y) {
    const a = this.area;
    if (!a) return;
    if (this.selShape !== SEL.FREE) this.areaMove(x, y);
    const p = a.path;
    let l = Infinity, r = -Infinity, t = Infinity, b = -Infinity;
    for (let i = 0; i + 1 < p.length; i += 2) { l = Math.min(l, p[i]); r = Math.max(r, p[i]); t = Math.min(t, p[i + 1]); b = Math.max(b, p[i + 1]); }
    if (r - l < 24 || b - t < 24) { this.clearArea(); return; }
    a.done = true;
    a.bounds = { l, t, r, b };
    this.cb.onAreaDone && this.cb.onAreaDone(a.bounds);
    this.invalidate();
  }

  clearArea() {
    const had = !!this.area;
    this.area = null;
    if (had && this.cb.onAreaCleared) this.cb.onAreaCleared();
    this.invalidate();
  }

  hasArea() { return !!(this.area && this.area.done); }

  areaAsWhiteout() {
    const a = this.area;
    if (!a || !a.done) return null;
    const b = a.bounds, p = this.pageAtScreen((b.l + b.r) / 2, (b.t + b.b) / 2);
    const w = new Annot(T.WHITEOUT, p);
    w.width = 0;
    for (let i = 0; i + 1 < a.path.length; i += 2) w.add(...this.toPage(p, a.path[i], a.path[i + 1]));
    return w;
  }

  /** PNG blob of a screen rectangle (optionally clipped to a path), never colour-inverted. */
  async crop(bounds, path) {
    const d = this.dpr;
    const l = Math.max(0, bounds.l), t = Math.max(0, bounds.t), r = Math.min(this.W, bounds.r), b = Math.min(this.H, bounds.b);
    if (r <= l || b <= t) return null;
    const c = document.createElement('canvas');
    c.width = Math.round((r - l) * d); c.height = Math.round((b - t) * d);
    const x = c.getContext('2d');
    x.setTransform(d, 0, 0, d, -l * d, -t * d);
    x.fillStyle = '#fff'; x.fillRect(l, t, r - l, b - t);
    if (path) {
      x.beginPath(); x.moveTo(path[0], path[1]);
      for (let i = 2; i + 1 < path.length; i += 2) x.lineTo(path[i], path[i + 1]);
      x.closePath(); x.clip();
    }
    this.collectVisible();
    this.drawPages(x, false);
    const blob = await new Promise(res => c.toBlob(res, 'image/png'));
    freeCanvas(c);
    return blob;
  }

  cropArea() { return this.hasArea() ? this.crop(this.area.bounds, this.area.path) : Promise.resolve(null); }

  cropItems() {
    if (!this.sel.length) return Promise.resolve(null);
    const r = this.selScreenRect();
    return this.crop({ l: r.l - 8, t: r.t - 8, r: r.r + 8, b: r.b + 8 }, null);
  }

  centerOnPage(p) {
    const [x, y] = this.toPage(p, this.W / 2, this.H / 2);
    return [Math.max(0, Math.min(this.pw[p], x)), Math.max(0, Math.min(this.ph[p], y))];
  }
}

function inPoly(poly, x, y) {
  let inside = false;
  const n = poly.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = poly[2 * i], yi = poly[2 * i + 1], xj = poly[2 * j], yj = poly[2 * j + 1];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi + 1e-6) + xi) inside = !inside;
  }
  return inside;
}
