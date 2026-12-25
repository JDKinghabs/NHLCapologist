# IceCap — NHL Salary Cap Tracker

A static site that tracks every NHL team's salary cap for the current season and the seven after it.

- **Dashboard**: every team's payroll, cap space and roster counts. Click a team for its cap sheet: each player's cap hit by season, clauses, bonuses, IR/LTIR/minors status, and UFA/RFA status when the contract ends.
- **Standings**: the current season's standings next to each team's payroll and cap space.
- **Trade Tool**: checks a trade against the cap, the 50-contract limit and retained-salary rules (up to 50%, at most 3 retained contracts per team).
- **Projections**: each team's committed money against each season's ceiling, with pending free agents per season.

Every view has its own address:
- `/`, `/standings`, `/trade`, `/projections`;
- `/teams/TOR` for a team's cap sheet;
- `/2027-28/teams/TOR` for another season. The current season is left out, so `/teams/TOR` is a permanent link.

Old `#/2026-27/dashboard/TOR` links still work: they're moved to the matching path.

It runs on Cloudflare Pages (project `nhlcapologist`, <https://nhlcapologist.pages.dev>).

## Data sources

| Data | Source | Refreshed |
|---|---|---|
| Starting point: cap hits, contracts, clauses, bonuses, buried/retained/buyout charges | [Spotrac](https://www.spotrac.com/nhl/cap/), last full import on the date in `meta.baseline` | No longer |
| Trades, waiver claims, call-ups, send-downs | NHL rosters (`api-web.nhle.com`) | Daily |
| New signings, long-term injured reserve, retained salary | [nhl-contracts](https://github.com/ehlersio/nhl-contracts) (CC0) | Daily |
| Injuries | ESPN's injury list | Daily |
| Standings, official team names | NHL stats API | Daily |

Spotrac has refused this project's requests (HTTP 403) since 2026-11-18, so the refresh no longer contacts it.

**Payrolls are estimates.** They drift from the official figures because the open sources don't show new buyouts, retained salary nobody reported, moves between two minor-league rosters, or part-season cap accounting. A full import from a licensed source resets the drift.

## How the data stays fresh

`.github/workflows/refresh-data.yml` runs daily at 09:00 UTC, and can be run by hand from the Actions tab (`dry_run` only logs).

1. **`scripts/refresh-open.mjs`** applies the differences between the committed data and the open sources. If any roster is missing it stops without changing anything. The log lists every change (`TEAM`, `STATUS`, `SIGNED`, `RETAINED`, `SKIPPED`).
2. **`scripts/refresh-standings.mjs`** updates the standings.
3. **`scripts/validate-data.mjs`** checks the result. Sheets untouched since the Spotrac import must still match Spotrac's totals. **If validation fails, nothing is committed.**
4. If the data changed, it's committed to `main`, and Cloudflare Pages redeploys.

If a step fails, the run is marked failed and GitHub emails you.

**Contracts with no published value.** The log prints `UNPRICED <name>`, and the team's page says the player isn't included. To add one, put the deal in `data/manual-signings.json` with the page it came from.

**Moves no NHL roster shows** (terminated contracts, trades of minor-leaguers) go in `data/manual-moves.json`, also with their source.

## Running locally

Requires Node 22 or newer.

```sh
npm ci                 # install dependencies
npm run build          # bundle the app into dist/
npm run serve          # serve dist/ at http://localhost:3000
```

Checks (the same ones CI runs on every pull request):

```sh
npm test               # unit tests (node --test)
npm run validate       # validate data/nhl-cap-data.json
npx playwright install chromium   # once
npm run smoke          # headless browser test of the built site
```

To refresh the data yourself:

```sh
npm run refresh                          # apply changes
REFRESH_DRY_RUN=true npm run refresh     # log only
node scripts/refresh-standings.mjs
```

## Project layout

| Path | What it is |
|---|---|
| `index.html` | Page shell and all CSS |
| `src/app.jsx` | The React app (views, cap sheet, trade tool, projections) |
| `src/cap-math.js` | Contract and payroll math, shared with the validator |
| `src/routes.js` | URL paths and page titles |
| `data/nhl-cap-data.json` | All site data, written by the refresh scripts |
| `scripts/build.mjs` | esbuild bundle (React included, so no third-party scripts), static pages, sitemap; sets `SITE_URL` |
| `scripts/prerender.mjs` | A static page per team and view, plus the sitemap and robots.txt, for search engines |
| `scripts/static-server.mjs` | Local server that routes like Cloudflare Pages (used by `npm run serve` and the smoke test) |
| `scripts/refresh-open.mjs` | Daily update from open sources |
| `scripts/refresh-data.js` | Spotrac importer (not run any more; its contract builder is still used) |
| `data/manual-signings.json` | Deals entered by hand, each with its source |
| `scripts/refresh-standings.mjs` | NHL standings and team names |
| `scripts/season-window.mjs` | Season window, July 1 rollover, projected ceilings |
| `scripts/validate-data.mjs` | Data checks (run in CI and before every data commit) |
| `scripts/smoke-test.mjs` | Headless Chromium test of every view at desktop and phone widths |
| `tests/` | Unit tests; `tests/fixtures/` holds captured Spotrac markup |
| `.github/workflows/ci.yml` | Pull request checks |
| `.github/workflows/refresh-data.yml` | Daily data refresh |

### Data file

`data/nhl-cap-data.json` holds:

- `meta`: seasons, cap ceilings and floors, update dates, and `staleTeams` (teams whose Spotrac pages couldn't be read, when any);
- `teams` and `divisions`;
- `players`: Spotrac IDs (`SR_<id>`), names, positions, ages;
- `contracts`: player, team, start season, term, AAV, per-season cap hits, clause, expiry status;
- `capSheets[season][team]`: player items and charges, plus notes recording Spotrac's totals;
- `standings[currentSeason][team]`: games played, wins, losses and OT losses.

## Search engines and analytics

**Static pages.** `npm run build` writes a static page for every team (`dist/teams/TOR.html`, served at `/teams/TOR`) and every view. Each has:
- its own title, description and canonical link;
- a plain summary that search engines and link previews read. The app replaces it when it loads.

It also writes `sitemap.xml` and `robots.txt`.

**`SITE_URL`.** The canonical links and sitemap use `SITE_URL`, set at the top of `scripts/build.mjs` (default `https://nhlcapologist.pages.dev`). Change it when the site moves to its own domain.

**Analytics.** Viewership is tracked with Cloudflare Web Analytics, which is free and sets no cookies:
- Enable it in the Cloudflare dashboard: Workers & Pages → `nhlcapologist` → Metrics → Web Analytics.
- Pages adds the tracking snippet itself on the next deploy.
- In-app navigation counts as page views, because the app changes the URL with `history.pushState`.

## Deploying

Cloudflare Pages builds `main` on every push and builds a preview for every pull request.

| Setting | Value |
|---|---|
| Build command | `npm run build` |
| Build output directory | `dist` |
| `404.html` | none, so Pages serves `index.html` for paths without their own page and the app routes them |
| Production branch | `main` |
| Environment variable | `NODE_VERSION` = `22` (if the default is older) |

IceCap is an independent fan site, not affiliated with the NHL, its teams or Spotrac.
