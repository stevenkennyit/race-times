#!/usr/bin/env node
// Temporary: do the field-verification sources answer from this machine?
// Same honest User-Agent the scripts already use. Prints HTTP status, size,
// and whether the page has the data we would parse.
const UA = 'horse-agent/1.0 (personal race analysis; plain page fetch)';
const TARGETS = [
  ['IR racecard', 'https://www.irishracing.com/racecards/Sun-29th-Nov-2026/Carlisle/1240', /id="hxfrm1"/],
  ['IR card w/ NR', 'https://www.irishracing.com/racecards/Sat-28th-Nov-2026/Southwell/2030', /line-through/],
  ['IR day index', 'https://www.irishracing.com/racecards/Sun-29th-Nov-2026', /Carlisle/],
  ['SL racecard', 'https://www.sportinglife.com/racing/racecards/2026-11-29/x/racecard/950796/x', /__NEXT_DATA__/],
  ['SL result', 'https://www.sportinglife.com/racing/results/2026-11-28/x/950789/x', /__NEXT_DATA__/],
];
(async () => {
  for (const [label, url, has] of TARGETS) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA } });
      const text = await res.text();
      console.log(`${label.padEnd(14)} HTTP ${res.status} ${String(text.length).padStart(7)} bytes  data: ${has.test(text) ? 'yes' : 'no'}`);
    } catch (e) {
      console.log(`${label.padEnd(14)} ERROR ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, 700));
  }
})();
