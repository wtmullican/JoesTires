// Finding an address in Florida's public tax-roll records. Shared by the server and the demo.

const WORDS = {
  STREET: 'ST', AVENUE: 'AVE', AV: 'AVE', DRIVE: 'DR', ROAD: 'RD', LANE: 'LN', COURT: 'CT', CIRCLE: 'CIR', BOULEVARD: 'BLVD',
  PLACE: 'PL', TERRACE: 'TER', TERR: 'TER', TRAIL: 'TRL', PARKWAY: 'PKWY', PKY: 'PKWY', HIGHWAY: 'HWY', SQUARE: 'SQ', POINT: 'PT',
  COVE: 'CV', CROSSING: 'XING', PLAZA: 'PLZ', ALLEY: 'ALY',
  NORTH: 'N', SOUTH: 'S', EAST: 'E', WEST: 'W', NORTHEAST: 'NE', NORTHWEST: 'NW', SOUTHEAST: 'SE', SOUTHWEST: 'SW',
  SAINT: 'ST', FORT: 'FT', MOUNT: 'MT',
  FIRST: '1ST', SECOND: '2ND', THIRD: '3RD', FOURTH: '4TH', FIFTH: '5TH', SIXTH: '6TH', SEVENTH: '7TH', EIGHTH: '8TH', NINTH: '9TH', TENTH: '10TH',
};
// Words people often leave out or get wrong. They help rank results but never rule one out.
const LOOSE = new Set(['ST', 'AVE', 'DR', 'RD', 'LN', 'CT', 'CIR', 'BLVD', 'PL', 'TER', 'TRL', 'PKWY', 'HWY', 'SQ', 'PT', 'CV', 'XING', 'PLZ', 'ALY', 'WAY',
  'N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW']);
const UNIT = new Set(['APT', 'UNIT', 'STE', 'SUITE', 'LOT', 'NO']);

const tokens = (text) => String(text ?? '').toUpperCase().replace(/#/g, ' UNIT ').replace(/['.]/g, '').replace(/[^A-Z0-9]+/g, ' ')
  .trim().split(' ').filter(Boolean).map((w) => WORDS[w] ?? w);

/** Splits what someone typed into a house number, street words, unit, and ZIP. */
export function parseAddress(text) {
  const [street, ...rest] = String(text ?? '').split(/[,\n]/);
  const words = tokens(street);
  const number = /^\d+$/.test(words[0] ?? '') ? words.shift() : '';
  const later = tokens(rest.join(' '));
  // Without commas, the ZIP and state end up on the street line.
  let zip = /\b(\d{5})(?:-\d{4})?\s*$/.exec(rest.join(' '))?.[1] ?? '';
  if (!rest.length && words.length > 1) {
    const typed = /\s(\d{5})(-\d{4})?\s*$/.exec(street);
    if (typed) { zip = typed[1]; words.splice(typed[2] ? -2 : -1); }
    if (words.length > 1 && ['FL', 'FLORIDA'].includes(words.at(-1))) words.pop();
  }
  let unit = '';
  for (const list of [words, later]) {
    const at = list.findIndex((w) => UNIT.has(w));
    if (at < 0) continue;
    // Take the unit itself and leave any city typed after it.
    let end = at;
    while (UNIT.has(list[end])) end++;
    unit = list[end] ?? '';
    list.splice(at, end - at + 1);
  }
  return { number, words, unit, zip };
}

/**
 * Ranks records that share the typed house number. A record matches when it holds every
 * distinctive street word; the last word may be unfinished.
 */
export function matchParcels(query, records, limit = 8) {
  const { words: typed, unit, zip } = parseAddress(query);
  const scored = [];
  if (!typed.length) return { results: [], more: 0 };
  for (const r of records) {
    const have = tokens(`${r.address} ${r.unit}`).slice(1);
    const hit = (w) => have.includes(w);
    // The city may be typed without a comma. Drop it, but only if a street is left.
    const city = tokens(r.city);
    const withCity = typed.length > city.length && city.length && city.every((c, i) => typed.at(i - city.length) === c);
    const words = withCity ? typed.slice(0, -city.length) : typed;
    const needed = words.filter((w) => !LOOSE.has(w));
    if (!(needed.length ? needed : words).every((w, i, all) => hit(w) || (i === all.length - 1 && w.length > 2 && have.some((h) => h.startsWith(w))))) continue;
    let score = words.filter(hit).length * 10 - Math.abs(have.length - words.length);
    if (unit) score += have.includes(unit) ? 50 : -20;
    if (zip) score += String(r.zip) === zip ? 25 : -5;
    scored.push([score, r]);
  }
  scored.sort((a, b) => b[0] - a[0] || a[1].address.localeCompare(b[1].address, 'en', { numeric: true }) || a[1].unit.localeCompare(b[1].unit, 'en', { numeric: true }));
  return { results: scored.slice(0, limit).map(([, r]) => r), more: Math.max(0, scored.length - limit) };
}

/** Florida Department of Revenue land-use codes, mapped to the app's property types. */
export function propertyType(use) {
  const n = Number(use);
  if (n === 1) return 'House';
  if (n === 2) return 'Mobile home';
  if ([3, 4, 5].includes(n)) return 'Condo or apartment';
  if (n >= 10 && n <= 49) return 'Commercial';
  return 'Other';
}

const title = (s) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/\b(Ne|Nw|Se|Sw)\b/g, (d) => d.toUpperCase())
  .replace(/(\d)(St|Nd|Rd|Th)\b/g, (_, d, x) => d + x.toLowerCase());
export const parcelAddress = (r) =>
  `${title(r.address)}${r.unit ? ` ${/^(unit|apt|ste|#)/i.test(r.unit) ? title(r.unit) : `Unit ${r.unit}`}` : ''}, ${title(r.city)}, FL${r.zip ? ` ${r.zip}` : ''}`;
