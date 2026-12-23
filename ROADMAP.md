# Roadmap

## Done
- Script writes the `Playlist Data` tab (all nine roles with run lengths, FFEC, dates, `except_titles`) plus alerts, and the engine skips an ad for the titles in `except_titles`
- Special ads now come from the Cinema Productions information email and its Dropbox links (Cielo HBR emails ignored, weekly SV ads still use Cielo). A hand-saved `.eml` in `email_drop` is read too
- Trailer script and Apps Script are in the repo under `scripts/`, with a self-updating launcher
- Trailer keep rule (script asks the app which trailers are in a running or scheduled playlist, those are never put on the delete list)
- Playlist & schedule builder (exact time codes, SV week splits, theatre swaps, trailer picking, timing verification)
- Permanent history of every saved plan (can't be edited or deleted)
- Hidden admin page with its own password

- Pick and swap trailers on a playlist, held-over films default to the earlier run's trailers, cross promo, Thursday end default, manual playlist calculator, 30 minute preshow target
- Take out or add any clip on a playlist, deletes stay deleted, automatic cuts when the turnaround is short
- Closed days, ready light, double-check (length or paste), installed key check, what changed view, week timeline, drag to reorder, undo
- Shared draft, replacing a saved plan, out of date alerts, sheet age, per projector content check, ingest list with the GDC folder filter
- Script: every ad download goes through the certifi first opener and says exactly what failed, weekly ad folders are archived on day 7, finished weeks no longer show as "not ingested yet"
- Script saves KDMs from email into a Keys folder (never uploads), full run details go to the LOG Discord channel, and the weekly ad cleanup also catches folders that do not end in `_chicago`

## Up next (small, soon)
- Switch the app to `DATA_SOURCE=sheet` on vm1 and check a real week's plan against a hand built one
- Watch the first Dropbox special ad download on the theatre PC (test one by hand with `python trailer_automation.py --get-ad "<dropbox link>"`)

## Next (the big one): trailer management moves into this app
Goal: this app becomes the source of truth for trailers, ads, features and run lengths. The spreadsheet stops being the database.
1. Move the trailer data (available, currently downloaded, download/delete lists, slug rules, special ads) into the app's database, with a UI in the admin page.
2. `trailer_automation.py` talks to this app over an authenticated API (a token for the script) instead of writing to the sheet directly. It keeps doing the projector and email work. The app does the thinking and the bookkeeping.
3. The app writes ONLY the Printout section of the spreadsheet, for the manager. Everything else stays private to Liam inside the app.
4. The `Playlist Data` tab (interim bridge) goes away once step 2 is live. The builder reads straight from the database.
5. Keep the same rules as today: never touch the Projector 1/2 "currently downloaded" columns by script, English 5.1 CCAP only, rating-based placement, the delete rules.

## Later ideas (not promised)
- KDM validity check per feature and screen, shown next to the schedule
- GPG vs GEN Coke ad picked automatically by animated title
- Download a week's plan as a one-page printable sheet for the booth
- Compare a saved plan with what's actually loaded in GDC (after the Next work)
