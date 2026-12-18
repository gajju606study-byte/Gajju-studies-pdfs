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
  }

  add(x, y) { this.pts.push(x, y); }
  setEnd(x, y) { if (this.pts.length < 2) this.add(x, y); else { this.pts.length = 2; this.add(x, y); } }
  isTwoPoint() { return [T.RECT, T.OVAL, T.LINE, T.ARROW].includes(this.type); }

  valid() {
    if (this.type === T.TEXT) return !!this.text;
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
    const p = this.width / 2;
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
      case T.PEN: case T.HIGHLIGHT: {
        ctx.lineWidth = this.width;
        if (this.type === T.HIGHLIGHT) ctx.globalAlpha = 0.35;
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
    this.text = o.text; this.src = o.src; this.pts = o.pts.slice();
  }

  keepsAspect() { return [T.PEN, T.HIGHLIGHT, T.TEXT, T.IMAGE].includes(this.type); }

  translate(dx, dy) { for (let i = 0; i + 1 < this.pts.length; i += 2) { this.pts[i] += dx; this.pts[i + 1] += dy; } }

  scaleFrom(o, ax, ay, kx, ky) {
    for (let i = 0; i + 1 < this.pts.length && i + 1 < o.pts.length; i += 2) {
      this.pts[i] = ax + (o.pts[i] - ax) * kx;
      this.pts[i + 1] = ay + (o.pts[i + 1] - ay) * ky;
    }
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
  }

  isScribble() { return (this.type === T.PEN || this.type === T.HIGHLIGHT) && isScribble(this.pts); }

  toJSON() {
    return { t: this.type, p: this.page, c: this.color, w: this.width, s: this.size, x: this.text, i: this.src, pts: this.pts };
  }

  static fromJSON(j) {
    const a = new Annot(j.t, j.p);
    a.color = j.c; a.width = j.w; a.size = j.s; a.text = j.x; a.src = j.i; a.pts = j.pts.slice();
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
