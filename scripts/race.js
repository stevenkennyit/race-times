#!/usr/bin/env node
// scripts/race.js — one command per race: fetch times, render the race
// page into the site, and rebuild the home and race-day pages.
//
//   node scripts/race.js 2026-11-27:950757 [more date:id ...] [--n 6] [--skip-times]
//
//   data/<date>/<course>-<HHMM>.csv    sl-times.js output (open in Excel)
//   data/<date>/day.json               meeting race list + analysed races
//   docs/<date>/<course>-<HHMM>.html   race page
//
// --skip-times re-renders from the existing CSV without refetching runs
// (it still fetches the racecard for the header and today's weights).

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadCsv, fetchRaceCtx, renderHtml } = require('./sl-render.js');
const { buildSite, DATA, DOCS, SITE_TITLE, longDate } = require('./sl-site.js');

const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const VALUED = ['--n'];
const races = args.filter((a, i) => !a.startsWith('--') && !VALUED.includes(args[i - 1]));
if (!races.length || races.some((r) => !/^\d{4}-\d{2}-\d{2}:\d+$/.test(r))) {
  console.error('usage: race.js YYYY-MM-DD:slRaceId [...] [--n 6] [--skip-times]');
  process.exit(2);
}
const N = opt('n', '6');

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const ukTime = (d) => d.toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' });

async function doRace(arg) {
  const [date] = arg.split(':');
  const ctx = await fetchRaceCtx(arg);
  const base = `${slug(ctx.course)}-${ctx.time.replace(':', '')}`;
  const dataDir = path.join(DATA, date), docsDir = path.join(DOCS, date);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });
  const csv = path.join(dataDir, base + '.csv');

  if (!flag('skip-times') || !fs.existsSync(csv)) {
    console.log(`\n== ${ctx.course} ${ctx.time} (${arg}) — fetching runs`);
    const r = spawnSync(process.execPath, [path.join(__dirname, 'sl-times.js'), '--verify', arg, '--n', N, '--out', csv], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error(`sl-times.js failed for ${arg}`);
  } else {
    console.log(`\n== ${ctx.course} ${ctx.time} (${arg}) — using existing ${path.relative(process.cwd(), csv)}`);
  }

  const data = loadCsv(csv);
  const generated = ukTime(fs.statSync(csv).mtime);
  const html = renderHtml({
    title: `${ctx.course} ${ctx.time} — ${ctx.distance}`,
    ctx, data, generated,
    crumbs: [
      { href: '../index.html', label: SITE_TITLE },
      { href: 'index.html', label: longDate(date) },
      { label: `${ctx.course} ${ctx.time}` },
    ],
  });
  fs.writeFileSync(path.join(docsDir, base + '.html'), html);

  const dayFile = path.join(dataDir, 'day.json');
  const day = fs.existsSync(dayFile) ? JSON.parse(fs.readFileSync(dayFile, 'utf8')) : { date, meetings: {}, pages: {} };
  day.meetings[ctx.course] = { going: ctx.meetingGoing, races: ctx.meetingRaces };
  day.pages[String(ctx.raceId)] = {
    file: base + '.html', csv: base + '.csv',
    course: ctx.course, time: ctx.time, distance: ctx.distance, name: ctx.raceName,
    runners: ctx.runners, nonRunners: ctx.nonRunners, rows: data.length, generated,
  };
  fs.writeFileSync(dayFile, JSON.stringify(day, null, 2) + '\n');
  console.log(`wrote ${path.relative(process.cwd(), path.join(docsDir, base + '.html'))} (${data.length} runs)`);
}

(async () => {
  let failed = 0;
  for (const r of races) {
    try { await doRace(r); } catch (e) { failed++; console.error(`ERROR ${r}: ${e.message}`); }
  }
  buildSite();
  if (failed) process.exit(1);
})();
