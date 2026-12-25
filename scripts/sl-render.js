#!/usr/bin/env node
// tools/sl-render.js — read a sl-times.js CSV and write an interactive HTML
// page (sortable table, filter chips, speed-bar on the inferred-time cell).
// The HTML is self-contained (no network loads except Google Fonts) so it
// can be published as a Claude Artifact or opened locally.
//
//   node tools/sl-render.js <csv>
//        [--race YYYY-MM-DD:slRaceId]   fetch race header from SL
//        [--title "..."]                override the page title
//        [--out out.html]               defaults to <csv>.html

const fs = require('fs');
const path = require('path');


// Minimal CSV parser: quoted cells may contain commas and newlines; double
// quotes inside a quoted cell are "". Matches what sl-times.js emits.
function parseCSV(text) {
  const rows = [];
  let row = [], cell = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; continue; }
      if (c === '"') { inQ = false; continue; }
      cell += c;
    } else {
      if (c === '"') { inQ = true; continue; }
      if (c === ',') { row.push(cell); cell = ''; continue; }
      if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
      if (c === '\r') continue;
      cell += c;
    }
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.length));
}

async function fetchRaceCtx(dateRaceId) {
  const m = String(dateRaceId).match(/^(\d{4}-\d{2}-\d{2}):(\d+)$/);
  if (!m) throw new Error('--race must be YYYY-MM-DD:slRaceId');
  const [, date, raceId] = m;
  const res = await fetch(`https://www.sportinglife.com/racing/racecards/${date}/x/racecard/${raceId}/x`, {
    headers: { 'User-Agent': 'horse-agent/1.0 (personal race analysis)' },
  });
  if (!res.ok) throw new Error(`SL -> HTTP ${res.status}`);
  const html = await res.text();
  const nd = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  const d = JSON.parse(nd[1]).props.pageProps.race;
  const s = d.race_summary;
  // The racecard page also carries the whole meeting's race list; the site
  // builder uses it for the race-day page.
  const mtg = (JSON.parse(nd[1]).props.pageProps.meeting || [])[0];
  return {
    raceId: +raceId,
    meetingGoing: mtg && mtg.meeting_summary ? mtg.meeting_summary.going : s.going,
    // A race with no age conditions is a leftover entries-stage race, e.g.
    // a 24-entry 15:12 left in the list after the declared race was carded
    // as a new 15:13 race. It isn't on the fast-cards, so it never gets a page.
    meetingRaces: mtg ? (mtg.races || []).filter((r) => !r.hidden && r.age).map((r) => ({
      id: r.race_summary_reference.id,
      time: String(r.time).slice(0, 5),
      name: r.name,
      distance: r.distance,
      raceClass: r.race_class || '',
      handicap: !!r.has_handicap,
      declared: r.ride_count,
      stage: r.race_stage,
      winningTime: r.winning_time || '',
    })) : [],
    course: s.course_name,
    time: String(s.time).slice(0, 5),
    date: s.date,
    distance: s.distance,
    going: s.going,
    raceClass: s.race_class,
    raceName: s.name,
    winningTime: s.winning_time || '',
    stage: s.race_stage,
    surface: (s.course_surface && s.course_surface.surface) || '',
    yards: yardsForDistance(s.distance),
    // Today's stalls, with each horse's position among the stalls in use
    // (non-runners removed), as the course insights count the draw.
    draws: (() => {
      const run = d.rides.filter((x) => x.ride_status === 'RUNNER' && x.draw_number > 0);
      const order = run.map((x) => x.draw_number).sort((a, b) => a - b);
      return run.map((x) => ({ name: x.horse.name, draw: x.draw_number, eff: order.indexOf(x.draw_number) + 1 }))
        .sort((a, b) => a.draw - b.draw);
    })(),
    runnersWithDraw: d.rides.filter((x) => x.ride_status === 'RUNNER' && x.draw_number > 0).length,
    runners: d.rides.filter((x) => x.ride_status === 'RUNNER').length,
    nonRunners: d.rides.filter((x) => x.ride_status !== 'RUNNER').map((x) => x.horse.name),
    // The field as SL has it now; race.js analyses exactly these horses.
    // Trainer (id + name) rides along so the page can count how many runners
    // each trainer has across the meeting.
    field: d.rides.filter((x) => x.ride_status === 'RUNNER').map((x) => ({
      id: String(x.horse.horse_reference.id), name: x.horse.name,
      trainer: x.trainer ? { id: String((x.trainer.business_reference && x.trainer.business_reference.id) || ''), name: x.trainer.name } : null,
      jockey: x.jockey && x.jockey.name ? x.jockey.name : null,
    })),
    // Today's weight carried per horse id: card weight minus the jockey's
    // claim (SL's `handicap` is pre-claim). Overweight isn't known until
    // raceday, so it isn't included.
    today: Object.fromEntries(d.rides.filter((x) => x.ride_status === 'RUNNER').map((x) => {
      const m = String(x.handicap || '').match(/^(\d+)-(\d+)$/);
      const claim = +x.jockey_claim || 0;
      return [String(x.horse.horse_reference.id), {
        carried: m ? +m[1] * 14 + +m[2] - claim : null,
        claim,
        or: x.official_rating ?? null,
      }];
    })),
  };
}

function htmlEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// Read a sl-times.js CSV into row objects with numeric columns as numbers.
function loadCsv(csvPath) {
  const text = fs.readFileSync(csvPath, 'utf8');
  const rows = parseCSV(text);
  const header = rows[0];
  const data = rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
  const NUMERIC = ['distance_yards', 'position', 'field_size', 'btn_winner_lengths',
    'winner_time_sec', 'est_horse_time_sec', 'official_rating', 'weight_lb',
    'claim_lb', 'overweight_lb', 'ir_time_sec',
    'class', 'race_id'];
  for (const d of data) {
    for (const k of NUMERIC) {
      if (d[k] !== undefined && d[k] !== '') {
        const v = parseFloat(d[k]);
        d[k] = isNaN(v) ? null : v;
      }
    }
  }
  return data;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
  const VALUED = ['--race', '--title', '--out'];
  const pos = args.filter((a, i) => !a.startsWith('--') && !VALUED.includes(args[i - 1]));
  if (!pos.length) {
    console.error('usage: sl-render.js <csv> [--race YYYY-MM-DD:slRaceId] [--title "..."] [--out out.html]');
    process.exit(2);
  }
  const csvPath = pos[0];
  const raceArg = opt('race');
  const outPath = opt('out', csvPath.replace(/\.csv$/, '.html'));
  const data = loadCsv(csvPath);

  let ctx = null, title = opt('title');
  if (raceArg) {
    try { ctx = await fetchRaceCtx(raceArg); }
    catch (e) { console.error(`race ctx failed: ${e.message}`); }
    if (!title && ctx) title = `${ctx.course} ${ctx.time} — ${ctx.distance}`;
  }
  if (!title) title = path.basename(csvPath, '.csv');

  const html = renderHtml({ title, ctx, data });
  fs.writeFileSync(outPath, html);
  console.log(`wrote ${outPath} (${data.length} rows${ctx ? `, race ctx ${ctx.course} ${ctx.time}` : ''})`);
}

// A full HTML document around a body; shared by race, day and home pages.
function htmlDoc({ title, head = '', body }) {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<title>' + htmlEsc(title) + '</title>',
    '<link rel="preconnect" href="https://fonts.googleapis.com">',
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Space+Grotesk:wght@500;600;700&display=swap">',
    STYLE,
    head,
    '</head>',
    '<body>',
    body,
    '</body>',
    '</html>',
  ].join('\n');
}

// crumbs: [{ href, label }] — last one is the current page (no href).
function crumbsHtml(crumbs) {
  if (!crumbs || !crumbs.length) return '';
  return '  <nav class="crumbs">' + crumbs.map((c) => c.href
    ? `<a href="${htmlEsc(c.href)}">${htmlEsc(c.label)}</a>`
    : `<span>${htmlEsc(c.label)}</span>`).join(' <span class="sep">›</span> ') + '</nav>';
}


function yardsForDistance(distStr) {
  const m = String(distStr || '').match(/(?:(\d+)m)?\s*(?:(\d+)f)?\s*(?:(\d+)y)?/);
  return m ? (+m[1] || 0) * 1760 + (+m[2] || 0) * 220 + (+m[3] || 0) : 0;
}

// The field-check status (scripts/verify.js) as a short badge.
const VERIFY_LABEL = { confirmed: '✓ Field confirmed by result', checked: '✓ Field checked', mismatch: '⚠ Field mismatch', unchecked: '? Field not cross-checked' };
function verifyBadge(v) {
  if (!v) return '';
  const when = v.at ? new Date(v.at).toLocaleString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  const title = (v.text || '') + (when ? ` (${when} UK)` : '');
  return `<span class="vf vf-${htmlEsc(v.status)}" title="${htmlEsc(title)}">${htmlEsc(VERIFY_LABEL[v.status] || v.status)}` +
    (v.status === 'checked' && v.source ? ` against ${htmlEsc(v.source)}` : '') + (when ? ` · ${htmlEsc(when)}` : '') + '</span>';
}

// A past run's going key (AF/AS/AL for all-weather, else a turf key), from its
// going text or SL code — the same mapping the client uses.
function goingKeyFor(text, code) {
  const t = String(text || '').split('(')[0].toLowerCase().replace(/\s*\/\s*/g, ' to ').replace(/\s+/g, ' ').trim();
  return GOING_TEXT[t] || GOING_CODE[code] || '';
}

// Seconds this flat run's inferred time is faster (−) or slower (+) than a
// typical winner over the same course, surface and trip (from the archive).
// Null for jumps, unknown surface, or too little archive data.
function runParDelta(r) {
  if (r.race_type !== 'F') return null;
  const t = r.est_horse_time_sec;
  const y = r.distance_yards;
  if (!(typeof t === 'number' && t > 0) || !(typeof y === 'number' && y > 0)) return null;
  const key = goingKeyFor(r.going, r.going_code);
  const surface = (key === 'AF' || key === 'AS' || key === 'AL') ? 'aw' : (key ? 'turf' : null);
  if (!surface) return null;
  try {
    const par = require('./course-stats.js').parTime(r.course, surface, y);
    return par == null ? null : Math.round((t - par) * 100) / 100;
  } catch (e) { return null; }
}

function renderHtml({ title, ctx, data, crumbs, generated, verify }) {
  // Label each flat run fast/slow vs a typical winner over its course & trip.
  data.forEach((r) => { const d = runParDelta(r); if (d != null) r.par_delta = d; });
  const targetYards = ctx ? yardsForDistance(ctx.distance) : null;
  const today = ctx ? ctx.today : null;
  const payload = JSON.stringify({
    data, targetYards, today, todayGoing: ctx ? ctx.going : null,
    goings: GOINGS, goingText: GOING_TEXT, goingCode: GOING_CODE, distBands: DIST_BANDS,
  }).replace(/</g, '\\u003c');
  const metaCtx = ctx ? `
      <span><strong>${htmlEsc(ctx.course)}</strong> · ${htmlEsc(ctx.date)} ${htmlEsc(ctx.time)}</span>
      <span>${htmlEsc(ctx.distance)} · ${htmlEsc(ctx.going)} · Class ${htmlEsc(ctx.raceClass || '-')}</span>
      <span>${ctx.runners} runners${ctx.nonRunners.length ? ` · <span class="nr">NR: ${htmlEsc(ctx.nonRunners.join(', '))}</span>` : ''}</span>
      <span class="race-name">${htmlEsc(ctx.raceName)}</span>` : '';

  const body = [
    '<main>',
    crumbsHtml(crumbs),
    '  <h1>' + htmlEsc(title) + '</h1>',
    '  <div class="meta">' + metaCtx + '<span>' + data.length + ' past runs</span>' +
      (ctx && ctx.winningTime ? '<span>Won in ' + htmlEsc(ctx.winningTime) + '</span>' : '') + verifyBadge(verify) + '</div>',
    verify && verify.status === 'mismatch' ? '  <p class="vf-note">' + htmlEsc(verify.text || '') + '. Treat these times with care until the field is re-checked.</p>' : '',
    insightsPanel(ctx),
    // Placeholder for the meeting-wide trainer panel. The whole meeting isn't
    // known until every race is analysed and merged, so the page ships with
    // this marker and fillTrainers() replaces it from the complete day.json
    // (in the merge step, the results re-render, or race.js when day.json is
    // already complete). An unfilled marker is just an invisible comment.
    '  ' + TRAINERS_MARK,
    '  <p class="rotate-hint">Turn your phone sideways (landscape) to see more columns.</p>',
    filterBar(ctx),
    '  <div class="tablewrap runswrap"><table class="runs"><thead><tr id="hdr"></tr></thead><tbody id="tbody"></tbody></table></div>',
    '  <div class="cards" id="cards"></div>',
    pivotSection(),
    generated ? '  <footer class="foot">Data from Sporting Life and IrishRacing.com, fetched ' + htmlEsc(generated) + '. Times other than IR are estimates from beaten lengths.</footer>' : '',
    '</main>',
    '<script type="application/json" id="payload">' + payload + '</script>',
    '<script>' + CLIENT_JS + '</script>',
  ].join('\n');
  return htmlDoc({ title, body });
}

// Course insights from the results archive (scripts/course-stats.js). A
// missing or unreadable archive just leaves the panel out.
function insightsPanel(ctx) {
  if (!ctx || !ctx.course) return '';
  try {
    const cs = require('./course-stats.js');
    return cs.insightsHtml(cs.forRace(ctx), ctx);
  } catch (e) {
    console.error(`[insights] ${e.message}`);
    return '';
  }
}

// How many runners each trainer has across a whole meeting (one course on a
// day), from the per-race entrants race.js stores in day.json. Keyed by
// trainer id (or name when SL gives no id). Each entry lists that trainer's
// runners with the race time, so a page can show the others at a glance.
function meetingTrainerEntries(day, course) {
  const byTrainer = new Map();
  const pages = (day && day.pages) || {};
  const times = {};
  const m = ((day && day.meetings) || {})[course];
  if (m) for (const r of m.races || []) times[String(r.id)] = r.time;
  for (const [raceId, p] of Object.entries(pages)) {
    if (!p || p.course !== course || !Array.isArray(p.entrants)) continue;
    for (const e of p.entrants) {
      if (!e || !e.trainer) continue;
      const key = e.trainerId || 'name:' + e.trainer;
      let t = byTrainer.get(key);
      if (!t) byTrainer.set(key, (t = { name: e.trainer, runners: [] }));
      t.runners.push({ horse: e.horse, jockey: e.jockey || '', raceId: String(raceId), time: times[String(raceId)] || '', file: p.file || '' });
    }
  }
  // Each trainer's runners in race-time order.
  for (const t of byTrainer.values()) t.runners.sort((a, b) => String(a.time).localeCompare(String(b.time)));
  return byTrainer;
}
const trainerKey = (tr) => (tr ? (tr.id || 'name:' + tr.name) : '');

// Marker a freshly-rendered race page carries where its trainer panel goes;
// fillTrainers() swaps it for the panel once the meeting is complete.
const TRAINERS_MARK = '<!--trainers-panel-->';

// "Trainer entries" panel for a race page, built straight from day.json: every
// trainer with a runner anywhere on the day's card for this course, each
// trainer's runners listed with horse, jockey and race time — the same list on
// every race at the meeting, so you can see who is mob-handed and who has a
// lone runner (likelier a sincere try). A dot marks the runners in the race
// being viewed. Returns null when the meeting isn't fully analysed yet (so a
// count is never a partial), or '' when no trainers are recorded.
function buildTrainersPanel(day, course, raceId) {
  const by = meetingTrainerEntries(day, course);
  const carded = (((day && day.meetings) || {})[course] || {}).races || [];
  const withEntrants = Object.values((day && day.pages) || {})
    .filter((p) => p.course === course && Array.isArray(p.entrants)).length;
  if (!carded.length || withEntrants < carded.length) return null; // not complete yet
  if (!by.size) return '';
  const thisRace = new Set(((((day.pages || {})[String(raceId)]) || {}).entrants || []).map((e) => e.horse));
  const all = [...by.values()]
    .map((t) => ({ name: t.name, n: t.runners.length, runners: t.runners }))
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  const runners = all.reduce((s, t) => s + t.n, 0);
  const singles = all.filter((t) => t.n === 1).length;
  const rows = all.map((t) => t.runners.map((r, i) => {
    const inRace = thisRace.has(r.horse);
    const nameCell = i === 0
      ? `<td rowspan="${t.n}" class="tr-name">${htmlEsc(t.name)}${t.n === 1 ? ' <span class="tr-flag">lone</span>' : ` <span class="tr-n">${t.n}</span>`}</td>`
      : '';
    const race = r.time ? (r.file ? `<a href="${htmlEsc(r.file)}">${htmlEsc(r.time)}</a>` : htmlEsc(r.time)) : '–';
    return `<tr class="${t.n === 1 ? 'tr-one' : ''}${inRace ? ' tr-here' : ''}">` +
      nameCell +
      `<td>${inRace ? '<span class="tr-dot" title="Runs in this race">●</span> ' : ''}${htmlEsc(r.horse)}</td>` +
      `<td>${htmlEsc(r.jockey || '–')}</td>` +
      `<td class="n">${race}</td></tr>`;
  }).join('')).join('');
  return `  <details class="insights trainers" open>
    <summary><h2>Trainer entries</h2><span class="ins-sub">Every trainer on the ${htmlEsc(course)} card today, with each runner's jockey and race time · ${singles} with a lone runner${thisRace.size ? ' · ● runs in this race' : ''}</span></summary>
    <div class="tablewrap"><table class="ins-t trainers-t"><thead><tr><th>Trainer</th><th>Horse</th><th>Jockey</th><th class="n">Race</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="ins-foot">${all.length} trainers, ${runners} runners across the whole ${htmlEsc(course)} card today. A lone runner has no stablemate to aim at instead, so is likelier a sincere try. ● marks a runner in this race.</p>
  </details>`;
}

// Swap a rendered race page's TRAINERS_MARK for the panel, using the complete
// day.json. Leaves the (invisible) marker in place while the meeting is still
// being analysed, so a later pass — the merge step or the results re-render —
// fills it once day.json is complete. No network: it reads only day.json.
function fillTrainers(html, day, course, raceId) {
  if (!html || html.indexOf(TRAINERS_MARK) < 0) return html;
  const panel = buildTrainersPanel(day, course, raceId);
  if (panel == null) return html; // not complete yet; keep the marker for later
  return html.replace(TRAINERS_MARK, panel);
}

// Going, fastest to slowest on turf, then all-weather. `rank` puts each one on
// one scale so "Like today" can take today's going and the step either side;
// Ireland's Yielding sits level with Good to Soft. The client reads a run's
// going from its main description (the text before any "in places" bracket),
// because SL's going_code folds Good to Yielding into Gd and Yielding to Soft
// into Yld.
const GOINGS = [
  { k: 'F', label: 'Firm', full: 'Firm or Hard', rank: 1 },
  { k: 'GF', label: 'Gd/Fm', full: 'Good to Firm', rank: 2 },
  { k: 'G', label: 'Good', full: 'Good', rank: 3 },
  { k: 'GY', label: 'Gd/Yld', full: 'Good to Yielding', rank: 4 },
  { k: 'GS', label: 'Gd/Sft', full: 'Good to Soft', rank: 5 },
  { k: 'Y', label: 'Yielding', full: 'Yielding', rank: 5 },
  { k: 'YS', label: 'Yld/Sft', full: 'Yielding to Soft', rank: 6 },
  { k: 'S', label: 'Soft', full: 'Soft', rank: 7 },
  { k: 'SH', label: 'Sft/Hvy', full: 'Soft to Heavy or Very Soft', rank: 8 },
  { k: 'H', label: 'Heavy', full: 'Heavy', rank: 9 },
  { k: 'AF', label: 'AW Fast', full: 'All-weather: Fast or Standard to Fast', rank: 101 },
  { k: 'AS', label: 'AW Std', full: 'All-weather: Standard', rank: 102 },
  { k: 'AL', label: 'AW Slow', full: 'All-weather: Standard to Slow or Slow', rank: 103 },
];
// Main going description (lower case) -> GOINGS key; then SL codes as a fallback.
const GOING_TEXT = {
  hard: 'F', firm: 'F', 'good to firm': 'GF', good: 'G', 'good to yielding': 'GY',
  'good to soft': 'GS', yielding: 'Y', 'yielding to soft': 'YS', soft: 'S',
  'soft to heavy': 'SH', 'very soft': 'SH', heavy: 'H',
  fast: 'AF', 'standard to fast': 'AF', standard: 'AS', 'standard to slow': 'AL', slow: 'AL',
};
const GOING_CODE = { Hrd: 'F', Frm: 'F', GF: 'GF', Gd: 'G', GS: 'GS', Yld: 'Y', Sft: 'S', VS: 'SH', Hvy: 'H', Fst: 'AF', Std: 'AS', Slw: 'AL' };
// Distance bands by trip rounded to the nearest furlong; they don't overlap.
const DIST_BANDS = [
  { k: 'f5', label: '5-6f', lo: 0, hi: 6 },
  { k: 'f7', label: '7f-1m', lo: 7, hi: 8 },
  { k: 'f9', label: '1m1-3f', lo: 9, hi: 11 },
  { k: 'f12', label: '1m4-7f', lo: 12, hi: 15 },
  { k: 'f16', label: '2m-2m3f', lo: 16, hi: 19 },
  { k: 'f20', label: '2m4-7f', lo: 20, hi: 23 },
  { k: 'f24', label: '3m-3m3f', lo: 24, hi: 27 },
  { k: 'f28', label: '3m4f+', lo: 28, hi: 999 },
];

function chipGroup(field, label, chips) {
  return `  <div class="chip-group" data-field="${field}">
    <span class="chip-group-label">${label}</span>
    <span class="chips">
      <span class="chip on" data-val="">Any</span>
${chips.map(([val, text, title]) => `      <span class="chip" data-val="${htmlEsc(val)}"${title ? ` title="${htmlEsc(title)}"` : ''}>${htmlEsc(text)}</span>`).join('\n')}
    </span>
  </div>`;
}

// Each chip shows how many runs it would leave given the other filters; chips
// that no run on the page could match are hidden (see CLIENT_JS).
function filterBar(ctx) {
  return `<div class="filters">
  <div class="filters-top">
    <input id="q" type="search" placeholder="Search horse, course, jockey, race">
    <div class="viewtoggle" id="viewtoggle" role="group" aria-label="Choose view">
      <button type="button" data-view="table">Table</button>
      <button type="button" data-view="cards">Cards</button>
    </div>
    <label class="cardsort">Sort <select id="cardsort">
      <option value="est_horse_time_sec:1">Fastest first</option>
      <option value="date:-1">Date (newest)</option>
      <option value="date:1">Date (oldest)</option>
      <option value="horse_name:1">Horse A&ndash;Z</option>
      <option value="position:1">Best finish</option>
      <option value="btn_winner_lengths:1">Nearest winner</option>
    </select></label>
    <details class="colmenu" id="colmenu">
      <summary class="chip">Columns</summary>
      <div class="colpanel">
        <div id="colpanel"></div>
        <div class="colpanel-actions"><span class="chip" id="coldefault">Default</span><span class="chip" id="colall">Show all</span></div>
      </div>
    </details>
    <span class="chip" id="reset" hidden>Clear filters</span>
    <span class="count" id="count"></span>
  </div>
${chipGroup('race_type', 'Code', [['F', 'Flat'], ['H', 'Hurdle'], ['C', 'Chase'], ['B', 'Bumper']])}
${chipGroup('going', 'Going', (ctx ? [['like', 'Like today', '']] : []).concat(GOINGS.map((g) => [g.k, g.label, g.full])))}
${chipGroup('distance', 'Distance', (ctx ? [
  ['exact', ctx.distance + ' or further', 'Exactly today\'s trip (' + ctx.distance + ') or longer, to the yard'],
  ['near', 'Near today ±2f', 'Within 2 furlongs of ' + ctx.distance],
] : []).concat(DIST_BANDS.map((b) => [b.k, b.label])))}
${chipGroup('position', 'Result', [['won', 'Won'], ['placed', 'Placed 1-3'], ['top6', 'Top 6'], ['dnf', 'DNF']])}
${ctx ? chipGroup('wtvs', 'Weight', [['more', 'More than today'], ['same', 'Same as today'], ['less', 'Less than today'], ['near', 'Within 3lb']]) : ''}
</div>`;
}

// Pivot summary under the runs table; uses the same filters as the table.
function pivotSection() {
  const opts = (list) => list.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  return `  <section class="pivot">
    <div class="pivot-head">
      <h2>Summary</h2>
      <label>Rows <select id="pvRow">${opts([['horse_name', 'Horse'], ['course', 'Course'], ['jockey', 'Jockey'],
        ['race_type', 'Code'], ['going_band', 'Going'], ['dist_band', 'Distance'], ['class', 'Class'], ['year', 'Year']])}</select></label>
      <label>Split by <select id="pvCol">${opts([['', 'Nothing (stats)'], ['race_type', 'Code'], ['going_band', 'Going'],
        ['dist_band', 'Distance'], ['pos_band', 'Result'], ['time_band', 'Pace vs fastest (s/f)'], ['class', 'Class'], ['year', 'Year'], ['course', 'Course']])}</select></label>
      <span class="count" id="pvCount"></span>
    </div>
    <div class="tablewrap"><table class="pv"><thead><tr id="pvHdr"></tr></thead><tbody id="pvBody"></tbody><tfoot id="pvFoot"></tfoot></table></div>
    <p class="empty" id="pvNote" hidden></p>
    <p class="empty">Counts the runs that match the filters above. Click a header to sort.</p>
  </section>`;
}

const STYLE = `<style>
  /* Paper-ground + racing green. Light/dark via :root tokens. */
  :root {
    --bg: #F7F4EC;
    --fg: #1C2321;
    --fg-muted: #5F685F;
    --line: #E1DBCC;
    --surface: #FFFFFF;
    --surface-alt: #F1ECDE;
    --accent: #1E5631;
    --accent-soft: #D6E4D9;
    --fast: #A8C6AE;
    --gold: #C8A95C;
    --silver: #B8B7B1;
    --bronze: #B3824E;
    --warn: #B23A48;
    padding-left: max(16px, env(safe-area-inset-left, 0px));
    padding-right: max(16px, env(safe-area-inset-right, 0px));
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #10130E;
      --fg: #EDE7D4;
      --fg-muted: #90938A;
      --line: #262A1F;
      --surface: #171A14;
      --surface-alt: #1E221A;
      --accent: #7BC18D;
      --accent-soft: #223126;
      --fast: #2E4530;
      --gold: #DDBB6D;
      --silver: #BFBEB7;
      --bronze: #C58D58;
      --warn: #E07784;
      color-scheme: dark;
    }
  }
  :root[data-theme="dark"] {
    --bg: #10130E;
    --fg: #EDE7D4;
    --fg-muted: #90938A;
    --line: #262A1F;
    --surface: #171A14;
    --surface-alt: #1E221A;
    --accent: #7BC18D;
    --accent-soft: #223126;
    --fast: #2E4530;
    --gold: #DDBB6D;
    --silver: #BFBEB7;
    --bronze: #C58D58;
    --warn: #E07784;
    color-scheme: dark;
  }
  body {
    background: var(--bg); color: var(--fg); margin: 0;
    font: 14px/1.5 Inter, system-ui, -apple-system, sans-serif;
  }
  main { padding-block: 24px; max-width: 1400px; margin: 0 auto; }
  h1 {
    font: 600 26px/1.15 "Space Grotesk", Inter, system-ui, sans-serif;
    letter-spacing: -0.015em;
    margin: 0 0 6px;
  }
  .meta {
    color: var(--fg-muted); font-size: 13px;
    display: flex; gap: 16px; flex-wrap: wrap; align-items: baseline;
    margin-bottom: 18px; padding-bottom: 14px;
    border-bottom: 1px solid var(--line);
  }
  .meta strong { color: var(--fg); font-weight: 600; }
  .meta .race-name { font-style: italic; }
  .meta .nr { color: var(--warn); }
  .vf { font-weight: 600; white-space: nowrap; }
  .vf-confirmed, .vf-checked { color: var(--accent); }
  .vf-mismatch { color: var(--warn); }
  .vf-unchecked { color: var(--fg-muted); }
  .vf-note {
    margin: -6px 0 14px; padding: 8px 12px; font-size: 13px; border-radius: 8px;
    background: color-mix(in srgb, var(--warn) 14%, transparent); color: var(--fg);
  }
  .filters {
    display: flex; flex-direction: column; gap: 8px;
    margin-bottom: 14px; padding: 12px;
    border: 1px solid var(--line); border-radius: 10px; background: var(--surface);
  }
  .filters-top { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .filters input[type="search"] {
    padding: 7px 12px; min-width: 0; flex: 1 1 220px; max-width: 360px;
    border: 1px solid var(--line); border-radius: 6px;
    background: var(--surface); color: var(--fg);
    font: inherit;
  }
  .filters input[type="search"]:focus {
    outline: 2px solid var(--accent); outline-offset: -1px;
    border-color: var(--accent);
  }
  .chip-group { display: flex; gap: 8px; align-items: baseline; min-width: 0; }
  .chip-group .chips { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
  .chip { white-space: nowrap; }
  .chip-group-label { flex: 0 0 64px; font-size: 11px; color: var(--fg-muted); text-transform: uppercase; letter-spacing: 0.06em; }
  .chip .n { font-size: 10px; font-variant-numeric: tabular-nums; opacity: 0.7; margin-left: 2px; }
  .chip.none { opacity: 0.45; }
  .chip[hidden], .chip-group[hidden] { display: none; }
  #reset { color: var(--fg); }
  .chip {
    padding: 5px 11px; font-size: 12px; font-weight: 500;
    border: 1px solid var(--line); border-radius: 999px;
    background: var(--surface); color: var(--fg-muted);
    cursor: pointer; user-select: none;
    transition: background 120ms, color 120ms, border-color 120ms;
  }
  .chip:hover { color: var(--fg); }
  .chip.on {
    background: var(--accent); color: #FFFFFF; border-color: var(--accent);
  }
  .count { font-size: 12px; color: var(--fg-muted); margin-left: auto; }
  .tablewrap {
    overflow-x: auto;
    border: 1px solid var(--line); border-radius: 10px;
    background: var(--surface);
  }
  table {
    width: 100%; border-collapse: separate; border-spacing: 0;
    font-variant-numeric: tabular-nums;
  }
  th, td {
    padding: 7px 11px; font-size: 13px;
    border-bottom: 1px solid var(--line);
    white-space: nowrap; text-align: left;
  }
  thead th {
    background: var(--surface); position: sticky; top: 0;
    font-weight: 500; color: var(--fg-muted); cursor: pointer;
    user-select: none;
    border-bottom: 2px solid var(--line);
  }
  thead th:hover { color: var(--fg); }
  thead th.sorted { color: var(--fg); }
  thead th.sorted::after { content: " ↓"; font-weight: 400; opacity: 0.6; }
  thead th.sorted.asc::after { content: " ↑"; font-weight: 400; opacity: 0.6; }
  tbody tr:nth-child(even) { background: var(--surface-alt); }
  td.num { text-align: right; }
  td.pos-1 { background: color-mix(in srgb, var(--gold) 30%, transparent); font-weight: 600; }
  td.pos-2 { background: color-mix(in srgb, var(--silver) 30%, transparent); font-weight: 500; }
  td.pos-3 { background: color-mix(in srgb, var(--bronze) 25%, transparent); font-weight: 500; }
  td.inferred { position: relative; }
  td.inferred .bar {
    position: absolute; inset: 0 auto 0 0;
    background: color-mix(in srgb, var(--fast) 55%, transparent);
    z-index: 0;
  }
  td.inferred span { position: relative; z-index: 1; }
  .horse { font-weight: 600; color: var(--fg); }
  td.wt-more { color: var(--warn); font-weight: 600; }
  td.wt-less { color: var(--accent); font-weight: 600; }
  td.wt-same { color: var(--fg-muted); }
  a { color: var(--accent); }
  .crumbs { font-size: 13px; color: var(--fg-muted); margin-bottom: 10px; }
  .crumbs a { text-decoration: none; font-weight: 500; }
  .crumbs a:hover { text-decoration: underline; }
  .crumbs .sep { margin: 0 4px; opacity: 0.6; }
  .foot { margin-top: 14px; font-size: 12px; color: var(--fg-muted); }
  /* Index pages (home, race day) */
  .lede { color: var(--fg-muted); margin: 0 0 20px; max-width: 70ch; }
  h2 { font: 600 18px/1.2 "Space Grotesk", Inter, system-ui, sans-serif; margin: 26px 0 8px; }
  h2 .sub { font: 400 13px Inter, system-ui, sans-serif; color: var(--fg-muted); margin-left: 8px; }
  table.idx thead th { cursor: default; }
  table.idx tr.off td { color: var(--fg-muted); }
  table.idx td.go a { font-weight: 600; text-decoration: none; }
  table.idx td.go a:hover { text-decoration: underline; }
  table.idx td.wrap { white-space: normal; min-width: 220px; }
  /* Shown only on a phone held upright. */
  .rotate-hint { display: none; }
  @media (orientation: portrait) and (max-width: 640px) {
    .rotate-hint {
      display: block; margin: 0 0 12px; padding: 8px 12px; font-size: 13px;
      background: var(--accent-soft); color: var(--fg); border-radius: 8px;
    }
    .rotate-hint::before { content: "\\21BB  "; color: var(--accent); font-weight: 600; }
  }
  .empty { color: var(--fg-muted); font-size: 13px; margin: 4px 0 0; }
  [hidden] { display: none !important; }
  .daylist:empty { display: none; }
  .daylist { display: grid; gap: 10px; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); }
  .daycard {
    display: block; padding: 14px 16px; text-decoration: none; color: var(--fg);
    background: var(--surface); border: 1px solid var(--line); border-radius: 10px;
  }
  .daycard:hover { border-color: var(--accent); }
  .daycard .d { font: 600 17px/1.2 "Space Grotesk", Inter, system-ui, sans-serif; }
  .daycard .m { font-size: 13px; color: var(--fg-muted); margin-top: 4px; }
  .colmenu { position: relative; }
  .colmenu > summary { list-style: none; display: inline-block; }
  .colmenu > summary::-webkit-details-marker { display: none; }
  .colmenu[open] > summary { color: var(--fg); border-color: var(--fg-muted); }
  .colpanel {
    position: absolute; z-index: 5; top: calc(100% + 6px); left: 0;
    background: var(--surface); border: 1px solid var(--line); border-radius: 8px;
    padding: 10px 12px; box-shadow: 0 6px 20px rgba(0,0,0,0.15);
    min-width: 180px; max-height: 60vh; overflow-y: auto;
  }
  #colpanel { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 14px; }
  #colpanel label { font-size: 13px; display: flex; gap: 6px; align-items: center; cursor: pointer; white-space: nowrap; }
  #colpanel input { accent-color: var(--accent); }
  .colpanel-actions { display: flex; gap: 6px; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--line); }
  .pivot { margin-top: 28px; }
  .pivot-head { display: flex; flex-wrap: wrap; gap: 10px 16px; align-items: center; margin-bottom: 10px; }
  .pivot-head h2 { margin: 0; }
  .pivot-head label { font-size: 12px; color: var(--fg-muted); display: inline-flex; gap: 6px; align-items: center; }
  .pivot-head select {
    padding: 5px 8px; font: inherit; font-size: 13px; color: var(--fg);
    background: var(--surface); border: 1px solid var(--line); border-radius: 6px;
  }
  table.pv tfoot td { font-weight: 600; border-top: 2px solid var(--line); border-bottom: 0; }
  table.pv td.zero { color: var(--fg-muted); opacity: 0.5; }
  table.pv tr.none td { color: var(--fg-muted); }
  @media (max-width: 640px) {
    h1 { font-size: 22px; }
    .meta { font-size: 12px; gap: 10px; }
    .filters { padding: 10px; }
    .chip-group { align-items: center; gap: 6px; }
    .chip-group-label { flex-basis: 52px; font-size: 10px; letter-spacing: 0.04em; }
    .chip-group .chips { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; padding: 1px 0; }
    .chip-group .chips::-webkit-scrollbar { display: none; }
  }

  /* Course insights panel */
  .insights { margin: 0 0 18px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); padding: 12px 14px; }
  .insights > summary { cursor: pointer; display: flex; gap: 12px; align-items: baseline; flex-wrap: wrap; list-style: none; }
  .insights > summary::-webkit-details-marker { display: none; }
  .insights > summary::before { content: '▸'; color: var(--fg-muted); }
  .insights[open] > summary::before { content: '▾'; }
  .insights h2 { font: 600 17px/1.2 "Space Grotesk", Inter, system-ui, sans-serif; margin: 0; }
  .insights h3 { font: 600 14px/1.2 "Space Grotesk", Inter, system-ui, sans-serif; margin: 0 0 8px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--fg-muted); }
  .ins-sub { color: var(--fg-muted); font-size: 13px; }
  .ins-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); gap: 12px; margin-top: 12px; }
  .ins-card { border: 1px solid var(--line); border-radius: 8px; padding: 12px; background: var(--bg); min-width: 0; }
  .ins-verdict { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px; border-radius: 6px; margin-bottom: 10px; background: var(--surface-alt); border-left: 4px solid var(--line); }
  .ins-verdict strong { font-size: 15px; }
  .ins-verdict .ins-detail { font-size: 13px; color: var(--fg-muted); }
  .ins-badge { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--fg-muted); font-weight: 600; }
  .ins-strong, .ins-clear { border-left-color: var(--accent); }
  .ins-strong .ins-badge, .ins-clear .ins-badge { color: var(--accent); }
  .ins-slight { border-left-color: var(--gold); }
  .ins-t { width: 100%; border-collapse: collapse; font-size: 13px; }
  .ins-t th, .ins-t td { padding: 4px 6px; border-bottom: 1px solid var(--line); text-align: left; white-space: nowrap; }
  .ins-t th { font-weight: 600; font-size: 12px; color: var(--fg-muted); }
  .ins-t .n { text-align: right; font-variant-numeric: tabular-nums; }
  .fair { color: var(--fg-muted); font-weight: 400; }
  .eplus { color: var(--accent); font-weight: 600; }
  .eminus { color: var(--warn); font-weight: 600; }
  .e0 { color: var(--fg-muted); }
  .ins-today { font-size: 13px; margin: 10px 0 0; }
  .ins-today > span { color: var(--fg-muted); }
  .ins-strip-head { font-size: 12px; color: var(--fg-muted); margin: 12px 0 4px; }
  .ins-strip { display: flex; gap: 3px; overflow-x: auto; padding-bottom: 4px; }
  .ins-stall { flex: 1 0 34px; display: flex; flex-direction: column; align-items: stretch; }
  .ins-bar-up, .ins-bar-dn { height: 34px; display: flex; justify-content: center; }
  .ins-bar-up { align-items: flex-end; border-bottom: 1px solid var(--fg-muted); }
  .ins-bar-dn { align-items: flex-start; }
  .ins-stall i { display: block; width: 70%; border-radius: 2px; background: var(--fg-muted); opacity: 0.5; }
  .ins-stall i.eplus { background: var(--accent); opacity: 1; }
  .ins-stall i.eminus { background: var(--warn); opacity: 1; }
  .ins-stall-n { text-align: center; font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .ins-stall-who { text-align: center; font-size: 10px; line-height: 1.2; color: var(--fg-muted); overflow-wrap: break-word; hyphens: auto; }
  .ins-dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 12px; margin: 0; font-size: 13px; }
  .ins-dl dt { color: var(--fg-muted); }
  .ins-dl dd { margin: 0; }
  .ins-near { margin-top: 12px; }
  .ins-near-today { background: var(--row-hi, rgba(127,127,127,.12)); font-weight: 600; }
  .ins-near-today .fair { font-weight: 400; }
  .trainers-t .tr-name { vertical-align: top; font-weight: 600; border-left: 3px solid transparent; white-space: nowrap; }
  .trainers-t tr.tr-one .tr-name { background: var(--surface-alt); border-left-color: var(--accent); }
  .trainers-t .tr-here td { font-weight: 600; }
  .tr-n { display: inline-block; margin-left: 4px; font-size: 11px; font-weight: 600; color: var(--fg-muted); font-variant-numeric: tabular-nums; }
  .tr-dot { color: var(--accent); font-size: 10px; vertical-align: middle; }
  .tr-flag { display: inline-block; margin-left: 6px; padding: 0 7px; border-radius: 999px; font-size: 11px; font-weight: 600;
    background: var(--accent-soft); color: var(--accent); vertical-align: middle; }
  .idx-trainers { margin: 2px 0 16px; font-size: 13px; color: var(--fg-muted); line-height: 1.5; }
  .idx-trainers b { color: var(--fg); font-weight: 600; }
  .idx-trainers .tr-flag { margin-left: 0; }
  .ins-cd { margin: 0; padding: 0; list-style: none; font-size: 13px; display: flex; flex-direction: column; gap: 4px; }
  .ins-cd span[title] { font-variant-numeric: tabular-nums; }
  .ins-foot { font-size: 12px; color: var(--fg-muted); margin: 8px 0 0; }
  @media (max-width: 560px) {
    .insights { padding: 10px; }
    .ins-card { padding: 10px; }
    .ins-t { font-size: 12px; }
    .ins-t th, .ins-t td { padding: 4px 4px; }
    .ins-stall { flex-basis: 22px; }
    .ins-stall-who, .ins-t .sm-hide { display: none; }
  }

  /* View toggle + mobile card view. The card view is an optional,
     phone-friendly layout over the same filtered + sorted runs as the table;
     it is the default on narrow screens and the choice is remembered. */
  .viewtoggle { display: inline-flex; border: 1px solid var(--line); border-radius: 999px; overflow: hidden; }
  .viewtoggle button {
    font: inherit; font-size: 12px; font-weight: 500; line-height: 1;
    padding: 6px 13px; border: 0; background: var(--surface); color: var(--fg-muted); cursor: pointer;
  }
  .viewtoggle button + button { border-left: 1px solid var(--line); }
  .viewtoggle button:hover { color: var(--fg); }
  .viewtoggle button.on { background: var(--accent); color: #FFFFFF; }
  .cardsort { display: none; font-size: 12px; color: var(--fg-muted); align-items: center; gap: 6px; }
  .cardsort select {
    padding: 5px 8px; font: inherit; font-size: 12px; color: var(--fg);
    background: var(--surface); border: 1px solid var(--line); border-radius: 6px;
  }
  .cards { display: none; flex-direction: column; gap: 8px; }
  .card {
    position: relative; overflow: hidden; padding: 10px 12px 12px;
    border: 1px solid var(--line); border-radius: 10px; background: var(--surface);
  }
  .card .chead { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
  .card .chead .horse { font-size: 15px; }
  .card .ctimewrap { display: flex; flex-direction: column; align-items: flex-end; gap: 1px; white-space: nowrap; }
  .card .ctime {
    font: 600 16px/1 "Space Grotesk", Inter, system-ui, sans-serif;
    font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--fg);
  }
  .card .cpar { font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .card .cpar-fast { color: var(--accent); }
  .card .cpar-slow { color: var(--warn); }
  .card .cpar-par { color: var(--fg-muted); font-weight: 500; }
  .card .cmeta { color: var(--fg-muted); font-size: 12px; margin-top: 3px; }
  .card .ctags { display: flex; flex-wrap: wrap; gap: 6px 10px; margin-top: 8px; align-items: baseline; }
  .card .cpos {
    font-weight: 600; font-size: 12px; padding: 2px 7px; border-radius: 6px;
    background: var(--surface-alt); font-variant-numeric: tabular-nums;
  }
  .card .cpos.pos-1 { background: color-mix(in srgb, var(--gold) 36%, transparent); }
  .card .cpos.pos-2 { background: color-mix(in srgb, var(--silver) 36%, transparent); }
  .card .cpos.pos-3 { background: color-mix(in srgb, var(--bronze) 32%, transparent); }
  .card .ctag { font-size: 12px; color: var(--fg-muted); font-variant-numeric: tabular-nums; }
  .card .ctag.cjock { color: var(--fg); }
  .card .vsmore { color: var(--warn); font-weight: 600; }
  .card .vsless { color: var(--accent); font-weight: 600; }
  .card .vssame { color: var(--fg-muted); }
  .card .cbar { position: absolute; left: 0; right: 0; bottom: 0; height: 3px; }
  .card .cbar i { display: block; height: 100%; background: var(--accent); opacity: 0.85; }
  .card .ch2h { margin-top: 8px; padding-top: 7px; border-top: 1px dashed var(--line); font-size: 12px; color: var(--fg-muted); line-height: 1.5; }
  .card .ch2h .h2h-lbl {
    font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
    color: var(--fg-muted); border: 1px solid var(--line); border-radius: 4px; padding: 1px 5px; margin-right: 5px;
  }
  .card .ch2h .h2h-o { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .card .ch2h .h2h-o + .h2h-o::before { content: ", "; color: var(--fg-muted); }
  .card .ch2h .h2h-won { color: var(--accent); font-weight: 600; }
  .card .ch2h .h2h-lost { color: var(--warn); font-weight: 600; }
  .card .ch2h .h2h-unk { color: var(--fg-muted); }
  body.view-cards .runswrap { display: none; }
  body.view-cards .cards { display: flex; }
  body.view-cards #colmenu { display: none; }
  body.view-cards .cardsort { display: inline-flex; }
  body.view-cards .rotate-hint { display: none !important; }

  /* Race-day page: prev/next day nav, sticky meeting jump-nav, and a race
     table that becomes a stack of cards on a phone (no horizontal scroll). */
  .daynav { display: flex; align-items: center; gap: 8px; margin: 0 0 14px; font-size: 13px; }
  .daynav a, .daynav .nolink {
    text-decoration: none; padding: 6px 12px; border: 1px solid var(--line);
    border-radius: 999px; background: var(--surface); color: var(--fg); white-space: nowrap;
  }
  .daynav a:hover { border-color: var(--accent); }
  .daynav .nolink { color: var(--fg-muted); opacity: 0.5; border-style: dashed; }
  .daynav .home { font-weight: 600; }
  .daynav .spacer { flex: 1 1 auto; }
  .meetnav {
    position: sticky; top: 0; z-index: 4; display: flex; flex-wrap: wrap; gap: 6px;
    padding: 10px 0; margin: 0 0 6px; background: var(--bg); border-bottom: 1px solid var(--line);
  }
  .meetnav a {
    text-decoration: none; font-size: 12px; font-weight: 500; white-space: nowrap;
    padding: 5px 11px; border: 1px solid var(--line); border-radius: 999px;
    color: var(--fg-muted); background: var(--surface);
  }
  .meetnav a:hover { color: var(--fg); border-color: var(--accent); }
  .meetnav a .n { font-size: 10px; font-variant-numeric: tabular-nums; opacity: 0.7; margin-left: 3px; }
  h2.meeting { scroll-margin-top: 54px; }
  table.idx td.rc a { color: var(--fg); text-decoration: none; font-weight: 500; }
  table.idx td.rc a:hover { color: var(--accent); text-decoration: underline; }
  table.idx td.go a { white-space: nowrap; font-weight: 600; }
  table.idx td.go .notyet { color: var(--fg-muted); font-size: 12px; }
  @media (max-width: 640px) {
    .idxwrap { overflow: visible; border: 0; background: transparent; border-radius: 0; }
    table.idx, table.idx tbody, table.idx tr, table.idx td { display: block; }
    table.idx thead { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
    table.idx tr, table.idx tr:nth-child(even) {
      position: relative; margin: 0 0 8px; padding: 10px 12px;
      border: 1px solid var(--line); border-radius: 10px; background: var(--surface);
    }
    table.idx tr.off { opacity: 0.62; }
    table.idx td { border: 0; padding: 1px 0; white-space: normal; text-align: left; }
    table.idx td:empty { display: none; }
    table.idx td.num { text-align: left; }
    table.idx td.tm { position: absolute; top: 10px; right: 12px; font-weight: 600; color: var(--fg-muted); font-size: 13px; }
    table.idx td.rc { font-size: 15px; padding-right: 60px; padding-bottom: 3px; }
    table.idx td.rc a { font-weight: 600; }
    table.idx td[data-label]:not(.rc):not(.tm):not(.go)::before { content: attr(data-label) ": "; color: var(--fg-muted); }
    table.idx td.go { margin-top: 8px; }
    table.idx td.go a { display: inline-block; padding: 5px 13px; border: 1px solid var(--accent); border-radius: 999px; color: var(--accent); }
  }
</style>`;

// Client-side script. Kept in one string with regular concatenation so no
// backtick escaping is needed when embedded inside the page template.
const CLIENT_JS = [
  "(function(){",
  "  var payload = JSON.parse(document.getElementById('payload').textContent);",
  "  var data = payload.data;",
  "  var targetYards = payload.targetYards;",
  // Going: the main description (before any bracket), e.g. 'Yielding (Good to Yielding in places)' -> Y.
  "  var GOINGS = payload.goings || [], GOING = {};",
  "  GOINGS.forEach(function(g){ GOING[g.k] = g; });",
  "  function goingKey(text, code){",
  "    var t = String(text || '').split('(')[0].toLowerCase().replace(/\\s*\\/\\s*/g, ' to ').replace(/\\s+/g, ' ').trim();",
  "    return payload.goingText[t] || payload.goingCode[code] || '';",
  "  }",
  "  var todayGoing = payload.todayGoing ? GOING[goingKey(payload.todayGoing)] : null;",
  "  var DIST_BANDS = payload.distBands || [];",
  "  function distKey(y){",
  "    if (typeof y !== 'number' || isNaN(y) || y <= 0) return '';",
  "    var f = Math.round(y / 220);",
  "    for (var i = 0; i < DIST_BANDS.length; i++) if (f >= DIST_BANDS[i].lo && f <= DIST_BANDS[i].hi) return DIST_BANDS[i].k;",
  "    return '';",
  "  }",
  "  var today = payload.today || null;",
  "  function st(v){ return Math.floor(v/14) + '-' + (v%14); }",
  "  data.forEach(function(r){",
  "    r.going_key = goingKey(r.going, r.going_code);",
  "    r.going_rank = r.going_key ? GOING[r.going_key].rank : null;",
  "    r.dist_key = distKey(r.distance_yards);",
  // wt_vs_today: lb carried in that run minus lb carried today (+ = more then).
  "    var t = today && today[String(r.horse_id)];",
  "    r.today_wt = t && typeof t.carried === 'number' ? t.carried : null;",
  "    r.wt_vs_today = (r.today_wt != null && typeof r.weight_lb === 'number' && r.weight_lb > 0) ? r.weight_lb - r.today_wt : null;",
  "  });",
  // Head-to-head: group every run by its race, so a run can list the other
  // horses in today's field that ran in that same past race (a direct meeting).
  "  var byRace = {};",
  "  data.forEach(function(r){ if (r.race_id == null || r.race_id === '') return; var k = String(r.race_id); (byRace[k] = byRace[k] || []).push(r); });",
  "  function ord(n){ if (!(typeof n === 'number' && n > 0)) return 'DNF'; var v = n % 100; return n + (['th','st','nd','rd'][(v - 20) % 10] || ['th','st','nd','rd'][v] || 'th'); }",
  "  function esc(s){ return String(s==null?'':s).replace(/[&<>\"']/g, function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c];}); }",
  "  function num(v, d){ return (v==null || isNaN(v)) ? '' : (d==null ? v : Number(v).toFixed(d)); }",
  "  var cols = [",
  "    { k:'horse_name', label:'Horse', fmt:function(v){return '<span class=\"horse\">'+esc(v)+'</span>';} },",
  "    { k:'date', label:'Date' },",
  "    { k:'course_code', label:'Crs' },",
  "    { k:'race_type', label:'Type' },",
  "    { k:'distance', label:'Dist' },",
  "    { k:'distance_yards', label:'Yds', num:true },",
  "    { k:'going_code', label:'Going', sortBy:'going_rank', fmt:function(v,r){ var g = GOING[r.going_key]; return '<span title=\"' + esc(r.going) + '\">' + esc(g ? g.label : v) + '</span>'; } },",
  "    { k:'class', label:'Cl', num:true },",
  "    { k:'handicap', label:'Hcp' },",
  "    { k:'position', label:'Pos', num:true, fmt:function(v,r){ if(!v) return ''; return v + '/' + (r.field_size||''); }, cellClass:function(r){ return r.position===1?'pos-1':r.position===2?'pos-2':r.position===3?'pos-3':''; } },",
  "    { k:'btn_winner_lengths', label:'Btn L', num:true, fmt:function(v){return num(v,2);} },",
  "    { k:'winner_time_sec', label:'Winner s', num:true, fmt:function(v){return num(v,2);} },",
  "    { k:'est_horse_time_sec', label:'Inferred s', num:true, inferred:true, fmt:function(v){return num(v,2);} },",
  "    { k:'est_horse_time_str', label:'Inferred' },",
  "    { k:'ir_time_sec', label:'IR s', num:true, fmt:function(v){return num(v,2);} },",
  "    { k:'weight_lb', label:'Wt', num:true, fmt:function(v){ if (typeof v !== 'number' || isNaN(v) || v <= 0) return ''; return Math.floor(v/14) + '-' + (v%14); } },",
  "  ].concat(today ? [",
  "    { k:'wt_vs_today', label:'vs today', num:true,",
  "      fmt:function(v,r){ if (v==null) return ''; var s = v>0 ? '+'+v : v<0 ? '\\u2212'+(-v) : '='; return '<span title=\"' + st(r.weight_lb) + ' then, ' + st(r.today_wt) + ' today\">' + s + '</span>'; },",
  "      cellClass:function(r){ var v=r.wt_vs_today; return v==null ? '' : v>0 ? 'wt-more' : v<0 ? 'wt-less' : 'wt-same'; } }",
  "  ] : []).concat([",
  "    { k:'official_rating', label:'OR', num:true },",
  "    { k:'jockey', label:'Jockey', fmt:function(v,r){ return esc(v) + (r.claim_lb ? ' (' + esc(r.claim_lb) + ')' : ''); } }",
  "  ]);",
  "  var sortKey = 'est_horse_time_sec', sortDir = 1;",
  // Filters: each chip group holds the values picked in it (none = Any). A run passes a group
  // if it matches any picked value (Soft or Yielding), and must pass every group.
  // MATCH[field](row, value) says whether a run matches one value.
  "  var q = '', F = { race_type:[], going:[], distance:[], position:[], wtvs:[] };",
  "  var MATCH = {",
  "    race_type: function(r, v){ return r.race_type === v; },",
  "    going: function(r, v){",
  "      if (v !== 'like') return r.going_key === v;",
  "      return !!todayGoing && r.going_rank != null && Math.abs(r.going_rank - todayGoing.rank) <= 1;",
  "    },",
  "    distance: function(r, v){",
  "      var y = r.distance_yards;",
  "      if (v === 'exact') return targetYards != null && typeof y === 'number' && y >= targetYards;",
  "      if (v !== 'near') return r.dist_key === v;",   // 2f = 440 yards
  "      return targetYards == null || (typeof y === 'number' && Math.abs(y - targetYards) <= 440);",
  "    },",
  "    position: function(r, v){",
  "      var p = r.position, hasP = (typeof p === 'number' && !isNaN(p) && p > 0);",
  "      if (v === 'dnf') return !hasP;",
  "      return hasP && (v === 'won' ? p === 1 : v === 'placed' ? p <= 3 : p <= 6);",
  "    },",
  "    wtvs: function(r, v){",
  "      var d = r.wt_vs_today; if (d == null) return false;",
  "      return v === 'more' ? d > 0 : v === 'less' ? d < 0 : v === 'same' ? d === 0 : Math.abs(d) <= 3;",
  "    }",
  "  };",
  "  function passes(r, skip){",
  "    for (var k in F) if (k !== skip && F[k].length && !F[k].some(function(v){ return MATCH[k](r, v); })) return false;",
  "    if (!q) return true;",
  "    var ql = q.toLowerCase();",
  "    return [r.horse_name, r.course, r.jockey, r.race_name].some(function(v){ return String(v||'').toLowerCase().indexOf(ql) >= 0; });",
  "  }",
  "  function filtered(){ return data.filter(function(r){ return passes(r); }); }",
  "  var hdr = document.getElementById('hdr');",
  "  cols.forEach(function(c){",
  "    var th = document.createElement('th');",
  "    th.textContent = c.label;",
  "    if (c.num) th.className = 'num';",
  "    th.dataset.key = c.k;",
  "    hdr.appendChild(th);",
  "  });",
  // Column show/hide: a generated <style> hides nth-child cells; choice kept per browser.
  // Default view is phone-friendly; anything else can be ticked back on.
  "  var DEFAULT_COLS = ['horse_name','date','course_code','distance','going_code','position','est_horse_time_sec','weight_lb','wt_vs_today'];",
  "  function defaultHidden(){ var h = {}; cols.forEach(function(c){ if (DEFAULT_COLS.indexOf(c.k) < 0) h[c.k] = 1; }); return h; }",
  "  var HIDE_KEY = 'sl-render-hidden-cols-v2', hidden = null;",
  "  try { var saved = localStorage.getItem(HIDE_KEY); if (saved) hidden = JSON.parse(saved); } catch (e) {}",
  "  if (!hidden || typeof hidden !== 'object') hidden = defaultHidden();",
  "  var hideStyle = document.createElement('style'); document.head.appendChild(hideStyle);",
  "  var panel = document.getElementById('colpanel');",
  "  function applyHidden(){",
  "    hideStyle.textContent = cols.map(function(c, i){ return hidden[c.k] ? 'table.runs thead th:nth-child(' + (i+1) + '), table.runs tbody td:nth-child(' + (i+1) + ')' : null; }).filter(Boolean).join(',') + (cols.some(function(c){ return hidden[c.k]; }) ? '{display:none}' : '');",
  "    Array.prototype.forEach.call(panel.querySelectorAll('input'), function(cb){ cb.checked = !hidden[cb.value]; });",
  "    try { localStorage.setItem(HIDE_KEY, JSON.stringify(hidden)); } catch (e) {}",
  "  }",
  "  panel.innerHTML = cols.map(function(c){ return '<label><input type=\"checkbox\" value=\"' + c.k + '\"> ' + esc(c.label) + '</label>'; }).join('');",
  "  panel.addEventListener('change', function(e){ var cb = e.target; if (cb.value) { if (cb.checked) delete hidden[cb.value]; else hidden[cb.value] = 1; applyHidden(); } });",
  "  document.getElementById('colall').addEventListener('click', function(){ hidden = {}; applyHidden(); });",
  "  document.getElementById('coldefault').addEventListener('click', function(){ hidden = defaultHidden(); applyHidden(); });",
  "  document.addEventListener('click', function(e){ var m = document.getElementById('colmenu'); if (m.open && !m.contains(e.target)) m.open = false; });",
  "  applyHidden();",
  "  var sortField = sortKey;",
  // Keep runs from the same race together (finishers in order) when the chosen
  // sort ties, so direct meetings sit side by side — most useful when by date.
  "  function tie(a,b){ if (a.race_id !== b.race_id) return String(a.race_id) < String(b.race_id) ? -1 : 1; return (a.position || 999) - (b.position || 999); }",
  "  function cmp(a,b){",
  "    var va = a[sortField], vb = b[sortField];",
  "    var ea = (va==null||va===''), eb = (vb==null||vb==='');",
  "    if (ea && eb) return tie(a,b);",
  "    if (ea) return 1;",
  "    if (eb) return -1;",
  "    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * sortDir || tie(a,b);",
  "    return String(va).localeCompare(String(vb)) * sortDir || tie(a,b);",
  "  }",
  "  // ---- Pivot summary: group the filtered runs by one field, optionally split by another.",
  "  var CODE = {F:'Flat', H:'Hurdle', C:'Chase', B:'Bumper'};",
  "  var DIST_LABEL = {}; DIST_BANDS.forEach(function(b){ DIST_LABEL[b.k] = b.label; });",
  "  function posBand(r){ var p = r.position; if (!(typeof p === 'number' && p > 0)) return 'DNF'; return p === 1 ? 'Won' : p <= 3 ? '2nd-3rd' : p <= 6 ? '4th-6th' : '7th+'; }",
  // Time blocks: pace (inferred seconds per furlong) behind the fastest pace in the filtered view.
  "  var pvFastest = null;",
  "  var TIME_ORDER = ['Top (\u22640.25)','0.25-0.5','0.5-1','1-1.5','1.5+','No time'];",
  "  function pace(r){ var t = r.est_horse_time_sec, y = r.distance_yards; return (typeof t === 'number' && !isNaN(t) && typeof y === 'number' && y > 0) ? t / (y / 220) : null; }",
  "  function timeBand(r){",
  "    var v = pace(r); if (v == null || pvFastest == null) return 'No time';",
  "    var d = v - pvFastest;",
  "    return d <= 0.25 ? TIME_ORDER[0] : d <= 0.5 ? '0.25-0.5' : d <= 1 ? '0.5-1' : d <= 1.5 ? '1-1.5' : '1.5+';",
  "  }",
  "  var DIMS = {",
  "    horse_name: { label:'Horse', get:function(r){ return r.horse_name; } },",
  "    course: { label:'Course', get:function(r){ return r.course; } },",
  "    jockey: { label:'Jockey', get:function(r){ return r.jockey; } },",
  "    race_type: { label:'Code', get:function(r){ return CODE[r.race_type] || r.race_type; }, order:['Flat','Hurdle','Chase','Bumper'] },",
  "    going_band: { label:'Going', get:function(r){ return r.going_key ? GOING[r.going_key].full : ''; }, order:GOINGS.map(function(g){ return g.full; }) },",
  "    dist_band: { label:'Distance', get:function(r){ return DIST_LABEL[r.dist_key] || ''; }, order:DIST_BANDS.map(function(b){ return b.label; }) },",
  "    pos_band: { label:'Result', get:posBand, order:['Won','2nd-3rd','4th-6th','7th+','DNF'] },",
  "    time_band: { label:'Time', get:timeBand, order:TIME_ORDER },",
  "    'class': { label:'Class', get:function(r){ return r['class'] ? 'Class ' + r['class'] : ''; } },",
  "    year: { label:'Year', get:function(r){ return String(r.date || '').slice(0, 4); } }",
  "  };",
  "  // Every horse in the field, so horses with no matching runs still show as 0.",
  "  var allHorses = [];",
  "  data.forEach(function(r){ if (r.horse_name && allHorses.indexOf(r.horse_name) < 0) allHorses.push(r.horse_name); });",
  "  var pvRow = 'horse_name', pvCol = '', pvSort = 'runs', pvDir = -1;",
  "  function blank(){ return { runs:0, wins:0, placed:0, posSum:0, posN:0, best:null, last:'', split:{} }; }",
  "  function addRun(g, r, sv){",
  "    g.runs++;",
  "    var p = r.position;",
  "    if (typeof p === 'number' && p > 0) { g.posSum += p; g.posN++; if (p === 1) g.wins++; if (p <= 3) g.placed++; }",
  "    var t = r.est_horse_time_sec;",
  "    if (typeof t === 'number' && !isNaN(t) && (g.best == null || t < g.best)) g.best = t;",
  "    if (r.date && r.date > g.last) g.last = r.date;",
  "    if (sv != null) g.split[sv] = (g.split[sv] || 0) + 1;",
  "  }",
  "  function pct(a, b){ return b ? Math.round(100 * a / b) + '%' : ''; }",
  "  function renderPivot(rows){",
  "    var rd = DIMS[pvRow], cd = pvCol ? DIMS[pvCol] : null;",
  "    pvFastest = null;",
  "    rows.forEach(function(r){ var v = pace(r); if (v != null && (pvFastest == null || v < pvFastest)) pvFastest = v; });",
  "    var note = document.getElementById('pvNote');",
  "    note.hidden = pvCol !== 'time_band';",
  "    if (pvCol === 'time_band') note.textContent = 'Time blocks are pace (inferred seconds per furlong) behind the fastest pace in this view' + (pvFastest != null ? ' (' + pvFastest.toFixed(2) + 's/f)' : '') + '. Going and trip still affect pace, so filters such as Going and Near today make it fairer.';",
  "    var groups = {}, total = blank(), splitVals = [];",
  "    if (pvRow === 'horse_name') allHorses.forEach(function(h){ groups[h] = blank(); });",
  "    rows.forEach(function(r){",
  "      var k = rd.get(r) || '(none)';",
  "      var sv = cd ? (cd.get(r) || '(none)') : null;",
  "      if (sv != null && splitVals.indexOf(sv) < 0) splitVals.push(sv);",
  "      if (!groups[k]) groups[k] = blank();",
  "      addRun(groups[k], r, sv); addRun(total, r, sv);",
  "    });",
  "    if (cd) splitVals.sort(function(a, b){",
  "      var o = cd.order || [], ia = o.indexOf(a), ib = o.indexOf(b);",
  "      if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);",
  "      return a === '(none)' ? 1 : b === '(none)' ? -1 : String(a).localeCompare(String(b));",
  "    });",
  "    var pcols = [{ k:'key', label:rd.label }, { k:'runs', label:'Runs', num:true }];",
  "    if (cd) {",
  "      splitVals.forEach(function(v){ pcols.push({ k:'s:' + v, label:v, num:true, split:v }); });",
  "    } else {",
  "      pcols = pcols.concat([",
  "        { k:'wins', label:'Wins', num:true }, { k:'placed', label:'Placed 1-3', num:true },",
  "        { k:'winpct', label:'Win %', num:true }, { k:'placepct', label:'Place %', num:true },",
  "        { k:'avgpos', label:'Avg pos', num:true }, { k:'best', label:'Best inferred s', num:true }, { k:'last', label:'Last run' }",
  "      ]);",
  "    }",
  "    function val(k, g, key){",
  "      if (k === 'key') return key;",
  "      if (k.indexOf('s:') === 0) return g.split[k.slice(2)] || 0;",
  "      if (k === 'winpct') return g.runs ? g.wins / g.runs : null;",
  "      if (k === 'placepct') return g.runs ? g.placed / g.runs : null;",
  "      if (k === 'avgpos') return g.posN ? g.posSum / g.posN : null;",
  "      if (k === 'last') return g.last || null;",
  "      return g[k];",
  "    }",
  "    function show(k, g, key){",
  "      var v = val(k, g, key);",
  "      if (k === 'key') return pvRow === 'horse_name' ? '<span class=\"horse\">' + esc(v) + '</span>' : esc(v);",
  "      if (k === 'winpct') return pct(g.wins, g.runs);",
  "      if (k === 'placepct') return pct(g.placed, g.runs);",
  "      if (k === 'avgpos') return v == null ? '' : v.toFixed(1);",
  "      if (k === 'best') return num(v, 2);",
  "      return v == null ? '' : esc(v);",
  "    }",
  "    if (!pcols.some(function(c){ return c.k === pvSort; })) { pvSort = 'runs'; pvDir = -1; }",
  "    var keys = Object.keys(groups).sort(function(a, b){",
  "      var va = val(pvSort, groups[a], a), vb = val(pvSort, groups[b], b);",
  "      var ea = va == null || va === '', eb = vb == null || vb === '';",
  "      if (ea && eb) return a.localeCompare(b);",
  "      if (ea) return 1;",
  "      if (eb) return -1;",
  "      var c = (typeof va === 'number' && typeof vb === 'number') ? va - vb : String(va).localeCompare(String(vb));",
  "      return c * pvDir || a.localeCompare(b);",
  "    });",
  "    var maxSplit = 0;",
  "    if (cd) keys.forEach(function(k){ splitVals.forEach(function(v){ maxSplit = Math.max(maxSplit, groups[k].split[v] || 0); }); });",
  "    function cells(g, key, isTotal){",
  "      return pcols.map(function(c){",
  "        if (isTotal && c.k === 'key') return '<td>Total</td>';",
  "        if (isTotal && c.k === 'last') return '<td></td>';",
  "        var cls = c.num ? 'num' : '', style = '';",
  "        if (c.split != null) {",
  "          var n = g.split[c.split] || 0;",
  "          if (!n) cls += ' zero';",
  "          else if (!isTotal && maxSplit) style = ' style=\"background:color-mix(in srgb, var(--accent) ' + Math.round(8 + 32 * n / maxSplit) + '%, transparent)\"';",
  "        }",
  "        return '<td class=\"' + cls + '\"' + style + '>' + show(c.k, g, key) + '</td>';",
  "      }).join('');",
  "    }",
  "    document.getElementById('pvHdr').innerHTML = pcols.map(function(c){",
  "      var on = c.k === pvSort;",
  "      return '<th data-key=\"' + esc(c.k) + '\" class=\"' + (c.num ? 'num' : '') + (on ? ' sorted' + (pvDir === 1 ? ' asc' : '') : '') + '\">' + esc(c.label) + '</th>';",
  "    }).join('');",
  "    document.getElementById('pvBody').innerHTML = keys.map(function(k){",
  "      return '<tr' + (groups[k].runs ? '' : ' class=\"none\"') + '>' + cells(groups[k], k) + '</tr>';",
  "    }).join('');",
  "    document.getElementById('pvFoot').innerHTML = '<tr>' + cells(total, '', true) + '</tr>';",
  "    var withRuns = keys.filter(function(k){ return groups[k].runs; }).length;",
  "    document.getElementById('pvCount').textContent = withRuns + ' of ' + keys.length + ' with matching runs';",
  "  }",
  "  document.getElementById('pvHdr').addEventListener('click', function(e){",
  "    var th = e.target.closest('th'); if (!th) return;",
  "    var k = th.dataset.key;",
  "    if (pvSort === k) pvDir = -pvDir; else { pvSort = k; pvDir = (k === 'key' || k === 'avgpos' || k === 'best') ? 1 : -1; }",
  "    renderPivot(filtered());",
  "  });",
  "  document.getElementById('pvRow').addEventListener('change', function(e){ pvRow = e.target.value; renderPivot(filtered()); });",
  "  document.getElementById('pvCol').addEventListener('change', function(e){ pvCol = e.target.value; renderPivot(filtered()); });",
  // ---- Mobile card view: one card per run, same data/filters/sort as the table.",
  "  var MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];",
  "  function fmtDate(d){ var m = String(d||'').match(/^(\\d{4})-(\\d{2})-(\\d{2})$/); return m ? (+m[3]) + ' ' + MONTHS[+m[2]-1] + ' ' + m[1] : esc(d); }",
  "  function cardHtml(r, tmin, span, hasTimes){",
  "    var pos = r.position, hasP = (typeof pos === 'number' && pos > 0);",
  "    var posTxt = hasP ? pos + '/' + (r.field_size||'') : 'DNF';",
  "    var posCls = pos===1?'pos-1':pos===2?'pos-2':pos===3?'pos-3':'';",
  "    var g = GOING[r.going_key], goingLabel = g ? g.label : (r.going_code||'');",
  "    var timeTxt = r.est_horse_time_str || (typeof r.est_horse_time_sec === 'number' && !isNaN(r.est_horse_time_sec) ? r.est_horse_time_sec.toFixed(2) + 's' : '');",
  "    var par = '';",
  "    if (typeof r.par_delta === 'number') { var d2 = r.par_delta; par = Math.abs(d2) < 0.05 ? '<span class=\"cpar cpar-par\" title=\"About a typical winning time for this course and trip\">on par</span>' : '<span class=\"cpar ' + (d2 < 0 ? 'cpar-fast' : 'cpar-slow') + '\" title=\"' + (d2 < 0 ? Math.abs(d2).toFixed(2) + 's faster' : d2.toFixed(2) + 's slower') + ' than a typical winner over this course &amp; trip\">' + (d2 < 0 ? Math.abs(d2).toFixed(2) + 's fast' : d2.toFixed(2) + 's slow') + '</span>'; }",
  "    var meta = [fmtDate(r.date), esc(r.course), esc(r.distance), esc(goingLabel), (r['class'] ? 'Cl ' + esc(r['class']) : ''), esc(r.handicap)].filter(Boolean).join(' \\u00b7 ');",
  "    var tags = ['<span class=\"cpos ' + posCls + '\">' + esc(posTxt) + '</span>'];",
  "    if (typeof r.weight_lb === 'number' && r.weight_lb > 0) {",
  "      var vs = '';",
  "      if (r.wt_vs_today != null) { var v = r.wt_vs_today; vs = ' <span class=\"' + (v>0?'vsmore':v<0?'vsless':'vssame') + '\">' + (v>0?'+'+v:v<0?'\\u2212'+(-v):'=') + '</span>'; }",
  "      tags.push('<span class=\"ctag\">' + st(r.weight_lb) + vs + '</span>');",
  "    }",
  "    if (r.official_rating) tags.push('<span class=\"ctag\">OR ' + esc(r.official_rating) + '</span>');",
  "    if (r.jockey) tags.push('<span class=\"ctag cjock\">' + esc(r.jockey) + (r.claim_lb ? ' (' + esc(r.claim_lb) + ')' : '') + '</span>');",
    // Other horses in today's field that ran in this same race, their finishing
    // position coloured by whether they beat this horse (lost) or not (won).
  "    var h2h = '';",
  "    var mates = (byRace[String(r.race_id)] || []).filter(function(x){ return x.horse_id !== r.horse_id; });",
  "    if (mates.length) {",
  "      mates = mates.slice().sort(function(x, y){ return (x.position || 999) - (y.position || 999); });",
  "      var items = mates.map(function(x){",
  "        var cls = (typeof x.position === 'number' && x.position > 0 && typeof r.position === 'number' && r.position > 0) ? (x.position < r.position ? 'h2h-lost' : 'h2h-won') : 'h2h-unk';",
  "        return '<span class=\"h2h-o ' + cls + '\">' + esc(x.horse_name) + ' ' + ord(x.position) + '</span>';",
  "      }).join('');",
  "      h2h = '<div class=\"ch2h\"><span class=\"h2h-lbl\" title=\"Other runners in today&#39;s race that also ran here; green = this horse finished ahead, red = behind\">Met here</span>' + items + '</div>';",
  "    }",
  "    var bar = '';",
  "    if (hasTimes && typeof r.est_horse_time_sec === 'number' && !isNaN(r.est_horse_time_sec)) { var p = 1 - (r.est_horse_time_sec - tmin) / span; bar = '<div class=\"cbar\"><i style=\"width:' + (p*100).toFixed(1) + '%\"></i></div>'; }",
  "    return '<article class=\"card\"><div class=\"chead\"><span class=\"horse\">' + esc(r.horse_name) + '</span><span class=\"ctimewrap\"><span class=\"ctime\">' + esc(timeTxt) + '</span>' + par + '</span></div><div class=\"cmeta\">' + meta + '</div><div class=\"ctags\">' + tags.join('') + '</div>' + h2h + bar + '</article>';",
  "  }",
  "  function syncCardSort(){ var cs = document.getElementById('cardsort'); if (!cs) return; var want = sortKey + ':' + sortDir; for (var i=0;i<cs.options.length;i++){ if (cs.options[i].value === want) { cs.selectedIndex = i; return; } } cs.selectedIndex = -1; }",
  "  function render(){",
  "    var rows = filtered().slice().sort(cmp);",
  "    var times = [];",
  "    rows.forEach(function(r){ var v = r.est_horse_time_sec; if (typeof v === 'number' && !isNaN(v)) times.push(v); });",
  "    var tmin = Math.min.apply(null, times), tmax = Math.max.apply(null, times);",
  "    var span = Math.max(0.0001, tmax - tmin);",
  "    if (view === 'cards') {",
  "      var ch = rows.map(function(r){ return cardHtml(r, tmin, span, times.length > 1); }).join('');",
  "      document.getElementById('cards').innerHTML = ch || '<p class=\"empty\">No runs match these filters.</p>';",
  "    } else {",
  "      var html = rows.map(function(r){",
  "        return '<tr>' + cols.map(function(c){",
  "          var v = r[c.k];",
  "          var inner = c.fmt ? c.fmt(v, r) : esc(v);",
  "          var cls = c.num ? 'num' : '';",
  "          if (c.cellClass) { var extra = c.cellClass(r); if (extra) cls += (cls?' ':'') + extra; }",
  "          if (c.inferred && typeof v === 'number' && !isNaN(v) && times.length > 1) {",
  "            var pct = 1 - (v - tmin) / span;",
  "            var w = (pct * 100).toFixed(1) + '%';",
  "            return '<td class=\"' + cls + ' inferred\"><div class=\"bar\" style=\"width:' + w + '\"></div><span>' + inner + '</span></td>';",
  "          }",
  "          return '<td class=\"' + cls + '\">' + inner + '</td>';",
  "        }).join('') + '</tr>';",
  "      }).join('');",
  "      document.getElementById('tbody').innerHTML = html;",
  "    }",
  "    document.getElementById('count').textContent = rows.length + ' of ' + data.length + ' runs';",
  "    syncCardSort();",
  "    renderPivot(rows);",
  "    updateChips();",
  "    Array.prototype.forEach.call(hdr.querySelectorAll('th'), function(th){",
  "      var on = (th.dataset.key === sortKey);",
  "      th.className = (th.classList.contains('num') ? 'num' : '') + (on ? ' sorted' + (sortDir === 1 ? ' asc' : '') : '');",
  "    });",
  "  }",
  "  hdr.addEventListener('click', function(e){",
  "    var th = e.target.closest('th'); if (!th) return;",
  "    var k = th.dataset.key;",
  "    if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = 1; }",
  "    var col = cols.filter(function(c){ return c.k === k; })[0];",
  "    sortField = (col && col.sortBy) || k;",
  "    render();",
  "  });",
  "  document.getElementById('q').addEventListener('input', function(e){ q = e.target.value; render(); });",
  "  Array.prototype.forEach.call(document.querySelectorAll('.chip-group'), function(group){",
  "    group.addEventListener('click', function(e){",
  "      var chip = e.target.closest('.chip'); if (!chip) return;",
  "      var field = group.dataset.field, val = chip.dataset.val;",
  // Any clears the group; any other chip toggles, and the group falls back to Any when empty.
  "      if (!val) F[field] = [];",
  "      else if (F[field].indexOf(val) >= 0) F[field].splice(F[field].indexOf(val), 1);",
  "      else F[field].push(val);",
  "      Array.prototype.forEach.call(group.querySelectorAll('.chip'), function(c){",
  "        c.classList.toggle('on', c.dataset.val ? F[field].indexOf(c.dataset.val) >= 0 : !F[field].length);",
  "      });",
  "      render();",
  "    });",
  "  });",
  "  document.getElementById('reset').addEventListener('click', function(){",
  "    for (var k in F) F[k] = [];",
  "    q = ''; document.getElementById('q').value = '';",
  "    Array.prototype.forEach.call(document.querySelectorAll('.chip-group .chip'), function(c){ c.classList.toggle('on', c.dataset.val === ''); });",
  "    render();",
  "  });",
  // Chips no run on the page could match are hidden for good; the rest show a count given the other filters.
  "  Array.prototype.forEach.call(document.querySelectorAll('.chip-group .chip'), function(chip){",
  "    var field = chip.parentNode.parentNode.dataset.field, val = chip.dataset.val;",
  "    chip.dataset.label = chip.textContent;",
  "    if (!val) return;",
  "    if (!data.some(function(r){ return MATCH[field](r, val); })) chip.hidden = true;",
  "  });",
  "  Array.prototype.forEach.call(document.querySelectorAll('.chip-group'), function(g){ if (!g.querySelector('.chip[data-val]:not([data-val=\"\"]):not([hidden])')) g.hidden = true; });",
  "  var like = document.querySelector('.chip[data-val=\"like\"]');",
  "  if (like) like.title = todayGoing ? 'Today: ' + payload.todayGoing + '. Shows ' + GOINGS.filter(function(g){ return Math.abs(g.rank - todayGoing.rank) <= 1; }).map(function(g){ return g.full; }).join(', ') : 'Today\\'s going is not known';",
  "  function updateChips(){",
  "    Array.prototype.forEach.call(document.querySelectorAll('.chip-group'), function(group){",
  "      var field = group.dataset.field;",
  "      var pool = data.filter(function(r){ return passes(r, field); });",
  "      Array.prototype.forEach.call(group.querySelectorAll('.chip'), function(chip){",
  "        var val = chip.dataset.val, n = val ? pool.filter(function(r){ return MATCH[field](r, val); }).length : pool.length;",
  "        chip.innerHTML = esc(chip.dataset.label) + (val ? ' <span class=\"n\">' + n + '</span>' : '');",
  "        chip.classList.toggle('none', !n && !chip.classList.contains('on'));",
  "      });",
  "    });",
  "    var any = !!q; for (var k in F) if (F[k].length) any = true;",
  "    document.getElementById('reset').hidden = !any;",
  "  }",
  // View toggle: table or mobile cards. Default to cards on a narrow screen;
  // the choice is remembered across pages in that browser.
  "  var VIEW_KEY = 'sl-render-view', view;",
  "  try { view = localStorage.getItem(VIEW_KEY) || ''; } catch (e) { view = ''; }",
  "  if (view !== 'table' && view !== 'cards') view = (window.matchMedia && window.matchMedia('(max-width: 640px)').matches) ? 'cards' : 'table';",
  "  function applyView(){ document.body.classList.toggle('view-cards', view === 'cards'); Array.prototype.forEach.call(document.querySelectorAll('#viewtoggle button'), function(b){ b.classList.toggle('on', b.dataset.view === view); }); }",
  "  document.getElementById('viewtoggle').addEventListener('click', function(e){ var b = e.target.closest('button'); if (!b) return; if (view === b.dataset.view) return; view = b.dataset.view; try { localStorage.setItem(VIEW_KEY, view); } catch (err) {} applyView(); render(); });",
  "  document.getElementById('cardsort').addEventListener('change', function(e){ var p = e.target.value.split(':'); if (!p[0]) return; sortKey = p[0]; sortDir = +p[1]; var col = cols.filter(function(c){ return c.k === sortKey; })[0]; sortField = (col && col.sortBy) || sortKey; render(); });",
  "  applyView();",
  "  render();",
  "})();",
].join('\n');

module.exports = { parseCSV, loadCsv, fetchRaceCtx, renderHtml, htmlDoc, crumbsHtml, htmlEsc, yardsForDistance, verifyBadge, VERIFY_LABEL, runParDelta, meetingTrainerEntries, trainerKey, TRAINERS_MARK, buildTrainersPanel, fillTrainers };

if (require.main === module) {
  main().catch((e) => { console.error('ERROR: ' + e.message); process.exit(1); });
}
