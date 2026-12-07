# Mva Ads Bot — implementation plan

Superseded for the rules that shipped: the action is Levi's 3-day data rules (5D and 30D are context). Watch, Scale, and the early-life baseline bands are `confirmed: false`. The ClickUp SOP is a prior in config and only raises review flags. Source: https://doc.clickup.com/9014267895/d/h/8cmnkzq-25514/a4e4ca6e1ffdd68

Planning only. Nothing in this document has been built, committed, or deployed. No live Meta, Hyros, Google, GHL, or Render API was called.

Audience: Levi, before any code is written.

## Decision

Add one law-site tab, `#mva-ads-bot`, and one new server module, `server/mva/`, that publishes a precomputed JSON file. The browser reads that file. A scheduler inside the existing `scalecases-server` process rebuilds it every two hours from 7:00 through 23:00 America/Los_Angeles.

The new module does not import `routes/hyros.js`, `routes/ghl.js`, `routes/sheets.js`, or `routes/digest.js`. It does not import `routes/facebook.js` either. Those modules own the sheet writers, the GHL tagger, the Hyros sync jobs, and the shared Meta queue that Ads Tracking depends on. Calling into them, even for a "read", runs their rate-limit breaker, their cache writer, and in the digest's case `runIncrementalNextSteps`, which writes the Lead Events sheet.

There is no database. Persistence is a new directory on the disk the law server already has: `/var/data/mva-bot`. No new Render service.

## Stack

- Client: React 19, Vite 7, no router. Tabs are buttons plus a hash (`client/src/App.jsx`). Login is `client/src/LoginGate.jsx` around the whole app. `VITE_API_URL` points the law build at `https://scalecases-server.onrender.com`.
- Server: Express 4, Node ESM, `server/index.js`, port `$PORT`. `requireLogin` in `server/routes/auth.js` wraps every `/api` route when `APP_PASSWORD` is set. Token is `HMAC-SHA256(APP_PASSWORD, "scalecases-login")`.
- Meta: Graph `v19.0`. Reads use `FB_ACCESS_TOKEN` (system user, `ads_read`). `FB_WRITE_TOKEN` is a second app used as a spare rate-limit bucket and for kill commands. Accounts come from `FB_AD_ACCOUNTS`.
- Hyros: `https://api.hyros.com/v1/api/v1.0`, header `API-Key: HYROS_API_KEY`. Accounts in `HYROS_AD_ACCOUNTS`.
- Storage today: JSON files under `DATA_DIR` (`/var/data` on Render, 1 GB disk in `render.yaml`). No Postgres, no Redis, no SQLite.
- Niches: `NICHE=law` (this site), plus separate term and fex servers that must not load this module. The law client is the build without `VITE_NICHE`.

Law-only routes are already loaded inside `if (isLaw)` in `server/index.js`. Term and fex never import Hyros, Sheets, or GHL. The new route belongs in that same block.

## What already exists, and why the bot cannot call it

| Piece | Where | What it does | Why the bot stays away |
| --- | --- | --- | --- |
| Tab shell | `client/src/App.jsx` | Hash tabs, lazy-mount, `initialSync()` before any tab renders | Add one tab. Do not mount `AdsTracking`. |
| Login | `client/src/LoginGate.jsx`, `server/routes/auth.js` | Password gate on all `/api` | New routes inherit it. Do not add them to `PUBLIC`. |
| Meta reads | `server/routes/facebook.js` | One shared queue, 1s gap, 2h cache in `fb-cache.json`, cooldowns that skip later calls, `withAltRetry` that fails over onto `FB_WRITE_TOKEN` | A refresh that enters this queue stalls Ads Tracking and can trip both app buckets. |
| Ads Tracking load | `client/src/AdsTracking.jsx` | Reads `/api/facebook/*`. Opening a case runs `/api/sheets/cases`, `/api/ghl/contacts`, and can POST `/api/sheets/enrich-utm`, `/api/sheets/mark-status`, `/api/ghl/tag-contacts`. | The new tab never imports this file. |
| Hyros sync | `server/routes/hyros.js` | `/sync`, `/sync-cpl`, `/run-all`, `/refresh-cpl`, `/backfill-next-steps` write `leads.json` and the Google sheet. Lead Events uses the **last** `/next-steps` click and an ad set id. | Rule L uses the **first** `/next-steps` click and sometimes a different ad. The sheet is the wrong source, and importing this file pulls in the writers. |
| Digest | `server/routes/digest.js` | On-demand kill/watch Telegram digest. `GET /api/digest/campaign-cpl` calls `runIncrementalNextSteps`, which writes the sheet. KPIs live in `/var/data/digest-kpis.json`. | Different rules, and the campaign-CPL route is on the forbidden list. |
| Morning jobs already running | `sheets.startSpendSchedule` 06:15 America/New_York; `digest.startCampaignCplSchedule` 06:30 America/Los_Angeles | In-process `setInterval` plus a checkpoint file | Leave them alone. Start the new timer in its own try/catch after both. |
| Drive library | `server/routes/drive.js` | Read-only scan of the shared drive named `ScaleCases Cloud` (override `LIBRARY_SHARED_DRIVE`), newest `20xx B2C` folder. Manifest ids are path hashes, not Drive file ids. | Pin drive id `0AAAOHNsHou4LUk9PVA` and folder `2026 B2C` in the new module so a library rename cannot retarget the bot, and so the manifest response Ads Tracking's library uses stays unchanged. |
| Kill Analysis | `client/src/KillAnalysis.jsx` | Hidden tab. Its own CPL/CPULC constants. Snapshots in `/var/data/snapshots`. | Do not reuse those constants or that directory. |
| Creative names | `client/src/creativeMatching.js` `creativeKey()` | Strips state tokens so a CA file matches a TX ad name | Copy the function into the server module. Do not edit the client helper Ads Tracking uses. |
| State and brand | `server/routes/sheets.js` `extractState`, `extractBrand` | Last state-code token; HALO / BULKTIDE / default LSS | Copy the two functions. Do not import `sheets.js` (`fetchDailyInsights`, spend push). |

`CLAUDE.md` says the spend push and the digest have no schedule. The code does schedule the spend push and the morning campaign-CPL report. The kill/watch digest itself is still manual (`POST /api/digest/run`). The plan follows the code.

Facebook counts in Ads Tracking are per-state custom conversions, range-aggregated, unified attribution, impression-time. The bot's lead count is Hyros Rule L, so it does not use `extractResults`. Spend, impressions, CPM, unique link clicks, and 3-second views still come from one range insights query per window, with the same two attribution parameters, so a 5-day unique-click cost is a real uniques number. Summing `/api/facebook/daily` would double-count people who clicked on more than one day. That is the same reason daily rows are not summed for Ads Manager results.

## Rule L

Windows are Pacific calendar dates, inclusive, ending today:

- 3D = previous 2 dates + today
- 5D = previous 4 dates + today (same shape as `reportWindow` in `server/campaignCplReport.js`)
- 30D = previous 29 dates + today

A person counts in a window only when their earliest Hyros click whose `trackedUrl` contains `/next-steps` has a Pacific date inside that window. One person, one credit, per window.

- If that person's Hyros `creationDate` also falls in the window, credit the last Facebook click in their whole click history.
- Otherwise credit the ad on that first `/next-steps` click.

CPL is Meta spend in the window divided by those credits. Three CPL columns, 5D then 3D then 30D, placed after the action column and before CPM and cost per unique link click.

Facebook click means a click that carries `fbclid`, `fbc_id`, `h_ad_id`, or `adSpendId`. Other sources are skipped. The existing `fetchLeadClickData` keeps the last `/next-steps` ad set, requests `pageSize=50`, and does not follow `nextPageId`. The new reader pages until the history ends, keeps the first `/next-steps` event separately from the last Facebook click, and reads `parsedParameters.h_ad_id` and `parsedParameters.fbc_id` (the CSV backfill already knows `h_ad_id` from GHL urls; the Hyros click object is not stored anywhere in this repo).

If the credited click has an ad id, the lead sits on that ad and rolls up to its ad set and campaign. If it only has an ad set id, it sits on the ad set and the campaign, and on no ad. Dashboard JSON sent to the browser contains counts and ids only. Emails stay in `/var/data/mva-bot/leads.json` on the server.

The `!qualified-lead` tag is not used. Hyros attribution `leads` is not used. The Google Lead Events tab is not read.

## Action column and the SOP section

Column order, left to right:

Name, Action, CPL 5D, CPL 3D, CPL 30D, CPM, cost per unique link click, Hyros revenue, spend velocity, CTR decay, hook rate, state, early-life sparkline.

Action sort order is Kill, Watch, Scale, Keep. Default table sort is that order, then 5D CPL descending. Within a drill-down level, spend and leads are summed and CPL is recomputed from the sums. CPM, cost per unique click, and hook rate are recomputed from summed spend, impressions, unique clicks, and 3-second views. Ratio columns are never averaged.

Per-state CPL goals, Pacific, used by the action rules:

| State | Goal |
| --- | --- |
| CA | $300 |
| FL | $150 |
| TX | $400 |
| WA | $350 |

These live in `server/mva/config.default.json`, shipped with the repo. A disk file `/var/data/mva-bot/config.override.json` overrides them without a deploy. They do not live in `digest-kpis.json`. Telegram "set kill cpl" must not change this tab.

The ClickUp doc "Daily Ad Management SOP" (Ryan Ando, 10/31/26) is not in the repo. Until its rules are pasted into `config.default.json` under `sop`, the SOP panel shows "SOP rules not loaded" and lists nothing. The bot still computes Kill / Watch / Scale / Keep from `actions` in that same file, and the panel lists every current row where `sopAction` and `action` differ, with both labels and the rule ids. That panel has no pause button, no budget button, and no link that calls the digest.

Proposed draft `actions`, marked `confirmed: false` in the file so the tab shows a banner until Levi confirms them. They are the smallest reading of the goals we were given. They are not a guess at the SOP.

- Kill when 5D spend is at least the state goal and (5D leads are 0 or 5D CPL is above the goal).
- Watch when 5D CPL is above the goal and 5D spend is below the goal, or when 5D leads are exactly 1.
- Scale when 5D CPL and 3D CPL are both at or under the goal, 5D leads are at least 2, and CTR decay is under the configured cap.
- Keep for every other row that has 30D spend.
- An ad that is already `PAUSED` or `CAMPAIGN_PAUSED` keeps its label for the audit and displays "already off". It does not become a new Kill prediction.

States other than CA, FL, TX, WA have no goal. Those rows get action "Keep" and a "no goal" marker until Levi adds them. Campaign state is the last state-code token in the campaign name. Brand (HALO / BULKTIDE / LSS) is parsed the same way and shown on the campaign row so two Texas campaigns stay distinct.

## Metrics the refresh computes

All three windows use one Graph insights GET per account per window, level `ad`, `time_range` set to the Pacific dates, `use_unified_attribution_setting=true`, `action_report_time=impression`. Fields: spend, impressions, inline link clicks, unique inline link clicks, CPM, CTR, actions, video play actions, ad id, ad name, ad set id, ad set name, campaign id, campaign name. A second pass at level `adset` is unnecessary if every ad row carries its ad set and campaign; ad set and campaign rows are summed in process. Unique link clicks on an ad set come from a separate ad set-level range query (three more GETs per account), because summing ads does not produce uniques. That is six insights queries per account per refresh, plus one ads-list GET for `created_time`, `effective_status`, and `creative{thumbnail_url}`.

- CPM: from the range row (`spend / impressions * 1000`), ad-set and campaign values recomputed from sums.
- Cost per unique link click: range spend / range `unique_inline_link_clicks`.
- Hyros revenue: `GET /attribution` for the same Pacific window, `level=facebook_ad`, `ids` from `HYROS_AD_ACCOUNTS`, `isAdAccountId=true`. Field name is not in this repo. The existing caller only requests `fields=cost` at `level=facebook_adset` with `attributionModel=last_click`. The build needs one sample response, then the revenue number is joined onto the Meta ad id. It is not a lead count and it is not used as CPL.
- Spend velocity: `(spend now − spend at the snapshot about 6 hours earlier) / hours between them`, from our own snapshots. Blank until two snapshots exist.
- CTR decay: from the early-life series, CTR in the first 3 hours minus CTR in hours 9–12. Positive means the CTR fell. Blank when the series is shorter than 6 hours. Fallback once the ad is older and the hourly series failed: today's range CTR minus yesterday's range CTR, labeled "daily".
- Hook rate: `actions[action_type=video_view] / impressions` over the 5D window. Meta's video view is the 3-second play. `video_play_actions` is a start, not a 3-second view, and is not substituted. Image ads and rows with no `video_view` show a blank.
- State: parsed from the campaign name.

Early-life sparkline, first 12 hours after `created_time`:

1. Going forward, each refresh appends one point (spend, impressions, link clicks, video views, timestamp) for every ad younger than 12 hours, then freezes the series.
2. Once per ad, a single insights GET with `breakdowns=hourly_stats_aggregated_by_advertiser_time_zone` and `time_increment=1`, limited to that ad's first two calendar days, backfills hours the process was asleep for. The frozen series prefers hourly points when the breakdown returns them, and keeps the 2-hour samples where it does not.
3. Ads already older than 14 days on the day this ships get no sparkline. Backfilling every historical ad at hourly grain is a large insights burst on the same app the website uses.

The sparkline component is a small inline SVG. Recharts is already a client dependency; the sparkline does not need it.

## Self-audit

File: `/var/data/mva-bot/audit.json`, rewritten atomically (write temp, rename).

A prediction is appended when an ad or ad set first receives an action, and again when the action changes. Repeating the same action every two hours does not add a row.

```
{
  id, entityType, entityId, name, campaignId, state,
  predictedAt, action, reason, sopAction,
  metrics: { cpl5d, spend5d, leads5d, goal, status },
  outcomes: {
    d1: null,
    d3: null,
    d7: null
  }
}
```

When a later refresh is at least 1, 3, or 7 days after `predictedAt`, that slot is filled with the CPL, spend, lead count, and effective status observed then. The slot is written once.

Running accuracy is `matched / resolved` across slots whose definition we have. The proposed definition, also `confirmed: false`:

- Kill matches if, at day 7, the entity is off or 5D CPL is still above the goal.
- Scale matches if, at day 7, 5D CPL is still at or under the goal.
- Keep matches if the day-7 action is Keep or Scale.
- Watch matches if the day-7 action is anything except Watch.

The tab shows the rate, the counts, and the unresolved rows. It does not hide a wrong prediction.

## Refresh: which mechanism

Window: 07, 09, 11, 13, 15, 17, 19, 21, 23 America/Los_Angeles. Nine runs. The clock is `Intl` in that timezone, so PST and PDT stay on local hours. None of those hours is the missing hour on a DST transition.

`scalecases-server` has a persistent disk. On Render a disk attaches only to a paid single instance, and that instance does not spin down after idle. Deploys restart the process and are not zero-downtime. This was read from `render.yaml` plus Render's disk rules. The live instance type was not queried.

| Option | Isolation | Persistence | What fails |
| --- | --- | --- | --- |
| In-process timer in `scalecases-server` | Same process and same Meta app as the website. Separate queue, separate directory, no shared cooldown. A throw is caught in the tick. | Writes `/var/data/mva-bot` on the disk that already survives deploys. Checkpoint file remembers the last successful slot. | A deploy mid-run leaves the previous JSON in place. A crash skips slots until the next boot, then runs one catch-up if the clock is still inside 7:00–23:00 and the last success is older than two hours. It does not replay every missed slot. |
| New Render cron service | Second codebase deploy, second copy of the tokens, UTC cron (DST has to be hand-maintained). Cron services cannot mount the web service's disk. | The cron cannot see `/var/data`. It would have to POST the result back to the web service, which is the external-trigger option with extra cost. | A overlapping run is cancelled by Render. A slow Hyros pass can be killed at the platform limit. |
| External cron hitting a refresh URL | The work still runs inside the web process, so Meta quota and CPU are not isolated. The URL has to accept a secret from the internet. | Same disk, only if the web process does the write. | `APP_PASSWORD` or a new secret has to live in GitHub or a third-party cron. That secret starts a Meta burst. `PUBLIC` in `auth.js` would have to grow, and those paths skip the login gate. |

Recommendation: the in-process timer.

Reasons: the disk is already on this process, the timezone logic already exists for the 06:30 report, no new service means no second copy of the writers, and a missed tick cannot hammer Meta to catch up. The 07:00 run sits 30 minutes after the morning campaign-CPL job. Before each slot the timer GETs `http://127.0.0.1:$PORT/api/facebook/stats` with `internalAuthHeaders()` and postpones 15 minutes, up to three times, while `queueDepth > 0` or either app cooldown is active. If stats cannot be read, the slot is skipped. That loopback does not import `facebook.js` and does not start an insights fetch (`tokenAppInfo` is cached after the first call).

`POST /api/mva/refresh` exists for a logged-in person, same job, refused when a run is in progress or the last success was under 20 minutes ago. The tab does not call it on a timer. The tab re-reads `GET /api/mva/dashboard` every few minutes; that handler only reads the file.

Do not set `MVA` routes on `PUBLIC`. Do not add a `type: cron` service. Do not change `render.yaml` in the first change, so a merge cannot apply a blueprint update.

Call budget for one refresh, two ad accounts, after the first warm days: about six insights queries and one ads list per account, one hourly query per account only for ads still inside their first 14 days, and a Hyros attribution query per account per window. Lead-click GETs run for leads whose click history is not on disk yet, plus a daily re-fetch of leads created in the last two days. A hard cap of 40 Graph calls and 400 Hyros calls aborts the run, keeps the previous dashboard, and records the cap in the status file.

## Endpoints and auth

All of these sit under the existing `app.use('/api', requireLogin)` and are mounted only when `isLaw`.

| Method and path | Auth | Behavior |
| --- | --- | --- |
| `GET /api/mva/dashboard` | Site login | Returns `/var/data/mva-bot/dashboard.json`. `Cache-Control: no-store`. 200 with `{ ready: false }` when the file is absent. |
| `GET /api/mva/audit` | Site login | Returns the audit document and the running accuracy. |
| `GET /api/mva/status` | Site login | Last success, last error, last slot, call counts, failed accounts, SOP loaded or not, rules confirmed or not. |
| `POST /api/mva/refresh` | Site login, 20-minute cooldown | Starts one refresh. Returns 202. |

No query-string token. The Drive preview exception in `tokenOk` is not extended.

The handler never calls:

- `/api/hyros/sync`, `/api/hyros/sync-cpl`, `/api/hyros/run-all`, `/api/hyros/refresh-cpl`
- `/api/digest/campaign-cpl` or any other `/api/digest/*`
- any `/api/ghl/*`
- `/api/sheets/push-spend`, `/api/sheets/enrich-utm`, `/api/sheets/mark-status`, `/api/sheets/import-month`, `/api/sheets/cases`

The Graph and Hyros clients set `method: 'GET'` in one place. A unit test reads the source of `server/mva/` and fails if it contains `routes/hyros`, `routes/ghl`, `routes/sheets`, `routes/digest`, `routes/facebook`, `FB_WRITE_TOKEN`, or those path strings.

## Env vars

No new required variable. The module reads the ones the law server already has:

- `FB_ACCESS_TOKEN`, `FB_AD_ACCOUNTS`
- `HYROS_API_KEY`, `HYROS_AD_ACCOUNTS`
- `GOOGLE_SERVICE_ACCOUNT_JSON` (Drive file links only)
- `DATA_DIR`, `APP_PASSWORD`, `PORT`

Optional, documented in `server/.env.example` only:

- `MVA_ENABLED` — default on for the law server. `0` stops the timer and leaves the reads serving the last file.
- `MVA_FB_ACCESS_TOKEN` — a second system-user token from another Meta app, `ads_read` only. When set, the refresh uses it and never touches `FB_ACCESS_TOKEN`, which is the real quota wall between this job and Ads Tracking. When unset, the refresh uses `FB_ACCESS_TOKEN` and accepts that a large run can make Meta throttle the website.
- `MVA_DRIVE_ID` — default `0AAAOHNsHou4LUk9PVA`.
- `MVA_DRIVE_FOLDER` — default `2026 B2C`.

`FB_WRITE_TOKEN` is not read. It can create and pause ads.

`server/.env.example` currently contains a Hyros key literal. The new comments must not copy it. Treat that line as a secret to rotate; it was not verified against Hyros.

## Storage

Directory `/var/data/mva-bot/`, created on first run. Nothing else under `/var/data` is opened.

| File | Contents | Growth |
| --- | --- | --- |
| `dashboard.json` | The document the tab renders. One current copy. | A few MB |
| `status.json` | Last run | Tiny |
| `schedule.json` | Last successful slot, retry time | Tiny |
| `config.override.json` | Optional goal and rule edits | Tiny |
| `leads.json` | Server-only Rule L cache: email, creation date, first `/next-steps`, last Facebook click, `fetchedAt` | Bounded to leads whose first conversion is inside 37 days (30D plus the 7-day audit lookback), plus in-flight identities |
| `early/<adId>.json` | Frozen first-12-hour series | One small file per ad, then never rewritten |
| `snapshots/<slot>.json` | Cumulative spend and impressions per ad, kept 8 days for velocity and the audit | About 9 slots a day |
| `audit.json` | Predictions and outcomes | On the order of tens of MB a year at a few hundred active ads |

Atomic replace for every JSON file. A failed refresh does not truncate the previous dashboard. Eight-day snapshots and a 37-day lead window are deleted by the refresh itself. The 1 GB disk also holds `fb-cache.json`, `leads.json`, `state/`, and `snapshots/`; this directory is the only new resident.

`state.js` is the browser sync store. Putting bot rows there would ship them through IndexedDB and let another device's last write win. They stay server-side.

## Files to add

| Path | Purpose | Rough size |
| --- | --- | --- |
| `server/mva/config.default.json` | Goals, windows, draft action rules, empty SOP, accuracy definition, `confirmed: false` | 90 lines |
| `server/mva/config.js` | Load default plus override, reject a broken override and keep defaults | 80 lines |
| `server/mva/time.js` | Pacific dates, 3/5/30 windows, slot list | 60 lines |
| `server/mva/leads.js` | Rule L over a fixture-shaped click history. No I/O. | 180 lines |
| `server/mva/hyrosRead.js` | GET leads (paged), GET clicks (paged), GET attribution. Disk cache. | 280 lines |
| `server/mva/metaRead.js` | Own queue, 1s gap, GET only, `MVA_FB_ACCESS_TOKEN` or `FB_ACCESS_TOKEN`, own error counter. No `tripCooldown`, no `cacheSet`. | 260 lines |
| `server/mva/metrics.js` | Join Meta, Rule L, and revenue. Velocity, CTR decay, hook rate, rollups. | 240 lines |
| `server/mva/actions.js` | Kill / Watch / Scale / Keep and the SOP diff | 180 lines |
| `server/mva/earlyLife.js` | Append, hourly backfill, freeze at 12 hours | 160 lines |
| `server/mva/audit.js` | Append on change, fill d1/d3/d7, accuracy | 180 lines |
| `server/mva/creatives.js` | Drive list of that folder, match with a copied `creativeKey`, build `https://drive.google.com/file/d/<id>/view` | 150 lines |
| `server/mva/store.js` | Paths, atomic JSON, retention | 110 lines |
| `server/mva/refresh.js` | One run: stats check, Meta, Hyros, join, audit, publish | 280 lines |
| `server/mva/schedule.js` | `startMvaSchedule`, 60s tick, one catch-up | 100 lines |
| `server/routes/mva.js` | The four routes | 130 lines |
| `server/tests/mva-leads.test.js` | Rule L fixtures, including a lead created in-window vs earlier, pagination not required at this layer | 200 lines |
| `server/tests/mva-actions.test.js` | Goals, rollup CPL, SOP mismatch, paused ad | 150 lines |
| `server/tests/mva-schedule.test.js` | Slots across PST, PDT, and a restart | 90 lines |
| `server/tests/mva-isolation.test.js` | Source ban list | 50 lines |
| `client/src/MvaAdsBot.jsx` | The tab | 800 lines |
| `client/src/mvaSparkline.jsx` | SVG sparkline | 70 lines |

## Files to modify

| Path | Change | Rough size |
| --- | --- | --- |
| `server/index.js` | Inside the existing `isLaw` block, `app.use('/api/mva', mvaRoutes)` and, after the two current schedules, `startMvaSchedule()` inside try/catch. | ~15 lines |
| `client/src/App.jsx` | Add `'Mva Ads Bot'` to the law `TABS` array. `React.lazy` the component so it is a separate chunk. Render it even when shared-state `ready` is still false, inside its own error boundary. | ~25 lines |
| `server/.env.example` | Comment the four optional variables. Do not duplicate the Hyros key. | ~12 lines |

## Files to leave alone

`server/routes/facebook.js`, `hyros.js`, `ghl.js`, `sheets.js`, `digest.js`, `drive.js`, `state.js`, `snapshots.js`, `server/index.js` outside the law block, `client/src/AdsTracking.jsx`, `LoginGate.jsx`, `creativeMatching.js`, `render.yaml`, the term and fex services.

## Tab behavior

- Hash `#mva-ads-bot`. The label in the nav is "Mva Ads Bot".
- Behind the existing password, because `LoginGate` wraps `App`.
- Filters: state, campaign, action. All three are client-side on the loaded document. Action is multi-select. Campaign list is the campaigns present after the state filter.
- Drill-down: campaign row expands to ad sets, ad set expands to ads. One document, no extra request on expand.
- Creative: thumbnail from the Meta `thumbnail_url` captured at the last refresh (those URLs expire, so a broken image falls back to the name). The click target is the Drive file URL. When the name does not match a file, the click target is the `2026 B2C` folder URL and the row says so.
- A banner shows the dashboard timestamp, and a second banner when `confirmed` is false or the SOP block is empty.
- The audit sits under the table: rate, then a table of predictions with d1, d3, d7.
- The SOP section sits above the audit and only lists disagreements.

`initialSync()` keeps running for the other tabs. The MVA panel does not wait on it and does not read IndexedDB, so a stuck shared-state sync does not blank this tab. The sync poll still writes budgets and layouts for the other tabs; this tab does not subscribe to those stores.

## Isolation and what could break in production

| Risk | How it is contained |
| --- | --- |
| Refresh enters the Ads Tracking Meta queue or writes `fb-cache.json` | `metaRead.js` has its own queue and does not import `facebook.js`. |
| Refresh trips the in-process cooldown and Ads Tracking starts skipping accounts | The new client never calls `noteAccountError` / `tripCooldown`. |
| Meta throttles the shared `ads_read` app anyway | Call cap, postpone while `/api/facebook/stats` shows a cooldown or a non-empty queue, and the optional `MVA_FB_ACCESS_TOKEN` from a second app. Fail the refresh and keep the previous file. |
| `withAltRetry` moves the burst onto the write token | Not used. `FB_WRITE_TOKEN` is absent from the module. |
| A bug calls Hyros sync or a sheet writer | Those modules are not imported. The isolation test locks the ban. Routes are GET plus one POST that only starts the local job. |
| Hyros sync or the Lead Events sheet is wrong or down | The bot does not read them. |
| GHL tagging or the cases sheet | No GHL client, no Sheets client. |
| Ads Tracking mount side effects | The tab does not import `AdsTracking.jsx`. Lazy chunk. |
| Term or fex servers | Route and timer start only inside `isLaw`. The client tab is only in the law `TABS` list. |
| Scheduler throw takes down the process | Tick and `startMvaSchedule` catch. Timer is `unref`'d. Import-time code does not open timers or throw on a missing directory. |
| Deploy during a run | Temp file is abandoned. Previous `dashboard.json` stays. |
| Partial account | A run missing an account does not replace `dashboard.json`. |
| Disk full | The tick logs and leaves the previous files. Other routes are separate. |
| Login left unset (`APP_PASSWORD` empty) | The whole site, including this tab, is already open. No extra hole. |
| Drive scan changes the creative library the Disclaimers tab uses | Separate listing, separate cache file `mva-bot/drive-index.json`, refreshed on the 2-hour job only. |
| SOP panel or a Kill label pauses an ad | No Graph POST, no digest route. |
| Browser payload leaks lead emails | Emails are not copied into `dashboard.json` or `audit.json`. |

Residual risk that code structure cannot remove: with only `FB_ACCESS_TOKEN`, Meta's own app limit is shared with every Ads Tracking load. The postpone-and-cap behavior makes a bad run smaller. A second read token is what actually separates the buckets. The morning 06:30 job also uses the write-token bucket; this design leaves that bucket untouched.

## Rollback

1. Revert the commit on `scalecases-client` first. The tab disappears. The server can keep serving `/api/mva/*` to nobody.
2. Revert the commit on `scalecases-server`. The timer stops on the next boot. No migration runs in reverse.
3. Leave `/var/data/mva-bot` in place. It is inert. Delete that directory later from the Render shell if the disk should be reclaimed. Do not delete `/var/data` itself (`fb-cache.json`, `leads.json`, `state/`, and the spend-schedule checkpoint live beside it).
4. If a run already caused Meta to throttle the shared app, reverting stops new calls. Meta's own window still has to drain. The in-process cooldown in `facebook.js` will not have been set by this module; Ads Tracking recovers on its next successful call.

No env var has to be removed for the old code to boot. No `render.yaml` change has to be rolled back if that file was left untouched.

## What the existing data cannot supply

| Needed | Gap |
| --- | --- |
| Rule L credits | Lead Events stores the last `/next-steps` ad set and the last conversion date, and it is written by the sync job. `fetchLeadClickData` does not keep the first conversion's ad id and does not page. |
| Ad id on a Hyros click | Not stored. `h_ad_id` is parsed only from GHL CSV urls. The live click `parsedParameters` have to be confirmed on one real lead before ad-level credit is trusted. |
| Hyros revenue | No response in the repo contains it. Current attribution requests `fields=cost` at ad set level. |
| 5D / 3D / 30D unique link clicks | Not a key in `fb-cache.json`. Summing `/api/facebook/daily` is the wrong uniques number. |
| Hook rate | Default `INSIGHTS_FIELDS` includes `actions`, which may already carry `video_view`, but only for whatever range that cache entry used. It is not stored for these three windows. `video_play_actions` is only on the debug route. |
| First 6–12 hours | No intraday store exists. `snapshots/` is the Kill Analysis feature, a manual blob per saved view. Hourly breakdown can backfill Meta delivery for a recent launch. It cannot backfill what the bot would have recommended at that hour, and unique metrics are often rejected when combined with an hourly breakdown. |
| Spend velocity, CTR decay | Not Meta fields. |
| State, brand, goals | Parsed from the name, or config. Meta does not return them. |
| SOP rules and the accuracy definition | Not in the repo. |
| Whop-run spend | Spend Sheet adds Whop rows because that spend is invisible to the Meta token. This plan does not add Whop. Those campaigns will be absent unless Levi wants them. |
| A thumbnail that keeps working | `creative.thumbnail_url` expires. The durable link is the Drive file. |
| Historical audit | Predictions start the day the scheduler is turned on. There is no backfill of past Kill/Watch decisions. |

## Build order

1. `time.js`, `leads.js`, `actions.js`, `schedule.js`, and their tests. No network. Run with `node --test server/tests/mva-*.test.js` from `server/`.
2. `store.js` and the four routes, returning a fixture dashboard. Tab against that fixture.
3. `metaRead.js` and `hyrosRead.js`, then `refresh.js`, still with `MVA_ENABLED=0`.
4. Creatives, early-life, audit outcomes.
5. Turn the timer on only after one manual `POST /api/mva/refresh` on the law server has been compared, by a person, to Ads Manager spend and to a hand count of Rule L on a single ad set.

Browser check when that UI exists: log in, open `#mva-ads-bot`, confirm the network log contains `/api/mva/dashboard` and does not contain `/api/hyros/sync`, `/api/ghl/`, `/api/sheets/`, or `/api/digest/`. Filter, sort, expand campaign → ad set → ad, click a creative. Load Ads Tracking afterward and confirm it still renders. Resize once. The fixture step can be checked locally; the live refresh comparison is Levi's, because this plan does not call the APIs.

## Open questions for Levi

1. Can you mint `MVA_FB_ACCESS_TOKEN` on a second Meta app with `ads_read` only? That is the difference between a separate rate-limit bucket and sharing Ads Tracking's bucket.
2. Please paste the SOP rules that should flag a disagreement (the 10/31/26 doc). Until then the disagreement section stays empty on purpose.
3. Are the draft Kill / Watch / Scale / Keep rules above acceptable as a placeholder, or should the action column stay blank until the SOP is in the config?
4. Is the accuracy definition (Kill still expensive or off at day 7, and the other three as written) the one you want counted?
5. Windows: confirm 3D / 5D / 30D mean Pacific calendar dates through today, matching the morning report's "previous 4 days plus today" for 5D.
6. On a Hyros click, which field is the Facebook ad id (`h_ad_id`, `adSpendId`, something else)? One redacted click payload settles ad-level versus ad-set-level credit.
7. Which Hyros attribution field is revenue, and should the model be `last_click` (what the CPL sync uses) or another model?
8. Goals for states other than CA, FL, TX, and WA: omit, or send the rest of the table?
9. Should Whop-funded campaigns appear? They are invisible to the Meta token today.
10. Is drive `0AAAOHNsHou4LUk9PVA` the shared drive the Sheets service account can already read (`ScaleCases Cloud` in `drive.js`), and should a click open the file in Drive rather than play it inside the tab?
11. Include paused ads with 30D spend, or only entities that are on right now? The plan includes paused ads that spent in the last 30 days, marked "already off", so a Kill of something already paused is visible and is not re-audited as a fresh prediction.
12. `server/.env.example` contains a Hyros API key string. Should that be rotated and replaced with an empty placeholder while this work is done?
