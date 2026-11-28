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
//
// --refresh: fill in results. For each analysed race that is past its off
// time and has no winning time yet, re-render it from its CSV
// (race.js --skip-times). That refetches the racecard, which also updates
// the race-day page's winning times for the whole meeting. Makes no
// requests when nothing is pending.
//
// --dry-run lists the races it would run, without running them.
// --json (analyse only) prints {date, races:[{id, course, time, name}]}
// instead of running them; the GitHub Action's plan job uses it.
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

function analyse() {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'sl.js'), 'meetings', date, '--uk'], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error(r.stderr || r.stdout);
    if (flag('json')) { console.log(JSON.stringify({ date, races: [] })); return; }
    console.log(`no UK/IRE meetings found for ${date}`);
    return;
  }
  const only = opt('courses') ? opt('courses').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : null;
  const done = readDay().pages || {};
  const ids = [], races = [];
  let course = '';
  for (const line of r.stdout.split('\n')) {
    const h = line.match(/^## (.+?) — /);
    if (h) { course = h[1]; continue; }
    const m = line.match(/^\s+\d\d:\d\d (\d+) /);
    if (!m || done[m[1]]) continue;
    if (only && !only.includes(course.toLowerCase())) continue;
    ids.push(m[1]);
    const t = line.match(/^\s+(\d\d:\d\d) \d+ \S+(?: \S+)*? C\S+ (.*?) \[[^\]]*\]\s*$/);
    races.push({ id: m[1], course, time: line.trim().slice(0, 5), name: t ? t[2] : '' });
  }
  if (flag('json')) { console.log(JSON.stringify({ date, races })); return; }
  console.log(`${date}: ${ids.length} race(s) to analyse` + (Object.keys(done).length ? ` (${Object.keys(done).length} already done)` : ''));
  if (ids.length) raceAll(ids, []);
}

function refresh() {
  const day = readDay();
  const pending = [];
  for (const [id, p] of Object.entries(day.pages || {})) {
    const m = (day.meetings || {})[p.course];
    const r = m && (m.races || []).find((x) => String(x.id) === id);
    if (r && r.winningTime) continue;
    // Race times are UK local, so compare like with like (past days: all due).
    if (date === now.date && p.time > now.time) continue;
    pending.push(id);
  }
  console.log(`${date}: ${pending.length} race(s) waiting for a result`);
  if (pending.length) raceAll(pending, ['--skip-times']);
}

if (flag('refresh')) refresh(); else analyse();
