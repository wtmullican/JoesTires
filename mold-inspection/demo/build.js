// Builds a demo that runs entirely in the browser: node demo/build.js <output folder> [parcels.db] [city]
// The screens, estimate math, and PDF layout are the real app's. Only the server is replaced.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Property records for the lookup come from a parcels.db made by tools/import-parcels.js, if one is given.
const root = join(import.meta.dirname, '..');
const [, , out, parcelDb, city] = process.argv;
if (!out) throw new Error('Give an output folder.');
mkdirSync(out, { recursive: true });
const read = (f) => readFileSync(join(root, f), 'utf8');
function swap(text, pairs) {
  for (const [from, to] of pairs) {
    if (!text.includes(from)) throw new Error(`The app changed and the demo build needs updating: ${from}`);
    text = text.replaceAll(from, to);
  }
  return text;
}
const pdfkit = JSON.parse(read('node_modules/pdfkit/package.json')).version;

for (const f of ['model.js', 'app.js', 'parcels.js']) cpSync(join(root, 'public', f), join(out, f));
for (const f of ['store.js', 'backend.js']) cpSync(join(root, 'demo', f), join(out, f));
cpSync(join(root, 'node_modules/@fontsource-variable/archivo/files/archivo-latin-wght-normal.woff2'), join(out, 'archivo.woff2'));
writeFileSync(join(out, 'styles.css'), swap(read('public/styles.css'), [
  ['/fonts/archivo-latin-wght-normal.woff2', 'archivo.woff2'],
  ["@font-face { font-family: Archivo; src: url(/fonts/archivo-latin-ext-wght-normal.woff2) format('woff2'); font-weight: 100 900; font-display: swap; unicode-range: U+0100-02BA, U+1E00-1E9F, U+1EF2-1EFF; }\n", ''],
]) + read('demo/demo.css'));
writeFileSync(join(out, 'pdf.js'), swap(read('pdf.js'), [
  ["import PDFDocument from 'pdfkit';", 'const PDFDocument = window.PDFDocument;'],
  ["import { readFileSync } from 'node:fs';", 'const readFileSync = (bytes) => bytes;'],
  ["'./public/model.js'", "'./model.js'"],
  ['Buffer.concat(chunks)', "new Blob(chunks, { type: 'application/pdf' })"],
]));
writeFileSync(join(out, 'index.html'), swap(read('demo/index.html'), [['PDFKIT_VERSION', pdfkit]]));
if (parcelDb) {
  const rows = new DatabaseSync(parcelDb, { readOnly: true })
    .prepare("SELECT number, address, unit, zip, use, sqft, built, lot, buildings, year FROM parcels WHERE upper(city) = upper(?) AND sqft > 0 ORDER BY number, address, unit").all(city);
  // Split by house number so a lookup only fetches a small part.
  const files = Array.from({ length: 40 }, () => ['address,unit,zip,use,sqft,built,lot,buildings,year']);
  const cell = (v) => (v === null ? '' : String(v).replace(/[,"\r\n]+/g, ' '));
  for (const r of rows) files[r.number % 40].push([r.address, r.unit, r.zip, r.use, r.sqft, r.built, r.lot, r.buildings, r.year].map(cell).join(','));
  files.forEach((lines, n) => writeFileSync(join(out, `parcels-${n}.csv`), lines.join('\n')));
  console.log(`${rows.length.toLocaleString()} ${city} properties`);
}
console.log(`Demo written to ${out}`);
