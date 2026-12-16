// scripts/course-stats.js — course insights for one race, from the results
// archive (scripts/results-archive.js): draw bias, running-style bias,
// typical winning times and today's runners' record over the course and trip.
//
//   const { forRace } = require('./course-stats.js');
//   forRace(ctx)   ctx from sl-render's fetchRaceCtx; null when there is no
//                  archive or no comparable races
//
// Comparable races: same course, same surface (all-weather or turf), trip
// within 15 yards of today's (rail moves shift turf trips a few yards).
//
// Draw is the horse's position among the stalls actually used (non-runners
// removed), split into thirds of the field. "Fair share" is what each group
// would get if the draw made no difference: 1/runners wins and 3/runners
// top-3 finishes per horse. "Edge" compares actual top-3 finishes with that
// fair share (top 3 rather than wins: three times the data, less noise).

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'archive');
const AW = new Set(['POLYTRACK', 'TAPETA', 'FIBRESAND', 'ALLWEATHER', 'DIRT']);
const surf = (s) => (AW.has(String(s).toUpperCase()) ? 'aw' : 'turf');
const MIN_DRAW_FIELD = 6;
const STYLE_LABEL = { led: 'Led', prominent: 'Prominent', mid: 'Mid-division', rear: 'Held up / rear' };

let cache = null;
function loadArchive() {
  if (cache) return cache;
  const { parseCSV } = require('./sl-render.js');
  const races = new Map();
  if (!fs.existsSync(ROOT)) return (cache = []);
  for (const y of fs.readdirSync(ROOT).filter((d) => /^\d{4}$/.test(d))) {
    for (const f of fs.readdirSync(path.join(ROOT, y)).filter((n) => n.endsWith('.csv'))) {
      const rows = parseCSV(fs.readFileSync(path.join(ROOT, y, f), 'utf8'));
      const head = rows.shift();
      if (!head) continue;
      for (const r of rows) {
        const o = Object.fromEntries(head.map((h, i) => [h, r[i]]));
        if (!o.race_id) continue;
        let race = races.get(o.race_id);
        if (!race) {
          race = { id: o.race_id, date: o.date, course: o.course, surface: surf(o.surface), distance: o.distance,
            yards: +o.distance_yards, going: o.going, cls: o.class, runners: +o.runners,
            // Older archive files have no `code` column: those are all flat.
            code: o.code || 'F',
            time: o.winning_time_sec ? +o.winning_time_sec : null, field: [] };
          races.set(o.race_id, race);
        }
        // Every horse that started counts, finished or not (pulled up, fell,
        // refused to race...): it filled a stall, and leaving it out would
        // drop a non-placing run from that stall's record.
        if (o.status === 'NONRUNNER' || o.status === 'WITHDRAWN') continue;
        race.field.push({ id: o.horse_id, name: o.horse, eff: +o.eff_draw || 0, pos: +o.position || 0, style: o.style, btn: +o.btn_lengths || 0 });
      }
    }
  }
  return (cache = [...races.values()].filter((r) => r.field.length));
}

const third = (eff, n) => (eff <= n / 3 ? 'low' : eff > (2 * n) / 3 ? 'high' : 'mid');
const goingMain = (g) => String(g || '').split('(')[0].trim().toLowerCase();

// Race code (Flat / Hurdle / Chase / NH-flat) from the race name, so each
// race is compared only with its own code. Must match results-archive's copy.
function raceCode(name) {
  const n = String(name || '').toLowerCase();
  if (/\bchase\b|steeple|point-to-point/.test(n)) return 'C';
  if (/\bhurdle\b/.test(n)) return 'H';
  if (/\b(nh flat|national hunt flat|bumper|flat race)\b/.test(n)) return 'B';
  return 'F';
}
const CODE_WORD = { H: 'hurdles', C: 'chases', B: 'NH flat' };

// Tally of runners: wins and top-3 finishes against their fair share.
function tally(list) {
  const t = { runners: 0, wins: 0, top3: 0, expWins: 0, expTop3: 0, varWins: 0, varTop3: 0 };
  for (const { h, n } of list) {
    const pw = 1 / n, p3 = Math.min(3, n) / n;
    t.runners++; t.expWins += pw; t.expTop3 += p3; t.varWins += pw * (1 - pw); t.varTop3 += p3 * (1 - p3);
    if (h.pos === 1) t.wins++;
    if (h.pos >= 1 && h.pos <= 3) t.top3++;
  }
  t.winAE = t.expWins ? t.wins / t.expWins : null;
  t.top3AE = t.expTop3 ? t.top3 / t.expTop3 : null;
  t.zTop3 = t.varTop3 ? (t.top3 - t.expTop3) / Math.sqrt(t.varTop3) : 0;
  t.zWins = t.varWins ? (t.wins - t.expWins) / Math.sqrt(t.varWins) : 0;
  return t;
}

const strength = (z) => (z >= 3 ? 'strong' : z >= 2 ? 'clear' : z >= 1.3 ? 'slight' : null);
const ordinal = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');

function drawStats(races, ctx) {
  const usable = races.filter((r) => r.runners >= MIN_DRAW_FIELD && r.field.every((h) => h.eff));
  if (!usable.length) return null;
  const by = { low: [], mid: [], high: [] };
  for (const r of usable) for (const h of r.field) by[third(h.eff, r.runners)].push({ h, n: r.runners });
  const groups = ['low', 'mid', 'high'].map((k) => ({ key: k, label: { low: 'Low', mid: 'Middle', high: 'High' }[k], ...tally(by[k]) }));
  const best = [...groups].sort((a, b) => b.zTop3 - a.zTop3)[0];
  const st = strength(best.zTop3);
  const name = { low: 'Low draws', mid: 'Middle draws', high: 'High draws' }[best.key];
  const verdict = st
    ? { strength: st, text: `${name} have had the edge`, detail: `${Math.round((best.top3AE - 1) * 100)}% more top-3 finishes than their fair share` +
        (st === 'slight' ? ' (could still be chance)' : '') }
    : { strength: 'none', text: 'No clear draw bias', detail: 'every third of the draw finishes in the first three about as often as it should' };

  // Stall by stall, from races of a similar size to today's.
  const n = ctx.runnersWithDraw || ctx.runners;
  const near = usable.filter((r) => Math.abs(r.runners - n) <= 2);
  const stalls = [];
  for (let s = 1; s <= n; s++) {
    const list = [];
    for (const r of near) for (const h of r.field) if (h.eff === s) list.push({ h, n: r.runners });
    stalls.push({ stall: s, ...tally(list) });
  }
  const today = (ctx.draws || []).map((d) => ({ ...d, group: d.eff ? third(d.eff, n) : null }));
  return { races: usable.length, groups, verdict, stalls, nearRaces: near.length, fieldSize: n, today };
}

function paceStats(races, all, ctx) {
  const withStyle = (rs) => {
    const by = { led: [], prominent: [], mid: [], rear: [] };
    for (const r of rs) for (const h of r.field) if (by[h.style]) by[h.style].push({ h, n: r.runners });
    return by;
  };
  const here = withStyle(races);
  // Baseline: the same surface and a similar trip (±1f) at every course.
  const base = withStyle(all.filter((r) => r.surface === ctx.surface && Math.abs(r.yards - ctx.yards) <= 220));
  const total = Object.values(here).reduce((a, l) => a + l.length, 0);
  if (total < 30) return null;
  const groups = Object.keys(here).map((k) => {
    const t = tally(here[k]), b = tally(base[k]);
    return { key: k, label: STYLE_LABEL[k], share: here[k].length / total, ...t, baseWinAE: b.winAE, baseTop3AE: b.top3AE };
  });
  // Front-runners (led or prominent) here against the same trip elsewhere.
  const front = tally([...here.led, ...here.prominent]);
  const frontBase = tally([...base.led, ...base.prominent]);
  const ratio = front.winAE && frontBase.winAE ? front.winAE / frontBase.winAE : 1;
  // How surprising: wins here against what the baseline rate would give.
  const exp = front.expWins * (frontBase.winAE || 1);
  const z = exp ? (front.wins - exp) / Math.sqrt(exp) : 0;
  const st = strength(Math.abs(z));
  let verdict;
  if (st && ratio > 1) verdict = { strength: st, text: 'Suits horses who race up with the pace', detail: `front-runners win ${ratio.toFixed(1)}× as often as they do over this trip elsewhere` };
  else if (st && ratio < 1) verdict = { strength: st, text: 'Suits horses who come from behind', detail: `front-runners win only ${(ratio * 100).toFixed(0)}% as often as they do over this trip elsewhere` };
  else verdict = { strength: 'none', text: 'No unusual pace bias', detail: 'front-runners do about as well here as over this trip elsewhere' };
  return { groups, verdict, front, frontBase };
}

// A trip in yards as a race-card label: "6f", "7f 36y", "1m", "1m 142y".
function distLabel(yards) {
  const mi = Math.floor(yards / 1760), r = yards - mi * 1760;
  const f = Math.floor(r / 220), y = r - f * 220;
  const parts = [];
  if (mi) parts.push(mi + 'm');
  if (f) parts.push(f + 'f');
  if (y) parts.push(y + 'y');
  return parts.length ? parts.join(' ') : '0f';
}
const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// Guide winning times at nearby trips over the same course and surface: the
// course's own distances from two furlongs shorter to two longer than today's,
// each with its median winning time over all goings. Lets a 7f race show the
// going rate at the course's 5f, 6f, 7f, 1m and so on. Races are bucketed to
// the nearest furlong (so tiny rail-move differences in a turf trip group
// together) but each row is labelled with the bucket's real median distance,
// since a course's "1 mile" is often a few yards over (e.g. Wolverhampton's
// 1m 142y). `courseRaces` is every comparable-surface race at the course.
function nearbyTimeGuide(courseRaces, ctx) {
  const timed = courseRaces.filter((r) => r.time && r.yards > 0);
  if (!timed.length) return null;
  const todayF = Math.round(ctx.yards / 220);
  const out = [];
  for (let f = todayF - 2; f <= todayF + 2; f++) {
    if (f < 1) continue;
    const bucket = timed.filter((r) => Math.round(r.yards / 220) === f);
    if (!bucket.length) continue;
    out.push({ furlongs: f, yards: median(bucket.map((r) => r.yards)),
      label: distLabel(median(bucket.map((r) => r.yards))),
      median: median(bucket.map((r) => r.time)), races: bucket.length, isToday: f === todayF });
  }
  // Only worth showing when there is at least one neighbour beyond today's trip.
  return out.length > 1 ? out : null;
}

function timeStats(races, ctx, courseRaces) {
  const timed = races.filter((r) => r.time);
  if (!timed.length) return null;
  const g = goingMain(ctx.going);
  const same = timed.filter((r) => goingMain(r.going) === g);
  const use = same.length >= 5 ? same : timed;
  const ts = use.map((r) => r.time).sort((a, b) => a - b);
  const med = ts[Math.floor(ts.length / 2)];
  const fastest = use.reduce((a, r) => (r.time < a.time ? r : a));
  const cls = use.filter((r) => String(r.cls) === String(ctx.raceClass)).map((r) => r.time).sort((a, b) => a - b);
  return { going: same.length >= 5 ? ctx.going : 'all goings', races: use.length, median: med,
    fastest: { time: fastest.time, date: fastest.date, winner: (fastest.field.find((h) => h.pos === 1) || {}).name },
    classMedian: cls.length >= 5 ? cls[Math.floor(cls.length / 2)] : null, classRaces: cls.length,
    nearby: nearbyTimeGuide(courseRaces || races, ctx) };
}

// Standard/"par" winning time for a course + surface + trip, as the median
// winning time of comparable archive races (same course and surface, trip
// within `tol` yards). Used to label each past run on a race page as so many
// seconds faster or slower than a typical winner there. Returns null when the
// archive has fewer than `min` comparable races. Indexed once, then O(1)-ish.
let parIndex = null;
function buildParIndex() {
  if (parIndex) return parIndex;
  parIndex = new Map();
  for (const r of loadArchive()) {
    if (r.time == null) continue;
    // Par times label flat runs only (sl-render's runParDelta); jumps winning
    // times are much slower, so they must not enter the flat par.
    if (r.code !== 'F') continue;
    const k = r.course + '\u0001' + r.surface;
    let a = parIndex.get(k);
    if (!a) parIndex.set(k, (a = []));
    a.push({ yards: r.yards, time: r.time });
  }
  return parIndex;
}
function parTime(course, surface, yards, tol = 15, min = 5) {
  if (!course || !surface || !(yards > 0)) return null;
  const a = buildParIndex().get(course + '\u0001' + surface);
  if (!a) return null;
  const ts = [];
  for (const x of a) if (Math.abs(x.yards - yards) <= tol) ts.push(x.time);
  if (ts.length < min) return null;
  ts.sort((p, q) => p - q);
  return ts[Math.floor(ts.length / 2)];
}

function cdForm(races, ctx) {
  const ids = new Map((ctx.field || []).map((h) => [String(h.id), h.name]));
  const by = new Map();
  for (const r of races) for (const h of r.field) {
    if (!ids.has(String(h.id))) continue;
    const e = by.get(h.id) || { name: ids.get(String(h.id)), runs: [] };
    e.runs.push({ date: r.date, pos: h.pos, runners: r.runners, btn: h.btn, going: r.going });
    by.set(h.id, e);
  }
  return [...by.values()].map((e) => ({ ...e, runs: e.runs.sort((a, b) => b.date.localeCompare(a.date)),
    wins: e.runs.filter((x) => x.pos === 1).length })).sort((a, b) => b.wins - a.wins || b.runs.length - a.runs.length);
}

function forRace(ctx) {
  if (!ctx) return null;
  const code = raceCode(ctx.raceName);
  const isFlat = code === 'F';
  // Flat races need stalls for the draw analysis. Jumps races have none, but
  // still get pace, winning times and course-and-distance form.
  if (isFlat && !ctx.runnersWithDraw) return null;
  // Only results from before the race day, so an older page doesn't count its
  // own race, and only the same code: flat with flat, hurdles with hurdles,
  // chases with chases, so winning times and pace compare like with like.
  const all = loadArchive().filter((r) => (!ctx.date || r.date < ctx.date) && r.code === code);
  if (!all.length) return null;
  const c = { ...ctx, surface: surf(ctx.surface), yards: ctx.yards };
  // Same course and surface, at any trip — for the nearby-distance time guide.
  const courseRaces = all.filter((r) => r.course === ctx.course && r.surface === c.surface);
  const races = courseRaces.filter((r) => Math.abs(r.yards - c.yards) <= 15);
  if (!races.length) return { races: 0, course: ctx.course, distance: ctx.distance, code };
  const dates = races.map((r) => r.date).sort();
  return {
    course: ctx.course, distance: ctx.distance, surface: c.surface, code, races: races.length, from: dates[0], to: dates[dates.length - 1],
    archiveFrom: all.reduce((a, r) => (r.date < a ? r.date : a), '9999'),
    draw: isFlat ? drawStats(races, c) : null,
    pace: paceStats(races, all, c),
    times: timeStats(races, c, courseRaces),
    cd: cdForm(races, c),
  };
}

// ---- HTML panel for the race page -------------------------------------

const fmtTime = (t) => { if (t == null) return '-'; const m = Math.floor(t / 60); return (m ? m + 'm ' : '') + (t - m * 60).toFixed(2) + 's'; };
const pct = (x) => (x * 100).toFixed(0) + '%';
const edge = (ae) => (ae == null ? '–' : (ae >= 1 ? '+' : '−') + Math.abs(Math.round((ae - 1) * 100)) + '%');
const monthYear = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const shortDate = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
// Colour class for an edge: only when the sample says something.
const edgeCls = (ae, z) => (ae == null || Math.abs(z) < 1.3 ? 'e0' : ae > 1 ? 'eplus' : 'eminus');
const VERDICT_WORD = { strong: 'Strong evidence', clear: 'Clear evidence', slight: 'Weak evidence', none: 'Nothing notable' };

function verdictHtml(v, esc) {
  return `<div class="ins-verdict ins-${v.strength}"><span class="ins-badge">${esc(VERDICT_WORD[v.strength])}</span>` +
    `<strong>${esc(v.text)}</strong><span class="ins-detail">${esc(v.detail)}</span></div>`;
}

function drawCard(d, esc) {
  if (!d) return '';
  const rows = d.groups.map((g) => `<tr><td>${esc(g.label)}</td><td class="n sm-hide">${g.runners}</td>` +
    `<td class="n">${pct(g.wins / g.runners)} <span class="fair">/ ${pct(g.expWins / g.runners)}</span></td>` +
    `<td class="n">${pct(g.top3 / g.runners)} <span class="fair">/ ${pct(g.expTop3 / g.runners)}</span></td>` +
    `<td class="n ${edgeCls(g.top3AE, g.zTop3)}">${edge(g.top3AE)}</td></tr>`).join('');
  const byStall = new Map();
  for (const t of d.today) if (t.eff) byStall.set(t.eff, [...(byStall.get(t.eff) || []), t]);
  const cap = 0.4; // bars run to ±40% (a full bar means 40%+ above or below fair share)
  const strip = d.nearRaces >= 10 ? `<div class="ins-strip-head">Stall by stall, from ${d.nearRaces} races with ${Math.max(MIN_DRAW_FIELD, d.fieldSize - 2)}–${d.fieldSize + 2} runners (top-3 finishes vs fair share)</div>
      <div class="ins-strip">${d.stalls.map((s) => {
        const e = s.top3AE == null ? 0 : Math.max(-cap, Math.min(cap, s.top3AE - 1));
        const h = Math.round(Math.abs(e) / cap * 100);
        // The box is the s-th stall in use, which is what its bar measures.
        // Today's horse in it is named with its real racecard draw, which is
        // higher than s when non-runners were drawn inside it.
        const todays = byStall.get(s.stall) || [];
        const who = todays.map((t) => `${esc(t.name)} (${t.draw})`).join(', ');
        const tip = `${ordinal(s.stall)} stall in use: ${s.top3} top-3 from ${s.runners} runners (fair share ${s.expTop3.toFixed(1)}), ${s.wins} wins` +
          (todays.length ? ` — today: ${todays.map((t) => `${t.name}, drawn ${t.draw}`).join('; ')}` : '');
        return `<div class="ins-stall" title="${esc(tip)}"><div class="ins-bar-up">${e > 0 ? `<i class="${edgeCls(s.top3AE, s.zTop3)}" style="height:${h}%"></i>` : ''}</div>` +
          `<div class="ins-bar-dn">${e < 0 ? `<i class="${edgeCls(s.top3AE, s.zTop3)}" style="height:${h}%"></i>` : ''}</div>` +
          `<div class="ins-stall-n">${s.stall}</div><div class="ins-stall-who">${who}</div></div>`;
      }).join('')}</div>` : '';
  const todayLine = d.today.length ? `<p class="ins-today"><span>Today:</span> ${['low', 'mid', 'high'].map((k) => {
    const hs = d.today.filter((t) => t.group === k);
    return hs.length ? `<b>${{ low: 'Low', mid: 'Middle', high: 'High' }[k]}</b> ${hs.map((t) => `${esc(t.name)} (${t.draw})`).join(', ')}` : '';
  }).filter(Boolean).join(' · ')}</p>` : '';
  return `<div class="ins-card"><h3>Draw</h3>${verdictHtml(d.verdict, esc)}
    <div class="tablewrap"><table class="ins-t"><thead><tr><th>Draw third</th><th class="n sm-hide">Runners</th><th class="n">Won <span class="fair">/ fair</span></th><th class="n">Top 3 <span class="fair">/ fair</span></th><th class="n">Edge</th></tr></thead><tbody>${rows}</tbody></table></div>
    ${todayLine}${strip}
    <p class="ins-foot">${d.races} races with ${MIN_DRAW_FIELD}+ runners. Low = the inside stalls. Draw counts stalls in use, so a horse in stall 9 with two non-runners drawn inside it counts as 7th. The strip is numbered the same way; each of today's runners is shown with its real draw in brackets.</p></div>`;
}

function paceCard(p, esc) {
  if (!p) return '';
  const rows = p.groups.map((g) => `<tr><td>${esc(g.label)}</td><td class="n">${pct(g.share)}</td>` +
    `<td class="n">${pct(g.runners ? g.wins / g.runners : 0)}</td>` +
    `<td class="n">${g.winAE == null ? '–' : g.winAE.toFixed(1) + '×'}</td>` +
    `<td class="n fair">${g.baseWinAE == null ? '–' : g.baseWinAE.toFixed(1) + '×'}</td></tr>`).join('');
  return `<div class="ins-card"><h3>Pace / running style</h3>${verdictHtml(p.verdict, esc)}
    <div class="tablewrap"><table class="ins-t"><thead><tr><th>Early position</th><th class="n">Share</th><th class="n">Won</th><th class="n">Wins vs fair</th><th class="n fair" title="The same, over this trip (±1f) at every course on this surface">Elsewhere</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="ins-foot">Early position is read from each runner's in-running comment. Front-runners win more than their share everywhere, so compare with the same trip (±1f) at every other course on this surface (last column). </p></div>`;
}

function timesCard(t, ctx, esc) {
  if (!t) return '';
  const nearby = (t.nearby && t.nearby.length > 1) ? `
    <div class="tablewrap"><table class="ins-t ins-near"><thead><tr><th>Distance</th><th class="n">Typical winner</th><th class="n sm-hide">Races</th></tr></thead><tbody>${
      t.nearby.map((d) => `<tr${d.isToday ? ' class="ins-near-today"' : ''}><td>${esc(d.label)}${d.isToday ? ' <span class="fair">today</span>' : ''}</td>` +
        `<td class="n">${fmtTime(d.median)}</td><td class="n sm-hide">${d.races}</td></tr>`).join('')
    }</tbody></table></div>
    <p class="ins-foot">Guide median winning time at nearby trips over this course and surface (all goings), to compare ${esc(ctx.distance)} with the distances either side.</p>` : '';
  return `<div class="ins-card"><h3>Winning times</h3>
    <dl class="ins-dl">
      <dt>Typical (median)</dt><dd><b>${fmtTime(t.median)}</b> <span class="fair">${t.races} races, ${esc(t.going)}</span></dd>
      ${t.classMedian != null ? `<dt>Class ${esc(ctx.raceClass)} median</dt><dd><b>${fmtTime(t.classMedian)}</b> <span class="fair">${t.classRaces} races</span></dd>` : ''}
      <dt>Fastest</dt><dd><b>${fmtTime(t.fastest.time)}</b> <span class="fair">${esc(t.fastest.winner || '')}, ${shortDate(t.fastest.date)}</span></dd>
    </dl>${nearby}</div>`;
}

function cdCard(cd, esc) {
  const body = cd.length
    ? '<ul class="ins-cd">' + cd.map((e) => `<li><b>${esc(e.name)}</b> ${e.wins ? `<span class="eplus">${e.wins} win${e.wins > 1 ? 's' : ''}</span> from` : '0 wins from'} ${e.runs.length}: ` +
        e.runs.slice(0, 6).map((r) => `<span title="${esc(shortDate(r.date) + ', ' + r.going + (r.pos > 1 ? ', beaten ' + r.btn.toFixed(1) + 'L' : ''))}">${r.pos || 'NF'}/${r.runners}</span>`).join(' ') + '</li>').join('') + '</ul>'
    : '<p class="ins-foot">None of today\'s runners has run over this course and trip in the archive.</p>';
  return `<div class="ins-card"><h3>Today's runners here</h3>${body}</div>`;
}

function insightsHtml(ins, ctx) {
  if (!ins || !ins.races) return '';
  const { htmlEsc: esc } = require('./sl-render.js');
  const surfaceTxt = ins.surface === 'aw' ? 'all-weather' : 'turf';
  const codeTxt = CODE_WORD[ins.code] ? ' ' + CODE_WORD[ins.code] : '';
  return `  <details class="insights" open>
    <summary><h2>Course insights</h2><span class="ins-sub">${esc(ins.course)} ${surfaceTxt}${codeTxt}, ${esc(ins.distance)} · ${ins.races} race${ins.races > 1 ? 's' : ''}, ${monthYear(ins.from)} – ${monthYear(ins.to)}</span></summary>
    ${ins.races < 15 ? '<p class="vf-note">Only a handful of races over this course and trip, so treat these as a rough guide.</p>' : ''}
    <div class="ins-grid">
      ${drawCard(ins.draw, esc)}
      ${paceCard(ins.pace, esc)}
      ${timesCard(ins.times, ctx, esc)}
      ${cdCard(ins.cd, esc)}
    </div>
  </details>`;
}

module.exports = { forRace, loadArchive, insightsHtml, parTime };
