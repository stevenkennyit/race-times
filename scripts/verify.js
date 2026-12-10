#!/usr/bin/env node
// scripts/verify.js — is a race page's field (the horses it analysed) the
// field that actually runs? Racing Post blocks automated requests from
// cloud servers, so the independent check is IrishRacing.com's racecard
// (UK and Irish meetings; non-runners struck through). After the race,
// Sporting Life's official result is the final word.
//
//   node scripts/verify.js YYYY-MM-DD:slRaceId [--field "A,B,C"]
//
// Library: verifyRace({ date, raceId, field }) resolves to
//   { status, source, at, checked, missing, extra, irMissing, irExtra,
//     fieldChanged, slField, note }
// where status is one of
//   confirmed  the official result's runners match the analysed field
//   checked    SL's card and IrishRacing's card both match the analysed field
//   mismatch   a source disagrees (missing/extra name the horses)
//   unchecked  no independent source could be read (note says why)
// and fieldChanged means Sporting Life's own runners (card, or result once
// official) now differ from the analysed field: re-analyse the race.

const SL = 'https://www.sportinglife.com';
const IR = 'https://www.irishracing.com';
const UA = 'horse-agent/1.0 (personal race analysis; plain page fetch)';

const cache = new Map();
async function getText(url) {
  if (cache.has(url)) return cache.get(url);
  const p = (async () => {
    for (let i = 0; i < 3; i++) {
      try {
        const res = await fetch(url, { headers: { 'User-Agent': UA } });
        if (res.ok) return await res.text();
        if (res.status === 404) return '';
      } catch (e) { /* retry */ }
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
    return null; // unreachable
  })();
  cache.set(url, p);
  return p;
}
async function slData(path) {
  const html = await getText(SL + path);
  if (!html) return null;
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  return m ? JSON.parse(m[1]).props.pageProps : null;
}

// Names compared without country suffix, case, spaces or punctuation.
const norm = (s) => String(s || '').replace(/\s*\([A-Z]{2,4}\)\s*$/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const decode = (s) => String(s).replace(/&#39;|&#039;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim();

// Sporting Life race times are UTC; IrishRacing's URLs use local time.
function localHHMM(date, hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return '';
  const d = new Date(`${date}T${m[1].padStart(2, '0')}:${m[2]}:00Z`);
  return d.toLocaleTimeString('en-GB', { timeZone: 'Europe/Dublin', hour: '2-digit', minute: '2-digit', hour12: false }).replace(':', '');
}
function irDay(iso) {
  const d = new Date(iso + 'T12:00:00Z');
  const day = d.getUTCDate();
  const suf = (day % 100 >= 11 && day % 100 <= 13) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[day % 10] || 'th');
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()]}-${day}${suf}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

// Sporting Life's racecard: who SL says is running now.
async function slCard(date, raceId) {
  const d = await slData(`/racing/racecards/${date}/x/racecard/${raceId}/x`);
  if (!d || !d.race) return null;
  const r = d.race;
  return {
    course: r.race_summary.course_name,
    time: String(r.race_summary.time).slice(0, 5),
    stage: r.race_summary.race_stage,
    winningTime: r.race_summary.winning_time || '',
    runners: r.rides.filter((x) => x.ride_status === 'RUNNER').map((x) => x.horse.name),
    nonRunners: r.rides.filter((x) => x.ride_status !== 'RUNNER').map((x) => x.horse.name),
  };
}

// Sporting Life's result, once the race has a winning time.
async function slResult(date, raceId) {
  const d = await slData(`/racing/results/${date}/x/${raceId}/x`);
  if (!d || !d.race || !(d.race.race_summary && d.race.race_summary.winning_time)) return null;
  const rides = d.race.rides || [];
  // Everyone who started is RUNNER (fallers and pulled-up included); a horse
  // withdrawn at the start is WITHDRAWN, a non-runner NONRUNNER.
  return {
    ran: rides.filter((x) => x.ride_status === 'RUNNER').map((x) => x.horse.name),
    nonRunners: rides.filter((x) => x.ride_status !== 'RUNNER').map((x) => x.horse.name),
  };
}

// IrishRacing's racecard for the race: { runners, nonRunners, url } or a
// { note } saying why it couldn't be read.
async function irCard(date, course, slTime) {
  const day = irDay(date);
  const key = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  const index = await getText(`${IR}/racecards/${day}`);
  if (index == null) return { note: 'IrishRacing blocked automated access' };
  const slugs = [...new Set([...index.matchAll(new RegExp(`/racecards/${day}/([^"/'\\s]+)/\\d{4}`, 'g'))].map((m) => m[1]))];
  const want = key(course === 'Royal Ascot' ? 'Ascot' : course);
  const slug = slugs.find((s) => key(s) === want) || slugs.find((s) => key(s).startsWith(want) || want.startsWith(key(s)));
  if (!slug) return { note: `IrishRacing has no ${course} card for ${date}` };
  const times = [...new Set([...index.matchAll(new RegExp(`/racecards/${day}/${slug}/(\\d{4})`, 'g'))].map((m) => m[1]))];
  const toMin = (t) => +t.slice(0, 2) * 60 + +t.slice(2);
  const target = localHHMM(date, slTime);
  const best = times.sort((a, b) => Math.abs(toMin(a) - toMin(target)) - Math.abs(toMin(b) - toMin(target)))[0];
  if (!best || Math.abs(toMin(best) - toMin(target)) > 5) return { note: `IrishRacing has no ${course} race at ${target}` };
  const url = `${IR}/racecards/${day}/${slug}/${best}`;
  const html = await getText(url);
  if (!html) return { note: 'IrishRacing racecard blocked automated access' };
  const runners = [], nonRunners = [];
  // Each runner: <a id="hxfrmN" href="/horse/..." ...>...<strong>Name (GB)</strong></a>;
  // a non-runner's name is wrapped in a red line-through span.
  for (const m of html.matchAll(/<a id="hxfrm\d+"[^>]*>([\s\S]*?)<\/a>/g)) {
    const inner = m[1];
    const strongs = [...inner.matchAll(/<strong>([\s\S]*?)<\/strong>/g)];
    if (!strongs.length) continue;
    const last = strongs[strongs.length - 1][1];
    const name = decode(last.replace(/<[^>]+>/g, ''));
    if (!name) continue;
    (/line-through/.test(last) ? nonRunners : runners).push(name);
  }
  if (!runners.length) return { note: 'IrishRacing racecard had no runners listed' };
  return { runners, nonRunners, url };
}

// De-duplicate names that differ only in suffix or case (keeps the first).
const uniq = (names) => [...new Map(names.map((n) => [norm(n), n])).values()];

function diff(field, runners) {
  const f = new Map(field.map((n) => [norm(n), n]));
  const r = new Map(runners.map((n) => [norm(n), n]));
  return {
    missing: [...r.keys()].filter((k) => !f.has(k)).map((k) => r.get(k)),
    extra: [...f.keys()].filter((k) => !r.has(k)).map((k) => f.get(k)),
  };
}

async function verifyRace({ date, raceId, field }) {
  const at = new Date().toISOString();
  const out = { at, field: field.length, missing: [], extra: [], fieldChanged: false };
  const card = await slCard(date, raceId);
  if (!card) return { ...out, status: 'unchecked', source: '', note: 'Sporting Life racecard unreachable' };
  out.slField = card.runners;

  // After the race: the official result decides.
  if (card.winningTime) {
    const res = await slResult(date, raceId);
    if (res) {
      const d = diff(field, res.ran);
      const ok = !d.missing.length && !d.extra.length;
      return { ...out, ...d, status: ok ? 'confirmed' : 'mismatch', source: 'result', fieldChanged: !ok,
        note: ok ? '' : 'the official result differs from the analysed field' };
    }
  }

  // Before the race: SL's current card, then IrishRacing as the independent check.
  const sl = diff(field, card.runners);
  out.fieldChanged = sl.missing.length > 0 || sl.extra.length > 0;
  const ir = await irCard(date, card.course, card.time);
  if (!ir.runners) {
    return { ...out, ...sl, status: out.fieldChanged ? 'mismatch' : 'unchecked', source: out.fieldChanged ? 'Sporting Life' : '',
      note: out.fieldChanged ? 'Sporting Life\'s card has changed since the analysis' : ir.note };
  }
  const i = diff(field, ir.runners);
  const ok = !out.fieldChanged && !i.missing.length && !i.extra.length;
  return {
    ...out,
    status: ok ? 'checked' : 'mismatch',
    source: 'IrishRacing',
    url: ir.url,
    missing: uniq([...sl.missing, ...i.missing]),
    extra: uniq([...sl.extra, ...i.extra]),
    irMissing: i.missing, irExtra: i.extra,
    note: ok ? '' : out.fieldChanged ? 'Sporting Life\'s card has changed since the analysis' : 'IrishRacing disagrees with Sporting Life',
  };
}

// One line for logs and the page, e.g. "Field checked against IrishRacing".
function describe(v) {
  if (!v) return 'Field not cross-checked';
  const names = (a) => a && a.length ? a.join(', ') : '';
  switch (v.status) {
    case 'confirmed': return 'Field confirmed by the official result';
    case 'checked': return `Field checked against ${v.source}`;
    case 'mismatch': return `Field mismatch (${v.note})` +
      (v.missing.length ? `: not analysed ${names(v.missing)}` : '') +
      (v.extra.length ? `${v.missing.length ? ';' : ':'} not running ${names(v.extra)}` : '');
    default: return `Field not cross-checked against an independent source${v.note ? ` (${v.note})` : ''}`;
  }
}

module.exports = { verifyRace, describe, slCard, irCard, slResult, norm, localHHMM };

if (require.main === module) {
  (async () => {
    const arg = process.argv[2] || '';
    const m = arg.match(/^(\d{4}-\d{2}-\d{2}):(\d+)$/);
    if (!m) { console.error('usage: verify.js YYYY-MM-DD:slRaceId [--field "A,B,C"]'); process.exit(2); }
    const i = process.argv.indexOf('--field');
    let field = i > 0 ? process.argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean) : null;
    if (!field) { const c = await slCard(m[1], m[2]); field = c ? c.runners : []; }
    const v = await verifyRace({ date: m[1], raceId: m[2], field });
    console.log(describe(v));
    console.log(JSON.stringify(v, null, 2));
  })().catch((e) => { console.error('ERROR: ' + e.message); process.exit(1); });
}
