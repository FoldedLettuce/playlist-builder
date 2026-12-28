# CLAUDE.md

Guide for Claude (and humans) working on this repo. Read it before changing anything.

## What this is

ShowKeeper (the repo is still called playlist-builder), a playlist and schedule generator for Bensenville Centre Theatre (two screens, GDC SR-1000 servers). The owner and developer is Liam, the in-house tech. Staff use the builder pages. Liam logs in with the button at the top right and gets an Admin tab.

You pick features, dates, and showtimes. The app tells you exactly what to build in each GDC playlist (clips, CPL names, cues, Screenvision ads, trailers) and the exact time code to schedule each one at. Every result is re-verified so the feature starts exactly 10:00 after the posted showtime.

Stack: Node 22 (built-in `node:sqlite`, so Node must be 22.13 or newer), Express, vanilla JS, Bootstrap 4.3. Only two runtime dependencies (`express`, `google-auth-library`). Keep it that way unless there is a strong reason.

## Commands

    npm install
    npm start        # http://localhost:3000 on SAMPLE data (placeholder run lengths, saving is blocked)
    npm test         # engine + server tests, must be green before any commit
    python3 -m unittest discover -s scripts -p "test_*.py"   # trailer script tests, CI runs these too

Real data arrives by itself: the trailer script uploads it to `POST /api/script` (after its computer was approved on the admin page). `DATA_SOURCE=sheet` with `SHEET_ID` and a `service-account.json` is only the fallback until the first upload.

## Layout

| Path | Job |
|---|---|
| `public/engine.js` | ALL scheduling logic. Pure functions, no DOM, no network, no clock. Runs in the browser (`window.PB`) and in Node (`require`) |
| `public/app.js`, `public/index.html` | The site. Tabs at the top, the current page is in the address: `#tonight`, `#plan`, `#edit/<playlist>`, `#cinema1/<job>`, `#cinema2/<job>`, and after login `#trailers`, `#rules`, `#history`, `#pc`, `#roadmap`. `render()` rebuilds the plan and calls `paint()`, which draws the current page. `jobsFor()` is the job list of one projector (ingest, keys, every playlist, schedule). State is in `localStorage` key `pb-state-v1` and the shared draft |
| `public/admin.js` | The admin pages (`window.PBAdmin`). No secrets in it, all data comes from `/manage/api` and needs the login |
| `public/style.css` | All styling, on top of Bootstrap. Colours are variables, dark (default) and light sets at the top, and they mean something: yellow = where you are or what to press, green = done, amber = look at this, red = problem. Fonts are IBM Plex Sans and Mono from jsdelivr |
| `server.js` | Express server. CONFIG block at the top, sheet reader, `/data/rows`, `/data/now`, `/data/plans`, `/healthz`, staff basic auth, admin routes |
| `data/sample-rows.json` | Sample dataset in the `Playlist Data` tab shape. Real names and dates, PLACEHOLDER run lengths |
| `tools/make_sample.py` | Regenerates the sample from the real `Current_Trailers.xlsx` |
| `test/` | `engine.test.js` (rules, with a small hand-checkable synthetic dataset) and `server.test.js` (spawns the real server) |
| `SHEET_UPDATE_PROMPT.md` | Spec and prompt for the session that owns `trailer_automation.py` and the sheet |
| `scripts/` | `trailer_automation.py` (runs on the theatre PC, builds the `Playlist Data` tab), `launcher.py` (Task Scheduler runs this, it self-updates the script from `main`), `make_env.py`, `TrailerManager.gs` (Apps Script, pasted into the sheet by hand, so a change there needs Liam to paste and redeploy), Python tests (`test_*.py`) with a trimmed real dump in `fixtures/`. NEVER put secrets in here, they live in `.env` on the PC. Anything merged to `main` that changes `trailer_automation.py` reaches the theatre PC within 15 minutes |
| `ROADMAP.md` | Roadmap. The admin page shows this file |

## Data contract

The builder reads ONE table, `Playlist Data`, one row per CPL. The script uploads it straight to the app (it used to be a tab in the sheet, and still is until an app that takes uploads answers). Columns:
`role, format, title, version, rating, release_date, start_date, end_date, cpl_name, runtime_sec, ffec_sec, only_for_title, notes, except_titles, on_screens`.
Roles: `KDM` (one per key: `cpl_name`, `start_date` and `end_date` as `YYYY-MM-DD HH:MM` theatre time, server serial in `notes`, plus one `(key list)` marker row), `FEATURE`, `TRAILER`, `SV_EARLY`, `SV_LATE`, `COKE`, `CHEVY`, `MARQUEE`, `PRESHOW`, `RATING_CARD`. Also `INGEST` (a trailer file that still has to be ingested, `on_screens` = where it already is). Full meaning is in `SHEET_UPDATE_PROMPT.md`. `on_screens` is `1`, `2` or `1,2`, blank means not reported and never raises anything. `except_titles` is optional and is a comma list of films the ad must NOT play on (Geico skips Josephine). `trailer_automation.py` on the theatre PC rebuilds the whole table every run as plain text, nobody types in it. `loadData()` in the engine parses it and is forgiving about date formats (`YYYY-MM-DD` or `M/D/YYYY`) and durations (seconds or `H:MM:SS`).

### Script and app

- Who gets in: a paired computer. The script makes its own secret (`app_key.txt` on the PC), sends only its sha256 to `POST /api/pair`, and posts a code to Discord. Liam compares the code on the admin page, Theatre PC, and approves. Asking is only possible while nothing ever connected, or for an hour after "Pair a computer". Never make approval automatic: the repo is public, so anybody can read how to ask. `API_TOKEN` = `PLAYLIST_APP_TOKEN` still works as a shared alternative.
- One path, two methods. `GET /api/script` answers what the script needs (trailers in use, out of date playlists, slug rules, the `mark` of the last upload). `POST /api/script` takes the upload. Everything under `/api/` is script only and needs the key (only `/api/pair` answers without one), so Pangolin lets `/api/*` through and keeps the rest private. What the pages use is under `/data/` and has no login of its own when `APP_USER` is blank, so NEVER put a page route under `/api/`. `/api/in-use` is the old name and still works.
- The script only uploads when its `mark` differs. The app refuses playlist data without rows or columns, so a bad run never empties the builder. A tab that is not sent keeps its last content.
- Slug rules (`slug_rules`) live in the app and are edited on the admin page, Rules. They came over from the sheet's Slug Rules tab once (`rules_ready`), that tab does nothing anymore.
- The sheet still gets `Currently Downloaded` and the special ads, because the Printout is built from them, and the script still reads the Coke dates and special ads typed on the Printout. The other tabs are not written anymore and can be deleted. `SHEET_ALL_TABS=True` in the PC's `.env` brings them back.
- The download, delete and matching decisions stay in the Python script, where they are tested. The app shows them and holds the rules.

## Business rules (encoded in engine.js, locked in by tests)

- The feature starts exactly 10:00 after the posted showtime. Playlist start = showtime + 10:00 - preshow length. Everything before the feature counts as preshow, including the Black 1min and every ad (a 2 minute marquee spot eats into the preshow target like anything else). Start times are whole seconds because GDC only takes whole seconds, so up to 0.5s of error is accepted and shown.
- Every Projector Flat / Scope / F-200 cue pauses the playlist 10 seconds. The pause is counted in the preshow length. A Flat film has one, an F-200 film has two.
- Keys: every show needs a key for the exact feature CPL, made for the server of the screen it is assigned to (Cinema 1 is B15262, Cinema 2 is B15074, `DEFAULT_CFG.screens`), valid from feature start to feature end. Otherwise it is an error. A sheet with no `KDM` rows raises nothing (`checkKeys()`).
- Playlist order is always: Black 1min, SV early, SV late, Coke, Chevy, trailers, marquee, DeSimone PreShow, rating card, feature, Black 5sec. Cues: Show Start - Scope, Coke, Trailers, Feature, Credits (at the FFEC marker), Show End. Always Show Start - Scope, never the Flat one (the party playlists are the only exception).
- Trailers: same rating first, lower-rated only if there are not enough, never above, never unrated, never the film's own. Pick the soonest-releasing N (release on or after the playlist's first day) then play them furthest-out first. N is auto (4 to 6) so the preshow lands near the 30 minute target. 25 minutes is the minimum (`preshowMinMin`, warns below it), 30 is the ideal (`preshowIdealMin`), 35 is the soft ceiling (`preshowMaxMin`) and there is deliberately NO warning for a long preshow. A 3:30 show starts the playlist at 3:10 (doors are at 3:00) and the feature at 3:40. If there are not enough upcoming ones, fall back to already-released and warn.
- Playlist names are `SVW## Title`. SV weeks run Monday to Sunday. Week 1 is the first Monday of the calendar year, so Mon 2026-11-23 is SVW47. A playlist splits at every SV week boundary and whenever an ad changes mid-week (second period is `.5`, then `.6`). A film that opens after a mid-week switch is still the `.5` playlist.
- Ads are picked by role, date window, rating, and format. A row with `only_for_title` beats the regular row (this is how a feature-specific SV late ad like the Godzilla one works). A row whose `except_titles` lists the film is skipped for that film only. Two equally good matches raise an "ambiguous" warning.
- Cross promo: other films playing at the same time with the same rating or LOWER always get their trailer on this film's playlist, released or not, and the auto count never cuts them. A PG-13 film gets the PG film's trailer. The PG film never gets the PG-13 trailer.
- Hand-picked trailers: `film.trailerKeys` is an ordered list that replaces the automatic pick (unusable entries are dropped with a warning, a non-empty list with nothing usable falls back to automatic). The page lists every allowed trailer in a swap and add dropdown. Trailers stay the same for a whole SV week and only for that SV week. A held-over film whose new run starts in the middle of an SV week reuses the trailers (and taken out clips) of the saved playlist from that same SV week, read from `GET /data/recent` (staff login), so nobody has to rebuild an SVW playlist halfway through. The next SV week gets fresh picks. A mid-week ad change (`.5`) keeps the trailers too. That only works for plans that were saved with "Save week".
- Hand edits: every clip except the feature can be taken out (`film.removed`, slot ids) and any clip can be added with a name and length (`film.extras`, spots in `EXTRA_SPOTS`). Any edit that touches the preshow locks the trailer list as it is, so a deleted trailer is NEVER replaced automatically. An empty `trailerKeys` list means no trailers on purpose. Trailer edits and taken out clips belong to one SV week (`film.weeks`, keyed by its Monday). Added clips go on every playlist of that film in the run. A cue whose clip was removed moves to the next clip that can carry it. Clips after the feature count toward the show end and turnaround. A held-over film keeps the added clips of its saved earlier run.
- Short on time: when a turnaround is still under 15 minutes after trying the swap, trailers are cut one at a time down to one (least useful first, films also playing here last). Only if it is still under 5 minutes, the late SV ad goes (Screenvision allows that when short on time), then the last trailer. Always shown as a warning. Hand-edited playlists and a set trailer count are never cut unless the user clicks "Cut it down for me" (`canTrim`).
- Closed days (`state.closed`, `input.closed`): no shows on them, the repeat count stops before them, and they never make an extra playlist.
- Content: every clip has to be on the projector of each screen the playlist ends up on after a theatre swap (`checkContent()`). A missing feature is an error, anything else a warning.
- Draft: when a week has no SV ads yet, the last known pair of that rating lends its LENGTH only (`standIn()`). The playlist is marked DRAFT and the missing ad stays an error.
- Jobs: each projector has the same list, ingest, keys, one job per playlist, schedule. A playlist job is only done when the total length (or the pasted playlist) matches, and that result belongs to the exact playlist content, any change resets it. Keys are done when the pasted GDC KDM page covers the run or somebody ticks them, and a paste that says the key is missing always wins. Trailers that are not in this week's playlists never hold up the ingest job.
- Key check (`readKeys()`, `keyGaps()`): the details GDC shows for a film, pasted on the Keys page of that screen (one film or several, or only from KDM Annotation down). The dates are day first and in UTC, and are turned into theatre time (`DEFAULT_CFG.timeZone`). Every single show has to fit inside one key, two keys that follow each other are fine. A key UUID that is already on the other screen is refused, a key only works on one server. The real text is a fixture, keep it. Saved in `state.keys`, shared with the draft.
- Live updates (`pull()` in app.js): once a minute the page asks `/data/now`. New data goes in by itself, but when it would change the content or the times of any playlist it waits behind a banner until somebody clicks. Never let new data change a playlist while somebody is building it. The same check also loads a page again that failed to load, moves an idle page to the new day and week, keeps the open admin page current (`PBAdmin.refresh()`), and reloads an idle page after the site was updated (`app` in `/data/now`). `typing()` decides when it has to wait. Nobody should ever need the Refresh button.
- Schedule check (`readSchedule()`, `checkSchedule()`): the list view of the GDC scheduler, pasted on the Schedule job of that screen. GDC shows one month at a time, so pastes add up per day (`state.booked`) and the page says which days it still waits for. It is compared with the plan as it is now, every time. GDC cuts the seconds off (15:19:32 reads 15:19). One minute off passes with a note, since the seconds can't be seen. Names may be short (`SVW51 Doomsday`), the SV week has to be right. The real text is a fixture, keep it.
- Party playlists (`partyPlaylist()`, `plan.parties`): `PARTY Title`, one per film, on both screens whichever one the film plays on. Black 1min, DeSimone PreShow, rating card, feature, Black 5sec, all in the film's own framing. No ads, trailers or added clips. A Flat or F-200 film opens with Show Start - Flat, an F-200 film gets Projector F-200 on the film. They are a backup staff load by hand, so they are never scheduled, never in a saved week, and a missing key or clip on the other screen is only a note on that job. Nobody deletes them between weeks, so a held over film with the same feature CPL counts as done (amber) until somebody checks it.
- Paste check (`readGdc()`, `checkPaste()`): the text of the GDC playlist editor, highlighted with the timecodes. GDC cuts the frames off the times, so a clip may be up to 1.5s off. Cues are written as `Cue:<time in the playlist>[number] label` under their clip. The number is not always frames (`[638]` was seen), so it is ignored. A clip added by hand can have a made up name, the right length in the right spot is enough. The real text is a fixture in `engine.test.js`, keep it. Text without timecodes falls back to names only (`checkNames()`).
- Ticks (`state.ticks`, group then keys): clips, change steps, keys and start times somebody checked off. They are shared with the draft, Undo skips them, a clip whose name or cues change loses its tick, and they clear when the default week moves on.
- What changed: compares with a saved playlist or an earlier one in the same plan (`diffPlaylists()`).
- Changing a film's start date sets the end to the first Thursday after it (`endForStart()`, a Thursday start ends Wednesday so it stays inside the 7 day cap). Typing an end date yourself keeps it. The TOP film on the page sets the dates for every film. Changing any other film only changes that film.
- Manual playlist calculator (`manualTimes()`): showtime + how far into the playlist the feature starts + pauses gives the playlist start, feature start and end, show end and credits cue.
- Theatre assignment: default screens are #1 for 3:30 and 6:30, #2 for 4:00 and 7:00. If the turnaround before a preshow is under 15 minutes, try the swapped layout. If neither reaches 15, take the better one when it is at least 5 minutes and warn. Under 5 is an error that needs a manual call.
- Default run is the upcoming Friday through the following Thursday, always, whatever the film's open date is. On a Friday it is that same day. `defaultDates()` in the engine. The page goes back to it whenever the default week has moved on since the last visit (`rollWeek()`).
- A film can run at most 7 days (new bookings are not known further out). A week can still have one film through Tuesday and a new one opening Wednesday.
- Trailer cleanup rule (for the trailer script and the future trailer UI): never delete or replace a trailer that is in a playlist currently running or scheduled, even if it is old or superseded by a newer version. Retire it only after its last playing day. Until then it is not on the Delete tab at all, the Status tab has the note. Reason: swapping mid-week means recalculating times and editing playlists for no benefit. A held-over film is handled by making a Fri-Sun playlist and editing the Mon-Thu one.
- Missing runtimes or missing SV ads are loud errors. Never silently produce times from partial data. The script follows the same idea when it writes the tab: a row it cannot date or time safely is left out and Discord gets an alert, it never guesses.

Do not change these numbers or rules without Liam saying so. If a rule changes, change the engine AND the test AND this section in the same commit.

## History and admin (important)

- "Save week" writes a permanent snapshot to SQLite at `db/history.db`. Plans can never be edited or deleted. SQLite triggers enforce it, and there is no delete or update endpoint. Never add one. Schema changes must be additive (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN`).
- Replacing: a new save can take over from older plans (`plan_replaced`, insert only). The old plan stays as it was and stops counting from the new plan's first day (`livePlans()`).
- The shared draft (`draft` table, `/data/draft`) is one row that is overwritten all the time. It is not history. A save needs the current `rev`, so two computers never overwrite each other silently.
- `GET /api/script` is called by the script on every run. It returns the trailers in live playlists, the saved playlists that no longer match the sheet (`savedProblems()`, the script posts them to Discord), and it is how the page knows when the script last ran.
- Sample data must never be saved (`canSave` is false unless `ALLOW_SAMPLE_SAVE=1`, which is for tests only).
- The admin pages have their own password, a signed httpOnly cookie and a rate limit (5 wrong tries per address, 30 for everybody together, 15 minutes). The routes are under `/manage/api`, not `/api`, so the proxy keeps them private. No `adminPassword` means no login button and no admin routes at all. Do not weaken any of that.
- Google credentials stay on the server. `/data/rows` is the only sheet data the browser can ask for. The trailer lists and rules are admin only.

## Conventions

- Plain JS, no build step, no semicolons, two-space indent. Keep `engine.js` pure so it stays testable in Node.
- All server config lives in the single CONFIG block at the top of `server.js` (env vars override). Do not scatter config around.
- Bootstrap 4.3 links must be exactly: `cdn.jsdelivr.net/npm/bootstrap@4.3.1/`, `cdn.jsdelivr.net/npm/popper.js@1.14.7/`, `code.jquery.com/jquery-3.3.1.slim.min.js`.
- Write docs and comments without semicolons.
- Every rule change gets a test. Use the `synth()` dataset in `engine.test.js` when you want numbers you can verify by hand.
- Dates are ISO strings (`2026-11-23`) and times are seconds. No `Date.now()` in the engine.

## Common edits

| I want to... | Change |
|---|---|
| Default showtimes | `DEFAULT_SLOTS` in `engine.js` |
| Screen names or IPs | `DEFAULT_CFG.screens` in `engine.js` |
| Turnaround, lead time, preshow target, pause length, 7-day cap | `DEFAULT_CFG` in `engine.js` |
| Trailer picking, cross promo, hand-picked lists | `pickTrailers()`, `eligibleTrailers()` and `buildSegmentPlaylist()` |
| Default end date, manual calculator | `endForStart()`, `manualTimes()` |
| Add or move a cue or clip | `assemble()` |
| Ad choice or tie-breaks | `findAd()` |
| Which films default to which showtimes | `defaultFilmSlots()` |
| Theatre swap logic | `assignScreens()` |
| Short on time cuts | `nextCut()` in `buildPlan()`, `keepOrder()` |
| Something on a page | `public/app.js` (`tonightPage()`, `planPage()`, `editPage()`, `cinemaPage()` with `ingestJob()`, `keysJob()`, `buildJob()`, `scheduleJob()`), looks in `public/style.css` |
| Something on an admin page | `public/admin.js`, routes in `server.js` |

## Checking UI changes

There is no browser test suite. After UI edits, run `npm test`, then load the page. A quick headless check that worked well: serve the app, open it in jsdom with a seeded `localStorage['pb-state-v1']`, click the Save button, and confirm no page errors. For visuals, headless Chrome screenshots work (swap the CDN CSS for a local copy if the sandbox has no internet).

## Deploying

    edit on a branch -> pull request (CI runs the tests) -> merge to main
    -> CI builds the image and pushes ghcr.io/<owner>/playlist-builder:latest and :sha-xxxxxxx
    -> Watchtower on vm1-public-apps pulls it on its daily run (4am) and restarts the container
    -> to deploy right now:  cd ~/stacks/playlist-builder && docker compose pull && docker compose up -d

Rollback: pin an older image with a `docker-compose.override.yml`, the steps are in the README. Watchtower stays on a pinned `:sha-` tag, so it does not jump back. Everything added to the draft or the database has to stay readable by the version before it, or a rollback breaks. The last version before ShowKeeper is commit `e410030` (image `:sha-e410030`).

The compose file, `.env.example`, and README have the setup steps. History lives in the `pb-db` Docker volume, so back it up (README has the command) and never run `docker compose down -v`.

## Projectors and the delivery server

- `scripts/gdc_status.py` reads the GDC SR-1000 web interface READ-ONLY. GDC's third-party TMS API docs are not public, so this uses the web UI's own JSON endpoints (they need a login, there is no anonymous read). It logs in as the lowest level (User), reads a fixed allowlist of status pages (now-playing, playback log, schedule, health, alerts), and logs straight back out, so no session lingers. It NEVER plays, stops, edits, schedules, ingests, deletes, or changes a setting. The only writes it ever makes are the login (POST /login/Login) and the logout (PUT /login/Logout). The allowlist is in the file and the tests assert no control path can slip onto it. It is OFF until `GDC_ENABLE` is set on the PC, and it talks to the servers by local IP (never the Pangolin hostname). This is the sanctioned "start read-only" step. Anything that writes to the servers (creating playlists, downloading keys) is NOT built and would be a separate, carefully reviewed change.
- NEVER connect to the QNAP (the Deluxe delivery server), not from the script, the server or the page. The ingest list comes from emails and the projector scan.
- `gdcFilter()` in `app.js` is a bookmarklet Liam clicks on the GDC page. It may only hide things on his screen. It must never click, load or send anything.

## Never

- Never commit `.env`, `service-account.json`, or anything in `db/`. The same goes for any token, password, webhook or email address inside `scripts/`.
- Never push straight to main with failing tests. A merge to main ships to the theatre within a day.
- Never make the history mutable, never save sample data, never expose Google credentials to the browser.
