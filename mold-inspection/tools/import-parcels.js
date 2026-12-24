// Copies one or more Florida counties' public property records into this app:
//   node tools/import-parcels.js Sarasota Manatee
// Run it again about once a year, after the new tax rolls come out in the fall.
// Owner names and sale details are never downloaded.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SOURCE = 'https://services9.arcgis.com/Gh9awoU677aKree0/arcgis/rest/services/Florida_Statewide_Cadastral/FeatureServer/0/query';
// The state numbers its counties alphabetically from 11, with Miami-Dade under "Dade".
const COUNTIES = ['Alachua', 'Baker', 'Bay', 'Bradford', 'Brevard', 'Broward', 'Calhoun', 'Charlotte', 'Citrus', 'Clay', 'Collier', 'Columbia',
  'Miami-Dade', 'DeSoto', 'Dixie', 'Duval', 'Escambia', 'Flagler', 'Franklin', 'Gadsden', 'Gilchrist', 'Glades', 'Gulf', 'Hamilton', 'Hardee',
  'Hendry', 'Hernando', 'Highlands', 'Hillsborough', 'Holmes', 'Indian River', 'Jackson', 'Jefferson', 'Lafayette', 'Lake', 'Lee', 'Leon', 'Levy',
  'Liberty', 'Madison', 'Manatee', 'Marion', 'Martin', 'Monroe', 'Nassau', 'Okaloosa', 'Okeechobee', 'Orange', 'Osceola', 'Palm Beach', 'Pasco',
  'Pinellas', 'Polk', 'Putnam', 'St. Johns', 'St. Lucie', 'Santa Rosa', 'Sarasota', 'Seminole', 'Sumter', 'Suwannee', 'Taylor', 'Union', 'Volusia',
  'Wakulla', 'Walton', 'Washington'];
const FIELDS = 'OBJECTID,PHY_ADDR1,PHY_ADDR2,PHY_CITY,PHY_ZIPCD,DOR_UC,TOT_LVG_AR,ACT_YR_BLT,LND_SQFOOT,NO_BULDNG,ASMNT_YR';
const BATCH = 2000;
const AT_ONCE = 3;

async function query(params) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${SOURCE}?${new URLSearchParams({ f: 'json', returnGeometry: 'false', ...params })}`, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`The state's server answered ${res.status}`);
      const body = await res.json();
      if (body.error) throw new Error(body.error.message);
      return body;
    } catch (err) {
      if (attempt === 5) throw err;
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
}

const plain = (s) => s.toLowerCase().replace(/[^a-z]/g, '');
const wanted = process.argv.slice(2).map((name) => {
  const at = COUNTIES.findIndex((c) => plain(c) === plain(name));
  if (at < 0) { console.error(`"${name}" is not a Florida county.`); process.exit(1); }
  return { name: COUNTIES[at], code: at + 11 };
});
if (!wanted.length) { console.error('Name at least one county, such as: node tools/import-parcels.js Sarasota'); process.exit(1); }

const dir = process.env.DATA_DIR || join(import.meta.dirname, '..', 'data');
mkdirSync(dir, { recursive: true });
const db = new DatabaseSync(join(dir, 'parcels.db'));
db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000;
  CREATE TABLE IF NOT EXISTS parcels (county INTEGER, number INTEGER, address TEXT, unit TEXT, city TEXT, zip TEXT, use TEXT,
    sqft INTEGER, built INTEGER, lot INTEGER, buildings INTEGER, year INTEGER);
  CREATE INDEX IF NOT EXISTS parcels_number ON parcels (number);`);

for (const { name, code } of wanted) {
  const stat = (type) => ({ statisticType: type, onStatisticField: 'OBJECTID', outStatisticFieldName: type });
  const { features: [{ attributes: range }] } = await query({ where: `CO_NO=${code}`, outStatistics: JSON.stringify([stat('min'), stat('max'), stat('count')]) });
  console.log(`${name}: ${range.count.toLocaleString()} records`);
  const starts = [];
  for (let at = range.min; at <= range.max; at += BATCH) starts.push(at);
  const rows = [];
  let seen = 0;
  let next = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (next < starts.length) {
      const from = starts[next++];
      const { features } = await query({ where: `CO_NO=${code} AND OBJECTID>=${from} AND OBJECTID<${from + BATCH}`, outFields: FIELDS });
      seen += features.length;
      for (const { attributes: a } of features) {
        const address = (a.PHY_ADDR1 ?? '').trim().replace(/\s+/g, ' ');
        const number = /^(\d+)\s/.exec(address)?.[1];
        if (!number) continue; // Vacant land and rights-of-way often have no street number.
        const pos = (v) => (v > 0 ? v : null);
        rows.push([code, Number(number), address, (a.PHY_ADDR2 ?? '').trim(), (a.PHY_CITY ?? '').trim(), pos(a.PHY_ZIPCD) ? String(a.PHY_ZIPCD) : '',
          a.DOR_UC ?? '', pos(a.TOT_LVG_AR), pos(a.ACT_YR_BLT), pos(a.LND_SQFOOT), pos(a.NO_BULDNG), a.ASMNT_YR]);
      }
      if (next % 15 === 0) console.log(`  ${Math.round((next / starts.length) * 100)}%`);
    }
  }));
  if (seen !== range.count) throw new Error(`${name}: got ${seen} of ${range.count} records, so nothing was changed. Try again.`);
  db.exec('BEGIN');
  db.prepare('DELETE FROM parcels WHERE county = ?').run(code);
  const insert = db.prepare('INSERT INTO parcels VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const r of rows) insert.run(...r);
  db.exec('COMMIT');
  console.log(`  Saved ${rows.length.toLocaleString()} with a street address.`);
}
db.close();
