// Shape of an inspection, shared by the browser and the server so both agree on
// what a valid record is and how an estimate adds up.

export const uid = () =>
  [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

export const PROPERTY_TYPES = ['House', 'Condo or apartment', 'Townhouse', 'Mobile home', 'Commercial', 'Other'];
export const MATERIALS = ['Drywall', 'Wood', 'Plaster', 'Concrete', 'Carpet', 'Insulation', 'Tile or grout', 'Other'];
export const SAMPLE_TYPES = ['Air', 'Surface swab', 'Tape lift', 'Bulk'];
export const LABELS = {
  growth: { '': 'Not recorded', none: 'None seen', suspected: 'Suspected' },
  yesno: { '': 'Not recorded', no: 'No', yes: 'Yes' },
  moisture: { '': 'Not rated', dry: 'Dry', elevated: 'Elevated', wet: 'Wet' },
};
export const RATE_BASIS = {
  sqft: 'Per sq ft of suspected growth',
  room: 'Per room with suspected growth',
  job: 'Once per job',
};

const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
const pick = (v, allowed) => (allowed.includes(v) ? v : '');
const list = (v, max, fn) => (Array.isArray(v) ? v.slice(0, max).map((x) => fn(x && typeof x === 'object' ? x : {})) : []);
const id = (v) => (typeof v === 'string' && /^[a-f0-9]{8,64}$/.test(v) ? v : uid());

/** Parses what a person typed. Blank or unreadable becomes null, never zero. */
export function num(v, min = 0, max = 1e7) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

/** Photos filed under this name go on the front of the report. Room ids can never match it. */
export const COVER = 'cover';

/** Reads a length in feet: 12.5, 12' 6", 12 ft 6 in, or 150". Unreadable becomes null. */
export function feet(v) {
  const plain = num(v, 0, 10000);
  if (plain !== null || typeof v !== 'string') return plain;
  const m = /^(?:(\d+(?:\.\d+)?)\s*(?:'|ft\.?|feet))?\s*(?:(\d+(?:\.\d+)?)\s*(?:"|''|in\.?|inches)?)?$/i
    .exec(v.trim().replace(/[‘’′]/g, "'").replace(/[“”″]/g, '"'));
  if (!m || (m[1] === undefined && m[2] === undefined)) return null;
  return num(Math.round((Number(m[1] ?? 0) + Number(m[2] ?? 0) / 12) * 100) / 100, 0, 10000);
}
const tenth = (n) => Math.round(Number((n * 10).toFixed(6))) / 10;
/** Square feet of one measured section, or null until both sides are in. */
export const sectionSqft = (s) => (s.length === null || s.width === null ? null : tenth(s.length * s.width));
/** Total of the finished sections, or null if there are none. */
export function measuredSqft(sections) {
  const done = sections.map(sectionSqft).filter((n) => n !== null);
  return done.length ? tenth(done.reduce((a, b) => a + b, 0)) : null;
}
const sections = (v) => list(v, 30, (s) => ({ id: id(s.id), label: str(s.label, 80), length: num(s.length, 0, 10000), width: num(s.width, 0, 10000) }));

// Prices are kept to the cent, so the printed price times quantity matches the printed amount.
const cents = (v, min) => { const n = num(v, min); return n === null ? null : Math.round(n * 100) / 100; };

export function normalize(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  const c = d.client ?? {};
  const p = d.property ?? {};
  const e = d.estimate ?? {};
  return {
    client: { name: str(c.name), phone: str(c.phone, 40), email: str(c.email) },
    property: {
      address: str(p.address, 400),
      type: pick(p.type, PROPERTY_TYPES),
      yearBuilt: str(p.yearBuilt, 10),
      sqft: num(p.sqft),
      sections: sections(p.sections),
      // What the public tax roll said, kept so the report can say where a number came from.
      record: p.record && typeof p.record === 'object'
        ? { sqft: num(p.record.sqft), built: str(p.record.built, 10), lot: num(p.record.lot, 0, 1e10), year: num(p.record.year, 1900, 2200) } : null,
    },
    date: /^\d{4}-\d{2}-\d{2}$/.test(d.date) ? d.date : '',
    inspector: str(d.inspector),
    reason: str(d.reason, 5000),
    outdoor: { temp: num(d.outdoor?.temp, -80, 150), rh: num(d.outdoor?.rh, 0, 100) },
    rooms: list(d.rooms, 100, (r) => ({
      id: id(r.id),
      name: str(r.name),
      sqft: num(r.sqft),
      sections: sections(r.sections),
      temp: num(r.temp, -80, 150),
      rh: num(r.rh, 0, 100),
      growth: pick(r.growth, ['none', 'suspected']),
      area: num(r.area),
      odor: pick(r.odor, ['no', 'yes']),
      staining: pick(r.staining, ['no', 'yes']),
      leak: pick(r.leak, ['no', 'yes']),
      source: str(r.source, 1000),
      notes: str(r.notes, 5000),
      readings: list(r.readings, 100, (m) => ({
        id: id(m.id),
        location: str(m.location),
        material: pick(m.material, MATERIALS),
        value: num(m.value, 0, 1000),
        level: pick(m.level, ['dry', 'elevated', 'wet']),
      })),
    })),
    samples: list(d.samples, 100, (s) => ({
      id: id(s.id),
      type: pick(s.type, SAMPLE_TYPES),
      location: str(s.location),
      labId: str(s.labId, 80),
      result: str(s.result, 2000),
    })),
    summary: str(d.summary, 10000),
    recommendations: str(d.recommendations, 10000),
    estimate: {
      items: list(e.items, 200, (i) => ({
        id: id(i.id),
        description: str(i.description, 500),
        qty: num(i.qty),
        unit: str(i.unit, 30),
        price: cents(i.price, -1e7),
      })),
      taxRate: num(e.taxRate, 0, 100),
      notes: str(e.notes, 5000),
    },
  };
}

export const lineCents = (i) => Math.round(Number(((i.qty ?? 0) * (i.price ?? 0) * 100).toFixed(4)));

export function totals(estimate) {
  const subtotal = estimate.items.reduce((sum, i) => sum + lineCents(i), 0);
  const tax = Math.round(Number(((subtotal * (estimate.taxRate ?? 0)) / 100).toFixed(4)));
  return { subtotal, tax, total: subtotal + tax };
}

export const money = (cents) =>
  (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/** Marks a value that still matches the public record, as opposed to one the inspector entered. */
export const fromRecord = (value, recorded) => value !== null && value !== '' && value === recorded;

/** Reasons an estimate can't be sent yet. */
export function estimateProblems(estimate) {
  if (!estimate.items.length) return ['Add at least one line'];
  return estimate.items.flatMap((i, n) => {
    const name = i.description || `Line ${n + 1}`;
    if (!i.description) return [`Line ${n + 1} needs a description`];
    if (i.qty === null) return [`"${name}" needs a quantity`];
    if (i.price === null) return [`"${name}" needs a price`];
    return [];
  });
}

/** Turns findings plus the owner's price list into estimate lines. */
export function linesFromFindings(data, rates) {
  const affected = data.rooms.filter((r) => r.growth === 'suspected');
  if (!affected.length) return [];
  const line = (rate, description, qty) => ({ id: uid(), description, qty, unit: rate.unit, price: rate.price });
  return rates.flatMap((rate) => {
    if (rate.basis === 'job') return [line(rate, rate.name, 1)];
    return affected.map((r) =>
      line(rate, `${rate.name}: ${r.name || 'Unnamed room'}`, rate.basis === 'sqft' ? r.area : 1));
  });
}

/** Gaps worth a second look before a report goes to a customer. */
export function reportGaps(data, hasCover) {
  const gaps = [];
  if (!hasCover) gaps.push('Photo of the home');
  if (!data.client.name) gaps.push('Client name');
  if (!data.property.address) gaps.push('Property address');
  if (!data.date) gaps.push('Inspection date');
  if (!data.inspector) gaps.push('Inspector name');
  if (!data.rooms.length) gaps.push('At least one room');
  data.rooms.forEach((r, n) => {
    const name = r.name || `Room ${n + 1}`;
    if (!r.name) gaps.push(`${name}: name`);
    if (!r.growth) gaps.push(`${name}: visible growth`);
    if (r.growth === 'suspected' && r.area === null) gaps.push(`${name}: affected area`);
  });
  data.samples.forEach((s, n) => { if (!s.result) gaps.push(`Sample ${s.labId || n + 1}: lab result`); });
  if (!data.summary) gaps.push('Summary of findings');
  if (!data.recommendations) gaps.push('Recommendations');
  return gaps;
}

export const DEFAULT_SETTINGS = {
  name: 'Your Mold Company',
  phone: '',
  email: '',
  address: '',
  license: '',
  limitations:
    'This report describes conditions that were visible and accessible at the time of the inspection. Areas behind walls, under flooring, or otherwise concealed were not examined unless noted. "Suspected growth" is a visual observation and has not been confirmed as mold unless a laboratory result is listed. Conditions can change after the inspection date.',
  rates: [
    { name: 'Remove and clean affected material', unit: 'sq ft', basis: 'sqft', price: null },
    { name: 'Containment setup', unit: 'room', basis: 'room', price: null },
    { name: 'Air filtration', unit: 'job', basis: 'job', price: null },
  ],
};

export function normalizeSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    name: str(s.name).trim() || DEFAULT_SETTINGS.name,
    phone: str(s.phone, 40),
    email: str(s.email),
    address: str(s.address, 400),
    license: str(s.license, 100),
    limitations: str(s.limitations, 5000),
    rates: list(s.rates, 50, (r) => ({
      name: str(r.name),
      unit: str(r.unit, 30),
      basis: pick(r.basis, Object.keys(RATE_BASIS)) || 'job',
      price: cents(r.price),
    })),
  };
}
