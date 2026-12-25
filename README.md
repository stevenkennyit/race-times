# sl-times

Node scripts that scrape Sporting Life's public pages (no login, no key),
compute each horse's finishing time for every recent run, and publish the
results as a small static site (GitHub Pages, from `docs/`).

## Layout

```
scripts/
  race.js        one command per race: times -> race page -> rebuild indexes
  day.js         a whole day: every UK & IRE race, or --refresh field checks + results
  verify.js      is the analysed field the one that runs? (SL, IrishRacing, result)
  merge-races.js combine per-race outputs from parallel CI jobs (analyse-races.yml)
  ci-commit.sh   commit + push from the workflows
  sl-times.js    past runs + times for a field, to CSV
  sl-render.js   CSV -> interactive race page (also shared page shell/styles)
  sl-site.js     rebuilds docs/index.html and docs/<date>/index.html
  sl.js          racecards, results, profiles on the command line
  serve.js       local preview of docs/ at http://localhost:8765/
  results-archive.js  UK & IRE flat and jumps results, one CSV per day, into archive/
  course-stats.js     course insights for a race page, from archive/
data/<date>/
  <course>-<HHMM>.csv   one CSV per analysed race (opens in Excel)
  day.json              the day's meetings, race lists, analysed races
archive/<year>/<date>.csv  every UK & IRE runner that day: code (F/H/C/B),
                        draw, finishing position, beaten lengths, SP, early position
docs/                   the published site (generated; don't hand-edit)
  index.html            home: every race day, newest first
  <date>/index.html     race day: each meeting's races, linked when analysed,
                        with prev/next-day links and a sticky meeting jump-nav,
                        and a per-meeting trainer line (lone runners, who are
                        likelier trying, and trainers with several);
                        the race table becomes a stack of cards on a phone
  <date>/<course>-<HHMM>.html   single race
```

## Everyday use

```bash
# Find race ids:
node scripts/sl.js meetings 2026-11-28 --uk

# Analyse one or more races (writes CSV + page, rebuilds home/day pages):
node scripts/race.js 2026-11-28:950800 2026-11-28:950801

# Re-render from the existing CSV, re-checking the field:
node scripts/race.js 2026-11-27:950757 --skip-times

# Redraw pages after a page design change (keeps the stored field check,
# fetch time and day.json as they are):
node scripts/race.js 2026-11-27:950757 --render-only

# Rebuild just the home and day pages:
node scripts/sl-site.js

# Preview locally, then open http://localhost:8765/
node scripts/serve.js
```

## Scheduled runs (GitHub Actions)

Two workflows commit to `main`, which republishes the site. Both can also be
run by hand from the repo's Actions tab ("Run workflow").

**Race day** (`.github/workflows/race-day.yml`), daily at 9am Irish time:

1. `plan`: lists today's UK & Irish races (`day.js --json`), split into flat
   and jumps meetings; the run's summary page shows them as a table. Races
   that already have a page are skipped (unless "force" is ticked).
2. `flat`, then `jumps`: each runs `analyse-races.yml`, which has one job per
   race (`race.js`, three at a time, each uploading its CSV and page), then
   `publish`: merges them (`merge-races.js`), rebuilds the index pages and
   commits. Flat meetings are published before jumps work starts. Publishing
   still runs if some races failed.

A meeting counts as flat if its going is all-weather (Standard/Slow) or most
of its races are flat by name (not hurdle, chase, NH flat, bumper or
"flat race"). GitHub delays, and at busy times drops, scheduled runs at the
start of the hour, so it runs at :07. Schedules are UTC only, so it fires
hourly 08:07–11:07 UTC and a run only goes ahead from 9am Dublin time; the
later runs are catch-ups if one was dropped (finished races are skipped, so
they normally do nothing). If no run has appeared by about 09:30, start one
from the Actions tab.
Run by hand, it takes a date and/or a comma-separated list of courses. For a
test run, set "max races" (e.g. 1) and untick "commit": everything runs,
including the merge and site rebuild, but nothing is committed. Tick "force"
to re-analyse races that already have a page (a fresh fetch that overwrites
the CSV and page) — use it to re-pull a card after big field changes, e.g.
a card analysed the day before. Without it, already-analysed races are
skipped.

**Results** (`.github/workflows/results.yml`), every 30 min 11:07–22:37
UTC: `day.js --refresh` re-checks the field of every race within 3 hours of
the off, and of races that are over but not yet confirmed by the official
result (see "Field checks" below). A race whose field changed is
re-analysed in full; one whose result came in or whose status changed is
re-rendered, which also fills in the race-day page's winning times.
Commits nothing when nothing changed.

UK time is UTC in winter and an hour ahead in summer. The two workflows share
a concurrency group, so only one writes to `main` at a time.

The same thing locally:

```bash
node scripts/day.js today --dry-run                      # list what it would do
node scripts/day.js today                                # all UK & IRE races, flat first
node scripts/day.js 2026-11-29 --courses "Carlisle,Fairyhouse"
node scripts/day.js 2026-12-26 --force                   # re-pull a card, overwriting done races
node scripts/day.js today --refresh                      # field checks + winning times
node scripts/verify.js 2026-11-29:950796                 # check one race's field
```

## Course insights

Each race page opens with a "Course insights" panel, worked out from every
UK & Irish race in `archive/` of the same code (flat, hurdle, chase or NH
flat) over the same course, surface (all-weather or turf) and trip (within
15 yards), before the race date:

- **Draw** (flat only): the field split into thirds by stall (counting only
  the stalls in use, so non-runners don't shift anyone), with win and top-3
  rates against each third's fair share, a stall-by-stall chart from races
  of a similar size, and where today's runners are drawn.
- **Pace**: how often horses that led, raced prominently, in mid-division
  or at the rear won, against the same trip at every other course (early
  position is read from the in-running comment).
- **Winning times**: the median and fastest winning time on today's going,
  and the median for today's class, plus a guide to the median winning time
  at the course's nearby trips (up to two furlongs either side of today's,
  so a 7f race also shows 5f, 6f, 1m and so on).
- **Today's runners here**: each runner's earlier runs over the course and
  trip.

Each verdict is labelled by how likely it is to be more than chance:
strong, clear or weak evidence, or nothing notable. Jumps races get the
same panel minus the Draw card (no stalls); their pace, times and
course-and-distance form are compared only with races of the same code.
The archive built jumps results only from Dec 2026, so jumps panels fill
in as that history accrues (no backfill of older jumps results).

**Results archive**: the Results workflow also archives the last four days
on every run (days already archived are skipped without fetching).
`.github/workflows/archive.yml` does the same daily at 07:37 Irish time, and
can be run by hand with a date range for a backfill. Locally:

```bash
node scripts/results-archive.js 2024-12-01 2026-11-30   # backfill a range
node scripts/results-archive.js recent                  # the last four days
node scripts/results-archive.js 2024-12-01 2026-11-30 --add-missing  # fetch only races a day's file lacks
```

Files written before the archive gained jumps (no `code` column) are
flat-only. `--add-missing` upgrades such a file in place (its rows are all
flat, so they take code `F`) and then appends only the races it is missing —
so it backfills the jumps races into days already archived without
re-fetching the flat ones. The "Results archive" workflow passes
`--add-missing` whenever it is run by hand with a date range.

## Publishing (GitHub Pages)

Commit and push, then on GitHub: Settings → Pages → Build and deployment →
Source "Deploy from a branch", Branch `main`, folder `/docs`. The site is
at `https://<user>.github.io/<repo>/`. Pages sites are public even when the
repo is private (on paid plans), so everything in `docs/` is visible to anyone.

## Requirements

Node.js 18 or newer. `fetch` is built in; there are no npm dependencies.

```bash
node --version   # must be >= 18
```

## Scripts in detail

### `sl.js` — racecards, results, profiles

```bash
# Meetings for a date (UK/Ireland only):
node scripts/sl.js meetings 2026-11-27 --uk

# One race card (the Horse column includes the SL horse id):
node scripts/sl.js card 2026-11-27 950489

# Full result once a race has run:
node scripts/sl.js result 2026-11-27 950489

# One horse's career, one line per past run:
node scripts/sl.js profile 1207109 --on 2026-11-27

# A whole card + every runner's full profile to a Markdown file:
node scripts/sl.js pack 2026-11-27 950489 --out newbury-1500.md
```

### `sl-times.js` — estimated finishing times (CSV)

```bash
# Most common: --verify auto-populates the field from SL and cross-checks
# against Racing Post, then writes a CSV sorted by inferred time ascending.
node scripts/sl-times.js --verify 2026-11-27:950489 --n 6 --out newbury-1500.csv

# Or pass horse IDs explicitly:
node scripts/sl-times.js 1207109 1191706 1119345 --n 6 --out horses.csv
```

CSV columns (relevant ones):

```
horse_id, horse_name, date, course, course_code, race_type,
distance, distance_yards, going, going_code, class, handicap,
position, field_size, btn_winner_lengths,
winner_time_sec, inferred__time_sec, est_horse_time_sec,
winner_time_str, est_horse_time_str,
official_rating, weight_lb, weight_st, jockey, race_id, race_name, note
```

- `inferred__time_sec` is an **Excel formula** (`=P2+O2/6` for Flat/Bumper,
  `/5` for Hurdle, `/4` for Chase). Click it in Excel to see the derivation
  and tweak the divisor per row if you want.
- `est_horse_time_sec` is the precomputed numeric copy for tools that
  don't evaluate formulas.
- `weight_lb` is the weight **carried**, in total pounds (integer,
  Excel-safe); `weight_st` is the same as "11st 7" (no hyphen, so Excel
  doesn't read it as a date). Sporting Life's own weight is the weight
  allotted *before* the jockey's claim, so the script computes
  carried = SL weight − `claim_lb` + `overweight_lb`. The claim comes from
  the SL result page; overweight comes from IrishRacing (SL has no
  overweight field). If IrishRacing's carried weight disagrees, `note` says so.
- `claim_lb`, `overweight_lb`, `ir_time_sec` are appended after `note` so
  the formula column letters (O, P) don't move.
- `ir_time_sec` is the horse's own finishing time from IrishRacing.com,
  available for Irish races (turf and AW). UK races are blank. Prefer it over
  `est_horse_time_sec` when present, especially for horses beaten a long
  way, where the lengths-to-seconds estimate drifts by 0.2–1.7s.
- Rows are sorted globally by inferred time ascending (fastest first);
  DNF rows sink to the bottom.

### `sl-render.js` — turn a CSV into an interactive HTML page

```bash
# The --race flag pulls the race header (course, time, distance, going,
# runners/NR) and enables the "<trip> or further" and "Near today ±2f" distance chips.
node scripts/sl-render.js newbury-1500.csv --race 2026-11-27:950489 --out newbury-1500.html
```

The page has:
- Text search across horse / course / jockey / race name
- Chip filters: Code (F/H/C/B), Going (Fast/Good/Soft/Standard),
  Distance (bands by trip to the nearest furlong: 5-6f, 7f-1m, 1m1-3f,
  1m4-7f, 2m-2m3f, 2m4-7f, 3m-3m3f, 3m4f+; plus, when `--race` is supplied,
  "<today's trip> or further", runs over exactly today's distance or longer,
  and "Near today ±2f"), Position (Won, Placed 1-3, Top 6, DNF)
- Weight vs today (needs `--race`): a "vs today" column (lb carried in that
  run minus lb carried today; red = carried more then, green = less; hover
  for both weights) and chips "Carried more / Same / Carried less / Within
  3lb". Today's weight is the card weight minus today's jockey claim;
  overweight isn't declared until raceday, so it isn't included.
- Sortable columns (click a header; default: inferred time ascending)
- "Columns" menu to hide/show columns. Default view (phone-friendly):
  Horse, Date, Crs, Dist, Going, Pos, Inferred s, Wt, vs today. Tick others
  back on, or use "Show all" / "Default"; the choice is remembered in that
  browser across pages
- Speed-bar overlay on the inferred-time cell, rescaled per filtered view
- Medal shading on positions 1/2/3
- Summary (pivot) table under the runs, using the same filters: rows by
  Horse / Course / Jockey / Code / Going / Distance (5f or less, 6f, 7f,
  then mile bands) / Class / Year. With
  "Split by: Nothing" it shows runs, wins, placed, win/place %, avg position,
  best inferred time and last run; pick a split (Code, Going, Distance,
  Result, Pace vs fastest, Class, Year, Course) for a count grid. "Pace vs
  fastest" buckets each run by inferred seconds per furlong behind the
  fastest pace in the filtered view (≤0.25, 0.25-0.5, 0.5-1, 1-1.5, 1.5+),
  to show how often a horse ran fast with heat shading. Every horse
  in the field is listed, so horses with no matching runs show as 0
- A **Trainer entries** panel: every trainer with a runner anywhere on the
  day's card for this course, each trainer's runners listed with horse,
  jockey and race time (the time links to that race) — the same list on every
  race at the meeting, with a lone runner flagged (no stablemate to aim at
  instead, so likelier a sincere try) and a dot marking the runners in the
  race being viewed. Captures today's declared runners (horse, trainer,
  jockey), keyed by trainer id, as the per-race entrants stored in
  `day.json`. A page ships with a placeholder comment where the panel goes,
  and `fillTrainers` (in `sl-render.js`) swaps in the panel once the whole
  meeting is analysed — so a count is never a partial. In the parallel
  race-day jobs each race is rendered with only its own race known, so the
  merge step (`merge-races.js`), which assembles the complete `day.json`,
  fills every race page's panel with no refetch; the results re-render and a
  direct `race.js` run fill it the same way. Same for flat and jumps. The
  race-day page carries a card-wide summary of the same data.
- Light + dark theme via `prefers-color-scheme`
- Optional mobile card view: a **Table / Cards** toggle in the filter bar.
  "Cards" lays each run out as a phone-friendly card (horse and inferred time
  on top — with how many seconds faster or slower that time is than a typical
  winner over the same course, surface and trip, from the results archive —
  then the run's details, finishing position, weight vs today and jockey, with
  a speed bar along the bottom). When two or more of today's runners ran in
  that same past race, the card adds a "Met here" line naming the others and
  where they finished (green if this horse beat them, red if not); sorting by
  date keeps those direct meetings side by side. Shown instead of the wide
  table. It
  uses the same search, chip filters and sort as the table, plus a compact
  "Sort" menu for touch. Cards are the default on narrow screens and the
  table on wider ones; the choice is remembered per browser. With JavaScript
  off, the table is shown.

## IrishRacing lookup

For each past run the script also fetches
`irishracing.com/raceresults/<Wed-11th-Nov-2026>/<Course>/<HHMM>` (about
3 requests a second at most, cached per run). SL race times are UTC, so they're converted
to Irish local time before matching. A failed lookup (UK race, course name
spelled differently, site change) just leaves the IR columns blank.

## How times are computed

Sporting Life only stores the winner's time. For every other horse the
script fetches the race result, sums the between-horses beaten distances
from the winner down to the target horse, and converts to seconds using
the standard BHA rates:

| Code | L per second | Seconds per length |
|------|-------------:|-------------------:|
| Flat | 6.0          | 0.167              |
| Bumper | 6.0        | 0.167              |
| Hurdle | 5.0        | 0.200              |
| Chase | 4.0         | 0.250              |

`est_horse_time_sec = winner_time_sec + (btn_winner_lengths / L-per-s)`

These are estimates — the real time depends on how each horse ran out the
finish — but they're comparable across a field on the same day and a
useful speed figure across similar races.

## Field checks

A race page is only as good as its field: a horse withdrawn after the
analysis, or a reserve that came in, makes the page wrong. `race.js`
records the exact horses it analysed (`pages[id].field` in `day.json`) and
`scripts/verify.js` checks them against:

1. **Sporting Life's current card**: has SL's own field changed since?
2. **IrishRacing.com's card**: the independent source (UK and Irish
   meetings; non-runners struck through), compared horse by horse.
3. **The official result** (Sporting Life), once the race is over: the
   final word.

Racing Post isn't used for this: it blocks automated requests from cloud
servers such as GitHub's, and the pages are built there.

Each race page shows the outcome next to the race details, and the race-day
page has a "Field" column (hover for details):

| Status | Meaning |
|---|---|
| ✓ Field confirmed by result | the horses that ran are exactly the ones analysed |
| ✓ Field checked against IrishRacing | SL and IrishRacing both list exactly the analysed horses |
| ⚠ Field mismatch | a source disagrees; the note names the horses. Don't trust the page until it's re-checked |
| ? Field not checked | no independent source could be read (the note says why) |

When SL's card or the result differs from the analysed field, the
scheduled refresh re-analyses the race (at most twice), which fixes the page.

## The `--verify` flag (sl-times.js)

Pass `--verify YYYY-MM-DD:slRaceId` to `sl-times.js` and it will:

1. Pull the SL card and auto-populate the horse list with the RUNNER
   entries (so you don't need to type horse IDs).
2. Hit Racing Post's listing for the same date and compare the live
   runner count.
3. If those disagree, fall back to RP's own per-race page as a
   tiebreaker (RP's listing can lag reserve promotions and late NRs).
4. Print a verify banner on stderr with the outcome.

If the two sources still disagree after the tiebreaker, the banner says
`*** MISMATCH ***` — cross-check the field with another source before
trusting the CSV. Racing Post refuses requests from GitHub's servers, so in
the scheduled runs this banner says "RP lookup failed"; the field checks
above are what those runs rely on.

## Finding a horse's or race's ID

- **Horse id**: `Get An Attitude (1207109)` in `sl.js card` output, or in
  a Sporting Life profile URL:
  `https://www.sportinglife.com/racing/profiles/horse/1207109`.
- **Race id**: in `sl.js meetings` output, e.g.
  `15:00 950489 3m 57y C1 Coral Long Distance Hurdle`.
