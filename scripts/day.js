#!/usr/bin/env node
// scripts/day.js — a whole race day in one command; what the scheduled
// GitHub Action runs.
//
//   node scripts/day.js [YYYY-MM-DD|today] [--courses "Newbury,Fairyhouse"]
//   node scripts/day.js [YYYY-MM-DD|today] --refresh
//
// Default: analyse every UK & Irish race that day that has no page yet
// (sl.js meetings --uk for the race ids, then race.js for each). Races that
// already have a page are skipped, so it is safe to run again.
// --courses limits it to those meetings (comma-separated course names).
// --force re-analyses races that already have a page too (a fresh fetch
// that overwrites the CSV and page), for re-pulling a card after big field
// changes. Without --refresh's 3-hours-before-the-off or twice-per-race
// limits, so use it deliberately.
//
// --refresh: keep each analysed race's field checked (scripts/verify.js)
// and fill in results. Races within 3 hours of the off, or already off and
// not yet confirmed by the official result, are checked:
//   field changed (SL card or result differs from the analysed horses)
//     -> re-analyse the race in full (race.js --reanalyse; at most twice)
//   result now in, or the check's status changed
//     -> re-render it (race.js --skip-times), which also updates the
//        race-day page's winning times for the whole meeting
// Races confirmed by the result are left alone.
//
// --dry-run lists the races it would run, without running them.
// --json (analyse only) prints {date, flat:[...], jumps:[...]} (each race
// {id, course, time, name, code}) instead of running them; the GitHub
// Action's plan job uses it.
//
// Flat meetings go first: flat races are analysed before jumps races.
//
// "today" is the date in the UK. Exits 0 even if some races fail, so the
// races that worked still get committed; failures are listed at the end.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const VALUED = ['--courses'];
const pos = args.filter((a, i) => !a.startsWith('--') && !VALUED.includes(args[i - 1]));

// Date and HH:MM in the UK, whatever the machine's time zone.
function ukNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

const now = ukNow();
const date = !pos[0] || pos[0] === 'today' ? now.date : pos[0];
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  console.error('usage: day.js [YYYY-MM-DD|today] [--courses "A,B"] [--refresh]');
  process.exit(2);
}
const dayFile = path.join(ROOT, 'data', date, 'day.json');
const readDay = () => (fs.existsSync(dayFile) ? JSON.parse(fs.readFileSync(dayFile, 'utf8')) : { meetings: {}, pages: {} });

function run(script, scriptArgs) {
  const r = spawnSync(process.execPath, [path.join(__dirname, script), ...scriptArgs], { stdio: 'inherit' });
  return r.status === 0;
}

// Runs race.js one race at a time so one failure doesn't stop the rest.
function raceAll(ids, extra) {
  if (flag('dry-run')) { console.log('dry run: ' + ids.map((id) => `${date}:${id}`).join(' ')); return; }
  const failed = [];
  ids.forEach((id, i) => {
    console.log(`\n[${i + 1}/${ids.length}] ${date}:${id}`);
    if (!run('race.js', [`${date}:${id}`, ...extra])) failed.push(id);
  });
  console.log(`\n${ids.length - failed.length} of ${ids.length} races done` +
    (failed.length ? `; failed: ${failed.join(', ')}` : ''));
}

// A race is jumps if its name says so (same rule as sl.js pack; Irish
// bumpers are "Flat Race"). A meeting is flat when most of its races are,
// or its going is all-weather (Standard / Slow).
const JUMPS = /hurdle|chase|nh flat|national hunt flat|bumper|flat race|point-to-point/i;

function analyse() {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'sl.js'), 'meetings', date, '--uk'], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error(r.stderr || r.stdout);
    if (flag('json')) { console.log(JSON.stringify({ date, flat: [], jumps: [] })); return; }
    console.log(`no UK/IRE meetings found for ${date}`);
    return;
  }
  const only = opt('courses') ? opt('courses').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : null;
  const force = flag('force');
  const done = readDay().pages || {};
  const meetings = [];
  for (const line of r.stdout.split('\n')) {
    const h = line.match(/^## (.+?) — going: (.*?) \(meeting/);
    if (h) { meetings.push({ course: h[1], going: h[2], races: [] }); continue; }
    const m = line.match(/^\s+(\d\d:\d\d) (\d+) .*? C\S+ (.*?) \[[^\]]*\]\s*$/);
    if (m && meetings.length) meetings[meetings.length - 1].races.push({ id: m[2], time: m[1], name: m[3] });
  }
  const out = { date, flat: [], jumps: [] };
  for (const mt of meetings) {
    if (only && !only.includes(mt.course.toLowerCase())) continue;
    const flatRaces = mt.races.filter((x) => !JUMPS.test(x.name)).length;
    const code = /standard|slow/i.test(mt.going) || flatRaces * 2 > mt.races.length ? 'flat' : 'jumps';
    for (const x of mt.races) {
      if (force || !done[x.id]) out[code].push({ id: x.id, course: mt.course, time: x.time, name: x.name, code });
    }
  }
  if (flag('json')) { console.log(JSON.stringify(out)); return; }
  const ids = out.flat.concat(out.jumps).map((x) => x.id);
  console.log(`${date}: ${ids.length} race(s) to analyse, flat meetings first (${out.flat.length} flat, ${out.jumps.length} jumps)` +
    (Object.keys(done).length ? `; ${Object.keys(done).length} already done${force ? ' (re-analysing them too: --force)' : ''}` : ''));
  if (ids.length) raceAll(ids, []);
}

// How far before the off the refresh starts re-checking a race's field.
const RECHECK_MIN = 180;
// Full re-analyses allowed per race when its field keeps changing.
const MAX_REANALYSE = 2;

async function refresh() {
  const { verifyRace, describe, localHHMM } = require('./verify.js');
  const { loadCsv } = require('./sl-render.js');
  const day = readDay();
  const toMin = (t) => +t.slice(0, 2) * 60 + +t.slice(2);
  const nowMin = toMin(now.time.replace(':', ''));
  const full = [], rerender = [];
  for (const [id, p] of Object.entries(day.pages || {})) {
    const was = p.verify && p.verify.status;
    if (was === 'confirmed') continue; // settled by the official result
    if (date > now.date) continue; // checked again on the day
    // p.time is Sporting Life's (UTC); compare in UK/Irish local time.
    const off = localHHMM(date, p.time);
    if (date === now.date && off && toMin(off) - nowMin > RECHECK_MIN) continue;
    const field = p.field || [...new Set(loadCsv(path.join(ROOT, 'data', date, p.csv)).map((r) => r.horse_name).filter(Boolean))];
    let v;
    try { v = await verifyRace({ date, raceId: id, field }); } catch (e) { console.log(`${p.course} ${p.time}: check failed (${e.message})`); continue; }
    const changed = v.fieldChanged;
    console.log(`${p.course} ${p.time}: ${describe(v)}${changed ? ' -> re-analyse' : ''}`);
    if (changed && (p.reanalysed || 0) < MAX_REANALYSE) full.push(id);
    else if (v.status !== was || v.source === 'result') rerender.push(id);
  }
  console.log(`${date}: ${full.length} race(s) to re-analyse (field changed), ${rerender.length} to re-render (status or result changed)`);
  if (full.length) raceAll(full, ['--reanalyse']);
  if (rerender.length) raceAll(rerender, ['--skip-times']);
}

if (flag('refresh')) refresh().catch((e) => { console.error('ERROR: ' + e.message); process.exit(1); }); else analyse();
