// Stands in for server.js inside the browser, so the real screens can be tried without hosting.
import { normalize, normalizeSettings, estimateProblems, DEFAULT_SETTINGS, COVER, uid } from './model.js';
import { parseAddress, matchParcels } from './parcels.js';

const CITY = 'Sarasota'; // The records packed with the demo.

// ---------- Storage: this browser, or memory if the browser refuses ----------
const KEY = 'state';
const dbReady = new Promise((resolve) => {
  try {
    const req = indexedDB.open('mold-inspection-demo', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = req.onblocked = () => resolve(null);
  } catch { resolve(null); }
});
async function kv(mode, fn) {
  const db = await dbReady;
  if (!db) return undefined;
  return new Promise((resolve) => {
    const tx = db.transaction('kv', mode);
    const req = fn(tx.objectStore('kv'));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => resolve(undefined);
  });
}
const persist = () => kv('readwrite', (s) => s.put(state, KEY));

const today = () => {
  const t = new Date();
  return [t.getFullYear(), t.getMonth() + 1, t.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
};
const sample = () => normalize({
  client: { name: 'Sample Customer', phone: '555-0142', email: 'sample@example.com' },
  property: { address: '100 Example Lane, Anytown, FL', type: 'House', yearBuilt: '1994', sqft: 1850,
    sections: [{ label: 'Main house', length: 45, width: 34 }, { label: 'Back addition', length: 20, width: 16 }] },
  date: today(), inspector: 'Demo Owner',
  reason: 'Musty smell in the hall bathroom since a supply line leak in October.',
  outdoor: { temp: 84, rh: 74 },
  rooms: [
    { name: 'Hall bathroom', sqft: 60, sections: [{ length: 10, width: 6 }], temp: 77, rh: 68, growth: 'suspected', area: 14, odor: 'yes', staining: 'yes', leak: 'no',
      source: 'Supply line behind the vanity. Repaired, but the wall was never dried.',
      notes: 'Dark spotting on the drywall behind and beside the vanity.',
      readings: [{ location: 'Wall behind vanity', material: 'Drywall', value: 27.5, level: 'wet' }, { location: 'Baseboard by door', material: 'Wood', value: 17, level: 'elevated' }] },
    { name: 'Main bedroom', sqft: 182, sections: [{ length: 14, width: 13 }], temp: 75, rh: 54, growth: 'none', odor: 'no', staining: 'no', leak: 'no',
      readings: [{ location: 'Wall shared with bathroom', material: 'Drywall', value: 9, level: 'dry' }] },
  ],
  samples: [{ type: 'Tape lift', location: 'Wall behind vanity', labId: 'A-01' }],
  summary: 'Suspected growth covers about 14 sq ft of drywall in the hall bathroom. The wall behind the vanity is still wet. No growth was seen in the main bedroom.',
  recommendations: 'Dry the wall cavity and confirm the supply line repair is holding. Have the affected drywall removed under containment.',
});
const fresh = () => ({
  settings: { ...structuredClone(DEFAULT_SETTINGS), name: 'Your Mold Company' },
  logo: null,
  inspections: [{ id: uid(), version: 1, status: 'draft', data: sample(), updated: Date.now() }],
  photos: [],
  users: [{ id: 1, name: 'Demo Owner', email: 'owner@example.com', role: 'owner', active: 1 }],
});
let state = fresh();

// ---------- Photo addresses ----------
const urls = new Map();
const blobUrl = (key, bytes) => {
  if (!urls.has(key)) urls.set(key, URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' })));
  return urls.get(key);
};
globalThis.demo = {
  fileUrl(path) {
    if (path.startsWith('/logo')) return state.logo ? blobUrl(state.logo.key, state.logo.bytes) : '';
    const photo = state.photos.find((p) => `/photos/${p.id}` === path);
    return photo ? blobUrl(photo.id, photo.bytes) : '';
  },
};

// ---------- The same answers the real server gives ----------
const fail = (status, error, extra) => { throw Object.assign(new Error(error), { status, extra }); };
const find = (id) => state.inspections.find((i) => i.id === id) ?? fail(404, 'That inspection no longer exists.');
const view = (i) => ({ id: i.id, version: i.version, status: i.status, data: structuredClone(i.data),
  photos: state.photos.filter((p) => p.inspection === i.id).map(({ id, room, caption }) => ({ id, room, caption })) });
const editable = (i) => { if (i.status !== 'draft') fail(423, 'This inspection is complete. Reopen it to make changes.'); return i; };
const touch = (i) => { i.version++; i.updated = Date.now(); };

const routes = [
  ['GET', /^\/me$/, () => ({ user: state.users[0], settings: state.settings, hasLogo: Boolean(state.logo) })],
  ['GET', /^\/inspections$/, () => [...state.inspections].sort((a, b) => b.updated - a.updated).map((i) => ({
    id: i.id, status: i.status, updated: i.updated, date: i.data.date, inspector: i.data.inspector, client: i.data.client.name,
    address: i.data.property.address, rooms: i.data.rooms.length, affected: i.data.rooms.filter((r) => r.growth === 'suspected').length }))],
  ['POST', /^\/inspections$/, (_, body) => {
    const id = uid();
    state.inspections.push({ id, version: 1, status: 'draft', data: normalize({ inspector: state.users[0].name, ...body }), updated: Date.now() });
    return { id };
  }],
  ['GET', /^\/inspections\/(\w+)$/, ([id]) => view(find(id))],
  ['PUT', /^\/inspections\/(\w+)$/, ([id], body) => {
    const i = find(id);
    if (i.version !== body.version) fail(409, 'Someone else changed this inspection.', { current: view(i) });
    editable(i).data = normalize(body.data);
    touch(i);
    return { version: i.version };
  }],
  ['POST', /^\/inspections\/(\w+)\/status$/, ([id], body) => { const i = find(id); i.status = body.status; touch(i); return view(i); }],
  ['DELETE', /^\/inspections\/(\w+)$/, ([id]) => {
    state.inspections = state.inspections.filter((i) => i.id !== id);
    state.photos = state.photos.filter((p) => p.inspection !== id);
    return { ok: true };
  }],
  ['PUT', /^\/inspections\/(\w+)\/photos\/(\w+)\?room=(\w*)$/, ([inspection, id, room], bytes) => {
    editable(find(inspection));
    if (room === COVER) state.photos = state.photos.filter((p) => p.inspection !== inspection || p.room !== COVER || p.id === id);
    if (!state.photos.some((p) => p.id === id)) state.photos.push({ id, inspection, room, caption: '', bytes });
    return { ok: true };
  }],
  ['PATCH', /^\/photos\/(\w+)$/, ([id], body) => { state.photos.find((p) => p.id === id).caption = body.caption.slice(0, 300); return { ok: true }; }],
  ['DELETE', /^\/photos\/(\w+)$/, ([id]) => { state.photos = state.photos.filter((p) => p.id !== id); return { ok: true }; }],
  ['PUT', /^\/settings$/, (_, body) => (state.settings = normalizeSettings(body))],
  ['PUT', /^\/logo$/, (_, bytes) => { state.logo = { key: uid(), bytes }; return { ok: true }; }],
  ['GET', /^\/parcels\?q=(.*)$/, async ([q]) => {
    const text = decodeURIComponent(q);
    const number = Number(parseAddress(text).number);
    const res = await realFetch(`parcels-${number % 40}.csv`);
    if (!res.ok) return { loaded: false, results: [], more: 0 };
    const [head, ...lines] = (await res.text()).split('\n');
    const names = head.split(',');
    const records = lines.filter((l) => l.startsWith(`${number} `)).map((l) => {
      const r = Object.fromEntries(l.split(',').map((v, n) => [names[n], v]));
      for (const k of ['sqft', 'built', 'lot', 'buildings', 'year']) r[k] = r[k] ? Number(r[k]) : null;
      return { ...r, city: CITY };
    });
    return { loaded: true, ...matchParcels(text, records) };
  }],
  ['DELETE', /^\/logo$/, () => { state.logo = null; return { ok: true }; }],
  ['GET', /^\/users$/, () => state.users],
  ['POST', /^\/(users|password|logout)$/, () => fail(400, 'Staff accounts and passwords are turned off in the demo.')],
];
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (url, options = {}) => {
  if (typeof url !== 'string' || !url.startsWith('/api/')) return realFetch(url, options);
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const { method = 'GET', body } = options;
  try {
    const input = body instanceof Blob ? await body.arrayBuffer() : body ? JSON.parse(body) : {};
    for (const [m, pattern, handle] of routes) {
      const match = m === method && pattern.exec(url.slice(4));
      if (!match) continue;
      const result = structuredClone(await handle(match.slice(1), input));
      if (method !== 'GET') await persist();
      return reply(200, result);
    }
    return reply(404, { error: 'That is not part of the demo.' });
  } catch (err) {
    if (!err.status) console.error(err);
    return reply(err.status ?? 500, { error: err.message, ...err.extra });
  }
};

// ---------- PDFs ----------
const scripts = {};
const script = (src) => (scripts[src] ??= new Promise((resolve, reject) => {
  const el = Object.assign(document.createElement('script'), { src, onload: resolve, onerror: () => { delete scripts[src]; reject(new Error('The PDF tools could not load. Check your connection and try again.')); } });
  document.head.append(el);
}));
const downloads = globalThis.claude?.use ? globalThis.claude.use('downloads').catch(() => null) : Promise.resolve(null);

async function openPdf(id, kind) {
  const d = document.createElement('dialog');
  d.className = 'pdf-view';
  d.innerHTML = '<header><button type="button" class="btn" data-close>Close</button><button type="button" class="btn primary" data-save hidden>Save PDF</button></header><div class="pdf-pages"><p class="center">Making the PDF…</p></div>';
  const pages = d.querySelector('.pdf-pages');
  d.querySelector('[data-close]').addEventListener('click', () => d.close());
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
  try {
    const ins = view(find(id));
    if (kind === 'estimate' && estimateProblems(ins.data.estimate).length) throw new Error('The estimate is not finished.');
    await script(globalThis.demoLibs.pdfkit);
    const { reportPdf, estimatePdf } = await import('./pdf.js');
    const photos = state.photos.filter((p) => p.inspection === id).map((p) => ({ ...p, file: p.bytes }));
    const blob = await (kind === 'report' ? reportPdf : estimatePdf)({ ...ins, photos, settings: state.settings, logo: state.logo?.bytes ?? null });

    downloads.then((api) => {
      if (!api) return;
      const save = d.querySelector('[data-save]');
      save.hidden = false;
      save.addEventListener('click', async () => {
        save.disabled = true;
        try { await api.save({ filename: `demo-${kind}.pdf`, data: blob }); } catch { /* The person declined. */ }
        save.disabled = false;
      });
    });

    await script(globalThis.demoLibs.viewer);
    globalThis.pdfjsLib.GlobalWorkerOptions.workerSrc = globalThis.demoLibs.worker;
    const pdf = await globalThis.pdfjsLib.getDocument({ data: await blob.arrayBuffer(), isEvalSupported: false }).promise;
    pages.replaceChildren();
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const viewport = page.getViewport({ scale: 2 });
      const canvas = Object.assign(document.createElement('canvas'), { width: viewport.width, height: viewport.height });
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', `Page ${n} of ${pdf.numPages}`);
      pages.append(canvas);
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    }
  } catch (err) {
    console.error(err);
    const p = Object.assign(document.createElement('p'), { className: 'center', textContent: err.message });
    pages.replaceChildren(p);
  }
}

document.addEventListener('click', (e) => {
  const link = e.target.closest('a');
  if (!link) return;
  const pdf = /^\/api\/inspections\/(\w+)\/(report|estimate)\.pdf$/.exec(link.getAttribute('href'));
  if (pdf) {
    e.preventDefault();
    if (link.getAttribute('aria-disabled') !== 'true') openPdf(pdf[1], pdf[2]);
  } else if (link.getAttribute('href').startsWith('blob:')) e.preventDefault(); // New tabs are blocked here.
});

const reset = document.getElementById('demo-reset');
let sure;
reset.addEventListener('click', async () => {
  if (!sure) {
    reset.textContent = 'Erase everything?';
    sure = setTimeout(() => { sure = null; reset.textContent = 'Start over'; }, 4000);
    return;
  }
  clearTimeout(sure);
  sure = null;
  reset.textContent = 'Start over';
  state = fresh();
  await persist();
  location.hash = '#/'; // Leaves any open inspection first.
  setTimeout(() => dispatchEvent(new HashChangeEvent('hashchange')), 50);
});

const kept = await kv('readonly', (s) => s.get(KEY));
if (kept) {
  state = kept;
  state.settings = normalizeSettings(state.settings);
  for (const i of state.inspections) i.data = normalize(i.data);
}
await import('./app.js');
