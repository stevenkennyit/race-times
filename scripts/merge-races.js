#!/usr/bin/env node
// scripts/merge-races.js — combine race outputs made in parallel (one
// GitHub Actions job per race) into this checkout, then rebuild the site.
//
//   node scripts/merge-races.js <YYYY-MM-DD> <dir> [dir ...]
//
// Each <dir> holds one race job's data/<date>/ and docs/<date>/ folders.
// Race CSVs and race pages are copied in; each job's day.json is merged
// into data/<date>/day.json (analysed pages are added; meeting race lists
// take the newest copy). Index pages are rebuilt afterwards, so the jobs'
// copies of those are ignored.

const fs = require('fs');
const path = require('path');
const { buildSite, DATA, DOCS } = require('./sl-site.js');
const { fillTrainers } = require('./sl-render.js');

const [date, ...dirs] = process.argv.slice(2);
if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !dirs.length) {
  console.error('usage: merge-races.js <YYYY-MM-DD> <dir> [dir ...]');
  process.exit(2);
}

const dayFile = path.join(DATA, date, 'day.json');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const day = fs.existsSync(dayFile) ? readJson(dayFile) : { date, meetings: {}, pages: {} };
day.meetings = day.meetings || {};
day.pages = day.pages || {};

function copyDir(from, to, skip) {
  if (!fs.existsSync(from)) return 0;
  fs.mkdirSync(to, { recursive: true });
  let n = 0;
  for (const f of fs.readdirSync(from)) {
    if (f === skip) continue;
    const src = path.join(from, f);
    if (!fs.statSync(src).isFile()) continue;
    fs.copyFileSync(src, path.join(to, f));
    n++;
  }
  return n;
}

let added = 0;
for (const dir of dirs) {
  const d = path.join(dir, 'data', date);
  copyDir(d, path.join(DATA, date), 'day.json');
  copyDir(path.join(dir, 'docs', date), path.join(DOCS, date), 'index.html');
  const f = path.join(d, 'day.json');
  if (!fs.existsSync(f)) { console.log(`${dir}: no day.json, skipped`); continue; }
  const part = readJson(f);
  for (const [id, p] of Object.entries(part.pages || {})) {
    if (!day.pages[id]) added++;
    day.pages[id] = p;
  }
  Object.assign(day.meetings, part.meetings || {});
}

fs.mkdirSync(path.dirname(dayFile), { recursive: true });
fs.writeFileSync(dayFile, JSON.stringify(day, null, 2) + '\n');
console.log(`${date}: merged ${dirs.length} race output(s), ${added} new page(s), ${Object.keys(day.pages).length} total`);

// Now day.json holds every analysed race, fill each race page's trainer panel
// from it (the per-race jobs couldn't, having only their own race). No
// network — fillTrainers reads day.json alone.
let filled = 0;
for (const [id, p] of Object.entries(day.pages)) {
  if (!p.file) continue;
  const f = path.join(DOCS, date, p.file);
  if (!fs.existsSync(f)) continue;
  const html = fs.readFileSync(f, 'utf8');
  const out = fillTrainers(html, day, p.course, id);
  if (out !== html) { fs.writeFileSync(f, out); filled++; }
}
console.log(`${date}: filled trainer panel on ${filled} race page(s)`);

buildSite();
