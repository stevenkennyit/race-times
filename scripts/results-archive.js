#!/usr/bin/env node
// scripts/results-archive.js — keep a local archive of UK & Irish flat
// AND jumps results, one CSV per race day, for the course insights on race
// pages (scripts/course-stats.js): draw bias (flat only), running-style
// bias, typical times. The `code` column (F/H/C/B) tells them apart so the
// flat-only stats stay flat; course-stats compares like with like.
//
//   node scripts/results-archive.js 2024-12-01 2026-11-30   a range (newest first)
//   node scripts/results-archive.js yesterday               one day
//   node scripts/results-archive.js recent                  the last 4 days (daily job)
//   options: --concurrency 4  --force (re-fetch days already archived)
//            --add-missing (append races missing from days already archived)
//
//   archive/<YYYY>/<YYYY-MM-DD>.csv   one row per declared runner
//
// A day's file is written once every race on it has a result, so a file
// that exists means the day is done (re-runs skip it unless --force). Days
// with no UK/IRE racing still get a header-only file.
//
// Running style (led / prominent / mid / rear) is read from the opening
// words of the in-running comment. Jumps races have no stalls, so their
// draw columns are blank; the `code` column marks each race F/H/C/B.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'archive');
const BASE = 'https://www.sportinglife.com';
const UA = 'horse-agent/1.0 (personal race analysis)';
const COUNTRIES = new Set(['England', 'Scotland', 'Wales', 'Ireland', 'Northern Ireland', 'Republic of Ireland', 'Eire']); // SL calls the Republic "Eire"
// Race code from the race name: Chase, Hurdle, NH-Flat/bumper, else Flat.
// Chase first (a race is never both), then hurdle, then the various names
// for a National Hunt flat race (bumper). Must match course-stats' copy.
function raceCode(name) {
  const n = String(name || '').toLowerCase();
  if (/\bchase\b|steeple|point-to-point/.test(n)) return 'C';
  if (/\bhurdle\b/.test(n)) return 'H';
  if (/\b(nh flat|national hunt flat|bumper|flat race)\b/.test(n)) return 'B';
  return 'F';
}

const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const pos = args.filter((a, i) => !a.startsWith('--') && !String(args[i - 1]).startsWith('--concurrency'));

const COLS = ['date', 'course', 'surface', 'race_id', 'code', 'time', 'distance', 'distance_yards', 'going', 'going_code',
  'class', 'handicap', 'age', 'runners', 'winning_time_sec', 'horse_id', 'horse', 'status', 'draw', 'eff_draw',
  'position', 'btn_lengths', 'sp', 'sp_dec', 'fav', 'style', 'comment'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function page(p) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(BASE + p, { headers: { 'User-Agent': UA }, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) throw Object.assign(new Error(`${p} redirected`), { fatal: true });
      if (!res.ok) throw new Error(`${p} -> HTTP ${res.status}`);
      const m = (await res.text()).match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      if (!m) throw new Error(`${p}: no __NEXT_DATA__`);
      return JSON.parse(m[1]).props.pageProps;
    } catch (e) {
      if (e.fatal || i >= 3) throw e;
      await sleep(2000 * 2 ** i);
    }
  }
}

const FR = { '¼': 0.25, '½': 0.5, '¾': 0.75 };
function lengths(str) {
  const t = String(str || '').trim().toLowerCase();
  if (!t || t === 'dht') return 0;
  const named = { nse: 0.05, nose: 0.05, sh: 0.1, shd: 0.1, hd: 0.2, head: 0.2, nk: 0.3, neck: 0.3, dist: 30, distance: 30 };
  if (t in named) return named[t];
  const m = t.match(/^(\d+)?\s*([¼½¾])?\s*(?:length|l)?s?$/);
  if (m) return (+m[1] || 0) + (FR[m[2]] || 0);
  const p = parseFloat(t);
  return isNaN(p) ? 0 : p;
}
const yards = (s) => { const m = String(s || '').match(/(?:(\d+)m)?\s*(?:(\d+)f)?\s*(?:(\d+)y)?/); return m ? (+m[1] || 0) * 1760 + (+m[2] || 0) * 220 + (+m[3] || 0) : 0; };
const secs = (s) => { const m = String(s || '').match(/(?:(\d+)m\s*)?([\d.]+)s/); return m ? (+m[1] || 0) * 60 + +m[2] : ''; };
const dec = (f) => { if (!f) return ''; if (/^ev/i.test(f)) return 2; const m = String(f).match(/(\d+)\/(\d+)/); return m ? +(1 + m[1] / m[2]).toFixed(3) : ''; };
const clean = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

// Early position from the in-running comment: the first of its opening
// clauses that says where the horse raced ("Wore hood to post, held up, ..."
// reads as rear). Later clauses describe the finish, so only the first
// three are read.
const STYLES = [
  ['led', /^(led|made (all|virtually all|most)|set (the )?pace|soon led|quickly led|disputed lead|with leader|joint lead)|\bmade all\b/],
  ['prominent', /prominent|tracked lead|chased lead|close up|pressed lead|handy|tracked|chased|pressed|upsides|front rank|disputed/],
  ['mid', /mid-?division|midfield|in touch|chasing group|towards front of main group/],
  ['rear', /rear|held up|behind|towards back|\blast\b|slowly away|dwelt|outpaced|missed break|detached|tailed/],
];
function runStyle(comment) {
  const parts = clean(comment).toLowerCase().split(/[,;]/).map((p) => p.trim()).slice(0, 3);
  for (const c of parts) for (const [k, re] of STYLES) if (re.test(c)) return k;
  return '';
}

const csvCell = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

async function raceRows(date, r) {
  const d = await page(`/racing/results/${date}/x/${r.race_summary_reference.id}/x`);
  const race = d.race, s = race.race_summary;
  const rides = race.rides || [];
  if (!rides.some((x) => x.finish_position)) return null; // not run / abandoned / no result yet
  const runners = rides.filter((x) => x.ride_status === 'RUNNER');
  const draws = runners.map((x) => x.draw_number).filter((n) => n > 0).sort((a, b) => a - b);
  const byPos = [...runners].filter((x) => x.finish_position).sort((a, b) => a.finish_position - b.finish_position);
  const btn = new Map(); let acc = 0;
  for (const x of byPos) { if (x.finish_position > 1) acc += lengths(x.finish_distance); btn.set(x, x.finish_position === 1 ? 0 : acc); }
  return rides.map((x) => ({
    date, course: s.course_name, surface: (s.course_surface && s.course_surface.surface) || '', race_id: s.race_summary_reference.id,
    code: raceCode(r.name || s.name), time: String(s.time).slice(0, 5), distance: s.distance, distance_yards: yards(s.distance),
    going: s.going || '', going_code: s.going_shortcode || '', class: s.race_class || '', handicap: s.has_handicap ? 1 : 0, age: s.age || '',
    runners: runners.length, winning_time_sec: secs(s.winning_time), horse_id: x.horse && x.horse.horse_reference.id, horse: x.horse && x.horse.name,
    status: x.ride_status === 'RUNNER' ? (x.finish_position ? 'ran' : ((x.casualty && x.casualty.reason) || 'nf')) : x.ride_status,
    draw: x.draw_number || '', eff_draw: x.ride_status === 'RUNNER' && x.draw_number ? draws.indexOf(x.draw_number) + 1 : '',
    position: x.finish_position || '', btn_lengths: btn.has(x) ? btn.get(x).toFixed(2) : '',
    sp: (x.betting && x.betting.current_odds) || '', sp_dec: dec(x.betting && x.betting.current_odds),
    fav: (x.betting && x.betting.favourite && x.betting.favourite.type) || '',
    style: runStyle(x.ride_description),
    // Only the opening clauses (what the style is read from), to keep the archive small.
    comment: clean(x.ride_description).split(/(?<=[,;])/).slice(0, 3).join('').replace(/[,;]\s*$/, ''),
  }));
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

// Insert a value as the n-th field of a CSV line (0-based), splicing at the
// n-th comma so quoted fields further along (e.g. the comment) aren't touched.
// Only safe when fields 0..n-1 hold no commas — here date, course, surface,
// race_id do not.
function insertField(line, n, value) {
  let i = 0, c = 0;
  for (; i < line.length && c < n; i++) if (line[i] === ',') c++;
  return line.slice(0, i) + value + ',' + line.slice(i);
}

const fileFor = (date) => path.join(ROOT, date.slice(0, 4), date + '.csv');
const ukToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);

async function archiveDay(date, conc) {
  const file = fileFor(date);
  // --add-missing: for days already archived, fetch only the races the file
  // doesn't have yet and append them (e.g. to backfill jumps into days that
  // were archived flat-only).
  const adding = fs.existsSync(file) && flag('add-missing') && !flag('force');
  if (fs.existsSync(file) && !flag('force') && !adding) return 'skip';
  // A file written before the archive gained jumps has no `code` column.
  // Upgrade it in place first — its rows are all flat, so they take code F —
  // so appended jumps rows line up with the header.
  if (adding && fs.readFileSync(file, 'utf8').split('\n', 1)[0] !== COLS.join(',')) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const up = [COLS.join(','), ...lines.slice(1).map((l) => (l ? insertField(l, 4, 'F') : l))];
    fs.writeFileSync(file, up.join('\n'));
  }
  const have = adding ? new Set(fs.readFileSync(file, 'utf8').split('\n').slice(1).map((l) => l.split(',')[3]).filter(Boolean)) : new Set();
  const idx = await page(`/racing/results/${date}`);
  const races = [];
  for (const m of idx.meetings || []) {
    const ms = m.meeting_summary;
    if (!COUNTRIES.has(ms.course.country && ms.course.country.long_name)) continue;
    if (ms.abandoned) continue;
    for (const r of m.races || []) if (!r.hidden && !have.has(String(r.race_summary_reference.id))) races.push(r);
  }
  const done = await pool(races, conc, async (r) => {
    try { return { rows: await raceRows(date, r) }; }
    catch (e) { return { err: `${r.course_name} ${r.time}: ${e.message}` }; }
  });
  const errs = done.filter((x) => x.err).map((x) => x.err);
  const pending = races.filter((r, k) => !done[k].err && !done[k].rows && !/abandon/i.test(r.race_stage || ''));
  if (errs.length || (pending.length && date >= addDays(ukToday(), -1))) {
    // Leave the day unwritten so the next run tries again.
    return `incomplete (${errs.length} failed, ${pending.length} without result)${errs.length ? ': ' + errs.slice(0, 3).join('; ') : ''}`;
  }
  const rows = done.flatMap((x) => x.rows || []);
  if (adding) {
    if (rows.length) fs.appendFileSync(file, rows.map((o) => COLS.map((c) => csvCell(o[c])).join(',')).join('\n') + '\n');
    return rows.length ? `added ${done.filter((x) => x.rows).length} races, ${rows.length} rows` : 'skip';
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [COLS.join(','), ...rows.map((o) => COLS.map((c) => csvCell(o[c])).join(','))].join('\n') + '\n');
  return `${done.filter((x) => x.rows).length} races, ${rows.length} rows`;
}

(async () => {
  const conc = +opt('concurrency', 4);
  const word = (w) => w === 'today' ? ukToday() : w === 'yesterday' ? addDays(ukToday(), -1) : w;
  let dates;
  if (pos[0] === 'recent') dates = [1, 2, 3, 4].map((n) => addDays(ukToday(), -n));
  else if (pos.length === 2) {
    const [a, b] = [word(pos[0]), word(pos[1])].sort();
    dates = []; for (let d = b; d >= a; d = addDays(d, -1)) dates.push(d);
  } else if (pos.length === 1) dates = [word(pos[0])];
  else { console.error('usage: results-archive.js FROM TO | DATE | yesterday | recent [--concurrency 4] [--force]'); process.exit(2); }
  let bad = 0;
  for (const d of dates) {
    try {
      const r = await archiveDay(d, conc);
      if (r !== 'skip') console.log(`${d}: ${r}`);
      if (/^incomplete/.test(r)) bad++;
    } catch (e) { bad++; console.log(`${d}: ERROR ${e.message}`); }
  }
  if (bad) console.log(`${bad} day(s) not archived; re-run to retry`);
})();
