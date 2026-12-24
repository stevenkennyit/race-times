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
//
// Every run also checks the field (scripts/verify.js): the horses analysed
// against Sporting Life's current card and IrishRacing's card, or the
// official result once the race is over. The result is stored in day.json
// (pages[id].verify) and shown on the race and race-day pages.
// --render-only redraws an analysed race's page after a page design change:
// existing CSV, the stored field check and fetch time, and day.json left as
// it is (it still fetches the racecard for the header and today's weights).
// --reanalyse marks a re-run made because the field changed (counted in
// pages[id].reanalysed so the scheduled refresh can stop retrying).

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadCsv, fetchRaceCtx, renderHtml, meetingTrainerEntries } = require('./sl-render.js');
const { buildSite, DATA, DOCS, SITE_TITLE, longDate } = require('./sl-site.js');
const { verifyRace, describe } = require('./verify.js');

const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const VALUED = ['--n'];
const races = args.filter((a, i) => !a.startsWith('--') && !VALUED.includes(args[i - 1]));
if (!races.length || races.some((r) => !/^\d{4}-\d{2}-\d{2}:\d+$/.test(r))) {
  console.error('usage: race.js YYYY-MM-DD:slRaceId [...] [--n 6] [--skip-times] [--render-only] [--reanalyse]');
  process.exit(2);
}
const N = opt('n', '6');

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const ukTime = (d) => d.toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' });

// Attach the meeting-wide trainer tally to ctx for the page. Shown only once
// every carded race at the meeting is analysed, so a count is never partial:
// in a per-race CI job day.json holds just this race, so the panel is hidden
// until the re-render (results.yml) runs with the merged, complete day.json.
function attachMeetingTrainers(ctx, day) {
  // Complete only when every carded race has entrants recorded — a page that
  // merely exists (analysed before this feature, or not yet reprocessed in
  // this run) would make the tally a partial, so it doesn't count.
  const withEntrants = Object.values(day.pages || {}).filter((p) => p.course === ctx.course && Array.isArray(p.entrants)).length;
  ctx.meetingRaceCount = (ctx.meetingRaces || []).length;
  ctx.meetingComplete = ctx.meetingRaceCount > 0 && withEntrants >= ctx.meetingRaceCount;
  ctx.meetingTrainers = meetingTrainerEntries(day, ctx.course);
}

async function doRace(arg) {
  const [date] = arg.split(':');
  const ctx = await fetchRaceCtx(arg);
  const base = `${slug(ctx.course)}-${ctx.time.replace(':', '')}`;
  const dataDir = path.join(DATA, date), docsDir = path.join(DOCS, date);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });
  const csv = path.join(dataDir, base + '.csv');
  const dayFile = path.join(dataDir, 'day.json');
  const day = fs.existsSync(dayFile) ? JSON.parse(fs.readFileSync(dayFile, 'utf8')) : { date, meetings: {}, pages: {} };
  const prev = day.pages[String(ctx.raceId)] || {};
  if (flag('render-only')) {
    if (!fs.existsSync(csv) || !prev.verify) throw new Error(`--render-only: ${base} has not been analysed`);
    const data = loadCsv(csv);
    attachMeetingTrainers(ctx, day);
    writePage(ctx, date, docsDir, base, data, prev.generated || ukTime(fs.statSync(csv).mtime), prev.verify);
    return;
  }

  const fresh = !flag('skip-times') || !fs.existsSync(csv);
  if (fresh) {
    console.log(`\n== ${ctx.course} ${ctx.time} (${arg}) — fetching runs`);
    // Pass the field explicitly so the analysed horses are exactly the ones
    // recorded below (sl-times otherwise reads the card again itself).
    const ids = ctx.field.map((h) => h.id);
    const r = spawnSync(process.execPath, [path.join(__dirname, 'sl-times.js'), '--verify', arg, '--n', N, '--out', csv, ...ids], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error(`sl-times.js failed for ${arg}`);
  } else {
    console.log(`\n== ${ctx.course} ${ctx.time} (${arg}) — using existing ${path.relative(process.cwd(), csv)}`);
  }

  const data = loadCsv(csv);
  // When the runs were fetched. On a --skip-times re-render keep the stored
  // time: in a fresh clone (CI, cloud sessions) the CSV's mtime is the
  // checkout time, not the fetch time.
  const generated = (!fresh && prev.generated) || ukTime(fs.statSync(csv).mtime);

  // The analysed field: recorded when the runs were fetched. Pages made
  // before this was recorded fall back to the CSV's horses, which leaves out
  // horses with no past runs; if a source then disagrees, the refresh
  // re-analyses the race, which records the field properly. The fallback is
  // saved as field too, so fieldRecorded is carried forward rather than
  // inferred from field being present.
  const field = fresh ? ctx.field.map((h) => h.name)
    : prev.field || [...new Set(data.map((r) => r.horse_name).filter(Boolean))];
  const fieldRecorded = fresh || ('fieldRecorded' in prev ? !!prev.fieldRecorded : !!prev.field);
  let verify;
  try { verify = await verifyRace({ date, raceId: ctx.raceId, field }); }
  catch (e) { verify = { status: 'unchecked', at: new Date().toISOString(), missing: [], extra: [], note: e.message }; }
  verify.text = describe(verify);
  console.log(`[field] ${describe(verify)}`);

  // Today's declared runners with their trainer, for the meeting-wide trainer
  // tally (shown on the race page and the race-day page).
  const entrants = (ctx.field || []).map((h) => ({
    horse: h.name, horseId: h.id,
    trainerId: h.trainer ? h.trainer.id : '', trainer: h.trainer ? h.trainer.name : '',
    jockey: h.jockey || '',
  }));

  day.meetings[ctx.course] = { going: ctx.meetingGoing, races: ctx.meetingRaces };
  day.pages[String(ctx.raceId)] = {
    file: base + '.html', csv: base + '.csv',
    course: ctx.course, time: ctx.time, distance: ctx.distance, name: ctx.raceName,
    runners: ctx.runners, nonRunners: ctx.nonRunners, rows: data.length, generated,
    field, fieldRecorded, entrants,
    verify: { status: verify.status, source: verify.source || '', at: verify.at, missing: verify.missing || [],
      extra: verify.extra || [], note: verify.note || '', fieldChanged: !!verify.fieldChanged, text: verify.text },
    reanalysed: (prev.reanalysed || 0) + (flag('reanalyse') ? 1 : 0),
  };

  // Count trainers from day.json now that this race's entrants are in it.
  attachMeetingTrainers(ctx, day);
  writePage(ctx, date, docsDir, base, data, generated, verify);
  fs.writeFileSync(dayFile, JSON.stringify(day, null, 2) + '\n');
}

function writePage(ctx, date, docsDir, base, data, generated, verify) {
  const html = renderHtml({
    title: `${ctx.course} ${ctx.time} — ${ctx.distance}`,
    ctx, data, generated, verify,
    crumbs: [
      { href: '../index.html', label: SITE_TITLE },
      { href: `index.html#m-${slug(ctx.course)}`, label: longDate(date) },
      { label: `${ctx.course} ${ctx.time}` },
    ],
  });
  fs.writeFileSync(path.join(docsDir, base + '.html'), html);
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
