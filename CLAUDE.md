# Scale Cases — working notes for Claude Code

Ad-intelligence dashboard for Cypress Media Group's personal-injury lead-gen business.
Express server (`server/`, port 3001) + React 19/Vite client (`client/`), deployed on Render
(`scalecases-server.onrender.com` + static client at `scalecases-client.onrender.com`).
No database: Google Sheets + JSON files under `DATA_DIR` + in-memory caches + browser storage.
Repo: github.com/Ryan-Ando/scalecases. Standing permission: commit and `git push` to main without asking.

## Tabs that render (App.jsx)
Ads Tracking, Spend Sheet, Relaunch, Disclaimers. Other tab components exist in the repo but are hidden.
Tabs stay mounted; the active tab persists in localStorage.

## Hard-won facts (do not relearn)
- **Leads**: only `/next-steps` thank-you-page visits in Hyros are real leads. Never use the
  `!qualified-lead` tag. The Hyros backfill/sync workflow and its daily cron were retired 2026-07-04.
- **Facebook counts**: campaign results are per-state custom conversions; count the indicator-named
  action exactly. Use range-aggregated insights with unified attribution and impression-time
  reporting to match Ads Manager. Never sum daily rows.
- **Naming convention is load-bearing**: brand token (HALO/BULKTIDE/default LSS) and the last
  state-code token in a campaign name drive attribution everywhere.
- **Ads Tracking side effect**: loading that tab writes to the Google Sheet and tags GHL contacts.
- **No auth**: every server endpoint is open to anyone with the URL. Flag this before adding
  anything sensitive or exposing a new service beyond loopback.
- Spend-sheet push and the digest are manual-only (no schedules).

## Shared browser state (server/routes/state.js + client/src/sync.js)
Budgets/pacing, column layouts, merge groups, deleted ads, KPI settings and the accumulated
FB / GHL / sheet data in IndexedDB are mirrored to the server's record-sync store
(`DATA_DIR/state/<store>.json`, per-record `_rev`, tombstones, store `epoch` for clears) so every
device shows the same thing. `initialSync()` runs before tabs mount; local writes go through
db.js hooks / `lsSet` and are pushed in batches; a 60 s poll applies other devices' changes and
shows a reload badge. Work on one device at a time; last write wins per record.
**DATA_DIR must be a Render persistent disk** (render.yaml mounts `/var/data`), or all of this plus
leads.json, fb-cache and snapshots vanish on each deploy.

## Disclaimers tab + local worker (tools/disclaimer-worker)
Replaces burned-in disclaimers on image/video ads. The browser talks to a FastAPI worker on
`127.0.0.1:43128` on the user's own machine (origin allowlist: Render client + Vite dev). Render
plays no part; the ads live on the user's disk and rendering needs ffmpeg.
- Install/update on any Mac or PC with the site's setup downloads (`client/public/setup/`: Mac zip →
  "Scale Cases Setup.command" → `mac.sh`; Windows `.cmd` → `windows.ps1`). One helper process serves
  the worker (43128) AND the local creative library (43127, `library_helper.py`; the old Node
  helper is gone). Dev: `python tools/disclaimer-worker/worker.py`. All worker data (library,
  settings, history, jobs, staging, previews, inbox) lives in the Drive folder
  `ScaleCases/Disclaimers` (found in a Shared Drive first, else My Drive; the worker follows it if
  it moves). Several people use it at once: each machine writes only
  `sync/<store>/<machine id>.json` and reads merge all of them (newest `_u` per record, per item
  for jobs). Only `local.json` (library root, machine id) is per machine:
  `%LOCALAPPDATA%\ScaleCasesDisclaimers` / `~/Library/Application Support/ScaleCasesDisclaimers`.
  Paths are stored as `{root}/…` (library) or `{data}/…` (shared data folder).
- Ad library: Google Drive, folder `My Drive/2026 B2C` (per-state folders `CA`, `CO`; outputs go to
  `<state>/new disclaimer/<mmdd>/`). Windows path `G:\My Drive\2026 B2C`; macOS
  `~/Library/CloudStorage/GoogleDrive-<account>/My Drive/2026 B2C`. In the worker this is the
  **library root**; saved destinations use the `{root}` placeholder so the library is portable.
- User rules: the disclaimer is always chosen manually; each disclaimer carries a default destination.
  Output keeps the source filename when its tail carries a state tag (settings.tags), otherwise
  ` - <disclaimer name>` is appended. Nothing is written until approved in Review.
- Detection rules were tuned over ~35 real ads (solid → rowfill → median erase → frosted panel for
  images; per-range top/bottom detection, caption rejection, solid-card fill, frosted box =
  2× median erase + light blur + −15% tint for video; opening disclaimer inserted when none is
  visible in the first 5 s). Before changing them, re-run the byte-identical regression against
  the approved outputs in `CA/new disclaimer` (see README there).
- Fonts: Segoe UI on Windows; bundled Selawik (same metrics, OFL) elsewhere.
- **Text swaps** (image ads): `text_swap.py` locates a phrase by OCR (RapidOCR); `ai_swap.py` has
  Gemini redraw it through the site server's `/api/variations/generate` (the tab passes its login
  as `site`, kept in worker memory only) and lifts only the changed pixels back; local word
  renderer is the fallback. Default list in shared settings (`swaps`). The Relaunch launcher
  (AdManageLaunch.jsx, used by the state cards and Launch any ad) applies the swaps when making
  state/default versions and, for files that already have the right disclaimer, through a
  `launch_only` worker job whose output is uploaded from staging (`/jobs/{id}/items/{i}/file`),
  never written to the library. Worker paths accept `{creative}/<relativePath>`.
- **Fresh metadata before launch** (launcher checkbox, `launchFreshMeta` in localStorage): every
  upload path (`/api/admanage/upload` and `/upload-drive`) takes `?fresh=1`; `server/freshMetadata.js`
  spools the file to a temp dir, strips all container tags and writes a new unique id, creation
  time (1 to 72 h back) and software tag. PNG/JPEG are rewritten in process (pixels untouched);
  video is `ffmpeg -c copy` through `ffmpeg-static` (FFMPEG_PATH or PATH as fallback; npm's
  install-scripts policy may skip the binary download locally: `node node_modules/ffmpeg-static/install.js`).
  The response carries `fresh: { kind, dropped, added, id }` or `fresh: { skipped }`.

## Mva Ads Bot tab + Hyros report API (server/mva, Codex Dec 2026)
Read-only decision dashboard (last tab, law only). A scheduler in the Render server rebuilds
`DATA_DIR/mva-bot/dashboard.json` at 7,9,...,23 PT; the browser only reads files. The module never
imports routes/hyros, sheets, ghl, digest or facebook (tests/mva-isolation.test.js enforces it).
- **Three Hyros read paths now exist**: `mva/nativeLeads.js` (Hyros custom REPORTS API, LAST_CLICK,
  the three "Leads ..." custom metrics; drives decisions and state totals when it succeeds),
  `mva/hyrosRead.js` + `mva/leads.js` ("Rule L" reconstructed from lead click histories; fallback),
  and `mva/trackingEvents.js` (lead journeys -> stage events; the Ads Tracking "Lead source"
  dropdown). The Telegram digest still uses the old `routes/hyros.js` ledger. They count by
  different rules, so per-ad numbers differ across the tab, Ads Tracking and the digest.
- **Hyros spend** is read from the same report rows (`spendFromRow`, field recorded as
  `spendField`). `mva/hyrosStateCpl.js` + `GET /api/mva/hyros-state-cpl` give Hyros spend / Hyros
  leads by state for today and the last 5 Pacific days; the server refreshes when older than 10
  min. Shown as a card at the top of the Mva Ads Bot tab and as an iOS home-screen widget via the
  Scriptable app (`client/public/widgets/hyros-cpl.js`, installer `widgets/install.js`; login token
  kept in the iOS Keychain). For the Claude app's own Home Screen widgets (beta since 2026-12-14),
  which cannot send headers and refuse any URL carrying a secret, the aggregate numbers are
  **public by Levi's decision (2026-12-14)** at `GET /api/widget/public/hyros-state-cpl.json|.txt`
  (state, goal, CPL, leads, spend, windows only; no ad names/ids). Keyed forms also exist for
  scripts: `/api/widget/u/<widgetKey()>/…` and `?key=`; widgetKey() is an HMAC of APP_PASSWORD.
  "Copy widget link" on the card fetches the public URL from `/api/mva/widget-link`.
- Client mva tests use node:test, not vitest: `node --test client/src/*.test.js`.

## Campaigns widget (server/routes/campaigns.js, client/public/widgets/campaigns.js)
Second Scriptable widget (installer `widgets/install-campaigns.js`, script name "Campaigns", same
Keychain login as Hyros CPL). Home screen: campaign grid with 3d/5d CPL and leads (large adds 30d).
Tapping the widget runs the script in-app, which presents a WebView: tap a campaign to expand
(3/5/30-day spend, leads, CPL, Meta leads, budget, goal), its ad sets and ads, and On/Off switches
at all three levels. The page talks to the script through `__wait(completion)` / `send()`
(the server's CORS allowlist blocks direct fetches from the WebView).
Refresh in the full view calls `POST /api/mva/refresh` (live rebuild, 2-min cooldown) and polls
`GET /api/mva/status` until it finishes, then re-reads the grid.
- `GET /api/campaigns/grid` reshapes `DATA_DIR/mva-bot/dashboard.json` (no live Meta/Hyros call,
  so at most ~2 h old): `stateTotals.campaigns` for all-status spend/leads, `adsets[]` for the
  active tree. Campaign status is ACTIVE when any ad set is active, else OFF.
- `POST /api/campaigns/status {id, level, status}` sets ACTIVE|PAUSED in Meta with FB_WRITE_TOKEN
  (same call as the digest's "kill N"), remembers it in `DATA_DIR/campaign-status.json`
  (overrides + 500-entry history, `GET /api/campaigns/history`) and the grid shows the change until
  the next dashboard rebuild is newer. The route lives outside server/mva because that module must
  never hold the write token (isolation test).
- **Public, keyless copy AND switch for the Claude app widget (Levi, 2026-12-15, "make them
  both public" after the exposure was spelled out):** `GET /api/widget/public/campaigns-grid.json|.txt`
  = the grid minus ads (campaign and ad set names, Meta ids, spend, leads, CPL, budgets, status
  readable by anyone with the URL). `GET|POST /api/widget/public/campaigns-status.json?id=&status=`
  pauses/resumes with no key: only ids in the current grid, `PUBLIC_RATE` (40 per 10 min,
  process-wide), caller IP logged in the history. Rows carry `offUrl`/`onUrl`, `switchesUrl`
  (Scriptable) and `adsManagerUrl`.
