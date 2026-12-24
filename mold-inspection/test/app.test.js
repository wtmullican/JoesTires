import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseAddress, matchParcels, parcelAddress } from '../public/parcels.js';
import { createApp } from '../server.js';
import { normalize, totals, num, linesFromFindings, reportGaps, feet, measuredSqft } from '../public/model.js';

const dir = mkdtempSync(join(tmpdir(), 'mold-'));
let base, server, db, cookie, staffCookie;
// Smallest useful JPEG: 1x1 pixel.
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');

async function call(method, path, body, { as = cookie, headers = { 'X-App': '1' } } = {}) {
  const raw = Buffer.isBuffer(body);
  const res = await fetch(base + path, {
    method,
    headers: { ...headers, cookie: as ?? '', ...(body && { 'Content-Type': raw ? 'image/jpeg' : 'application/json' }) },
    body: raw ? body : body && JSON.stringify(body),
  });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, cookie: res.headers.get('set-cookie')?.split(';')[0], body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

before(async () => {
  const made = createApp({ dataDir: dir, setupCode: 'let-me-in' });
  db = made.db;
  server = made.app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => { server.close(); db.close(); rmSync(dir, { recursive: true }); });

test('setup needs the code, and only works once', async () => {
  const account = { name: 'Owner', email: 'Owner@Example.com', password: 'correct horse' };
  assert.equal((await call('POST', '/setup', { ...account, code: 'wrong' })).status, 403);
  const ok = await call('POST', '/setup', { ...account, code: 'let-me-in' });
  assert.equal(ok.status, 200);
  cookie = ok.cookie;
  assert.equal((await call('POST', '/setup', { ...account, code: 'let-me-in' })).status, 409);
});

test('nothing is readable without signing in, and forged requests are refused', async () => {
  for (const path of ['/inspections', '/settings', '/users', '/photos/x', '/inspections/x/report.pdf']) {
    assert.equal((await call('GET', path, null, { as: '' })).status, 401, path);
  }
  assert.equal((await call('POST', '/inspections', {}, { headers: {} })).status, 403);
});

test('inspectors can work on jobs but not owner tools, and lose access at once', async () => {
  const staff = { name: 'Sam', email: 'sam@example.com', password: 'moisture meter' };
  assert.equal((await call('POST', '/users', staff)).status, 201);
  staffCookie = (await call('POST', '/login', staff)).cookie;
  assert.equal((await call('GET', '/inspections', null, { as: staffCookie })).status, 200);
  assert.equal((await call('GET', '/users', null, { as: staffCookie })).status, 403);
  assert.equal((await call('PUT', '/settings', {}, { as: staffCookie })).status, 403);
  const { id } = (await call('GET', '/users')).body.find((u) => u.name === 'Sam');
  await call('PATCH', `/users/${id}`, { active: false });
  assert.equal((await call('GET', '/inspections', null, { as: staffCookie })).status, 401);
  assert.equal((await call('POST', '/login', staff)).status, 401);
});

test('repeated wrong passwords are locked out', async () => {
  let last;
  for (let i = 0; i < 9; i++) last = await call('POST', '/login', { email: 'x@example.com', password: 'nope' });
  assert.equal(last.status, 429);
});

test('an inspection saves, detects conflicts, locks when complete, and prints', async () => {
  const { id } = (await call('POST', '/inspections', { date: '2026-01-05' })).body;
  const first = (await call('GET', `/inspections/${id}`)).body;
  assert.equal(first.data.inspector, 'Owner');

  const data = {
    ...first.data, client: { name: 'Zoë Łukasz 王' }, summary: 'Long text. '.repeat(600),
    rooms: Array.from({ length: 12 }, (_, i) => ({ name: `Room ${i}`, growth: 'suspected', area: 5, readings: [{ location: 'Wall', value: 19.5, level: 'wet' }] })),
  };
  assert.equal((await call('PUT', `/inspections/${id}`, { version: 1, data })).body.version, 2);
  const stale = await call('PUT', `/inspections/${id}`, { version: 1, data });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.current.version, 2);

  const photo = 'a'.repeat(32);
  const room = stale.body.current.data.rooms[0].id;
  assert.equal((await call('PUT', `/inspections/${id}/photos/${photo}?room=${room}`, Buffer.from('<svg>'.repeat(50)))).status, 400);
  for (let i = 0; i < 2; i++) assert.equal((await call('PUT', `/inspections/${id}/photos/${photo}?room=${room}`, JPEG)).status, 200);
  assert.equal((await call('GET', `/inspections/${id}`)).body.photos.length, 1);

  for (const c of ['b', 'c']) assert.equal((await call('PUT', `/inspections/${id}/photos/${c.repeat(32)}?room=cover`, JPEG)).status, 200);
  const covers = (await call('GET', `/inspections/${id}`)).body.photos.filter((p) => p.room === 'cover');
  assert.deepEqual(covers.map((p) => p.id), ['c'.repeat(32)], 'a new front photo replaces the old one');

  const pdf = await call('GET', `/inspections/${id}/report.pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');

  assert.equal((await call('GET', `/inspections/${id}/estimate.pdf`)).status, 422);
  data.estimate = { items: [{ description: 'Clean', qty: 60, unit: 'sq ft', price: 12.5 }], taxRate: 7 };
  await call('PUT', `/inspections/${id}`, { version: 2, data });
  assert.equal((await call('GET', `/inspections/${id}/estimate.pdf`)).status, 200);

  assert.equal((await call('POST', `/inspections/${id}/status`, { version: 3, status: 'complete' })).body.status, 'complete');
  assert.equal((await call('PUT', `/inspections/${id}`, { version: 4, data })).status, 423);
  assert.equal((await call('DELETE', `/photos/${photo}`)).status, 423);
  assert.equal((await call('DELETE', `/inspections/${id}`)).status, 200);
  assert.equal((await call('GET', `/photos/${photo}`)).status, 404);
});

test('blank is never treated as zero, and money adds up to the cent', () => {
  assert.equal(num(''), null);
  assert.equal(num('abc'), null);
  assert.equal(num('$1,250.50'), 1250.5);
  assert.deepEqual(totals(normalize({ estimate: { items: [{ qty: 3, price: 0.1 }, { qty: 1, price: 19.99 }], taxRate: 8.25 } }).estimate), { subtotal: 2029, tax: 167, total: 2196 });
});

test('estimates are built only from rooms with suspected growth', () => {
  const data = normalize({ rooms: [{ name: 'Bath', growth: 'suspected', area: 12 }, { name: 'Den', growth: 'none' }] });
  const lines = linesFromFindings(data, [
    { name: 'Clean', unit: 'sq ft', basis: 'sqft', price: 20 }, { name: 'Filter', unit: 'job', basis: 'job', price: 100 }]);
  assert.deepEqual(lines.map((l) => [l.description, l.qty]), [['Clean: Bath', 12], ['Filter', 1]]);
  assert.ok(reportGaps(data).includes('Client name'));
});

test('lengths read the way people write them, and sections add up', () => {
  for (const [typed, want] of [['12.5', 12.5], ["12' 6\"", 12.5], ['12’6”', 12.5], ['12 ft 6 in', 12.5], ["12'", 12], ['150"', 12.5], ['', null], ['abc', null], ["12'x", null]]) {
    assert.equal(feet(typed), want, typed);
  }
  assert.equal(measuredSqft([{ length: 12.5, width: 10 }, { length: 4, width: 3 }, { length: 9, width: null }]), 137);
  assert.equal(measuredSqft([]), null);
});

test('addresses match however people write them, without guessing', () => {
  const rec = (address, unit = '', zip = '34236') => ({ address, unit, city: 'SARASOTA', zip });
  const all = [rec('100 N PALM AVE'), rec('100 S PALM AVE'), rec('100 PALMETTO LN'), rec('100 MAIN ST', '4'), rec('100 MAIN ST', '14')];
  const first = (q) => matchParcels(q, all).results[0];
  assert.equal(first('100 North Palm Avenue, Sarasota, FL 34236').address, '100 N PALM AVE');
  assert.equal(first('100 s palm').address, '100 S PALM AVE');
  assert.equal(first('100 Main Street Apt 14').unit, '14');
  assert.equal(first('100 Main Street, #4, Sarasota').unit, '4');
  assert.equal(first('100 palmet').address, '100 PALMETTO LN');
  assert.equal(first('100 South Palm Avenue Sarasota fl').address, '100 S PALM AVE');
  assert.equal(first('100 main st unit 14 sarasota florida 34236').unit, '14');
  assert.equal(first('100 Sarasota fl'), undefined, 'a city alone is not a street');
  assert.equal(first('100 Oak St'), undefined);
  assert.equal(first('100 Oak St Sarasota FL'), undefined);
  assert.deepEqual(parseAddress('100 Main St, Sarasota, FL 34236-1234'), { number: '100', words: ['MAIN', 'ST'], unit: '', zip: '34236' });
  assert.equal(parcelAddress(all[3]), '100 Main St Unit 4, Sarasota, FL 34236');
});

test('property lookup says when no records are loaded, then finds them', async () => {
  const path = `/parcels?q=${encodeURIComponent('7 Bay Rd')}`;
  assert.equal((await call('GET', path)).body.loaded, false);
  const p = new DatabaseSync(join(dir, 'parcels.db'));
  p.exec("CREATE TABLE parcels (county, number, address, unit, city, zip, use, sqft, built, lot, buildings, year); INSERT INTO parcels VALUES (68, 7, '7 BAY RD', '', 'SARASOTA', '34239', '001', 1500, 1960, 8000, 1, 2026)");
  p.close();
  assert.equal((await call('GET', path)).body.results[0].sqft, 1500);
  assert.equal((await call('GET', path, null, { as: '' })).status, 401);
});
