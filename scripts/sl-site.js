#!/usr/bin/env node
// scripts/sl-site.js — rebuild the static site's index pages from data/.
//
//   docs/index.html               home: every race day, newest first
//   docs/<date>/index.html        race day: each meeting's races, linked
//                                 to the analysis page where one exists
//   docs/<date>/<course-HHMM>.html  single race (written by race.js)
//
// The race-day manifest is data/<date>/day.json, which race.js keeps up to
// date. This script makes no network requests.
//
//   node scripts/sl-site.js

const fs = require('fs');
const path = require('path');
const { htmlDoc, crumbsHtml, htmlEsc, meetingTrainerEntries, buildTrainersPanel } = require('./sl-render.js');

// Per-meeting trainer entries line: trainers with a lone runner (the "trying"
// signal) and those with several. Empty when no entrants are recorded yet
// (days archived before the feature, or a meeting not yet analysed).
function trainerSummary(day, course) {
  const te = meetingTrainerEntries(day, course);
  if (!te.size) return '';
  const all = [...te.values()];
  const singles = all.filter((t) => t.runners.length === 1).map((t) => t.name).sort((a, b) => a.localeCompare(b));
  const multi = all.filter((t) => t.runners.length > 1).sort((a, b) => b.runners.length - a.runners.length || a.name.localeCompare(b.name));
  const parts = [];
  if (singles.length) parts.push(`<b>Lone runner</b> <span title="One runner at the meeting — likelier a sincere try">(${singles.length})</span>: ` + singles.map(htmlEsc).join(', '));
  if (multi.length) parts.push(`<b>Several</b>: ` + multi.map((t) => `${htmlEsc(t.name)} (${t.runners.length})`).join(', '));
  if (!parts.length) return '';
  return `  <p class="idx-trainers">${parts.join(' · ')}</p>`;
}

// Field-check status for the race-day table (full text on hover).
const FIELD_SHORT = { confirmed: '✓ Result', checked: '✓ Checked', mismatch: '⚠ Mismatch', unchecked: '? Not cross-checked' };
function fieldCell(p) {
  const v = p && p.verify;
  if (!v) return '<td data-label="Field"></td>';
  return `<td class="vf vf-${htmlEsc(v.status)}" data-label="Field" title="${htmlEsc(v.text || '')}">${htmlEsc(FIELD_SHORT[v.status] || v.status)}</td>`;
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Short day label for the prev/next-day nav, e.g. "Tue 8 Dec".
function shortDay(iso) {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
  });
}

// Prev (earlier) / next (later) day links + a link back to all days.
function dayNav(nav) {
  if (!nav) return '';
  const prev = nav.prev
    ? `<a class="prev" href="../${nav.prev.date}/index.html" rel="prev">← ${htmlEsc(shortDay(nav.prev.date))}</a>`
    : '<span class="nolink">← Earlier</span>';
  const next = nav.next
    ? `<a class="next" href="../${nav.next.date}/index.html" rel="next">${htmlEsc(shortDay(nav.next.date))} →</a>`
    : '<span class="nolink">Later →</span>';
  return `  <nav class="daynav">${prev}<span class="spacer"></span><a class="home" href="../index.html">All days</a><span class="spacer"></span>${next}</nav>`;
}

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const DOCS = path.join(ROOT, 'docs');
const SITE_TITLE = 'Race times';

function longDate(iso) {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
}

function readDays() {
  if (!fs.existsSync(DATA)) return [];
  return fs.readdirSync(DATA)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && fs.existsSync(path.join(DATA, d, 'day.json')))
    .sort().reverse()
    .map((d) => JSON.parse(fs.readFileSync(path.join(DATA, d, 'day.json'), 'utf8')));
}

function dayPage(day, nav) {
  const pages = day.pages || {};
  const courses = Object.keys(day.meetings || {}).sort();
  const countsFor = (m) => {
    const total = (m.races || []).length;
    const done = (m.races || []).filter((r) => pages[String(r.id)]).length;
    return { total, done };
  };
  // Sticky jump-nav across meetings (only worth it with more than one).
  const meetnav = courses.length > 1 ? '  <nav class="meetnav">' + courses.map((course) => {
    const { total, done } = countsFor(day.meetings[course]);
    const n = total && done < total ? `${done}/${total}` : String(total);
    return `<a href="#m-${slug(course)}">${htmlEsc(course)} <span class="n" title="${done} of ${total} analysed">${n}</span></a>`;
  }).join('') + '</nav>' : '';
  const sections = courses.map((course) => {
    const m = day.meetings[course];
    const rows = (m.races || []).slice().sort((a, b) => a.time.localeCompare(b.time)).map((r) => {
      const p = pages[String(r.id)];
      const runners = p ? `${p.runners}${p.nonRunners && p.nonRunners.length ? ` <span title="${htmlEsc(p.nonRunners.join(', '))}">(${p.nonRunners.length} NR)</span>` : ''}` : htmlEsc(r.declared ?? '');
      const type = `${htmlEsc(r.raceClass ? 'C' + r.raceClass : '')}${r.handicap ? ' Hcp' : ''}`;
      const name = p ? `<a href="${htmlEsc(p.file)}">${htmlEsc(r.name)}</a>` : htmlEsc(r.name);
      return `<tr class="${p ? '' : 'off'}">` +
        `<td class="tm" data-label="Time">${htmlEsc(r.time)}</td>` +
        `<td class="rc wrap" data-label="Race">${name}</td>` +
        `<td data-label="Dist">${htmlEsc(r.distance)}</td>` +
        `<td data-label="Type">${type}</td>` +
        `<td class="num" data-label="Runners">${runners}</td>` +
        `<td data-label="Winning time">${htmlEsc(r.winningTime || '')}</td>` +
        fieldCell(p) +
        `<td class="go">${p ? `<a href="${htmlEsc(p.file)}">Analysis →</a>` : '<span class="notyet">Not analysed</span>'}</td>` +
        '</tr>';
    }).join('\n');
    const { total, done } = countsFor(m);
    return `  <h2 id="m-${slug(course)}" class="meeting">${htmlEsc(course)}<span class="sub">${htmlEsc(m.going || '')} · ${done} of ${total} races analysed</span></h2>
${trainerSummary(day, course)}
  <div class="tablewrap idxwrap"><table class="idx">
    <thead><tr><th>Time</th><th>Race</th><th>Dist</th><th>Type</th><th class="num">Runners</th><th>Winning time</th><th title="Is the analysed field the one that runs?">Field</th><th></th></tr></thead>
    <tbody>
${rows}
    </tbody>
  </table></div>
${buildTrainersPanel(day, course)}`;
  }).join('\n');

  const title = longDate(day.date);
  const dnav = dayNav(nav);
  const body = [
    '<main>',
    crumbsHtml([{ href: '../index.html', label: SITE_TITLE }, { label: title }]),
    `  <h1>${htmlEsc(title)}</h1>`,
    `  <p class="lede">Races with an analysis page show each runner's recent runs ranked by finishing time. Greyed-out races haven't been run through the script.</p>`,
    dnav,
    meetnav,
    sections,
    dnav,
    '</main>',
  ].join('\n');
  return htmlDoc({ title: `${title} · ${SITE_TITLE}`, body });
}

// Today's date in UK/Irish racing time, as YYYY-MM-DD.
function ukToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
}

// Home page: Upcoming (today and later, soonest first) and Ran (newest
// first). The split is done at build time and redone in the browser with
// the viewer's own date, so a page built yesterday still sorts correctly.
function homePage(days) {
  const card = (day) => {
    const n = Object.keys(day.pages || {}).length;
    const courses = Object.keys(day.meetings || {}).sort().join(', ');
    return `    <a class="daycard" data-date="${day.date}" href="${day.date}/index.html"><div class="d">${htmlEsc(longDate(day.date))}</div>` +
      `<div class="m">${htmlEsc(courses)} · ${n} race${n === 1 ? '' : 's'} analysed</div></a>`;
  };
  const today = ukToday();
  const upcoming = days.filter((d) => d.date >= today).sort((a, b) => a.date.localeCompare(b.date));
  const ran = days.filter((d) => d.date < today).sort((a, b) => b.date.localeCompare(a.date));
  const section = (id, title, list, empty) => [
    `  <section id="${id}">`,
    `  <h2>${title}<span class="sub" data-count>${list.length}</span></h2>`,
    `  <div class="daylist">\n${list.map(card).join('\n')}\n  </div>`,
    `  <p class="empty"${list.length ? ' hidden' : ''}>${empty}</p>`,
    '  </section>',
  ].join('\n');
  const script = `<script>
(function(){
  var today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  var cards = Array.prototype.slice.call(document.querySelectorAll('.daycard'));
  function fill(id, list){
    var sec = document.getElementById(id), box = sec.querySelector('.daylist');
    list.forEach(function(c){ box.appendChild(c); });
    sec.querySelector('[data-count]').textContent = list.length;
    sec.querySelector('.empty').hidden = list.length > 0;
  }
  var up = cards.filter(function(c){ return c.dataset.date >= today; }).sort(function(a,b){ return a.dataset.date < b.dataset.date ? -1 : 1; });
  var ran = cards.filter(function(c){ return c.dataset.date < today; }).sort(function(a,b){ return a.dataset.date < b.dataset.date ? 1 : -1; });
  fill('upcoming', up); fill('ran', ran);
})();
</script>`;
  const body = [
    '<main>',
    `  <h1>${SITE_TITLE}</h1>`,
    `  <p class="lede">Each runner's recent form, ranked by finishing time. Times come from IrishRacing.com where it has them (Irish races); otherwise they are estimated from the winner's time and the distance beaten.</p>`,
    section('upcoming', 'Upcoming', upcoming, 'No upcoming race days analysed yet.'),
    section('ran', 'Ran', ran, 'No past race days yet.'),
    '</main>',
    script,
  ].join('\n');
  return htmlDoc({ title: SITE_TITLE, body });
}

function buildSite() {
  const days = readDays();
  fs.mkdirSync(DOCS, { recursive: true });
  // .nojekyll: serve files as-is on GitHub Pages.
  fs.writeFileSync(path.join(DOCS, '.nojekyll'), '');
  // days is newest-first, so the chronologically earlier day is the next
  // entry and the later day the previous one.
  for (let i = 0; i < days.length; i++) {
    const day = days[i];
    const nav = { prev: days[i + 1] || null, next: days[i - 1] || null };
    fs.mkdirSync(path.join(DOCS, day.date), { recursive: true });
    fs.writeFileSync(path.join(DOCS, day.date, 'index.html'), dayPage(day, nav));
  }
  fs.writeFileSync(path.join(DOCS, 'index.html'), homePage(days));
  console.log(`site: ${days.length} day${days.length === 1 ? '' : 's'}, ${days.reduce((a, d) => a + Object.keys(d.pages || {}).length, 0)} race pages -> ${path.relative(process.cwd(), DOCS) || '.'}`);
}

module.exports = { buildSite, ROOT, DATA, DOCS, SITE_TITLE, longDate };

if (require.main === module) buildSite();
