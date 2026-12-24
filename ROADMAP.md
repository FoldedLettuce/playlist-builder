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
- Closed days, ready light, double-check (type the length, or paste the playlist to check clips, order, lengths and cues), party playlists, schedule check from the GDC list view, installed key check from the film details on GDC, live updates that never change a playlist under your hands, what changed view, week timeline, drag to reorder, undo
- Shared draft, replacing a saved plan, out of date alerts, sheet age, per projector content check, ingest list with the GDC folder filter
- ShowKeeper: Tonight, Plan, and one page per projector with its jobs from top to bottom. Admin pages after a login
- The sheet only needs Printout and (hidden) Currently Downloaded
- Script: every ad download goes through the certifi first opener and says exactly what failed, weekly ad folders are archived on day 7, finished weeks no longer show as "not ingested yet"
- Script saves KDMs from email into a Keys folder (never uploads), full run details go to the LOG Discord channel, and the weekly ad cleanup also catches folders that do not end in `_chicago`

- The script uploads straight to this app, the sheet is no longer the database. It only gets what the Printout is made of
- Trailers page in the admin: needs review, to download, to delete, skipped, available, installed, special ads, status, and the slug rules with one click fixes
- Booth sheet: the week's schedule and every playlist on paper

## Check in real life
- First Dropbox special ad download on the theatre PC (test one by hand with `python trailer_automation.py --get-ad "<dropbox link>"`)
- The GDC folder filter against the real GDC page

## Maybe later
- A "Scan now" button: the script stays on between runs and asks the site every few seconds if somebody pressed it

## Decided against
- Moving the download and delete decisions out of the Python script. They work, they are tested, and the app only needs to show them
- Picking GPG or GEN Coke automatically. That pick is made by hand
- Asking GDC for API access

## Later ideas (not promised)
- Move the Coke dates and special ads typed on the Printout into the admin page too, and let the app fill them in
- Build the Printout from here and drop the sheet completely
