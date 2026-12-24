import {
  uid, num, feet, sectionSqft, measuredSqft, COVER, normalize, totals, lineCents, money, estimateProblems, linesFromFindings, reportGaps,
  PROPERTY_TYPES, MATERIALS, SAMPLE_TYPES, LABELS, RATE_BASIS,
} from './model.js';
import { parseAddress, parcelAddress, propertyType } from './parcels.js';
import { drafts, queuedPhotos } from './store.js';

const root = document.getElementById('app');
// The demo build supplies its own photo addresses, because it has no server.
const fileUrl = (path) => globalThis.demo?.fileUrl(path) ?? `/api${path}`;
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
let me = null;
let settings = null;
let hasLogo = false;
let cur = null; // The inspection open in the editor.

// ---------- Talking to the server ----------
class ApiError extends Error {
  constructor(status, message, body = {}) { super(message); this.status = status; this.body = body; }
}
async function api(method, path, body) {
  const isBlob = body instanceof Blob;
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: { 'X-App': '1', ...(body && { 'Content-Type': isBlob ? 'image/jpeg' : 'application/json' }) },
      body: isBlob ? body : body && JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'No connection. Try again when you have a signal.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? `The server did not respond properly (${res.status}).`, data);
  return data;
}

let toastTimer;
function toast(message) {
  const t = document.getElementById('toast');
  t.textContent = message;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 4500);
}

/** Asks in a dialog. Resolves to the form values, or null if cancelled. */
function ask({ title, body = '', fields = '', confirm, cancel = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2>${body && `<p>${esc(body)}</p>`}${fields}
      <div class="actions"><button type="submit" class="btn ${danger ? 'danger' : 'primary'}">${esc(confirm)}</button>
      <button type="button" class="btn" data-cancel>${esc(cancel)}</button></div></form>`;
    document.body.append(d);
    let result = null;
    d.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      result = Object.fromEntries(new FormData(e.target));
      d.close();
    });
    d.querySelector('[data-cancel]').addEventListener('click', () => d.close());
    d.addEventListener('close', () => { d.remove(); resolve(result); });
    d.showModal();
  });
}

// ---------- Form pieces ----------
const at = (obj, path) => path.split('.').reduce((o, k) => o?.[k], obj);
function assign(obj, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  keys.reduce((o, k) => o[k], obj)[last] = value;
}
const field = (label, path, { type = 'text', number = false, length = false, unit = '', attrs = '', src = cur.data } = {}) => `
  <label class="field"><span>${esc(label)}</span><span class="input">
    <input type="${type}" ${number ? 'inputmode="decimal" data-number' : ''} ${length ? 'data-length' : ''} data-bind="${path}" value="${esc(at(src, path))}" autocomplete="off" ${attrs}>
    ${unit && `<em${unit === '$' ? ' class="before"' : ''}>${esc(unit)}</em>`}</span></label>`;
/** Length and width boxes that work out the square feet. Odd shapes use more than one section. */
function measure(path, title, sizeLabel, labelled) {
  const owner = at(cur.data, path);
  return `${field(sizeLabel, `${path}.sqft`, { number: true, unit: 'sq ft' })}
    <div class="measure"><h3>${esc(title)}</h3>
      <small>In feet. You can type 12.5 or 12' 6". For an L shape, add a section for each part.</small>
      ${owner.sections.map((s, n) => `<div class="section-row">${labelled ? field('Part of the house', `${path}.sections.${n}.label`, { attrs: 'placeholder="First floor, addition"' }) : ''}
        <div class="sides">${field('Length', `${path}.sections.${n}.length`, { length: true, unit: 'ft' })}${field('Width', `${path}.sections.${n}.width`, { length: true, unit: 'ft' })}</div>
        <div class="line-foot"><button type="button" class="link" data-act="remove-section" data-path="${path}" data-n="${n}">Remove</button><b data-section="${path}.sections.${n}"></b></div></div>`).join('')}
      <button type="button" class="btn" data-act="add-section" data-path="${path}">${owner.sections.length ? 'Add another section' : 'Measure length and width'}</button></div>`;
}
function drawSections() {
  document.querySelectorAll('[data-section]').forEach((el) => {
    const n = sectionSqft(at(cur.data, el.dataset.section));
    el.textContent = n === null ? 'Needs length and width' : `${n.toLocaleString('en-US')} sq ft`;
  });
}
/** Puts the measured total in the size box, which can still be typed over. */
function recalculate(path) {
  const owner = at(cur.data, path);
  const total = measuredSqft(owner.sections);
  if (total !== null) owner.sqft = total;
  const box = root.querySelector(`[data-bind="${path}.sqft"]`);
  if (box) box.value = owner.sqft ?? '';
  drawSections();
}
const area = (label, path, { rows = 4, hint = '', src = cur.data } = {}) => `
  <label class="field"><span>${esc(label)}</span>${hint && `<small>${esc(hint)}</small>`}
    <textarea rows="${rows}" data-bind="${path}">${esc(at(src, path))}</textarea></label>`;
const select = (label, path, options, { blank = 'Choose', src = cur.data } = {}) => `
  <label class="field"><span>${esc(label)}</span><select data-bind="${path}">
    ${blank === null ? '' : `<option value="">${esc(blank)}</option>`}
    ${options.map((o) => { const [v, t] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(v)}" ${at(src, path) === v ? 'selected' : ''}>${esc(t)}</option>`; }).join('')}
  </select></label>`;
/** Big tap targets for a short list of answers. Tapping the chosen one again clears it. */
const choice = (label, path, group) => `
  <fieldset class="field choice"><legend>${esc(label)}</legend><div>
    ${Object.entries(LABELS[group]).filter(([v]) => v).map(([v, t]) =>
      `<button type="button" data-choice="${path}" data-value="${v}" aria-pressed="${at(cur.data, path) === v}">${esc(t)}</button>`).join('')}
  </div></fieldset>`;

// ---------- Saving ----------
// Each edit goes to the phone first, then to the server.
let saveTimer;
let retryTimer;

function edited() {
  if (!cur) return;
  cur.dirty = true;
  cur.edits++;
  storeDraft(cur);
  clearTimeout(saveTimer);
  const ins = cur;
  saveTimer = setTimeout(() => save(ins), 700);
  showSync();
}
function storeDraft(ins) {
  drafts.put({ id: ins.id, version: ins.version, data: normalize(ins.data) })
    .then(() => { ins.localFailed = false; }, () => { ins.localFailed = true; showSync(); });
}

async function save(ins) {
  if (!ins.dirty || ins.blocked) return;
  if (ins.saving) { await ins.saving; return save(ins); }
  const edits = ins.edits;
  const data = normalize(ins.data);
  ins.saving = (async () => {
    try {
      const { version } = await api('PUT', `/inspections/${ins.id}`, { version: ins.version, data });
      saved(ins, version, edits);
    } catch (err) {
      const current = err.body?.current;
      if (err.status === 409 && ins.lastSent && JSON.stringify(current.data) === ins.lastSent) {
        // Our own earlier save got through but its reply was lost. Carry on from there.
        ins.version = current.version;
        if (JSON.stringify(data) === ins.lastSent) saved(ins, current.version, edits);
        else retrySoon(ins, 0);
      } else if (err.status === 409) {
        ins.blocked = true;
        queueMicrotask(() => resolveConflict(ins, current));
      } else if (err.status === 0 || err.status >= 500) {
        ins.lastSent = JSON.stringify(data);
        ins.offline = true;
        retrySoon(ins, 8000);
      } else {
        ins.problem = err.message;
        if (err.status === 401) signedOut();
        else toast(err.message);
      }
    }
  })();
  await ins.saving;
  ins.saving = null;
  showSync();
}
function saved(ins, version, edits) {
  ins.version = version;
  ins.offline = false;
  ins.problem = '';
  ins.lastSent = null;
  if (ins.edits === edits) {
    ins.dirty = false;
    drafts.delete(ins.id).catch(() => {});
  } else {
    storeDraft(ins);
    retrySoon(ins, 300);
  }
}
function retrySoon(ins, ms) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { save(ins); if (ms > 1000) sendPhotos(); }, ms);
}
async function resolveConflict(ins, current) {
  const mine = await ask({
    title: 'This inspection was changed on another device',
    body: 'Only one version can be kept. Your version replaces theirs, or theirs replaces what you just typed.',
    confirm: 'Keep my version', cancel: 'Use the other version',
  });
  ins.version = current.version;
  ins.blocked = false;
  if (mine && current.status === 'draft') {
    ins.dirty = true;
    storeDraft(ins);
    await save(ins);
  } else {
    if (mine) toast('That inspection is already complete, so the completed version was kept.');
    Object.assign(ins, { data: current.data, status: current.status, photos: current.photos, dirty: false });
    await drafts.delete(ins.id).catch(() => {});
  }
  if (cur === ins) drawEditor();
}

let sending = false;
async function sendPhotos() {
  if (sending || !me) return;
  sending = true;
  try {
    for (const p of await queuedPhotos.all()) {
      try {
        await api('PUT', `/inspections/${p.inspection}/photos/${p.id}?room=${encodeURIComponent(p.room)}`, p.blob);
      } catch (err) {
        if (err.status === 0 || err.status >= 500 || err.status === 401) {
          clearTimeout(sendPhotos.timer);
          sendPhotos.timer = setTimeout(sendPhotos, 10000);
          break;
        }
        await queuedPhotos.put({ ...p, error: err.message });
        if (cur?.id === p.inspection) { cur.queued = cur.queued.map((q) => (q.id === p.id ? { ...q, error: err.message } : q)); drawPhotos(); }
        continue;
      }
      await queuedPhotos.delete(p.id);
      if (cur?.id === p.inspection) {
        cur.queued = cur.queued.filter((q) => q.id !== p.id);
        if (p.room === COVER) cur.photos = cur.photos.filter((x) => x.room !== COVER);
        if (!cur.photos.some((x) => x.id === p.id)) cur.photos.push({ id: p.id, room: p.room, caption: '' });
        drawPhotos();
      }
    }
  } catch { /* The browser database is unavailable. addPhotos reports it. */ } finally {
    sending = false;
    showSync();
  }
}

function showSync() {
  const el = document.getElementById('sync');
  if (!el || !cur) return;
  const waiting = cur.queued.length;
  const [tone, text] =
    cur.problem ? ['bad', 'Not saved']
    : cur.dirty && cur.localFailed ? ['bad', 'Not saved yet. Keep this page open']
    : cur.dirty && cur.offline ? ['warn', 'Saved on this device, waiting for signal']
    : cur.dirty ? ['', 'Saving…']
    : waiting ? ['warn', `${waiting} photo${waiting > 1 ? 's' : ''} waiting to upload`]
    : ['ok', 'Saved'];
  el.className = `sync ${tone}`;
  el.textContent = text;
  // PDFs and finishing use the server's copy, so they wait until it is up to date.
  const busy = cur.dirty || waiting > 0;
  document.querySelectorAll('[data-needs-sync]').forEach((b) => {
    if (b.tagName === 'A') b.setAttribute('aria-disabled', busy); else b.disabled = busy;
  });
}
addEventListener('online', () => { if (cur) save(cur); sendPhotos(); });
addEventListener('beforeunload', (e) => { if (cur?.dirty && cur.localFailed) e.preventDefault(); });

// ---------- Photos ----------
/** Shrinks to a sensible size and converts to JPEG, which also strips GPS data from the file. */
async function toJpeg(file, max) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * scale));
    c.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.84));
    if (!blob) throw new Error('No image');
    return blob;
  } finally { URL.revokeObjectURL(url); }
}
async function addPhotos(files, room) {
  const ins = cur;
  for (const file of files) {
    let blob;
    try { blob = await toJpeg(file, 1800); } catch { toast(`"${file.name}" could not be read as a photo.`); continue; }
    const p = { id: uid(), inspection: ins.id, room, blob };
    try { await queuedPhotos.put(p); } catch {
      toast('This device has no room to store the photo. Free up space, or turn off private browsing.');
      continue;
    }
    if (room === COVER) { // Only the newest front photo matters, so drop any still waiting.
      for (const old of ins.queued.filter((q) => q.room === COVER)) await queuedPhotos.delete(old.id).catch(() => {});
      ins.queued = ins.queued.filter((q) => q.room !== COVER);
    }
    ins.queued.push({ ...p, url: URL.createObjectURL(blob) });
    if (cur === ins) { drawPhotos(); showSync(); }
  }
  sendPhotos();
}
const inRoom = (room) => (p) => room ? p.room === room : p.room !== COVER && !cur.data.rooms.some((r) => r.id === p.room);
const hasCover = () => [...cur.photos, ...cur.queued].some(inRoom(COVER));
function coverHtml() {
  const locked = cur.status !== 'draft';
  const waiting = cur.queued.findLast(inRoom(COVER));
  const p = waiting ?? cur.photos.findLast(inRoom(COVER));
  return `${p ? `<img class="cover" src="${waiting ? waiting.url : fileUrl(`/photos/${p.id}`)}" alt="Front of the home">` : ''}
    ${waiting ? `<p class="muted">${esc(waiting.error ? `Not uploaded: ${waiting.error}` : 'Waiting to upload')}</p>` : ''}
    ${locked ? (p ? '' : '<p class="muted">No photo was added.</p>') : `<div class="quick"><label class="btn add-photo">${p ? 'Replace photo' : 'Add photo of the home'}<input type="file" accept="image/*" data-photos="${COVER}"></label>
      ${p ? `<button type="button" class="link" data-act="${waiting ? 'drop-photo' : 'delete-photo'}" data-id="${p.id}">Remove</button>` : ''}</div>`}`;
}
function photosHtml(room) {
  if (room === COVER) return coverHtml();
  const locked = cur.status !== 'draft';
  const done = cur.photos.filter(inRoom(room));
  const waiting = cur.queued.filter(inRoom(room));
  return `<ul class="photos">
    ${done.map((p) => `<li><a href="${fileUrl(`/photos/${p.id}`)}" target="_blank" rel="noopener"><img src="${fileUrl(`/photos/${p.id}`)}" alt="${esc(p.caption || 'Inspection photo')}" loading="lazy"></a>
      <input value="${esc(p.caption)}" data-caption="${p.id}" placeholder="Add a caption" aria-label="Photo caption" maxlength="300" ${locked ? 'disabled' : ''}>
      ${locked ? '' : `<button type="button" class="link" data-act="delete-photo" data-id="${p.id}">Remove</button>`}</li>`).join('')}
    ${waiting.map((p) => `<li class="waiting"><img src="${p.url}" alt="Photo waiting to upload"><span>${esc(p.error ? `Not uploaded: ${p.error}` : 'Waiting to upload')}</span>
      <button type="button" class="link" data-act="drop-photo" data-id="${p.id}">Remove</button></li>`).join('')}</ul>
    ${!done.length && !waiting.length ? '<p class="muted">No photos here yet.</p>' : ''}
    ${locked ? '' : `<label class="btn add-photo">Add photos<input type="file" accept="image/*" multiple data-photos="${room}"></label>`}`;
}
function drawPhotos() {
  const el = document.getElementById('photos');
  if (!el || el.contains(document.activeElement) && document.activeElement.matches('[data-caption]')) return;
  el.innerHTML = photosHtml(el.dataset.room);
}

// ---------- Pages ----------
const shell = (content, active = '') => `
  <header class="top"><a class="brand" href="#/">${hasLogo ? `<img src="${fileUrl('/logo')}" alt="">` : ''}<b>${esc(settings.name)}</b></a>
    <nav><a href="#/" ${active === 'home' ? 'aria-current="page"' : ''}>Inspections</a><a href="#/settings" ${active === 'settings' ? 'aria-current="page"' : ''}>Settings</a></nav></header>
  <main>${content}</main>`;

function signedOut() {
  me = null;
  authPage(false, 'Your session ended. Sign in again to pick up where you left off.');
}
function authPage(setup, note = '') {
  root.innerHTML = `<main class="auth"><h1>${setup ? 'Set up your app' : 'Sign in'}</h1>
    <p class="muted">${esc(note || (setup ? 'Create the owner account. The setup code is printed in the server log.' : 'Use the account your company gave you.'))}</p>
    <form id="auth">
      ${setup ? `<label class="field"><span>Setup code</span><input name="code" required autocomplete="off"></label>
        <label class="field"><span>Your name</span><input name="name" required autocomplete="name"></label>` : ''}
      <label class="field"><span>Email</span><input name="email" type="email" required autocomplete="username"></label>
      <label class="field"><span>Password</span>${setup ? '<small>At least 10 characters</small>' : ''}<input name="password" type="password" required ${setup ? 'minlength="10"' : ''} autocomplete="${setup ? 'new' : 'current'}-password"></label>
      <p class="error" role="alert"></p>
      <button class="btn primary wide">${setup ? 'Create owner account' : 'Sign in'}</button>
    </form></main>`;
  document.getElementById('auth').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = e.target.querySelector('button');
    button.disabled = true;
    try {
      await api('POST', setup ? '/setup' : '/login', Object.fromEntries(new FormData(e.target)));
      await boot();
    } catch (err) {
      e.target.querySelector('.error').textContent = err.message;
      button.disabled = false;
    }
  });
}

const shortDate = (iso) => iso ? new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'No date';
let home = { rows: [], filter: 'all', search: '' };

async function homePage() {
  root.innerHTML = shell('<p class="center">Loading…</p>', 'home');
  const [rows, local, photos] = await Promise.all([
    api('GET', '/inspections'), drafts.all().catch(() => []), queuedPhotos.all().catch(() => []),
  ]);
  const unsent = new Set([...local.map((d) => d.id), ...photos.map((p) => p.inspection)]);
  home.rows = rows.map((r) => ({ ...r, unsent: unsent.has(r.id) }));
  root.innerHTML = shell(`
    <div class="page-head"><h1>Inspections</h1><button class="btn primary" data-act="new">New inspection</button></div>
    <div class="filters"><input type="search" id="search" placeholder="Search client or address" aria-label="Search client or address" value="${esc(home.search)}">
      <div class="choice" role="group" aria-label="Status"><div>${[['all', 'All'], ['draft', 'In progress'], ['complete', 'Complete']].map(([v, t]) =>
        `<button type="button" data-filter="${v}" aria-pressed="${home.filter === v}">${t}</button>`).join('')}</div></div></div>
    <div id="list"></div>`, 'home');
  drawList();
}
function drawList() {
  const q = home.search.trim().toLowerCase();
  const rows = home.rows.filter((r) => (home.filter === 'all' || r.status === home.filter) &&
    (!q || `${r.client} ${r.address}`.toLowerCase().includes(q)));
  document.getElementById('list').innerHTML = rows.length ? `<ul class="rows">${rows.map((r) => `
    <li><a href="#/i/${r.id}/job"><span class="grow"><b>${esc(r.client || 'No client name yet')}</b><span>${esc(r.address || 'No address yet')}</span>
      <small>${shortDate(r.date)}${r.inspector ? `, ${esc(r.inspector)}` : ''}</small></span>
      <span class="tags">${r.unsent ? '<i class="tag warn">Not synced</i>' : ''}
        ${r.affected ? `<i class="tag bad">Growth in ${r.affected} of ${r.rooms} room${r.rooms === 1 ? '' : 's'}</i>` : ''}
        <i class="tag ${r.status === 'complete' ? 'ok' : ''}">${r.status === 'complete' ? 'Complete' : 'In progress'}</i></span></a></li>`).join('')}</ul>`
    : `<div class="empty"><h2>${home.rows.length ? 'Nothing matches' : 'No inspections yet'}</h2>
       <p>${home.rows.length ? 'Try another name, address, or status.' : 'Start one when you arrive at the property. It saves as you go.'}</p></div>`;
}

// ---------- Inspection editor ----------
const TABS = [['job', 'Job'], ['rooms', 'Rooms'], ['samples', 'Samples'], ['findings', 'Findings'], ['estimate', 'Estimate'], ['finish', 'Report']];

async function editorPage(id, tab = 'job', roomId = '') {
  if (cur?.id !== id) {
    root.innerHTML = shell('<p class="center">Loading…</p>');
    const [local, queued] = await Promise.all([drafts.get(id).catch(() => null), queuedPhotos.all().catch(() => [])]);
    let remote;
    try { remote = await api('GET', `/inspections/${id}`); } catch (err) {
      if (err.status !== 0 || !local) throw err;
      remote = { ...local, status: 'draft', photos: [] }; // No signal: carry on from this device's copy.
    }
    const ins = { ...remote, dirty: false, edits: 0, problem: '',
      queued: queued.filter((p) => p.inspection === id).map((p) => ({ ...p, url: URL.createObjectURL(p.blob) })) };
    if (local) {
      if (JSON.stringify(local.data) === JSON.stringify(remote.data) && local.version !== remote.version) {
        await drafts.delete(id).catch(() => {});
      } else {
        Object.assign(ins, { data: local.data, version: local.version, dirty: true });
      }
    }
    cur = ins;
    if (cur.dirty) save(cur);
  }
  cur.tab = TABS.some(([t]) => t === tab) ? tab : 'job';
  cur.room = roomId;
  drawEditor();
  scrollTo(0, 0);
}

function drawEditor() {
  const { data: d, tab } = cur;
  const locked = cur.status === 'complete';
  root.innerHTML = shell(`
    <div class="job-head"><div><h1 id="job-name"></h1><p id="job-address"></p></div><span id="sync" class="sync" role="status"></span></div>
    ${locked ? '<div class="notice"><p>This inspection is complete and locked.</p><button class="btn" data-act="reopen">Reopen to edit</button></div>' : ''}
    <nav class="tabs" aria-label="Inspection steps">${TABS.map(([t, label]) => `<a href="#/i/${cur.id}/${t}" ${t === tab ? 'aria-current="page"' : ''}>${label}</a>`).join('')}</nav>
    <fieldset class="pane" ${locked && tab !== 'finish' ? 'disabled' : ''}>${VIEWS[tab]()}</fieldset>`);
  drawTitle();
  drawSections();
  const tabs = root.querySelector('.tabs');
  tabs.scrollLeft = tabs.querySelector('[aria-current]').offsetLeft - 60;
  showSync();
}
function drawTitle() {
  document.getElementById('job-name').textContent = cur.data.client.name || 'New inspection';
  document.getElementById('job-address').textContent = cur.data.property.address || 'No address yet';
}
const roomTag = (r) => r.growth === 'suspected' ? ['bad', `Growth suspected${r.area !== null ? `, ${r.area} sq ft` : ''}`]
  : r.readings.some((m) => ['wet', 'elevated'].includes(m.level)) ? ['info', 'Moisture found']
  : r.growth === 'none' ? ['ok', 'No visible growth'] : ['', 'Not finished'];

const VIEWS = {
  job: () => `
    <section><h2>Photo of the home</h2><p class="muted">Goes on the front of the report. The street view works best.</p><div id="photos" data-room="${COVER}">${photosHtml(COVER)}</div></section>
    <section><h2>Client</h2>${field('Name', 'client.name')}
      <div class="two">${field('Phone', 'client.phone', { type: 'tel' })}${field('Email', 'client.email', { type: 'email' })}</div></section>
    <section><h2>Property</h2>${field('Address', 'property.address')}
      <div class="lookup"><button type="button" class="btn" data-act="lookup">Look up property</button><div id="lookup" role="status"></div></div>
      ${cur.data.property.record ? `<p class="muted" id="record-note">Filled in from the ${esc(cur.data.property.record.year ?? '')} county tax roll. Check it on site.</p>` : ''}
      <div class="two">${select('Property type', 'property.type', PROPERTY_TYPES)}${field('Year built', 'property.yearBuilt', { attrs: 'inputmode="numeric"' })}</div>
      ${measure('property', 'House measurements', 'Building size', true)}</section>
    <section><h2>Visit</h2><div class="two">${field('Date', 'date', { type: 'date' })}${field('Inspector', 'inspector')}
      ${field('Outdoor temperature', 'outdoor.temp', { number: true, unit: '°F' })}${field('Outdoor humidity', 'outdoor.rh', { number: true, unit: '%' })}</div>
      ${area('Reason for the inspection', 'reason', { hint: 'What the client noticed, past leaks, health concerns they mentioned' })}</section>
    <a class="btn primary wide" href="#/i/${cur.id}/rooms">Continue to rooms</a>`,

  rooms: () => {
    const n = cur.data.rooms.findIndex((r) => r.id === cur.room);
    if (n >= 0) return roomView(n);
    return `<section><h2>Rooms</h2>${cur.data.rooms.length ? `<ul class="rows">${cur.data.rooms.map((r) => {
      const [tone, text] = roomTag(r);
      const count = cur.photos.filter(inRoom(r.id)).length + cur.queued.filter(inRoom(r.id)).length;
      return `<li><a href="#/i/${cur.id}/rooms/${r.id}"><span class="grow"><b>${esc(r.name || 'Unnamed room')}</b><small>${r.sqft !== null ? `${r.sqft.toLocaleString('en-US')} sq ft, ` : ''}${r.readings.length} reading${r.readings.length === 1 ? '' : 's'}, ${count} photo${count === 1 ? '' : 's'}</small></span><span class="tags"><i class="tag ${tone}">${esc(text)}</i></span></a></li>`;
    }).join('')}</ul>` : '<p class="muted">Add each room or area you inspect, including crawl spaces and attics.</p>'}
      <div class="quick">${['Bathroom', 'Kitchen', 'Bedroom', 'Basement', 'Attic', 'Crawl space', 'Laundry', 'Other'].map((x) => `<button type="button" class="btn" data-act="add-room" data-name="${x}">+ ${x}</button>`).join('')}</div></section>
      <section><h2>Exterior and general photos</h2><div id="photos" data-room="">${photosHtml('')}</div></section>`;
  },

  samples: () => `<section><h2>Samples</h2><p class="muted">Record what you collected. Add lab results when they come back.</p>
    ${cur.data.samples.map((s, n) => `<div class="item"><div class="two">${select('Type', `samples.${n}.type`, SAMPLE_TYPES)}${field('Sample ID', `samples.${n}.labId`)}</div>
      ${field('Location', `samples.${n}.location`)}${area('Lab result', `samples.${n}.result`, { rows: 2 })}
      <button type="button" class="link" data-act="remove" data-list="samples" data-n="${n}">Remove sample</button></div>`).join('')}
    <button type="button" class="btn" data-act="add-sample">Add sample</button></section>`,

  findings: () => `<section><h2>Findings</h2>${area('Summary of findings', 'summary', { rows: 7, hint: 'The first thing the client reads in the report' })}
    ${area('Recommendations', 'recommendations', { rows: 7, hint: 'What to fix first, starting with the moisture source' })}</section>
    <a class="btn primary wide" href="#/i/${cur.id}/finish">Continue to report</a>`,

  estimate: () => {
    const e = cur.data.estimate;
    return `<section><h2>Estimate</h2>
      ${e.items.length ? '' : '<p class="muted">Build it from the rooms where you suspected growth, or add lines yourself.</p>'}
      ${e.items.map((i, n) => `<div class="item">${field('Description', `estimate.items.${n}.description`)}
        <div class="amounts">${field('Quantity', `estimate.items.${n}.qty`, { number: true })}${field('Unit', `estimate.items.${n}.unit`)}${field('Price each', `estimate.items.${n}.price`, { number: true, unit: '$' })}</div>
        <div class="line-foot"><button type="button" class="link" data-act="remove" data-list="estimate.items" data-n="${n}">Remove line</button><b data-line="${n}"></b></div></div>`).join('')}
      <div class="quick"><button type="button" class="btn" data-act="build-estimate">Build from findings</button><button type="button" class="btn" data-act="add-line">Add line</button></div></section>
      <section><div class="two">${field('Tax rate', 'estimate.taxRate', { number: true, unit: '%' })}</div>
      ${area('Notes for the client', 'estimate.notes', { hint: 'Exclusions, how long the price is good for, payment terms' })}
      <dl class="totals" id="totals"></dl></section>`;
  },

  finish: () => {
    const gaps = reportGaps(cur.data, hasCover());
    const locked = cur.status === 'complete';
    return `<section><h2>Inspection report</h2>
      ${gaps.length ? `<p>Not filled in yet:</p><ul class="gaps">${gaps.map((g) => `<li>${esc(g)}</li>`).join('')}</ul><p class="muted">These show as "Not recorded" or are left out of the report.</p>` : '<p>Everything the report needs is filled in.</p>'}
      <div class="quick"><a class="btn" data-needs-sync target="_blank" rel="noopener" href="/api/inspections/${cur.id}/report.pdf">Open report PDF</a>
      ${locked ? '' : '<button type="button" class="btn primary" data-needs-sync data-act="complete">Mark complete</button>'}</div>
      ${locked ? '' : '<p class="muted">The PDF is stamped as a draft until you mark the inspection complete.</p>'}</section>
      <section><h2>Estimate</h2>${estimateProblems(cur.data.estimate).length
        ? `<p class="muted">Not ready: ${esc(estimateProblems(cur.data.estimate)[0])}.</p>`
        : `<p>Total ${money(totals(cur.data.estimate).total)}</p><a class="btn" data-needs-sync target="_blank" rel="noopener" href="/api/inspections/${cur.id}/estimate.pdf">Open estimate PDF</a>`}</section>
      ${me.role === 'owner' ? '<section><h2>Delete</h2><p class="muted">Removes the inspection, its photos, and its estimate for everyone.</p><button type="button" class="btn danger-text" data-act="delete">Delete inspection</button></section>' : ''}`;
  },
};

function roomView(n) {
  const r = cur.data.rooms[n];
  const p = `rooms.${n}`;
  return `<a class="back" href="#/i/${cur.id}/rooms">All rooms</a>
    <section>${field('Room name', `${p}.name`)}</section>
    <section><h2>Room size</h2>${measure(p, 'Room measurements', 'Room size', false)}</section>
    <section><h2>Conditions</h2>
      ${choice('Visible growth', `${p}.growth`, 'growth')}
      ${r.growth === 'suspected' ? field('Affected area', `${p}.area`, { number: true, unit: 'sq ft' }) : ''}
      <div class="three">${choice('Musty odor', `${p}.odor`, 'yesno')}${choice('Water staining', `${p}.staining`, 'yesno')}${choice('Active leak', `${p}.leak`, 'yesno')}</div>
      <div class="two">${field('Temperature', `${p}.temp`, { number: true, unit: '°F' })}${field('Relative humidity', `${p}.rh`, { number: true, unit: '%' })}</div></section>
    <section><h2>Moisture readings</h2>
      ${r.readings.map((m, i) => `<div class="item level-${m.level || 'none'}">${field('Location', `${p}.readings.${i}.location`)}
        <div class="two">${select('Material', `${p}.readings.${i}.material`, MATERIALS)}${field('Reading', `${p}.readings.${i}.value`, { number: true, unit: '%' })}</div>
        ${choice('Rating', `${p}.readings.${i}.level`, 'moisture')}
        <button type="button" class="link" data-act="remove" data-list="${p}.readings" data-n="${i}">Remove reading</button></div>`).join('')}
      <button type="button" class="btn" data-act="add-reading" data-n="${n}">Add reading</button></section>
    <section><h2>Photos</h2><div id="photos" data-room="${r.id}">${photosHtml(r.id)}</div></section>
    <section><h2>Notes</h2>${area('Likely moisture source', `${p}.source`, { rows: 2 })}${area('Room notes', `${p}.notes`)}</section>
    <a class="btn primary wide" href="#/i/${cur.id}/rooms">Done with this room</a>
    <button type="button" class="btn danger-text wide" data-act="remove-room" data-n="${n}">Remove room</button>`;
}

function drawTotals() {
  const el = document.getElementById('totals');
  if (!el) return;
  const e = normalize(cur.data).estimate;
  const t = totals(e);
  document.querySelectorAll('[data-line]').forEach((b) => {
    const i = e.items[b.dataset.line];
    b.textContent = i.qty === null || i.price === null ? 'Needs a quantity and price' : money(lineCents(i));
  });
  el.innerHTML = `${e.taxRate ? `<dt>Subtotal</dt><dd>${money(t.subtotal)}</dd><dt>Tax</dt><dd>${money(t.tax)}</dd>` : ''}<dt class="sum">Total</dt><dd class="sum">${money(t.total)}</dd>`;
}

// ---------- Settings ----------
let lookupResults = [];
let form = null; // Editable copy of the business settings.
async function settingsPage() {
  const isOwner = me.role === 'owner';
  const users = isOwner ? await api('GET', '/users') : [];
  form = structuredClone(settings);
  const src = form;
  root.innerHTML = shell(`<div class="page-head"><h1>Settings</h1></div>
    ${isOwner ? `<form id="settings">
      <section><h2>Business</h2><p class="muted">Printed at the top of every report and estimate.</p>${field('Business name', 'name', { src })}
        <div class="two">${field('Phone', 'phone', { type: 'tel', src })}${field('Email', 'email', { type: 'email', src })}</div>
        ${field('Address', 'address', { src })}${field('License number', 'license', { src })}
        <div class="logo">${hasLogo ? `<img src="${fileUrl(`/logo?${Date.now()}`)}" alt="Current logo">` : ''}<label class="btn add-photo">${hasLogo ? 'Replace logo' : 'Add logo'}<input type="file" accept="image/*" id="logo"></label>
        ${hasLogo ? '<button type="button" class="link" data-act="remove-logo">Remove logo</button>' : ''}</div></section>
      <section><h2>Price list</h2><p class="muted">Used by "Build from findings". Leave a price blank to fill it in on each job.</p><div id="rates">${ratesHtml()}</div>
        <button type="button" class="btn" data-act="add-rate">Add price</button></section>
      <section><h2>Report limitations</h2>${area('Printed at the end of every report', 'limitations', { rows: 6, src })}</section>
      <button class="btn primary wide">Save settings</button></form>
      <section><h2>Staff</h2><ul class="rows staff">${users.map((u) => `<li><span class="grow"><b>${esc(u.name)}</b><span>${esc(u.email)}</span></span><span class="tags">
        ${u.role === 'owner' ? '<i class="tag">Owner</i>' : `${u.active ? '' : '<i class="tag warn">No access</i>'}
          <button class="link" data-act="reset-user" data-id="${u.id}" data-name="${esc(u.name)}">Reset password</button>
          <button class="link" data-act="toggle-user" data-id="${u.id}" data-active="${u.active}" data-name="${esc(u.name)}">${u.active ? 'Remove access' : 'Restore access'}</button>`}</span></li>`).join('')}</ul>
        <button class="btn" data-act="add-user">Add inspector</button></section>` : ''}
    <section><h2>Your account</h2><p>${esc(me.name)}, ${esc(me.email)}</p><div class="quick"><button class="btn" data-act="change-password">Change password</button><button class="btn" data-act="logout">Sign out</button></div></section>`, 'settings');
}
const ratesHtml = () => form.rates.map((r, n) => `<div class="item">${field('Name', `rates.${n}.name`, { src: form })}
  ${select('Charge', `rates.${n}.basis`, Object.entries(RATE_BASIS), { blank: null, src: form })}
  <div class="two">${field('Unit', `rates.${n}.unit`, { src: form })}${field('Price', `rates.${n}.price`, { number: true, unit: '$', src: form })}</div>
  <button type="button" class="link" data-act="remove-rate" data-n="${n}">Remove</button></div>`).join('');
const passwordField = (label = 'Password', name = 'password') =>
  `<label class="field"><span>${label}</span><small>At least 10 characters</small><input name="${name}" type="password" required minlength="10" autocomplete="new-password"></label>`;

// ---------- Actions ----------
const go = (hash) => { location.hash = hash; };
const actions = {
  async new() {
    const t = new Date();
    const date = [t.getFullYear(), t.getMonth() + 1, t.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
    const { id } = await api('POST', '/inspections', { date });
    go(`#/i/${id}/job`);
  },
  'add-room'({ name }) {
    const base = name === 'Other' ? '' : name;
    const same = cur.data.rooms.filter((r) => base && r.name.startsWith(base)).length;
    const room = normalize({ rooms: [{ name: same ? `${base} ${same + 1}` : base }] }).rooms[0];
    cur.data.rooms.push(room);
    edited();
    go(`#/i/${cur.id}/rooms/${room.id}`);
  },
  async 'remove-room'({ n }) {
    const name = cur.data.rooms[n].name || 'this room';
    if (!await ask({ title: `Remove ${name}?`, body: 'Its readings and notes are deleted. Its photos move to general photos.', confirm: 'Remove room', danger: true })) return;
    cur.data.rooms.splice(n, 1);
    edited();
    go(`#/i/${cur.id}/rooms`);
  },
  'add-reading'({ n }) { cur.data.rooms[n].readings.push(normalize({ rooms: [{ readings: [{}] }] }).rooms[0].readings[0]); edited(); drawEditor(); },
  async lookup() {
    const box = document.getElementById('lookup');
    const q = cur.data.property.address;
    const say = (text) => { box.innerHTML = `<p>${esc(text)}</p>`; };
    const { number, words } = parseAddress(q);
    if (!number || !words.length) return say('Type the house number and street first, such as 1200 Main St.');
    say('Looking…');
    let found;
    try { found = await api('GET', `/parcels?q=${encodeURIComponent(q)}`); } catch (err) {
      if (err.status === 401) throw err;
      return say(err.message);
    }
    if (!box.isConnected) return;
    if (!found.loaded) return say('No public records are loaded yet. The README explains how to add your county.');
    if (!found.results.length && /^3[2-4]\d{3}$/.test(number)) return say(`${number} looks like a ZIP code. Start with the house number, such as 3205 Main St.`);
    if (!found.results.length) return say('No match in the public records. Check the spelling, or fill it in yourself.');
    lookupResults = found.results;
    box.innerHTML = `<p>${found.results.length === 1 ? 'Is this it?' : 'Pick the right one:'}</p><ul class="rows">${found.results.map((r, n) => `<li><button type="button" data-act="use-parcel" data-n="${n}">
      <b>${esc(parcelAddress(r))}</b><small>${esc([r.sqft ? `${r.sqft.toLocaleString('en-US')} sq ft` : 'No building size on record', r.built ? `built ${r.built}` : '', propertyType(r.use), r.buildings > 1 ? `${r.buildings} buildings` : ''].filter(Boolean).join(', '))}</small></button></li>`).join('')}</ul>
      ${found.more ? `<p class="muted">${found.more} more match. Add the full street name, unit, or ZIP to narrow it down.</p>` : ''}`;
  },
  async 'use-parcel'({ n }) {
    const ins = cur;
    const r = lookupResults[n];
    const p = ins.data.property;
    const found = { sqft: r.sqft, yearBuilt: r.built ? String(r.built) : '', type: propertyType(r.use) };
    const names = { sqft: 'building size', yearBuilt: 'year built', type: 'property type' };
    const clash = Object.keys(found).filter((k) => found[k] && p[k] && p[k] !== found[k]);
    const replace = !clash.length || await ask({ title: 'Replace what you entered?', confirm: 'Use public record', cancel: 'Keep mine',
      body: `The public record has a different ${clash.map((k) => `${names[k]} (${typeof found[k] === 'number' ? `${found[k].toLocaleString('en-US')} sq ft` : found[k]})`).join(' and ')}.` });
    if (cur !== ins) return;
    p.address = parcelAddress(r);
    for (const k of Object.keys(found)) if (found[k] && (!p[k] || replace)) p[k] = found[k];
    p.record = { sqft: r.sqft, built: found.yearBuilt, lot: r.lot, year: r.year };
    edited();
    const y = scrollY;
    drawEditor();
    scrollTo(0, y);
  },
  'add-section'({ path }) {
    at(cur.data, path).sections.push(normalize({ property: { sections: [{}] } }).property.sections[0]);
    edited();
    drawEditor();
    [...root.querySelectorAll('.section-row')].at(-1).querySelector('input').focus();
  },
  'remove-section'({ path, n }) {
    at(cur.data, path).sections.splice(n, 1);
    recalculate(path);
    edited();
    drawEditor();
  },
  'add-sample'() { cur.data.samples.push(normalize({ samples: [{}] }).samples[0]); edited(); drawEditor(); },
  'add-line'() { cur.data.estimate.items.push(normalize({ estimate: { items: [{ qty: 1 }] } }).estimate.items[0]); edited(); drawEditor(); },
  remove({ list, n }) { at(cur.data, list).splice(n, 1); edited(); drawEditor(); },
  async 'build-estimate'() {
    const lines = linesFromFindings(normalize(cur.data), settings.rates);
    if (!lines.length) return toast(settings.rates.length ? 'No room is marked with suspected growth yet.' : 'Add prices in Settings first.');
    const e = cur.data.estimate;
    if (e.items.length && !await ask({ title: 'Replace the current lines?', body: `The ${e.items.length} line${e.items.length > 1 ? 's' : ''} already here will be removed.`, confirm: 'Replace lines', danger: true })) return;
    e.items = lines;
    edited();
    drawEditor();
  },
  async complete() {
    const gaps = reportGaps(cur.data, hasCover());
    if (gaps.length && !await ask({ title: 'Complete with items missing?', body: `${gaps.length} item${gaps.length > 1 ? 's are' : ' is'} not filled in. You can reopen the inspection later.`, confirm: 'Mark complete' })) return;
    await setStatus('complete');
  },
  reopen: () => setStatus('draft'),
  async delete() {
    if (!await ask({ title: 'Delete this inspection?', body: 'This cannot be undone.', confirm: 'Delete inspection', danger: true })) return;
    const { id, queued } = cur;
    await api('DELETE', `/inspections/${id}`);
    cur = null;
    await Promise.all([drafts.delete(id), ...queued.map((p) => queuedPhotos.delete(p.id))]).catch(() => {});
    go('#/');
  },
  async 'delete-photo'({ id }) {
    if (!await ask({ title: 'Remove this photo?', body: 'This cannot be undone.', confirm: 'Remove photo', danger: true })) return;
    await api('DELETE', `/photos/${id}`);
    cur.photos = cur.photos.filter((p) => p.id !== id);
    drawPhotos();
  },
  async 'drop-photo'({ id }) {
    if (!await ask({ title: 'Remove this photo?', body: 'It has not been uploaded, so this is the only copy in the app.', confirm: 'Remove photo', danger: true })) return;
    await queuedPhotos.delete(id);
    cur.queued = cur.queued.filter((p) => p.id !== id);
    drawPhotos();
    showSync();
  },
  'add-rate'() { form.rates.push({ name: '', unit: '', basis: 'job', price: null }); document.getElementById('rates').innerHTML = ratesHtml(); },
  'remove-rate'({ n }) { form.rates.splice(n, 1); document.getElementById('rates').innerHTML = ratesHtml(); },
  async 'remove-logo'() { await api('DELETE', '/logo'); hasLogo = false; document.querySelector('.logo img')?.remove(); document.querySelector('[data-act="remove-logo"]')?.remove(); toast('Logo removed.'); },
  async 'add-user'() {
    const v = await ask({ title: 'Add an inspector', body: 'Give them this email and password to sign in.', confirm: 'Add inspector',
      fields: `<label class="field"><span>Name</span><input name="name" required></label><label class="field"><span>Email</span><input name="email" type="email" required></label>${passwordField()}` });
    if (v) { await api('POST', '/users', v); toast(`${v.name} can now sign in.`); await settingsPage(); }
  },
  async 'reset-user'({ id, name }) {
    const v = await ask({ title: `New password for ${name}`, body: 'They will be signed out everywhere.', fields: passwordField('New password'), confirm: 'Set password' });
    if (v) { await api('PATCH', `/users/${id}`, v); toast('Password changed.'); }
  },
  async 'toggle-user'({ id, name, active }) {
    const on = active === '1';
    if (on && !await ask({ title: `Remove access for ${name}?`, body: 'They will be signed out and can’t sign in. Their inspections stay.', confirm: 'Remove access', danger: true })) return;
    await api('PATCH', `/users/${id}`, { active: !on });
    await settingsPage();
  },
  async 'change-password'() {
    const v = await ask({ title: 'Change your password', confirm: 'Change password',
      fields: `<label class="field"><span>Current password</span><input name="current" type="password" required autocomplete="current-password"></label>${passwordField('New password')}` });
    if (v) { await api('POST', '/password', v); toast('Password changed.'); }
  },
  async logout() { await api('POST', '/logout'); me = null; cur = null; location.hash = '#/'; authPage(false); },
};
async function setStatus(status) {
  const fresh = await api('POST', `/inspections/${cur.id}/status`, { status, version: cur.version });
  Object.assign(cur, fresh);
  drawEditor();
}
function fail(err) {
  if (err.status === 401) signedOut();
  else { if (!err.status && !(err instanceof ApiError)) console.error(err); toast(err.message); }
}

root.addEventListener('click', async (e) => {
  if (e.target.closest('a[aria-disabled="true"]')) { e.preventDefault(); toast('Still saving. Try again in a moment.'); return; }
  const chosen = e.target.closest('[data-choice]');
  if (chosen) {
    const { choice: path, value } = chosen.dataset;
    assign(cur.data, path, at(cur.data, path) === value ? '' : value);
    edited();
    const y = scrollY;
    drawEditor();
    scrollTo(0, y);
    root.querySelector(`[data-choice="${path}"][data-value="${value}"]`)?.focus({ preventScroll: true });
    drawTotals();
    return;
  }
  const filter = e.target.closest('[data-filter]');
  if (filter) {
    home.filter = filter.dataset.filter;
    root.querySelectorAll('[data-filter]').forEach((b) => b.setAttribute('aria-pressed', b === filter));
    drawList();
    return;
  }
  const button = e.target.closest('[data-act]');
  if (!button || button.disabled) return;
  button.disabled = true;
  try { await actions[button.dataset.act](button.dataset); drawTotals(); } catch (err) { fail(err); } finally { button.disabled = false; showSync(); }
});

root.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'search') { home.search = t.value; drawList(); return; }
  if (!t.dataset.bind) return;
  const inSettings = Boolean(t.closest('#settings'));
  if ('number' in t.dataset) t.setAttribute('aria-invalid', t.value.trim() !== '' && num(t.value, -1e7) === null);
  if ('length' in t.dataset) {
    const value = feet(t.value);
    t.setAttribute('aria-invalid', t.value.trim() !== '' && value === null);
    assign(cur.data, t.dataset.bind, value);
    recalculate(t.dataset.bind.split('.sections.')[0]);
    edited();
    return;
  }
  assign(inSettings ? form : cur.data, t.dataset.bind, 'number' in t.dataset ? num(t.value, -1e7) : t.value);
  // A retyped address may be a different property, so the old record no longer applies.
  if (t.dataset.bind === 'property.address') {
    cur.data.property.record = null;
    document.getElementById('record-note')?.remove();
  }
  if (!inSettings) { edited(); drawTitle(); drawTotals(); }
});

root.addEventListener('change', async (e) => {
  const t = e.target;
  try {
    if ('photos' in t.dataset) {
      const files = [...t.files];
      t.value = '';
      await addPhotos(files, t.dataset.photos);
    } else if (t.dataset.caption) {
      await api('PATCH', `/photos/${t.dataset.caption}`, { caption: t.value });
      const photo = cur?.photos.find((p) => p.id === t.dataset.caption);
      if (photo) photo.caption = t.value;
    } else if (t.id === 'logo' && t.files[0]) {
      let blob;
      try { blob = await toJpeg(t.files[0], 800); } catch { return toast('That file could not be read as an image.'); }
      await api('PUT', '/logo', blob);
      hasLogo = true;
      document.querySelector('.logo img')?.remove();
      document.querySelector('.logo').insertAdjacentHTML('afterbegin', `<img src="${fileUrl(`/logo?${Date.now()}`)}" alt="Current logo">`);
      toast('Logo saved.');
    }
  } catch (err) {
    fail(t.dataset.caption && err.status === 0 ? new ApiError(0, 'Caption not saved: no connection. Edit it again when you have a signal.') : err);
  }
});

root.addEventListener('submit', async (e) => {
  if (e.target.id !== 'settings') return;
  e.preventDefault();
  try { settings = await api('PUT', '/settings', form); toast('Settings saved.'); document.querySelector('.brand b').textContent = settings.name; } catch (err) { fail(err); }
});

// ---------- Starting up ----------
async function route() {
  if (!me) return;
  const [page, id, tab, room] = location.hash.replace(/^#\/?/, '').split('/');
  const leaving = cur && (page !== 'i' || id !== cur.id) ? cur : null;
  if (leaving) {
    cur = null;
    if (leaving.dirty) await save(leaving);
    leaving.queued.forEach((p) => URL.revokeObjectURL(p.url));
  }
  try {
    if (page === 'i' && id) { await editorPage(id, tab, room); drawTotals(); }
    else if (page === 'settings') await settingsPage();
    else await homePage();
  } catch (err) {
    if (err.status === 401) return signedOut();
    if (!(err instanceof ApiError)) console.error(err);
    root.innerHTML = shell(`<div class="empty"><h2>This page could not load</h2><p>${esc(err.message)}</p><button class="btn" data-act="reload">Try again</button></div>`);
  }
}
actions.reload = route;
addEventListener('hashchange', route);

async function boot() {
  try {
    const state = await api('GET', '/me');
    if (state.needsSetup) return authPage(true);
    ({ user: me, settings, hasLogo } = state);
    if (!me) return authPage(false);
    if (cur) { cur.problem = ''; save(cur); }
    await route();
    sendPhotos();
  } catch (err) {
    root.innerHTML = `<div class="empty"><h2>Can’t reach the server</h2><p>${esc(err.message)}</p><button class="btn" id="again">Try again</button></div>`;
    document.getElementById('again').addEventListener('click', boot);
  }
}
boot();
