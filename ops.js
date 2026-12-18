// PDF editing with pdf-lib: burn in edits, page tools, forms, compression, images -> PDF.
import { T } from './annot.js';

const L = () => window.PDFLib;

export class EncryptedError extends Error {}

async function load(bytes) {
  try {
    return await L().PDFDocument.load(bytes, { updateMetadata: false });
  } catch (e) {
    if (/encrypt/i.test(String(e && (e.name + e.message)))) throw new EncryptedError('This PDF is password-protected, so it can only be viewed and annotated here, not changed or saved.');
    throw e;
  }
}

const save = (doc) => doc.save({ useObjectStreams: true });

/** Matrix mapping displayed-page coords (points, y down, after /Rotate) to PDF user space. */
function displayToUser(page) {
  const cb = page.getCropBox(), llx = cb.x, lly = cb.y, w = cb.width, h = cb.height;
  const r = ((page.getRotation().angle % 360) + 360) % 360;
  switch (r) {
    case 90: return [0, 1, 1, 0, llx, lly];
    case 180: return [-1, 0, 0, 1, llx + w, lly];
    case 270: return [0, -1, -1, 0, llx + w, lly + h];
    default: return [1, 0, 0, -1, llx, lly + h];
  }
}

function dispSize(page) {
  const cb = page.getCropBox(), r = ((page.getRotation().angle % 360) + 360) % 360;
  return (r === 90 || r === 270) ? [cb.height, cb.width] : [cb.width, cb.height];
}

function hexRgb(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

async function dataUrlBytes(url) { return new Uint8Array(await (await fetch(url)).arrayBuffer()); }

function canvasPng(c) { return new Promise(res => c.toBlob(b => b.arrayBuffer().then(a => res(new Uint8Array(a))), 'image/png')); }

/** Draw an embedded image into the display-space rect (l,t)-(r,b). */
function imageOps(page, img, l, t, r, b) {
  const P = L(), name = page.node.newXObject('Image', img.ref), w = r - l, h = b - t;
  return [P.pushGraphicsState(), P.concatTransformationMatrix(w, 0, 0, -h, l, t + h), P.drawObject(name), P.popGraphicsState()];
}

async function annotPng(a) {
  const b = a.bounds(), k = 4;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.ceil((b.r - b.l) * k)); c.height = Math.max(1, Math.ceil((b.b - b.t) * k));
  const x = c.getContext('2d');
  x.scale(k, k); x.translate(-b.l, -b.t);
  a.draw(x);
  return { bytes: await canvasPng(c), b };
}

async function watermarkPng(wm, w, h) {
  const k = 2, c = document.createElement('canvas');
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  const x = c.getContext('2d');
  x.scale(k, k);
  wm.draw(x, w, h);
  return canvasPng(c);
}

/** Burns edits (and the watermark) into a copy of the PDF. */
export async function flatten(bytes, annots, wm) {
  const doc = await load(bytes);
  if (!annots.length && !(wm && wm.text)) return save(doc);
  const P = L();
  const imgCache = new Map(), wmCache = new Map();
  const embed = async (src) => {
    if (!imgCache.has(src)) {
      const data = await dataUrlBytes(src);
      imgCache.set(src, src.startsWith('data:image/jpeg') ? await doc.embedJpg(data) : await doc.embedPng(data));
    }
    return imgCache.get(src);
  };
  const pages = doc.getPages();
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i], mine = annots.filter(a => a.page === i);
    if (!mine.length && !(wm && wm.text)) continue;
    const ops = [P.pushGraphicsState(), P.concatTransformationMatrix(...displayToUser(page))];
    if (wm && wm.text) {
      const [w, h] = dispSize(page), key = w.toFixed(1) + 'x' + h.toFixed(1);
      if (!wmCache.has(key)) wmCache.set(key, await doc.embedPng(await watermarkPng(wm, w, h)));
      ops.push(...imageOps(page, wmCache.get(key), 0, 0, w, h));
    }
    for (const a of mine) {
      const p = a.pts;
      ops.push(P.pushGraphicsState());
      switch (a.type) {
        case T.PEN: {
          // same filled, pressure-sensitive outline as on screen
          ops.push(P.setFillingRgbColor(...hexRgb(a.color)));
          for (const poly of a.outline()) {
            if (poly.length < 6) continue;
            ops.push(P.moveTo(poly[0], poly[1]));
            for (let k = 2; k + 1 < poly.length; k += 2) ops.push(P.lineTo(poly[k], poly[k + 1]));
            ops.push(P.closePath());
          }
          ops.push(P.fill());
          break;
        }
        case T.HIGHLIGHT: {
          if (a.type === T.HIGHLIGHT) {
            const gs = doc.context.obj({ Type: 'ExtGState', CA: 0.35, ca: 0.35, BM: 'Multiply' });
            ops.push(P.setGraphicsState(page.node.newExtGState('GS', gs)));
          }
          ops.push(P.setStrokingRgbColor(...hexRgb(a.color)), P.setLineWidth(a.width), P.setLineCap(P.LineCapStyle.Round), P.setLineJoin(P.LineJoinStyle.Round), P.moveTo(p[0], p[1]));
          if (p.length === 2) ops.push(P.lineTo(p[0] + 0.1, p[1]));
          for (let k = 2; k + 1 < p.length; k += 2) ops.push(P.lineTo(p[k], p[k + 1]));
          ops.push(P.stroke());
          break;
        }
        case T.RECT: case T.OVAL: {
          const l = Math.min(p[0], p[2]), t = Math.min(p[1], p[3]), r = Math.max(p[0], p[2]), b = Math.max(p[1], p[3]);
          ops.push(P.setStrokingRgbColor(...hexRgb(a.color)), P.setLineWidth(a.width));
          if (a.type === T.RECT) ops.push(P.moveTo(l, t), P.lineTo(r, t), P.lineTo(r, b), P.lineTo(l, b), P.closePath());
          else {
            const cx = (l + r) / 2, cy = (t + b) / 2, rx = (r - l) / 2, ry = (b - t) / 2, k = 0.5523;
            ops.push(P.moveTo(cx + rx, cy),
              P.appendBezierCurve(cx + rx, cy + k * ry, cx + k * rx, cy + ry, cx, cy + ry),
              P.appendBezierCurve(cx - k * rx, cy + ry, cx - rx, cy + k * ry, cx - rx, cy),
              P.appendBezierCurve(cx - rx, cy - k * ry, cx - k * rx, cy - ry, cx, cy - ry),
              P.appendBezierCurve(cx + k * rx, cy - ry, cx + rx, cy - k * ry, cx + rx, cy), P.closePath());
          }
          ops.push(P.stroke());
          break;
        }
        case T.LINE: case T.ARROW: {
          ops.push(P.setStrokingRgbColor(...hexRgb(a.color)), P.setLineWidth(a.width), P.setLineCap(P.LineCapStyle.Round), P.moveTo(p[0], p[1]), P.lineTo(p[2], p[3]));
          if (a.type === T.ARROW) {
            const h = a.arrowHead();
            ops.push(P.moveTo(p[2], p[3]), P.lineTo(h[0], h[1]), P.moveTo(p[2], p[3]), P.lineTo(h[2], h[3]));
          }
          ops.push(P.stroke());
          break;
        }
        case T.WHITEOUT: {
          ops.push(P.setFillingRgbColor(1, 1, 1), P.moveTo(p[0], p[1]));
          for (let k = 2; k + 1 < p.length; k += 2) ops.push(P.lineTo(p[k], p[k + 1]));
          ops.push(P.closePath(), P.fill());
          break;
        }
        case T.IMAGE: ops.push(...imageOps(page, await embed(a.src), p[0], p[1], p[2], p[3])); break;
        case T.TEXT: {
          // drawn as a crisp image so every script (Telugu, Hindi, emoji…) looks exactly as on screen
          const { bytes: png, b } = await annotPng(a);
          ops.push(...imageOps(page, await doc.embedPng(png), b.l, b.t, b.r, b.b));
          break;
        }
      }
      ops.push(P.popGraphicsState());
    }
    ops.push(P.popGraphicsState());
    page.pushOperators(...ops);
  }
  return save(doc);
}

// ---------------------------------------------------------------- page tools

export async function rotate(bytes, pages, deg) {
  const doc = await load(bytes), P = L();
  for (const i of pages) { const p = doc.getPage(i); p.setRotation(P.degrees((((p.getRotation().angle + deg) % 360) + 360) % 360)); }
  return save(doc);
}

export async function deletePages(bytes, pages) {
  const doc = await load(bytes);
  if (pages.length >= doc.getPageCount()) throw new Error("Can't delete every page");
  [...pages].sort((a, b) => b - a).forEach(i => doc.removePage(i));
  return save(doc);
}

export async function insertBlank(bytes, after) {
  const doc = await load(bytes), p = doc.getPage(after);
  const page = doc.insertPage(after + 1, [p.getWidth(), p.getHeight()]);
  page.setRotation(p.getRotation());
  return save(doc);
}

export async function movePage(bytes, from, to) {
  const doc = await load(bytes);
  const [cp] = await doc.copyPages(doc, [from]);
  doc.removePage(from);
  doc.insertPage(to, cp);
  return save(doc);
}

export async function extract(bytes, pages) {
  const src = await load(bytes), dst = await L().PDFDocument.create();
  (await dst.copyPages(src, pages)).forEach(p => dst.addPage(p));
  return save(dst);
}

export async function merge(bytes, other) {
  const a = await load(bytes), b = await load(other);
  (await a.copyPages(b, b.getPageIndices())).forEach(p => a.addPage(p));
  return save(a);
}

export async function pageNumbers(bytes) {
  const doc = await load(bytes), P = L(), pages = doc.getPages(), n = pages.length;
  for (let i = 0; i < n; i++) {
    const page = pages[i], [w, h] = dispSize(page), txt = `${i + 1} / ${n}`;
    const c = document.createElement('canvas'), k = 4;
    const x = c.getContext('2d');
    x.font = '10px Helvetica, Arial, sans-serif';
    const tw = x.measureText(txt).width;
    c.width = Math.ceil(tw * k) + 2; c.height = 14 * k;
    x.scale(k, k); x.font = '10px Helvetica, Arial, sans-serif'; x.fillStyle = '#4d4d4d'; x.fillText(txt, 0, 10);
    const img = await doc.embedPng(await canvasPng(c));
    const l = (w - tw) / 2, t = h - 28;
    page.pushOperators(P.pushGraphicsState(), P.concatTransformationMatrix(...displayToUser(page)), ...imageOps(page, img, l, t, l + c.width / k, t + 14), P.popGraphicsState());
  }
  return save(doc);
}

// ---------------------------------------------------------------- forms

export async function getFields(bytes) {
  const doc = await load(bytes), P = L(), out = [];
  let fields = [];
  try { fields = doc.getForm().getFields(); } catch (_) { return out; }
  for (const f of fields) {
    const name = f.getName();
    try {
      if (f instanceof P.PDFTextField) out.push({ name, kind: 'text', value: f.getText() || '' });
      else if (f instanceof P.PDFCheckBox) out.push({ name, kind: 'check', value: f.isChecked() });
      else if (f instanceof P.PDFDropdown || f instanceof P.PDFOptionList) out.push({ name, kind: 'choice', value: (f.getSelected() || [])[0] || '', options: f.getOptions() });
      else if (f instanceof P.PDFRadioGroup) out.push({ name, kind: 'choice', value: f.getSelected() || '', options: f.getOptions() });
    } catch (_) {}
  }
  return out;
}

export async function setFields(bytes, values) {
  const doc = await load(bytes), P = L(), form = doc.getForm();
  for (const [name, v] of Object.entries(values)) {
    try {
      const f = form.getField(name);
      if (f instanceof P.PDFTextField) f.setText(v);
      else if (f instanceof P.PDFCheckBox) v ? f.check() : f.uncheck();
      else if (v) f.select(v);
    } catch (_) {}
  }
  return save(doc);
}

// ---------------------------------------------------------------- compression

const nm = (v) => v && v.asString ? v.asString() : (v ? String(v) : '');

/** Which image streams we can safely re-encode, and how to decode them. */
function imageInfo(stream) {
  const P = L(), d = stream.dict;
  if (nm(d.get(P.PDFName.of('Subtype'))) !== '/Image') return null;
  if (d.get(P.PDFName.of('SMask')) || d.get(P.PDFName.of('Mask')) || d.get(P.PDFName.of('Decode'))) return null;
  const im = d.get(P.PDFName.of('ImageMask'));
  if (im && String(im) === 'true') return null;
  const bpc = d.get(P.PDFName.of('BitsPerComponent'));
  if (!bpc || bpc.asNumber() !== 8) return null;
  const w = d.get(P.PDFName.of('Width')).asNumber(), h = d.get(P.PDFName.of('Height')).asNumber();
  if (w * h < 40000) return null;
  let filter = d.get(P.PDFName.of('Filter'));
  if (filter instanceof P.PDFArray) { if (filter.size() !== 1) return null; filter = filter.get(0); }
  filter = nm(filter);
  let cs = d.get(P.PDFName.of('ColorSpace')), comps = 0;
  const csName = nm(cs);
  if (csName === '/DeviceRGB') comps = 3;
  else if (csName === '/DeviceGray') comps = 1;
  else if (cs instanceof P.PDFArray && nm(cs.get(0)) === '/ICCBased') {
    try { const icc = stream.dict.context.lookup(cs.get(1)); comps = icc.dict.get(P.PDFName.of('N')).asNumber(); } catch (_) { comps = 0; }
  }
  if (comps !== 1 && comps !== 3) return null;
  if (filter === '/DCTDecode') return { w, h, comps, kind: 'jpeg', len: stream.contents.length };
  if (filter === '/FlateDecode') {
    let predictor = 1;
    const dp = d.lookup(P.PDFName.of('DecodeParms'));
    if (dp) {
      if (!(dp instanceof P.PDFDict)) return null;
      const num = (k, def) => { const v = dp.lookup(P.PDFName.of(k)); return v ? v.asNumber() : def; };
      predictor = num('Predictor', 1);
      if (predictor !== 1 && !(predictor >= 10 && predictor <= 15)) return null; // TIFF predictor: skip
      if (predictor >= 10 && (num('Colors', 1) !== comps || num('BitsPerComponent', 8) !== 8 || num('Columns', 1) !== w)) return null;
    }
    return { w, h, comps, kind: 'flate', predictor, len: stream.contents.length };
  }
  return null;
}

async function decodeImage(stream, info, maxSide) {
  const k = Math.min(1, maxSide / Math.max(info.w, info.h));
  const tw = Math.max(1, Math.round(info.w * k)), th = Math.max(1, Math.round(info.h * k));
  const c = document.createElement('canvas');
  c.width = tw; c.height = th;
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  if (info.kind === 'jpeg') {
    const bmp = await createImageBitmap(new Blob([stream.contents], { type: 'image/jpeg' }));
    x.drawImage(bmp, 0, 0, tw, th);
    bmp.close && bmp.close();
  } else {
    let raw = L().decodePDFRawStream(stream).decode();
    if (info.predictor >= 10) raw = unPng(raw, info.w, info.h, info.comps);
    const src = document.createElement('canvas');
    src.width = info.w; src.height = info.h;
    const sx = src.getContext('2d'), id = sx.createImageData(info.w, info.h), o = id.data;
    for (let i = 0, j = 0, n = info.w * info.h; i < n; i++, j += info.comps) {
      const r = raw[j], g = info.comps === 3 ? raw[j + 1] : r, b = info.comps === 3 ? raw[j + 2] : r;
      o[i * 4] = r; o[i * 4 + 1] = g; o[i * 4 + 2] = b; o[i * 4 + 3] = 255;
    }
    sx.putImageData(id, 0, 0);
    x.drawImage(src, 0, 0, tw, th);
    src.width = src.height = 0;
  }
  return c;
}

/** Undo PNG row filters (None/Sub/Up/Average/Paeth) used by FlateDecode predictors 10–15. */
function unPng(data, w, h, bpp) {
  const stride = w * bpp, out = new Uint8Array(stride * h);
  let src = 0;
  for (let y = 0; y < h; y++) {
    const type = data[src++], row = y * stride, prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const raw = data[src++] || 0;
      const a = x >= bpp ? out[row + x - bpp] : 0, b = y ? out[prev + x] : 0, c = (y && x >= bpp) ? out[prev + x - bpp] : 0;
      let v;
      switch (type) {
        case 1: v = raw + a; break;
        case 2: v = raw + b; break;
        case 3: v = raw + ((a + b) >> 1); break;
        case 4: { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); break; }
        default: v = raw;
      }
      out[row + x] = v & 255;
    }
  }
  return out;
}

const jpegBytes = (c, q) => new Promise(res => c.toBlob(b => b.arrayBuffer().then(a => res(new Uint8Array(a))), 'image/jpeg', q));

/** Lists compressible images and decodes a preview sample (largest on preferPage, else overall). */
export async function scanImages(bytes, preferPage) {
  const doc = await load(bytes), P = L();
  const images = [];
  let imageBytes = 0, best = null, bestOnPage = null;
  const onPage = new Set();
  try {
    const res = doc.getPage(preferPage).node.Resources();
    const xo = res && res.lookup(P.PDFName.of('XObject'));
    if (xo) for (const [, ref] of xo.entries()) onPage.add(String(ref));
  } catch (_) {}
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof P.PDFRawStream)) continue;
    let info;
    try { info = imageInfo(obj); } catch (_) { info = null; }
    if (!info) continue;
    images.push(info);
    imageBytes += info.len;
    const cand = { ref, obj, info };
    if (!best || info.w * info.h > best.info.w * best.info.h) best = cand;
    if (onPage.has(String(ref)) && (!bestOnPage || info.w * info.h > bestOnPage.info.w * bestOnPage.info.h)) bestOnPage = cand;
  }
  const pick = bestOnPage || best;
  let sample = null;
  if (pick) { try { sample = await decodeImage(pick.obj, pick.info, 3000); } catch (_) {} }
  return { fileSize: bytes.length, imageBytes, images, sample, sampleW: pick ? pick.info.w : 0, sampleH: pick ? pick.info.h : 0 };
}

/** Re-encodes photos/scans as JPEG (quality 0..1, longer side capped). Returns {bytes, count}. */
export async function compress(bytes, maxSide, q) {
  const doc = await load(bytes), P = L();
  let count = 0;
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof P.PDFRawStream)) continue;
    let info;
    try { info = imageInfo(obj); } catch (_) { info = null; }
    if (!info) continue;
    try {
      const c = await decodeImage(obj, info, maxSide);
      const jpg = await jpegBytes(c, q);
      const w = c.width, h = c.height;
      c.width = c.height = 0;
      if (jpg.length >= info.len * 0.9) continue;
      doc.context.assign(ref, doc.context.stream(jpg, {
        Type: 'XObject', Subtype: 'Image', Width: w, Height: h,
        ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode',
      }));
      count++;
    } catch (_) {}
  }
  return { bytes: await save(doc), count };
}

export { jpegBytes };

// ---------------------------------------------------------------- images -> PDF

export async function imagesToPdf(files) {
  const doc = await L().PDFDocument.create();
  for (const f of files) {
    let bmp;
    try { bmp = await createImageBitmap(f, { imageOrientation: 'from-image' }); } catch (_) { continue; }
    const k = Math.min(1, 2200 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const img = await doc.embedJpg(await jpegBytes(c, 0.88));
    const land = c.width > c.height, pw = land ? 842 : 595, ph = land ? 595 : 842, m = 18;
    const s = Math.min((pw - 2 * m) / c.width, (ph - 2 * m) / c.height), w = c.width * s, h = c.height * s;
    doc.addPage([pw, ph]).drawImage(img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
    c.width = c.height = 0;
  }
  if (!doc.getPageCount()) throw new Error('No readable images');
  return save(doc);
}

/** A blank notebook page (A4) with optional ruling, drawn into the PDF itself so it prints and exports. */
export async function notePdf(paper = 'blank', pages = 1) {
  const P = L(), doc = await P.PDFDocument.create(), W = 595.28, H = 841.89;
  const line = P.rgb(0.70, 0.82, 0.93), margin = P.rgb(0.95, 0.62, 0.62);
  for (let k = 0; k < pages; k++) {
    const pg = doc.addPage([W, H]);
    if (paper === 'lined') {
      for (let y = H - 90; y > 30; y -= 26) pg.drawLine({ start: { x: 0, y }, end: { x: W, y }, thickness: 0.6, color: line });
      pg.drawLine({ start: { x: 64, y: 0 }, end: { x: 64, y: H }, thickness: 0.8, color: margin });
    } else if (paper === 'grid') {
      for (let y = H - 20; y > 0; y -= 20) pg.drawLine({ start: { x: 0, y }, end: { x: W, y }, thickness: 0.4, color: line });
      for (let x = 20; x < W; x += 20) pg.drawLine({ start: { x, y: 0 }, end: { x, y: H }, thickness: 0.4, color: line });
    } else if (paper === 'dots') {
      for (let y = H - 20; y > 0; y -= 20) for (let x = 20; x < W; x += 20) pg.drawCircle({ x, y, size: 0.9, color: P.rgb(0.62, 0.68, 0.76) });
    }
  }
  return save(doc);
}
