# Trailer scripts

| File | What it is |
|---|---|
| `trailer_automation.py` | The trailer automation. Runs on the theatre PC every 15 minutes |
| `launcher.py` | What Task Scheduler runs. Pulls the newest `trailer_automation.py` from this repo, checks it, runs it |
| `make_env.py` | One time helper, copies your private settings out of the old script into `.env` |
| `.env.example` | The settings that live in `.env` on the PC (never committed) |
| `TrailerManager.gs` | The Google Apps Script for the sheet. Paste it into the sheet's Apps Script editor by hand, then Deploy, Manage deployments, New version. Set `WEB_SECRET` there only, never here |
| `test_trailer_automation.py` | Tests for CPL timing and the keep rule |

## Switch the theatre PC to the launcher (once)

All of this happens in the folder that has your current `trailer_automation.py`.

1. Download `launcher.py` and `make_env.py` from this folder into that folder.
2. `python make_env.py` adds any private settings still written inside your current script to `.env`. It never changes a value that is already filled in. Run `python make_env.py --show` to see which settings are filled (names only).
3. Nothing to fill in for the playlist app. The PC asks to connect by itself, posts a code to Discord, and you approve it on the app's admin page, Theatre PC. (`PLAYLIST_APP_URL` and `PLAYLIST_APP_TOKEN` in `.env` still override that.)
4. `python launcher.py --check` should say everything is ready.
5. `python launcher.py --dry-run` shows what it would do.
6. In Task Scheduler change the action from `trailer_automation.py` to `launcher.py`. Same folder, same 15 minute trigger.

## How updates work

- Every run the launcher downloads `scripts/trailer_automation.py` from `main`, checks it is valid Python, and swaps it in. The old one is kept as `trailer_automation.py.prev`.
- If a new version crashes on its first run it is rolled back at once, the bad version is remembered in `launcher_bad.txt` and skipped.
- If GitHub is down it runs the copy on disk.
- To pin a known good version put `LAUNCHER_REF=<commit id>` in `.env`. To stop updating put `LAUNCHER_UPDATE=0`.
- `launcher.py` never updates itself. Change it by hand on the PC.
- Anything merged to `main` that touches `trailer_automation.py` reaches the PC within 15 minutes. Tests run first in CI, but still prefer a pull request.

## Handy modes

- `--check` tests every connection
- `--dry-run` shows the plan and sends nothing
- KDMs: any email from `digital.keys@bydeluxe.com` (or with KDM in the subject or an attachment name) has its KDM files (loose `.xml` or inside a `.zip`) saved as they came into `Keys` inside the ads folder (`KDM_DIR` changes it). Other `.xml` files are ignored. The first run after an update also looks back `KDM_LOOKBACK_DAYS` days once. Versions you would not play (3D, open captions, IMAX and other premium or chain versions, foreign audio) go to `Keys\Extra`. Atmos, 7.1, subtitled and Redband keys go there only when a plain key for the same film and server exists. Expired keys are deleted from both folders, and already expired ones are never saved. New keys are announced on the main Discord channel. Nothing is uploaded to the servers
- The LOG Discord channel gets a line every run, and the full log lines of any run that downloaded, archived, saved a key, or hit an error (`LOG_DETAIL`)
- `--get-ad "<link>"` downloads one ad ZIP right now (a Dropbox special or a Cielo link) and prints exactly what happened. Good for testing a link that failed
- `--dump-installed` reads both projectors fresh into `installed_dump.csv` (names, run lengths, FFEC)

## Where the data goes

The script uploads the playlist data and every trailer list to the playlist app. The lists and the rules are on the app's admin page, Trailers and Rules.
Once an upload went through, the sheet only gets Currently Downloaded and the special ads, which is what the Printout is made of. Every other tab except Printout can be deleted, and Currently Downloaded can be hidden (not deleted).
`SHEET_ALL_TABS=True` in `.env` fills every tab again.
`python launcher.py --check` has a `Playlist app` line that says if uploads work.

## The Playlist Data table (what the playlist builder app reads)

Every run the script rebuilds the `Playlist Data` tab from what is on the projectors. Nobody types in it.

One time setup after this version:
1. Open the sheet, Extensions, Apps Script, and paste the newest `TrailerManager.gs` over the old one. Keep your own `WEB_SECRET` line.
2. Deploy, Manage deployments, pencil icon, Version: New version, Deploy.
3. On the theatre PC run `python launcher.py --check`. The new `Printout block` line should list your Coke flight and special ad rows.
4. `python launcher.py --dry-run` writes `playlist_data_preview.csv` next to the script. Open it and look it over before the first real push.

Things you type on the Printout under the EXCLUDE line:
- `2026 Coke Flight 11` in column A and the dates in column B (`10/30 - 12/3`). Already how you do it.
- `GPG TITLES: Title One, Title Two` in column A whenever a GPG Coke flight is on the servers. Only you know which animated titles it is for.
- The Special Advertisements table as before. Chevy dates are read from it unless a campaign email already gave them.

Alerts land in the main Discord channel under "Playlist Data tab". Rows the script cannot date or time safely are left out of the tab until the alert is fixed.
- Version check: the first run after the launcher swaps in a new script posts `Script updated: now running version abc12345 (was ...)` to the Discord log channel (the version is the first 8 characters of the file's sha256).

## GDC status reader (read-only, optional, off by default)

`gdc_status.py` logs in to each SR-1000 web interface, reads a short fixed list of status
pages, and logs straight back out. It NEVER plays, stops, edits, schedules, ingests, deletes,
or changes any setting. The only writes it makes are the login and the logout. Reads are limited
to an allowlist in the file, so it cannot call a control endpoint even by mistake.

It is off until you set the switch. By hand, to see what it would collect (posts nothing):

    python gdc_status.py --dry            # lean every-run set
    python gdc_status.py --dry --full     # every page
    python gdc_status.py --dry --screen 1 # one screen

Settings (in the same `.env`):
- `GDC_ENABLE=1`           master switch, off unless this is set
- `GDC1_URL=http://10.0.0.187`   Cinema 1 base URL (its local IP, http, no trailing slash)
- `GDC2_URL=http://10.0.0.188`   Cinema 2 base URL
- `GDC_PASSWORD=`         the User-level password (same on both screens)
- `GDC_LEVEL=User`        login level, leave as User (the lowest)
- `GDC_TIMEOUT=2`         seconds per request, no retries
- `GDC_HOURS=`            `` = full cadence any time. `14-23` = full cadence 2pm to 11pm local, and about once an hour outside it (never fully off, so late-night remote work is still picked up)
- `GDC_INSECURE=0`        only set 1 if a screen ever serves https with a self-signed cert
- `GDC_LOG_LINES=40`      how many of the latest playback-log lines to keep

Login shows briefly in the server's Currently Active Users while it reads, then the logout
clears it at once. Multi-user mode is on, so it never kicks a person out of the booth. It never
touches the QNAP.
