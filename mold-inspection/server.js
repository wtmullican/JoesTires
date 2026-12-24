import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, hashPassword, checkPassword, hashToken, newToken } from './db.js';
import { normalize, normalizeSettings, estimateProblems, DEFAULT_SETTINGS, COVER } from './public/model.js';
import { parseAddress, matchParcels } from './public/parcels.js';
import { reportPdf, estimatePdf } from './pdf.js';

const here = dirname(fileURLToPath(import.meta.url));
const SESSION_MS = 30 * 24 * 3600 * 1000;
const MAX_TRIES = 8;
const LOCKOUT_MS = 15 * 60 * 1000;

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    Object.assign(this, { status, extra });
  }
}

export function createApp({ dataDir, setupCode, secure = false }) {
  const db = openDb(dataDir);
  const app = express();
  app.disable('x-powered-by');
  if (secure) app.set('trust proxy', 1);

  const photoFile = (id) => join(dataDir, 'photos', `${id}.jpg`);
  const logoFile = join(dataDir, 'logo.jpg');
  const now = () => Date.now();

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' blob: data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });
    if (secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.use('/fonts', express.static(join(here, 'node_modules/@fontsource-variable/archivo/files'), { maxAge: '30d' }));
  app.use(express.static(join(here, 'public')));

  // ---- Sessions ----
  const cookieToken = (req) => /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie ?? '')?.[1];
  const cookieOptions = { httpOnly: true, sameSite: 'lax', secure, path: '/' };

  function startSession(res, userId) {
    const token = newToken();
    db.prepare('DELETE FROM sessions WHERE expires < ?').run(now());
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(hashToken(token), userId, now() + SESSION_MS);
    res.cookie('sid', token, { ...cookieOptions, maxAge: SESSION_MS });
  }

  const api = express.Router();
  app.use('/api', api);
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Another website can't add this header, which blocks forged requests.
    if (req.method !== 'GET' && req.get('X-App') !== '1') throw new HttpError(403, 'Request refused.');
    const token = cookieToken(req);
    req.user = token
      ? db.prepare(`SELECT u.id, u.name, u.email, u.role FROM sessions s JOIN users u ON u.id = s.user_id
                    WHERE s.token = ? AND s.expires > ? AND u.active = 1`).get(hashToken(token), now())
      : undefined;
    next();
  });
  const json = express.json({ limit: '2mb' });
  const jpeg = express.raw({ type: 'image/jpeg', limit: '12mb' });

  const getSettings = () => {
    const row = db.prepare('SELECT data FROM settings WHERE id = 1').get();
    return row ? normalizeSettings(JSON.parse(row.data)) : DEFAULT_SETTINGS;
  };
  const needsSetup = () => !db.prepare('SELECT 1 FROM users LIMIT 1').get();

  function readAccount(body, passwordOnly = false) {
    const text = (v) => (typeof v === 'string' ? v.trim() : '');
    const account = {
      name: text(body?.name).slice(0, 100),
      email: text(body?.email).toLowerCase().slice(0, 200),
      password: typeof body?.password === 'string' ? body.password : '',
    };
    if (!passwordOnly && !account.name) throw new HttpError(400, 'Enter a name.');
    if (!passwordOnly && !/^\S+@\S+\.\S+$/.test(account.email)) throw new HttpError(400, 'Enter a valid email address.');
    if (account.password.length < 10) throw new HttpError(400, 'Use a password of at least 10 characters.');
    if (account.password.length > 200) throw new HttpError(400, 'Use a password of at most 200 characters.');
    return account;
  }

  // ---- Signing in ----
  const tries = new Map();
  function limited(key) {
    const t = tries.get(key);
    if (t && t.until < now()) tries.delete(key);
    return (tries.get(key)?.count ?? 0) >= MAX_TRIES;
  }
  function failed(key) {
    if (tries.size > 10000) tries.clear();
    tries.set(key, { count: (tries.get(key)?.count ?? 0) + 1, until: now() + LOCKOUT_MS });
  }
  const decoy = hashPassword(randomBytes(16).toString('hex'));

  api.get('/me', (req, res) => {
    if (needsSetup()) return res.json({ needsSetup: true });
    res.json({ user: req.user ?? null, settings: req.user ? getSettings() : null, hasLogo: existsSync(logoFile) });
  });

  api.post('/setup', json, (req, res) => {
    if (!needsSetup()) throw new HttpError(409, 'This app is already set up. Sign in instead.');
    const key = `setup:${req.ip}`;
    if (limited(key)) throw new HttpError(429, 'Too many tries. Wait 15 minutes.');
    if (req.body?.code !== setupCode) {
      failed(key);
      throw new HttpError(403, 'That setup code is not right. It is printed in the server log.');
    }
    const a = readAccount(req.body);
    const { lastInsertRowid } = db.prepare("INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, 'owner')")
      .run(a.name, a.email, hashPassword(a.password));
    startSession(res, lastInsertRowid);
    res.json({ ok: true });
  });

  api.post('/login', json, (req, res) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase().slice(0, 200);
    const password = String(req.body?.password ?? '').slice(0, 200);
    // Keyed on both, so a stranger can't lock a staff member out from elsewhere.
    const key = `login:${req.ip}:${email}`;
    if (limited(key)) throw new HttpError(429, 'Too many tries. Wait 15 minutes.');
    const user = db.prepare('SELECT * FROM users WHERE email = ? AND active = 1').get(email);
    if (!checkPassword(password, user?.password ?? decoy) || !user) {
      failed(key);
      throw new HttpError(401, 'Email or password is not right.');
    }
    tries.delete(key);
    startSession(res, user.id);
    res.json({ ok: true });
  });

  api.post('/logout', (req, res) => {
    const token = cookieToken(req);
    if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(hashToken(token));
    res.clearCookie('sid', cookieOptions).json({ ok: true });
  });

  // ---- Everything below needs a signed-in user ----
  api.use((req, res, next) => {
    if (!req.user) throw new HttpError(401, 'Sign in to continue.');
    next();
  });
  const owner = (req, res, next) => {
    if (req.user.role !== 'owner') throw new HttpError(403, 'Only the owner can do that.');
    next();
  };

  api.post('/password', json, (req, res) => {
    const { password: stored } = db.prepare('SELECT password FROM users WHERE id = ?').get(req.user.id);
    const key = `password:${req.user.id}`;
    if (limited(key)) throw new HttpError(429, 'Too many tries. Wait 15 minutes.');
    if (!checkPassword(String(req.body?.current ?? '').slice(0, 200), stored)) {
      failed(key);
      throw new HttpError(400, 'Your current password is not right.');
    }
    const { password } = readAccount(req.body, true);
    db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hashPassword(password), req.user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(req.user.id);
    startSession(res, req.user.id);
    res.json({ ok: true });
  });

  // ---- Inspections ----
  const findInspection = (id) => {
    const row = db.prepare('SELECT * FROM inspections WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'That inspection no longer exists.');
    return row;
  };
  const photosFor = (id) =>
    db.prepare('SELECT id, room, caption FROM photos WHERE inspection_id = ? ORDER BY created, id').all(id);
  const view = (row) => ({
    id: row.id, version: row.version, status: row.status, data: normalize(JSON.parse(row.data)), photos: photosFor(row.id),
  });
  const needsDraft = (row) => {
    if (row.status !== 'draft') throw new HttpError(423, 'This inspection is complete. Reopen it to make changes.');
  };

  api.get('/inspections', (req, res) => {
    const rows = db.prepare('SELECT id, status, data, updated FROM inspections ORDER BY updated DESC').all();
    res.json(rows.map((row) => {
      const d = JSON.parse(row.data);
      return {
        id: row.id, status: row.status, updated: row.updated, date: d.date, inspector: d.inspector,
        client: d.client.name, address: d.property.address, rooms: d.rooms.length,
        affected: d.rooms.filter((r) => r.growth === 'suspected').length,
      };
    }));
  });

  api.post('/inspections', json, (req, res) => {
    const id = randomBytes(16).toString('hex');
    db.prepare('INSERT INTO inspections (id, data, created, updated) VALUES (?, ?, ?, ?)')
      .run(id, JSON.stringify(normalize({ inspector: req.user.name, ...req.body })), now(), now());
    res.status(201).json({ id });
  });

  api.get('/inspections/:id', (req, res) => res.json(view(findInspection(req.params.id))));

  api.put('/inspections/:id', json, (req, res) => {
    const row = findInspection(req.params.id);
    // The version check stops two people from silently overwriting each other.
    if (row.version !== req.body?.version) {
      throw new HttpError(409, 'Someone else changed this inspection.', { current: view(row) });
    }
    needsDraft(row);
    db.prepare('UPDATE inspections SET data = ?, version = version + 1, updated = ? WHERE id = ?')
      .run(JSON.stringify(normalize(req.body.data)), now(), row.id);
    res.json({ version: row.version + 1 });
  });

  api.post('/inspections/:id/status', json, (req, res) => {
    const row = findInspection(req.params.id);
    if (!['draft', 'complete'].includes(req.body?.status)) throw new HttpError(400, 'Unknown status.');
    if (row.version !== req.body.version) throw new HttpError(409, 'Someone else changed this inspection. Reload it first.');
    db.prepare('UPDATE inspections SET status = ?, version = version + 1, updated = ? WHERE id = ?')
      .run(req.body.status, now(), row.id);
    res.json(view(findInspection(row.id)));
  });

  api.delete('/inspections/:id', owner, (req, res) => {
    const row = findInspection(req.params.id);
    const photos = photosFor(row.id);
    db.prepare('DELETE FROM inspections WHERE id = ?').run(row.id);
    for (const p of photos) rmSync(photoFile(p.id), { force: true });
    res.json({ ok: true });
  });

  // ---- Photos ----
  const readJpeg = (req) => {
    const b = req.body;
    if (!Buffer.isBuffer(b) || b.length < 100 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) {
      throw new HttpError(400, 'That file is not a JPEG photo.');
    }
    return b;
  };
  const findPhoto = (id) => {
    const photo = db.prepare('SELECT * FROM photos WHERE id = ?').get(id);
    if (!photo) throw new HttpError(404, 'That photo no longer exists.');
    return photo;
  };

  // The browser picks the photo id, so a retry after a dropped connection can't create a duplicate.
  api.put('/inspections/:id/photos/:photo', jpeg, (req, res) => {
    const row = findInspection(req.params.id);
    needsDraft(row);
    if (!/^[a-f0-9]{32}$/.test(req.params.photo)) throw new HttpError(400, 'Bad photo id.');
    const body = readJpeg(req);
    if (!db.prepare('SELECT 1 FROM photos WHERE id = ?').get(req.params.photo)) {
      const room = String(req.query.room ?? '').slice(0, 64);
      // There is one front photo, so a new one replaces the old.
      const replaced = room === COVER ? photosFor(row.id).filter((p) => p.room === COVER) : [];
      writeFileSync(photoFile(req.params.photo), body);
      db.prepare('INSERT INTO photos (id, inspection_id, room, created) VALUES (?, ?, ?, ?)').run(req.params.photo, row.id, room, now());
      for (const p of replaced) {
        db.prepare('DELETE FROM photos WHERE id = ?').run(p.id);
        rmSync(photoFile(p.id), { force: true });
      }
    }
    res.json({ ok: true });
  });

  api.get('/photos/:id', (req, res) => {
    const photo = findPhoto(req.params.id);
    res.set('Cache-Control', 'private, max-age=86400').type('jpeg').send(readFileSync(photoFile(photo.id)));
  });

  api.patch('/photos/:id', json, (req, res) => {
    const photo = findPhoto(req.params.id);
    needsDraft(findInspection(photo.inspection_id));
    db.prepare('UPDATE photos SET caption = ? WHERE id = ?').run(String(req.body?.caption ?? '').slice(0, 300), photo.id);
    res.json({ ok: true });
  });

  api.delete('/photos/:id', (req, res) => {
    const photo = findPhoto(req.params.id);
    needsDraft(findInspection(photo.inspection_id));
    db.prepare('DELETE FROM photos WHERE id = ?').run(photo.id);
    rmSync(photoFile(photo.id), { force: true });
    res.json({ ok: true });
  });

  // ---- Public property records, loaded by tools/import-parcels.js ----
  const parcelFile = join(dataDir, 'parcels.db');
  api.get('/parcels', (req, res) => {
    const q = String(req.query.q ?? '').slice(0, 300);
    if (!existsSync(parcelFile)) return res.json({ loaded: false, results: [], more: 0 });
    const parcels = new DatabaseSync(parcelFile, { readOnly: true });
    try {
      parcels.exec('PRAGMA busy_timeout = 3000');
      const rows = parcels.prepare('SELECT address, unit, city, zip, use, sqft, built, lot, buildings, year FROM parcels WHERE number = ?')
        .all(Number(parseAddress(q).number) || -1);
      res.json({ loaded: true, ...matchParcels(q, rows) });
    } finally { parcels.close(); }
  });

  // ---- PDFs ----
  const sendPdf = (res, buffer, kind, data) => {
    const who = (data.client.name || 'inspection').normalize('NFKD').replace(/[^\w]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    res.type('pdf').set('Content-Disposition', `inline; filename="${kind}-${who || 'inspection'}-${data.date || 'undated'}.pdf"`).send(buffer);
  };
  const logo = () => (existsSync(logoFile) ? readFileSync(logoFile) : null);

  api.get('/inspections/:id/report.pdf', async (req, res) => {
    const ins = view(findInspection(req.params.id));
    const photos = ins.photos.map((p) => ({ ...p, file: photoFile(p.id) }));
    sendPdf(res, await reportPdf({ ...ins, photos, settings: getSettings(), logo: logo() }), 'report', ins.data);
  });

  api.get('/inspections/:id/estimate.pdf', async (req, res) => {
    const ins = view(findInspection(req.params.id));
    const problems = estimateProblems(ins.data.estimate);
    if (problems.length) throw new HttpError(422, `The estimate is not finished. ${problems[0]}.`);
    sendPdf(res, await estimatePdf({ ...ins, settings: getSettings(), logo: logo() }), 'estimate', ins.data);
  });

  // ---- Business settings and staff ----
  api.put('/settings', owner, json, (req, res) => {
    const s = normalizeSettings(req.body);
    db.prepare('INSERT INTO settings VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data').run(JSON.stringify(s));
    res.json(s);
  });
  api.get('/logo', (req, res) => {
    if (!existsSync(logoFile)) throw new HttpError(404, 'No logo yet.');
    res.type('jpeg').send(readFileSync(logoFile));
  });
  api.put('/logo', owner, jpeg, (req, res) => { writeFileSync(logoFile, readJpeg(req)); res.json({ ok: true }); });
  api.delete('/logo', owner, (req, res) => { rmSync(logoFile, { force: true }); res.json({ ok: true }); });

  api.get('/users', owner, (req, res) =>
    res.json(db.prepare('SELECT id, name, email, role, active FROM users ORDER BY active DESC, name').all()));

  api.post('/users', owner, json, (req, res) => {
    const a = readAccount(req.body);
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(a.email)) throw new HttpError(409, 'Someone already uses that email.');
    db.prepare("INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, 'inspector')")
      .run(a.name, a.email, hashPassword(a.password));
    res.status(201).json({ ok: true });
  });

  api.patch('/users/:id', owner, json, (req, res) => {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id) || 0);
    if (!user) throw new HttpError(404, 'That person no longer exists.');
    if (user.role === 'owner') throw new HttpError(400, 'The owner account can only be changed by its owner.');
    if (req.body?.password !== undefined) {
      const { password } = readAccount(req.body, true);
      db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hashPassword(password), user.id);
    }
    if (typeof req.body?.active === 'boolean') {
      db.prepare('UPDATE users SET active = ? WHERE id = ?').run(Number(req.body.active), user.id);
    }
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    res.json({ ok: true });
  });

  api.use((req, res) => res.status(404).json({ error: 'Not found.' }));

  // Express recognises an error handler by its four arguments.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status ?? 500;
    if (status >= 500) console.error(err);
    const message = err instanceof HttpError ? err.message
      : status === 413 ? 'That is too large to upload.'
      : status < 500 ? 'The request could not be read.' : 'Something went wrong on the server.';
    res.status(status).json({ error: message, ...err.extra });
  });

  return { app, db, needsSetup };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const setupCode = process.env.SETUP_CODE || randomBytes(4).toString('hex');
  const { app, db, needsSetup } = createApp({
    dataDir: process.env.DATA_DIR || join(here, 'data'),
    setupCode,
    secure: process.env.NODE_ENV === 'production',
  });
  const server = app.listen(port, (err) => {
    if (err) throw err;
    console.log(`Mold inspection app: http://localhost:${port}`);
    if (needsSetup()) console.log(`Setup code for creating the owner account: ${setupCode}`);
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => server.close(() => { db.close(); process.exit(0); }));
  }
}
