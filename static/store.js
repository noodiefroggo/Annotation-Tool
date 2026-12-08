'use strict';

// Everything the viewer saves or loads goes through `store`, so it never needs to know where the
// work lives. There are two versions with the same methods:
//
// - localStore(): the Annotate app on this computer, at localhost:3190. Everything works.
// - browserStore(): website mode, with no install. Documents live in this browser's IndexedDB,
//   PDFs are rendered here with pdf.js and are never uploaded. Website capture, the live
//   browser, the extension and direct Send need the app, so those methods reject.
//
// Calls reject with an Error that holds the reason. pickStore() decides which one runs.

const NEEDS_APP = 'This needs the Annotate app on your computer.';

function localStore() {
  const request = async (path, options) => {
    const res = await fetch(path, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  };
  const post = (path, body) => request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  return {
    mode: 'local',

    // Library and documents
    listDocs: () => request('/api/docs'),
    getApp: () => request('/api/app'),
    getDoc: (id) => request(`/api/docs/${id}`),
    getRevision: (id) => request(`/api/docs/${id}/revision`),
    getText: (id) => request(`/api/docs/${id}/text`),
    openSource: (source) => post('/api/open', source),
    uploadPdf: (file) => request(`/api/upload?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file }),
    uploadImage: (file) => request(`/api/image?name=${encodeURIComponent(file.name || 'image.png')}`, { method: 'POST', body: file }),
    refreshDoc: (id) => request(`/api/docs/${id}/refresh`, { method: 'POST' }),
    // The app moves the document to its trash folder rather than erasing it.
    deleteDoc: (id) => request(`/api/docs/${id}/delete`, { method: 'POST' }),
    pageUrl: (id, image, version) => `/files/${id}/pages/${image}${version ? `?v=${version}` : ''}`,

    // Marks
    saveMarks: (id, items) => request(`/api/docs/${id}/annotations`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }),
    }),
    saveMarksOnExit: (id, items) => navigator.sendBeacon(
      `/api/docs/${id}/annotations`, new Blob([JSON.stringify({ items })], { type: 'application/json' }),
    ),
    // Copy and Download do not count as a send in local mode: Send to Claude owns that.
    markSent: async (id, items, unsent) => ({ unsent }),

    // Live browser
    liveOpen: (options) => post('/api/live/open', options),
    liveState: () => request('/api/live/state'),
    liveCapture: (options) => post('/api/live/capture', options),
    liveInput: (events) => post('/api/live/input', { events }),
    liveGo: (action, url) => post('/api/live/go', { action, url }),
    liveViewport: (size) => post('/api/live/viewport', size),
    liveStreamUrl: () => `/api/live/stream?t=${Date.now()}`,

    // Send to Claude
    claudeState: () => request('/api/claude/state'),
    sendDoc: (id, options) => post(`/api/docs/${id}/send`, options),
  };
}

// ---------------------------------------------------------------- website mode

const DB_NAME = 'annotate';
const PDF_MAX_SIDE = 2400;

function openDb() {
  if (openDb.promise) return openDb.promise;
  openDb.promise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('docs', { keyPath: 'meta.id' });
      db.createObjectStore('files');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new Error('This browser blocked local storage, so nothing can be saved.'));
  });
  return openDb.promise;
}

async function dbRun(stores, mode, work) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result;
    Promise.resolve(work(tx, (value) => { result = value; })).catch(reject);
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('Saving failed'));
    tx.onabort = () => reject(tx.error || new Error('Saving failed. The browser may be out of space.'));
  });
}

const reqValue = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

// A short fingerprint of what a mark says, so an edited mark counts as new again. Mirrors
// mark_hash() in server.py in spirit; the two never compare with each other.
function markHash(item) {
  const text = JSON.stringify([item.kind, item.strokes, item.text, item.color, item.tag || null]);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

const unsentOf = (record) => record.annotations.items
  .filter((i) => record.sent?.[i.id] !== markHash(i)).map((i) => i.id);

function slugId(title) {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'doc';
  return `${slug.replace(/-$/, '')}-${Math.random().toString(36).slice(2, 8)}`;
}

let pdfjsLib = null;
async function loadPdfjs() {
  if (!pdfjsLib) {
    const base = new URL('static/', document.baseURI);
    pdfjsLib = await import(new URL('pdf.min.mjs', base).href);
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', base).href;
  }
  return pdfjsLib;
}

const canvasBlob = (canvas, type, quality) => new Promise((resolve, reject) => {
  canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not draw the page'))), type, quality);
});

// Words with boxes in page points from the top-left, the same shape server.py stores:
// [x0, y0, x1, y1, word]. pdf.js gives runs of text, so words share a run's box by length.
function pdfWords(content, viewport) {
  const words = [];
  for (const item of content.items) {
    if (!item.str || !item.str.trim()) continue;
    const [, , , , e, f] = item.transform;
    const height = item.height || Math.hypot(item.transform[2], item.transform[3]);
    const box = viewport.convertToViewportRectangle([e, f, e + item.width, f + height]);
    const x0 = Math.min(box[0], box[2]);
    const x1 = Math.max(box[0], box[2]);
    const y0 = Math.min(box[1], box[3]);
    const y1 = Math.max(box[1], box[3]);
    const perChar = (x1 - x0) / Math.max(item.str.length, 1);
    let at = 0;
    for (const part of item.str.split(/(\s+)/)) {
      if (part.trim()) {
        const r = (v) => Math.round(v * 10) / 10;
        words.push([r(x0 + at * perChar), r(y0), r(x0 + (at + part.length) * perChar), r(y1), part]);
      }
      at += part.length;
    }
  }
  return words;
}

function browserStore() {
  const urls = new Map();
  const keyOf = (id, image) => `${id}/${image}`;

  async function cacheUrls(id, images) {
    const missing = images.filter((image) => image && !urls.has(keyOf(id, image)));
    if (!missing.length) return;
    await dbRun(['files'], 'readonly', async (tx) => {
      const files = tx.objectStore('files');
      await Promise.all(missing.map(async (image) => {
        const blob = await reqValue(files.get(keyOf(id, image)));
        if (blob) urls.set(keyOf(id, image), URL.createObjectURL(blob));
      }));
    });
  }

  const getRecord = (id) => dbRun(['docs'], 'readonly', async (tx, done) => {
    done(await reqValue(tx.objectStore('docs').get(id)));
  });

  async function payload(id) {
    const record = await getRecord(id);
    if (!record) throw new Error('That document is not in this browser any more.');
    await cacheUrls(id, record.meta.pages.map((p) => p.img));
    return {
      meta: record.meta,
      annotations: record.annotations,
      unsent: unsentOf(record),
      paths: { latest: 'this browser' },
    };
  }

  async function saveNew(meta, files, text) {
    const now = Date.now() / 1000;
    Object.assign(meta, { created: now, updated: now, render_rev: 1 });
    const record = { meta, annotations: { rev: 0, items: [], updated: 0 }, text, sent: {} };
    await dbRun(['docs', 'files'], 'readwrite', (tx) => {
      tx.objectStore('docs').put(record);
      for (const [name, blob] of files) tx.objectStore('files').put(blob, keyOf(meta.id, name));
    });
    return payload(meta.id);
  }

  const unsupported = async () => { throw new Error(NEEDS_APP); };

  return {
    mode: 'browser',

    async listDocs() {
      const records = await dbRun(['docs'], 'readonly', async (tx, done) => {
        done(await reqValue(tx.objectStore('docs').getAll()));
      });
      const docs = records.map((r) => ({
        id: r.meta.id,
        title: r.meta.title,
        kind: r.meta.kind,
        source: r.meta.source,
        pages: r.meta.pages.length,
        notes: r.annotations.items.length,
        updated: Math.max(r.meta.updated || 0, r.annotations.updated || 0),
        thumb: r.meta.pages[0]?.img || null,
      })).sort((a, b) => b.updated - a.updated);
      await Promise.all(docs.map((d) => cacheUrls(d.id, [d.thumb])));
      return { docs };
    },
    getApp: async () => ({ mode: 'browser', extension: false, folder: '', settings: {} }),
    getDoc: (id) => payload(id),
    async getRevision(id) {
      const record = await getRecord(id);
      return { rev: record?.annotations.rev || 0, pages: record?.meta.pages.length || 0 };
    },
    async getText(id) {
      return (await getRecord(id))?.text || {};
    },
    openSource: unsupported,
    refreshDoc: unsupported,

    async uploadPdf(file) {
      const pdfjs = await loadPdfjs();
      const data = new Uint8Array(await file.arrayBuffer());
      let pdf;
      try {
        pdf = await pdfjs.getDocument({ data }).promise;
      } catch {
        throw new Error(`${file.name} could not be opened as a PDF.`);
      }
      const id = slugId(file.name.replace(/\.pdf$/i, ''));
      const pages = [];
      const files = [];
      const text = {};
      const canvas = document.createElement('canvas');
      for (let n = 1; n <= pdf.numPages; n++) {
        const page = await pdf.getPage(n);
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(2, PDF_MAX_SIDE / Math.max(base.width, 1));
        const viewport = page.getViewport({ scale });
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, canvas, viewport }).promise;
        const name = `p${String(n).padStart(3, '0')}.jpg`;
        files.push([name, await canvasBlob(canvas, 'image/jpeg', 0.9)]);
        pages.push({ n, w: base.width, h: base.height, scale, img: name });
        text[String(n)] = { words: pdfWords(await page.getTextContent(), base), elements: [] };
        page.cleanup();
      }
      await pdf.destroy();
      return saveNew({ id, title: file.name, kind: 'pdf', source: file.name, unit: 'pt', pages }, files, text);
    },

    // A screenshot or any image, from a file, a drop or a paste.
    async uploadImage(file) {
      const bitmap = await createImageBitmap(file).catch(() => null);
      if (!bitmap) throw new Error(`${file.name || 'That image'} could not be opened.`);
      const title = file.name && file.name !== 'image.png' ? file.name : `Screenshot ${new Date().toLocaleString()}`;
      const type = file.type === 'image/jpeg' ? 'jpg' : 'png';
      const name = `p001.${type}`;
      const page = { n: 1, w: bitmap.width, h: bitmap.height, scale: 1, img: name };
      bitmap.close();
      const id = slugId(title.replace(/\.\w+$/, ''));
      return saveNew({ id, title, kind: 'image', source: title, unit: 'px', pages: [page] }, [[name, file]], {});
    },

    async deleteDoc(id) {
      const record = await getRecord(id);
      if (!record) return;
      await dbRun(['docs', 'files'], 'readwrite', (tx) => {
        tx.objectStore('docs').delete(id);
        for (const p of record.meta.pages) tx.objectStore('files').delete(keyOf(id, p.img));
      });
      for (const p of record.meta.pages) {
        const url = urls.get(keyOf(id, p.img));
        if (url) URL.revokeObjectURL(url);
        urls.delete(keyOf(id, p.img));
      }
    },

    pageUrl: (id, image) => urls.get(keyOf(id, image)) || '',

    async saveMarks(id, items) {
      return dbRun(['docs'], 'readwrite', async (tx, done) => {
        const docs = tx.objectStore('docs');
        const record = await reqValue(docs.get(id));
        if (!record) throw new Error('That document is not in this browser any more.');
        record.annotations = { rev: (record.annotations.rev || 0) + 1, items, updated: Date.now() / 1000 };
        docs.put(record);
        done({ rev: record.annotations.rev, unsent: unsentOf(record) });
      });
    },
    saveMarksOnExit(id, items) {
      this.saveMarks(id, items).catch(() => undefined);
    },
    async markSent(id, items) {
      return dbRun(['docs'], 'readwrite', async (tx, done) => {
        const docs = tx.objectStore('docs');
        const record = await reqValue(docs.get(id));
        record.sent = record.sent || {};
        for (const item of items) record.sent[item.id] = markHash(item);
        docs.put(record);
        done({ unsent: unsentOf(record) });
      });
    },

    liveOpen: unsupported,
    liveState: unsupported,
    liveCapture: unsupported,
    liveInput: unsupported,
    liveGo: unsupported,
    liveViewport: unsupported,
    liveStreamUrl: () => '',

    claudeState: async () => ({ listeners: [], recent: [] }),
    sendDoc: unsupported,
  };
}

// The local app answers /api/app on its own origin. Anywhere else, or with ?mode=browser for
// testing, the viewer runs in website mode. Phase 4 adds reaching the app from the website.
async function pickStore() {
  if (new URLSearchParams(location.search).get('mode') === 'browser') return browserStore();
  try {
    const res = await fetch('api/app', { signal: AbortSignal.timeout(1500) });
    if (res.ok && (res.headers.get('content-type') || '').includes('json')) return localStore();
  } catch { /* no local app here */ }
  return browserStore();
}

let store = null;
