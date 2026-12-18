// Editable items on a page (ink, shapes, text, images, whiteout) + watermark.
// Coordinates are page points of the page as displayed (after /Rotate), origin top-left, y down.

export const T = { PEN: 0, HIGHLIGHT: 1, RECT: 2, OVAL: 3, LINE: 4, ARROW: 5, TEXT: 6, IMAGE: 7, WHITEOUT: 8 };
export const FONT = '-apple-system, "SF Pro Text", "Segoe UI", Roboto, "Noto Sans", "Noto Sans Telugu", sans-serif';

const mctx = document.createElement('canvas').getContext('2d');

/** Loaded images shared between copies: src (data URL) -> HTMLImageElement */
const imgCache = new Map();
export function imageFor(src, onload) {
  let im = imgCache.get(src);
  if (!im) {
    im = new Image();
    im.onload = () => onload && onload();
    im.src = src;
    imgCache.set(src, im);
  }
  return im;
}

export class Annot {
  constructor(type, page) {
    this.type = type; this.page = page;
    this.color = '#000000'; this.width = 2; this.size = 14;
    this.text = null; this.src = null; // image data URL
    this.pts = [];
    this.pr = null; // per-point pen pressure 0..1 (PEN only), null = uniform
    this._path = null; this._poly = null;
  }

  /** Call after changing geometry so cached outlines are rebuilt. */
  invalidate() { this._path = null; this._poly = null; }

  add(x, y, p) { this.pts.push(x, y); if (this.pr) this.pr.push(p == null ? 0.5 : p); this._path = this._poly = null; }
  setEnd(x, y) { if (this.pts.length < 2) this.add(x, y); else { this.pts.length = 2; this.add(x, y); } }
  isTwoPoint() { return [T.RECT, T.OVAL, T.LINE, T.ARROW].includes(this.type); }

  valid() {
    if (this.type === T.TEXT) return !!this.text;
    if (this.type === T.PEN || this.type === T.HIGHLIGHT) return this.pts.length >= 2; // a single tap is a dot
    if (this.type === T.IMAGE) return !!this.src && this.pts.length >= 4;
    if (this.pts.length < 4) return false;
    const b = this.bounds();
    return (b.r - b.l) + (b.b - b.t) > 3;
  }

  lines() { return (this.text || '').split('\n'); }

  bounds() {
    if (this.type === T.TEXT) {
      mctx.font = `${this.size}px ${FONT}`;
      let w = 0;
      for (const l of this.lines()) w = Math.max(w, mctx.measureText(l).width);
      const n = Math.max(1, this.lines().length);
      return { l: this.pts[0], t: this.pts[1], r: this.pts[0] + w, b: this.pts[1] + this.size * 1.2 * n };
    }
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (let i = 0; i + 1 < this.pts.length; i += 2) {
      l = Math.min(l, this.pts[i]); r = Math.max(r, this.pts[i]);
      t = Math.min(t, this.pts[i + 1]); b = Math.max(b, this.pts[i + 1]);
    }
    const p = this.type === T.PEN ? this.width / 2 * widthFactor(1) : this.width / 2;
    return { l: l - p, t: t - p, r: r + p, b: b + p };
  }

  hit(x, y) {
    const b = this.bounds();
    return x >= b.l - 10 && x <= b.r + 10 && y >= b.t - 10 && y <= b.b + 10;
  }

  baseline(i) { return this.pts[1] + this.size * 0.9 + i * this.size * 1.2; }

  arrowHead() {
    const p = this.pts, ang = Math.atan2(p[3] - p[1], p[2] - p[0]);
    const len = Math.max(8, this.width * 4), a1 = ang + Math.PI * 0.85, a2 = ang - Math.PI * 0.85;
    return [p[2] + len * Math.cos(a1), p[3] + len * Math.sin(a1), p[2] + len * Math.cos(a2), p[3] + len * Math.sin(a2)];
  }

  /** Draw in page space (ctx already translated/scaled to the page). */
  draw(ctx, repaint) {
    const p = this.pts;
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = this.color;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    switch (this.type) {
      case T.PEN: {
        if (!this._path) this._path = polyPath(this.outline());
        ctx.fill(this._path);
        break;
      }
      case T.HIGHLIGHT: {
        ctx.lineWidth = this.width;
        ctx.globalAlpha = 0.35;
        ctx.beginPath();
        ctx.moveTo(p[0], p[1]);
        if (p.length === 2) ctx.lineTo(p[0] + 0.1, p[1]);
        for (let i = 2; i + 1 < p.length; i += 2) ctx.lineTo(p[i], p[i + 1]);
        ctx.stroke();
        break;
      }
      case T.RECT: case T.OVAL: {
        if (p.length < 4) break;
        ctx.lineWidth = this.width;
        const l = Math.min(p[0], p[2]), t = Math.min(p[1], p[3]), w = Math.abs(p[2] - p[0]), h = Math.abs(p[3] - p[1]);
        ctx.beginPath();
        if (this.type === T.RECT) ctx.rect(l, t, w, h);
        else ctx.ellipse(l + w / 2, t + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
        ctx.stroke();
        break;
      }
      case T.LINE: case T.ARROW: {
        if (p.length < 4) break;
        ctx.lineWidth = this.width;
        ctx.beginPath();
        ctx.moveTo(p[0], p[1]); ctx.lineTo(p[2], p[3]);
        if (this.type === T.ARROW) {
          const h = this.arrowHead();
          ctx.moveTo(p[2], p[3]); ctx.lineTo(h[0], h[1]);
          ctx.moveTo(p[2], p[3]); ctx.lineTo(h[2], h[3]);
        }
        ctx.stroke();
        break;
      }
      case T.TEXT: {
        ctx.font = `${this.size}px ${FONT}`;
        ctx.textBaseline = 'alphabetic';
        this.lines().forEach((l, i) => ctx.fillText(l, p[0], this.baseline(i)));
        break;
      }
      case T.IMAGE: {
        const im = imageFor(this.src, repaint);
        if (im.complete && im.naturalWidth) ctx.drawImage(im, p[0], p[1], p[2] - p[0], p[3] - p[1]);
        break;
      }
      case T.WHITEOUT: {
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.moveTo(p[0], p[1]);
        for (let i = 2; i + 1 < p.length; i += 2) ctx.lineTo(p[i], p[i + 1]);
        ctx.closePath();
        ctx.fill();
        break;
      }
    }
    ctx.restore();
  }

  copy() {
    const a = new Annot(this.type, this.page);
    a.setFrom(this);
    return a;
  }

  setFrom(o) {
    this.type = o.type; this.page = o.page; this.color = o.color; this.width = o.width; this.size = o.size;
    this.text = o.text; this.src = o.src; this.pts = o.pts.slice(); this.pr = o.pr ? o.pr.slice() : null;
    this.invalidate();
  }

  /** Filled outline polygons of a pressure-sensitive pen stroke (cached). */
  outline() {
    if (!this._poly) this._poly = inkOutline(this.pts, this.pr, this.width);
    return this._poly;
  }

  keepsAspect() { return [T.PEN, T.HIGHLIGHT, T.TEXT, T.IMAGE].includes(this.type); }

  translate(dx, dy) { for (let i = 0; i + 1 < this.pts.length; i += 2) { this.pts[i] += dx; this.pts[i + 1] += dy; } this.invalidate(); }

  scaleFrom(o, ax, ay, kx, ky) {
    for (let i = 0; i + 1 < this.pts.length && i + 1 < o.pts.length; i += 2) {
      this.pts[i] = ax + (o.pts[i] - ax) * kx;
      this.pts[i + 1] = ay + (o.pts[i + 1] - ay) * ky;
    }
    this.invalidate();
    if (this.type === T.TEXT) this.size = Math.max(3, o.size * Math.abs(kx));
    if (this.type === T.IMAGE && this.pts.length >= 4) {
      const [x0, y0, x1, y1] = this.pts;
      this.pts = [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
    }
  }

  /** Re-map after the page was rotated clockwise by deg; w x h = displayed size before rotation. */
  rotatePage(deg, w, h) {
    deg = ((deg % 360) + 360) % 360;
    if (!deg) return;
    const rot = (x, y) => deg === 90 ? [h - y, x] : deg === 180 ? [w - x, h - y] : [y, w - x];
    if (this.type === T.TEXT || this.type === T.IMAGE) {
      const b = this.bounds(), cx = (b.l + b.r) / 2, cy = (b.t + b.b) / 2, [nx, ny] = rot(cx, cy);
      this.translate(nx - cx, ny - cy);
      return;
    }
    for (let i = 0; i + 1 < this.pts.length; i += 2) [this.pts[i], this.pts[i + 1]] = rot(this.pts[i], this.pts[i + 1]);
    this.invalidate();
  }

  isScribble() { return (this.type === T.PEN || this.type === T.HIGHLIGHT) && isScribble(this.pts); }

  toJSON() {
    const j = { t: this.type, p: this.page, c: this.color, w: this.width, s: this.size, x: this.text, i: this.src, pts: this.pts.map(r2) };
    if (this.pr) j.pr = this.pr.map(v => Math.round(v * 100) / 100);
    return j;
  }

  static fromJSON(j) {
    const a = new Annot(j.t, j.p);
    a.color = j.c; a.width = j.w; a.size = j.s; a.text = j.x; a.src = j.i; a.pts = j.pts.slice();
    if (j.pr) a.pr = j.pr.slice();
    return a;
  }
}

// ---------------------------------------------------------------- scribble detection (same as Android)

function passes(p, off, span) {
  if (span <= 0) return 0;
  let count = 0, dir = 0, anchor = p[off], ext = p[off];
  for (let i = off + 2; i < p.length; i += 2) {
    const v = p[i], d = v > ext ? 1 : v < ext ? -1 : 0;
    if (dir === 0) { if (Math.abs(v - anchor) > span * 0.15) dir = d; ext = v; continue; }
    if (d === dir || d === 0) { ext = dir > 0 ? Math.max(ext, v) : Math.min(ext, v); continue; }
    if (Math.abs(v - ext) > span * 0.4) {
      if (Math.abs(ext - anchor) > span * 0.4) count++;
      anchor = ext; ext = v; dir = -dir;
    }
  }
  if (Math.abs(ext - anchor) > span * 0.4) count++;
  return count;
}

export function isScribble(p) {
  if (p.length < 24) return false;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, len = 0;
  for (let i = 0; i + 1 < p.length; i += 2) {
    minX = Math.min(minX, p[i]); maxX = Math.max(maxX, p[i]);
    minY = Math.min(minY, p[i + 1]); maxY = Math.max(maxY, p[i + 1]);
    if (i >= 2) len += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
  }
  const w = maxX - minX, h = maxY - minY;
  if (Math.max(w, h) < 6 || len < 3 * Math.max(w, h)) return false;
  return Math.max(passes(p, 0, w), passes(p, 1, h)) >= 5;
}

// ---------------------------------------------------------------- watermark

export class Watermark {
  constructor() {
    this.text = 'CONFIDENTIAL'; this.color = '#808080'; this.opacity = 0.2; this.sizeFrac = 0.12;
    this.angleMode = 0; // 0 diagonal, 1 horizontal, 2 vertical
    this.bold = true;
  }
  copy() { return Object.assign(new Watermark(), this); }
  angleDeg(w, h) { return this.angleMode === 1 ? 0 : this.angleMode === 2 ? -90 : -Math.atan2(h, w) * 180 / Math.PI; }
  fontSize(w, h) { return Math.min(w, h) * this.sizeFrac; }
  draw(ctx, w, h) {
    if (!this.text) return;
    const size = this.fontSize(w, h);
    ctx.save();
    ctx.globalAlpha = this.opacity;
    ctx.fillStyle = this.color;
    ctx.font = `${this.bold ? 'bold ' : ''}${size}px ${FONT}`;
    const tw = ctx.measureText(this.text).width;
    ctx.translate(w / 2, h / 2);
    ctx.rotate(this.angleDeg(w, h) * Math.PI / 180);
    ctx.fillText(this.text, -tw / 2, 0.35 * size);
    ctx.restore();
  }
  static fromJSON(j) { return j ? Object.assign(new Watermark(), j) : null; }
}

// ---------------------------------------------------------------- ink geometry

const r2 = (v) => Math.round(v * 100) / 100;

/** Pressure (0..1) -> width multiplier. 0.5 (no pressure info) = the nominal width. */
export function widthFactor(p) { return 0.42 + 1.16 * p; }

/** Catmull-Rom resample of the centre line, then left/right offsets with round caps.
 *  Splits at sharp cusps so fast zig-zags never produce spikes. Returns [[x,y,x,y…], …]. */
/** Removes Pencil hardware shake: Gaussian average along the stroke over ~2 sample spacings.
 *  Samples are stored ~1 screen px apart, so this smooths about 1-2 px on screen at the zoom it was
 *  written at — far below letter size — and leaves fast, sparse segments and sharp corners alone. */
function deshake(pts, width) {
  const n = pts.length / 2;
  if (n < 5) return pts;
  const seg = [];
  for (let i = 1; i < n; i++) seg.push(Math.hypot(pts[2 * i] - pts[2 * i - 2], pts[2 * i + 1] - pts[2 * i - 1]));
  const sorted = seg.slice().sort((a, b) => a - b), med = sorted[sorted.length >> 1] || 0;
  if (!(med > 0)) return pts;
  const sig = Math.min(2.2 * med, 0.8 * width), lim = 3 * sig, out = pts.slice();
  const acc = [0]; for (let i = 0; i < seg.length; i++) acc.push(acc[i] + seg[i]);
  for (let i = 1; i < n - 1; i++) {
    let sx = 0, sy = 0, sw = 0;
    for (let j = i; j >= 0 && acc[i] - acc[j] <= lim; j--) { const d = acc[i] - acc[j], w = Math.exp(-d * d / (2 * sig * sig)); sx += w * pts[2 * j]; sy += w * pts[2 * j + 1]; sw += w; }
    for (let j = i + 1; j < n && acc[j] - acc[i] <= lim; j++) { const d = acc[j] - acc[i], w = Math.exp(-d * d / (2 * sig * sig)); sx += w * pts[2 * j]; sy += w * pts[2 * j + 1]; sw += w; }
    out[2 * i] = sx / sw; out[2 * i + 1] = sy / sw;
  }
  return out;
}

export function inkOutline(pts, pr, width) {
  pts = deshake(pts, width);
  const n = pts.length / 2;
  const R = (i) => width / 2 * widthFactor(pr ? pr[i] : 0.5);
  if (n === 0) return [];
  if (n === 1 || (n === 2 && pts[0] === pts[2] && pts[1] === pts[3])) return [circlePoly(pts[0], pts[1], R(0), 16)];
  // 1) dense centre line
  const step = Math.max(0.3, width * 0.3);
  const sx = [], sy = [], sr = [];
  const P = (i) => { i = Math.max(0, Math.min(n - 1, i)); return [pts[2 * i], pts[2 * i + 1]]; };
  // Turn sharpness at point i, measured between points about one pen-width away on either side
  // (1 = straight). Looking only at neighbouring samples would read hand tremor as corners.
  const D = Math.max(1.2, width * 1.2);
  const reach = (i, dir) => {
    const [x0, y0] = P(i);
    for (let j = i + dir; j >= 0 && j < n; j += dir) if (Math.hypot(pts[2 * j] - x0, pts[2 * j + 1] - y0) >= D) return P(j);
    return P(dir < 0 ? 0 : n - 1);
  };
  const turn = (i) => {
    if (i <= 0 || i >= n - 1) return 1;
    const [ax, ay] = reach(i, -1), [bx, by] = P(i), [cx, cy] = reach(i, 1);
    const ux = bx - ax, uy = by - ay, vx = cx - bx, vy = cy - by, d = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    return d ? (ux * vx + uy * vy) / d : 1;
  };
  for (let i = 0; i < n - 1; i++) {
    const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
    const L = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]), k = Math.max(1, Math.ceil(L / step)), r1 = R(i), rr2 = R(i + 1);
    // keep corners exactly as written (√, Σ, angles, arrows); smooth only genuine curves
    const corner = turn(i) < 0.3 || turn(i + 1) < 0.3;
    for (let j = 0; j < k; j++) {
      const t = j / k;
      if (corner) { sx.push(p1[0] + (p2[0] - p1[0]) * t); sy.push(p1[1] + (p2[1] - p1[1]) * t); }
      else { const q = centripetal(p0, p1, p2, p3, t); sx.push(q[0]); sy.push(q[1]); }
      sr.push(r1 + (rr2 - r1) * t);
    }
  }
  sx.push(pts[2 * n - 2]); sy.push(pts[2 * n - 1]); sr.push(R(n - 1));
  // drop zero-length steps
  const X = [sx[0]], Y = [sy[0]], Rr = [sr[0]];
  for (let i = 1; i < sx.length; i++) {
    if (Math.hypot(sx[i] - X[X.length - 1], sy[i] - Y[Y.length - 1]) < 1e-3) { Rr[Rr.length - 1] = Math.max(Rr[Rr.length - 1], sr[i]); continue; }
    X.push(sx[i]); Y.push(sy[i]); Rr.push(sr[i]);
  }
  if (X.length === 1) return [circlePoly(X[0], Y[0], Rr[0], 16)];
  // gentle width smoothing so pressure noise never shows as a bumpy edge
  if (Rr.length > 4) { const c = Rr.slice(); for (let i = 2; i < Rr.length - 2; i++) Rr[i] = (c[i - 2] + 2 * c[i - 1] + 3 * c[i] + 2 * c[i + 1] + c[i + 2]) / 9; }
  // 2) split into runs at real cusps (direction reverses by > ~110° over a pen-width), once per cusp
  const m = Math.max(1, Math.round(D / step));
  const cosAt = (i) => {
    const a = Math.max(0, i - m), b = Math.min(X.length - 1, i + m);
    const ax = X[i] - X[a], ay = Y[i] - Y[a], bx = X[b] - X[i], by = Y[b] - Y[i];
    const d = Math.hypot(ax, ay) * Math.hypot(bx, by);
    return d ? (ax * bx + ay * by) / d : 1;
  };
  const runs = [];
  let start = 0;
  for (let i = 1; i < X.length - 1; i++) {
    if (cosAt(i) >= -0.35) continue;
    let best = i, bc = cosAt(i);
    while (i + 1 < X.length - 1 && cosAt(i + 1) < -0.35) { i++; const c = cosAt(i); if (c < bc) { bc = c; best = i; } }
    if (best - start >= 1) { runs.push([start, best]); start = best; }
  }
  runs.push([start, X.length - 1]);
  // 3) outline each run
  const polys = [];
  for (const [a, b] of runs) {
    if (b - a < 1) { polys.push(circlePoly(X[a], Y[a], Rr[a], 16)); continue; }
    const Lx = [], Ly = [], Rx = [], Ry = [];
    let nx = 0, ny = 0;
    for (let i = a; i <= b; i++) {
      const i0 = Math.max(a, i - 2), i1 = Math.min(b, i + 2);
      let dx = X[i1] - X[i0], dy = Y[i1] - Y[i0];
      const d = Math.hypot(dx, dy);
      if (d > 1e-6) { nx = -dy / d; ny = dx / d; }
      Lx.push(X[i] + nx * Rr[i]); Ly.push(Y[i] + ny * Rr[i]);
      Rx.push(X[i] - nx * Rr[i]); Ry.push(Y[i] - ny * Rr[i]);
    }
    const poly = [];
    for (let i = 0; i < Lx.length; i++) poly.push(Lx[i], Ly[i]);
    arc(poly, X[b], Y[b], Rr[b], Math.atan2(Ly[Ly.length - 1] - Y[b], Lx[Lx.length - 1] - X[b]), -Math.PI);
    for (let i = Rx.length - 1; i >= 0; i--) poly.push(Rx[i], Ry[i]);
    arc(poly, X[a], Y[a], Rr[a], Math.atan2(Ry[0] - Y[a], Rx[0] - X[a]), -Math.PI);
    polys.push(poly);
  }
  return polys;
}

/** Centripetal Catmull-Rom (alpha 0.5): passes through every sample, never overshoots or loops. */
function centripetal(p0, p1, p2, p3, t) {
  const d = (a, b) => Math.max(1e-4, Math.sqrt(Math.hypot(b[0] - a[0], b[1] - a[1])));
  const t0 = 0, t1 = t0 + d(p0, p1), t2 = t1 + d(p1, p2), t3 = t2 + d(p2, p3), u = t1 + (t2 - t1) * t;
  const L = (a, b, ta, tb) => [((tb - u) * a[0] + (u - ta) * b[0]) / (tb - ta), ((tb - u) * a[1] + (u - ta) * b[1]) / (tb - ta)];
  const a1 = L(p0, p1, t0, t1), a2 = L(p1, p2, t1, t2), a3 = L(p2, p3, t2, t3);
  const b1 = L(a1, a2, t0, t2), b2 = L(a2, a3, t1, t3);
  return L(b1, b2, t1, t2);
}

function arc(out, cx, cy, r, a0, sweep) {
  const k = 8;
  for (let i = 1; i < k; i++) { const a = a0 + sweep * i / k; out.push(cx + r * Math.cos(a), cy + r * Math.sin(a)); }
}

function circlePoly(cx, cy, r, k) {
  const out = [];
  for (let i = 0; i < k; i++) { const a = Math.PI * 2 * i / k; out.push(cx + r * Math.cos(a), cy + r * Math.sin(a)); }
  return out;
}

/** Path2D through polygon points with gentle quadratic smoothing between vertices. */
export function polyPath(polys) {
  const p = new Path2D();
  for (const q of polys) {
    const m = q.length / 2;
    if (m < 3) continue;
    let px = (q[2 * m - 2] + q[0]) / 2, py = (q[2 * m - 1] + q[1]) / 2;
    p.moveTo(px, py);
    for (let i = 0; i < m; i++) {
      const x = q[2 * i], y = q[2 * i + 1], j = (i + 1) % m;
      p.quadraticCurveTo(x, y, (x + q[2 * j]) / 2, (y + q[2 * j + 1]) / 2);
    }
    p.closePath();
  }
  return p;
}

// ---------------------------------------------------------------- erasing

function segDist(px, py, x0, y0, x1, y1) {
  const dx = x1 - x0, dy = y1 - y0, L = dx * dx + dy * dy;
  let t = L ? ((px - x0) * dx + (py - y0) * dy) / L : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy));
}

/** Centre-line polylines of an item (shapes become outlines). */
export function polylines(a) {
  const p = a.pts;
  switch (a.type) {
    case T.PEN: case T.HIGHLIGHT: case T.LINE: return [p];
    case T.ARROW: { const h = a.arrowHead(); return [p.slice(0, 4), [p[2], p[3], h[0], h[1]], [p[2], p[3], h[2], h[3]]]; }
    case T.RECT: { const l = Math.min(p[0], p[2]), t = Math.min(p[1], p[3]), r = Math.max(p[0], p[2]), b = Math.max(p[1], p[3]); return [[l, t, r, t, r, b, l, b, l, t]]; }
    case T.OVAL: {
      const l = Math.min(p[0], p[2]), t = Math.min(p[1], p[3]), r = Math.max(p[0], p[2]), b = Math.max(p[1], p[3]), out = [];
      for (let k = 0; k <= 72; k++) { const u = Math.PI * 2 * k / 72; out.push((l + r) / 2 + (r - l) / 2 * Math.cos(u), (t + b) / 2 + (b - t) / 2 * Math.sin(u)); }
      return [out];
    }
    default: return null;
  }
}

/** Distance from a point to the drawn ink of an item (0 when inside text/images/whiteout). */
export function distTo(a, x, y) {
  const lines = polylines(a);
  if (!lines) {
    const b = a.bounds();
    const dx = Math.max(b.l - x, 0, x - b.r), dy = Math.max(b.t - y, 0, y - b.b);
    return Math.hypot(dx, dy);
  }
  let best = Infinity;
  for (const q of lines) {
    if (q.length === 2) best = Math.min(best, Math.hypot(x - q[0], y - q[1]));
    for (let i = 0; i + 3 < q.length; i += 2) best = Math.min(best, segDist(x, y, q[i], q[i + 1], q[i + 2], q[i + 3]));
  }
  const half = a.type === T.PEN ? a.width / 2 * widthFactor(a.pr ? Math.max(...a.pr) : 0.5) : a.width / 2;
  return Math.max(0, best - half);
}

/** Precision eraser: removes the parts of an ink item within r of the eraser path (array of x,y).
 *  Returns null if untouched, otherwise the remaining pieces (possibly none). */
export function eraseSplit(a, path, r) {
  const lines = polylines(a);
  if (!lines) return null;
  const pieceType = a.type === T.HIGHLIGHT ? T.HIGHLIGHT : T.PEN;
  const half = a.width / 2;
  const reach = r + half * 0.6;
  // quick reject on bounds
  const b = a.bounds();
  let hitBox = false;
  for (let i = 0; i < path.length; i += 2) if (path[i] > b.l - reach && path[i] < b.r + reach && path[i + 1] > b.t - reach && path[i + 1] < b.b + reach) { hitBox = true; break; }
  if (!hitBox) return null;
  const erasedAt = (x, y) => {
    if (path.length === 2) return Math.hypot(x - path[0], y - path[1]) <= reach;
    for (let i = 0; i + 3 < path.length; i += 2) if (segDist(x, y, path[i], path[i + 1], path[i + 2], path[i + 3]) <= reach) return true;
    return false;
  };
  const usePr = a.type === T.PEN && a.pr;
  const out = [];
  let touched = false;
  lines.forEach((q, li) => {
    // densify so a fast eraser can't skip between far-apart points
    const step = Math.max(0.2, r / 3), dp = [], dpr = [];
    const prAt = (k) => usePr && lines.length === 1 ? a.pr[Math.min(a.pr.length - 1, k)] : 0.5;
    for (let i = 0; i + 1 < q.length; i += 2) {
      if (i + 3 < q.length) {
        const L = Math.hypot(q[i + 2] - q[i], q[i + 3] - q[i + 1]), k = Math.max(1, Math.ceil(L / step));
        for (let j = 0; j < k; j++) {
          const t = j / k;
          dp.push(q[i] + (q[i + 2] - q[i]) * t, q[i + 1] + (q[i + 3] - q[i + 1]) * t);
          dpr.push(prAt(i / 2) + (prAt(i / 2 + 1) - prAt(i / 2)) * t);
        }
      } else { dp.push(q[i], q[i + 1]); dpr.push(prAt(i / 2)); }
    }
    let run = [], runPr = [];
    const flush = () => {
      if (run.length >= 4 || (run.length === 2 && q.length === 2)) {
        const piece = new Annot(pieceType, a.page);
        piece.color = a.color; piece.width = a.width;
        piece.pts = run;
        if (usePr) piece.pr = runPr; else if (pieceType === T.PEN && a.type === T.PEN && a.pr) piece.pr = runPr;
        out.push(piece);
      }
      run = []; runPr = [];
    };
    for (let i = 0; i < dp.length; i += 2) {
      if (erasedAt(dp[i], dp[i + 1])) { touched = true; flush(); }
      else { run.push(dp[i], dp[i + 1]); runPr.push(dpr[i / 2]); }
    }
    flush();
  });
  if (!touched) return null;
  // untouched sub-lines of shapes keep their original geometry
  return out;
}
