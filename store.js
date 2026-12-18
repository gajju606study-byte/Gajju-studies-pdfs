// IndexedDB library: every PDF you open is kept here with its editable layer, position and dock state.
const DB = 'gajju-pdf', VER = 1;
let dbp = null;

function db() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB, VER);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('bytes')) d.createObjectStore('bytes');
        if (!d.objectStoreNames.contains('handles')) d.createObjectStore('handles');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbp;
}

async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode), s = t.objectStore(store);
    let out;
    const r = fn(s);
    if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}

export const listDocs = async () => (await tx('docs', 'readonly', s => s.getAll())) || [];
export const getDoc = (id) => tx('docs', 'readonly', s => s.get(id));
export const putDoc = (meta) => tx('docs', 'readwrite', s => s.put(meta));
export const getBytes = async (id) => { const b = await tx('bytes', 'readonly', s => s.get(id)); return b ? new Uint8Array(b) : null; };
export const putBytes = (id, bytes) => tx('bytes', 'readwrite', s => s.put(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), id));
export const getHandle = (id) => tx('handles', 'readonly', s => s.get(id)).catch(() => null);
export const putHandle = (id, h) => tx('handles', 'readwrite', s => s.put(h, id)).catch(() => null);

export async function removeDoc(id) {
  await tx('docs', 'readwrite', s => s.delete(id));
  await tx('bytes', 'readwrite', s => s.delete(id));
  await tx('handles', 'readwrite', s => s.delete(id)).catch(() => {});
}

export async function hashId(bytes) {
  try {
    const d = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(d)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (_) {
    let h = 2166136261;
    for (let i = 0; i < bytes.length; i += 97) h = Math.imul(h ^ bytes[i], 16777619);
    return 'f' + (h >>> 0).toString(16) + bytes.length.toString(16);
  }
}

// ---------------------------------------------------------------- settings (localStorage)

const DEF = {
  theme: 0, layout: 0, tabs: true, night: false, keepOn: false, scribble: true,
  tbPort: 0, tbLand: 3, undoShow: true, undoPos: {},
  eraserMode: 'stroke', eraserSize: 14, laserMode: 'stay', laserDur: 3.5,
};

export const settings = {
  get(k) {
    try { const v = JSON.parse(localStorage.getItem('s_' + k)); return v === null ? DEF[k] : v; } catch (_) { return DEF[k]; }
  },
  set(k, v) { localStorage.setItem('s_' + k, JSON.stringify(v)); },
};
