import PDFDocument from 'pdfkit';
import { readFileSync } from 'node:fs';
import { LABELS, COVER, fromRecord, sectionSqft, measuredSqft, lineCents, totals, money } from './public/model.js';

const INK = '#14242b';
const MUTED = '#5a6b72';
const LINE = '#cfd8da';
const TINT = '#eef3f3';
const TONES = { suspected: '#b3261e', yes: '#b3261e', wet: '#1c5fa8', elevated: '#8a5a00', dry: '#2e6b4a' };
const M = 54;
const W = 612 - M * 2;
const BOTTOM = 792 - 66;

// The PDF's built-in fonts cover Western European text only. Anything else loses its
// accent where possible, and otherwise shows as "?".
const EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const clean = (s) =>
  [...String(s ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, '  ')].map((ch) => {
    const ok = (c) => c === '\n' || (c >= ' ' && c <= '~') || (c >= '\u00a0' && c <= '\u00ff') || EXTRA.includes(c);
    if (ok(ch)) return ch;
    const base = [...ch.normalize('NFKD')].filter(ok).join('');
    return base || (/\p{M}|\p{Cf}|\p{Cc}/u.test(ch) ? '' : '?');
  }).join('');

const longDate = (iso) =>
  iso ? new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'UTC' }) : 'Not recorded';
const withUnit = (v, unit) => (v === null ? 'Not recorded' : `${v}${unit}`);

function start({ settings, logo, title, subtitle, draft }) {
  const doc = new PDFDocument({ size: 'LETTER', margins: { top: M, left: M, right: M, bottom: 60 }, bufferPages: true, info: { Title: clean(title), Author: clean(settings.name) } });
  const done = new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', (c) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
  });

  let textX = M;
  if (logo) {
    try {
      const img = doc.openImage(logo);
      doc.image(img, M, M, { fit: [120, 54] });
      textX = M + img.width * Math.min(120 / img.width, 54 / img.height) + 14;
    } catch { /* An unreadable logo should not block the report. */ }
  }
  doc.font('Helvetica-Bold').fontSize(14).fillColor(INK).text(clean(settings.name), textX, M, { width: 250 });
  doc.font('Helvetica').fontSize(8.5).fillColor(MUTED);
  for (const l of [settings.address, [settings.phone, settings.email].filter(Boolean).join('   '), settings.license && `License ${settings.license}`]) {
    if (l) doc.text(clean(l), { width: 250 });
  }
  const y = Math.max(doc.y, logo ? M + 54 : 0) + 22;
  doc.font('Helvetica-Bold').fontSize(24).fillColor(INK).text(title, M, y, { width: W });
  doc.font('Helvetica').fontSize(11).fillColor(MUTED).text(clean(subtitle), { width: W });
  doc.moveDown(1);

  const finish = () => {
    const { count } = doc.bufferedPageRange();
    for (let i = 0; i < count; i++) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0; // Lets the footer sit inside the margin without adding a page.
      doc.font('Helvetica').fontSize(8).fillColor(MUTED);
      doc.text(clean(settings.name), M, 748, { width: W / 2, height: 10, ellipsis: true, lineBreak: false });
      doc.text(`Page ${i + 1} of ${count}`, M + W / 2, 748, { width: W / 2, align: 'right', lineBreak: false });
      if (draft) {
        doc.font('Helvetica-Bold').fontSize(9).fillColor(TONES.suspected)
          .text('DRAFT, NOT FINAL', M + W / 2, 30, { width: W / 2, align: 'right', lineBreak: false });
      }
    }
    doc.end();
    return done;
  };
  return { doc, finish };
}

const room = (doc, height) => { if (doc.y + height > BOTTOM) doc.addPage(); };

function heading(doc, text, size = 14) {
  room(doc, 80);
  doc.y += 16;
  doc.font('Helvetica-Bold').fontSize(size).fillColor(INK).text(clean(text), M, doc.y, { width: W });
  doc.moveDown(0.35);
}

const body = (doc, text) =>
  doc.font('Helvetica').fontSize(10).fillColor(INK).text(clean(text), M, doc.y, { width: W, lineGap: 2.5 });

/** Two-column label and value list. */
function facts(doc, pairs) {
  const colW = (W - 20) / 2;
  for (let i = 0; i < pairs.length; i += 2) {
    const cells = pairs.slice(i, i + 2).map(([k, v]) => [k, clean(v || 'Not recorded')]);
    doc.font('Helvetica').fontSize(10);
    const h = Math.max(...cells.map(([, v]) => doc.heightOfString(v, { width: colW }))) + 20;
    room(doc, h);
    const y = doc.y;
    cells.forEach(([k, v], c) => {
      const x = M + c * (colW + 20);
      doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(k, x, y, { width: colW });
      doc.fontSize(10).fillColor(INK).text(v, x, y + 11, { width: colW });
    });
    doc.x = M;
    doc.y = y + h;
  }
}

/** Table whose header row repeats on every page. */
function table(doc, cols, rows) {
  const total = cols.reduce((s, c) => s + c.w, 0);
  const widths = cols.map((c) => (c.w / total) * W);
  const draw = (cells, header) => {
    doc.font(header ? 'Helvetica-Bold' : 'Helvetica').fontSize(header ? 8 : 9.5);
    const h = Math.max(...cells.map((c, i) => doc.heightOfString(clean(c.text ?? c) || ' ', { width: widths[i] - 12 }))) + 11;
    if (doc.y + h > BOTTOM) {
      doc.addPage();
      if (!header) draw(cols.map((c) => c.label), true);
      doc.font(header ? 'Helvetica-Bold' : 'Helvetica').fontSize(header ? 8 : 9.5);
    }
    const y = doc.y;
    if (header) doc.rect(M, y, W, h).fill(TINT);
    let x = M;
    cells.forEach((c, i) => {
      doc.fillColor(header ? MUTED : c.color ?? INK).text(clean(c.text ?? c), x + 6, y + 6, { width: widths[i] - 12, align: cols[i].align });
      x += widths[i];
    });
    doc.moveTo(M, y + h).lineTo(M + W, y + h).lineWidth(0.5).strokeColor(LINE).stroke();
    doc.x = M;
    doc.y = y + h;
  };
  if (doc.y + 50 > BOTTOM) doc.addPage();
  draw(cols.map((c) => c.label), true);
  rows.forEach((r) => draw(r, false));
}

function photoGrid(doc, photos) {
  const w = (W - 14) / 2;
  const h = 170;
  for (let i = 0; i < photos.length; i += 2) {
    const pair = photos.slice(i, i + 2);
    doc.font('Helvetica').fontSize(8.5);
    const capH = Math.max(0, ...pair.map((p) => (p.caption ? doc.heightOfString(clean(p.caption), { width: w }) : 0)));
    room(doc, h + capH + 18);
    const y = doc.y + 6;
    pair.forEach((p, c) => {
      const x = M + c * (w + 14);
      doc.rect(x, y, w, h).fill(TINT);
      try {
        doc.image(readFileSync(p.file), x, y, { fit: [w, h], align: 'center', valign: 'center' });
      } catch {
        doc.font('Helvetica').fontSize(9).fillColor(MUTED).text('Photo could not be read', x, y + h / 2, { width: w, align: 'center' });
      }
      if (p.caption) doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(clean(p.caption), x, y + h + 4, { width: w });
    });
    doc.x = M;
    doc.y = y + h + capH + 12;
  }
}

const toned = (group, v) => ({ text: LABELS[group][v], color: TONES[v] });
function roomSize(r) {
  const sides = r.sections.filter((s) => sectionSqft(s) !== null).map((s) => `${s.length} x ${s.width} ft`).join(' + ');
  // Dimensions print only when they explain the number, not after someone typed over it.
  return withUnit(r.sqft, ' sq ft') + (sides && measuredSqft(r.sections) === r.sqft ? ` (${sides})` : '');
}
const worst = (r) => ['wet', 'elevated', 'dry'].find((l) => r.readings.some((m) => m.level === l)) ?? '';

export function reportPdf({ data, photos, status, settings, logo }) {
  const { doc, finish } = start({
    settings, logo, title: 'Mold inspection report', draft: status !== 'complete',
    subtitle: data.property.address || 'Address not recorded',
  });
  const { record } = data.property;
  const source = ' (public record)';
  const cover = photos.findLast((p) => p.room === COVER);
  if (cover) {
    try {
      const img = doc.openImage(readFileSync(cover.file));
      // Phone photos can be tall, so the height is capped to keep the job details on page one.
      const scale = Math.min(W / img.width, 300 / img.height);
      const y = doc.y;
      doc.image(img, M, y, { width: img.width * scale });
      doc.x = M;
      doc.y = y + img.height * scale + 18;
    } catch { /* An unreadable photo should not block the report. */ }
  }
  facts(doc, [
    ['Client', data.client.name],
    ['Inspection date', longDate(data.date)],
    ['Inspector', data.inspector],
    ['Property type', data.property.type],
    ['Year built', data.property.yearBuilt + (record && fromRecord(data.property.yearBuilt, record.built) ? source : '')],
    ['Building size', withUnit(data.property.sqft, ' sq ft') + (record && fromRecord(data.property.sqft, record.sqft) ? source : '')],
    ['Outdoor temperature', withUnit(data.outdoor.temp, ' °F')],
    ['Outdoor humidity', withUnit(data.outdoor.rh, '%')],
    ...(record?.lot ? [['Lot size', `${record.lot.toLocaleString('en-US')} sq ft${source}`]] : []),
  ]);

  if (data.summary) { heading(doc, 'Summary of findings'); body(doc, data.summary); }
  if (data.recommendations) { heading(doc, 'Recommendations'); body(doc, data.recommendations); }
  if (data.reason) { heading(doc, 'Reason for inspection'); body(doc, data.reason); }

  if (data.rooms.length) {
    heading(doc, 'Rooms at a glance');
    table(doc,
      [{ label: 'Room', w: 3 }, { label: 'Room size', w: 1.7 }, { label: 'Visible growth', w: 2 }, { label: 'Affected area', w: 2 }, { label: 'Highest moisture', w: 2 }],
      data.rooms.map((r) => [
        r.name || 'Unnamed room',
        withUnit(r.sqft, ' sq ft'),
        toned('growth', r.growth),
        r.growth === 'suspected' ? withUnit(r.area, ' sq ft') : '',
        toned('moisture', worst(r)),
      ]));
  }

  for (const r of data.rooms) {
    heading(doc, r.name || 'Unnamed room');
    facts(doc, [
      ['Room size', roomSize(r)],
      ['Visible growth', LABELS.growth[r.growth] + (r.growth === 'suspected' && r.area !== null ? `, about ${r.area} sq ft` : '')],
      ['Musty odor', LABELS.yesno[r.odor]],
      ['Water staining', LABELS.yesno[r.staining]],
      ['Active leak', LABELS.yesno[r.leak]],
      ['Temperature', withUnit(r.temp, ' °F')],
      ['Relative humidity', withUnit(r.rh, '%')],
    ]);
    if (r.source) { body(doc, `Likely moisture source: ${r.source}`); doc.moveDown(0.5); }
    if (r.notes) { body(doc, r.notes); doc.moveDown(0.5); }
    if (r.readings.length) {
      table(doc,
        [{ label: 'Moisture reading location', w: 4 }, { label: 'Material', w: 2 }, { label: 'Reading', w: 1.4 }, { label: 'Rating', w: 1.6 }],
        r.readings.map((m) => [m.location || 'Not recorded', m.material || 'Not recorded', withUnit(m.value, '%'), toned('moisture', m.level)]));
    }
    photoGrid(doc, photos.filter((p) => p.room === r.id));
  }

  const loose = photos.filter((p) => p.room !== COVER && !data.rooms.some((r) => r.id === p.room));
  if (loose.length) { heading(doc, 'Other photos'); photoGrid(doc, loose); }

  if (data.samples.length) {
    heading(doc, 'Samples');
    table(doc,
      [{ label: 'Sample ID', w: 1.5 }, { label: 'Type', w: 1.5 }, { label: 'Location', w: 2.5 }, { label: 'Lab result', w: 3.5 }],
      data.samples.map((s) => [s.labId || 'Not recorded', s.type || 'Not recorded', s.location || 'Not recorded', s.result || 'Pending']));
  }
  if (settings.limitations) { heading(doc, 'Limitations'); body(doc, settings.limitations); }
  return finish();
}

export function estimatePdf({ data, settings, logo }) {
  const { doc, finish } = start({
    settings, logo, title: 'Estimate', subtitle: data.property.address || 'Address not recorded',
  });
  facts(doc, [
    ['Prepared for', data.client.name],
    ['Inspection date', longDate(data.date)],
    ['Phone', data.client.phone],
    ['Email', data.client.email],
  ]);
  doc.moveDown(0.5);
  table(doc,
    [{ label: 'Description', w: 4.5 }, { label: 'Quantity', w: 1.5, align: 'right' }, { label: 'Price', w: 1.5, align: 'right' }, { label: 'Amount', w: 1.6, align: 'right' }],
    data.estimate.items.map((i) => [i.description, `${i.qty} ${i.unit}`.trim(), money(Math.round(i.price * 100)), money(lineCents(i))]));

  const t = totals(data.estimate);
  const rows = data.estimate.taxRate
    ? [['Subtotal', t.subtotal], [`Tax (${data.estimate.taxRate}%)`, t.tax], ['Total', t.total]]
    : [['Total', t.total]];
  room(doc, rows.length * 20 + 12);
  doc.y += 10;
  for (const [label, cents] of rows) {
    const y = doc.y;
    const last = label === 'Total';
    doc.font(last ? 'Helvetica-Bold' : 'Helvetica').fontSize(last ? 13 : 10).fillColor(INK);
    doc.text(label, M + W - 230, y, { width: 110 });
    doc.text(money(cents), M + W - 126, y, { width: 120, align: 'right' });
    doc.x = M;
    doc.y = y + 20;
  }
  if (data.estimate.notes) { heading(doc, 'Notes'); body(doc, data.estimate.notes); }

  room(doc, 80);
  doc.moveDown(3);
  const y = doc.y;
  doc.font('Helvetica').fontSize(8).fillColor(MUTED).lineWidth(0.5).strokeColor(MUTED);
  for (const [label, x, w] of [['Client signature', M, 300], ['Date', M + 330, W - 330]]) {
    doc.moveTo(x, y).lineTo(x + w, y).stroke();
    doc.text(label, x, y + 5, { width: w });
  }
  return finish();
}
