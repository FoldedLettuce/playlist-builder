# ShowKeeper

Pick the features, dates and showtimes. It tells you exactly what goes in each GDC playlist
(clips, CPL names, cues) and the exact time code to schedule each one at.

Working on the code? Read `CLAUDE.md` first.

## What's in here
- `/` the builder (staff login is basic auth in CONFIG)
- **Save week** on Plan stores a snapshot forever in `db/history.db` (SQLite, built into Node 22, nothing extra to install). Saved plans can't be edited or deleted, not even by SQL. Back that file up.
- **Admin login** at the top right (only there when `ADMIN_PASSWORD` is set) adds the admin pages: trailer lists, rules, every saved plan (with reopen and a JSON export) and the roadmap. Use a long password.
- Sample data can't be saved (the history is permanent, so no junk goes in).
- A film can run at most 7 days.

## Run it locally
    npm install
    npm start            # http://localhost:3000 using SAMPLE data (placeholder run lengths)
    npm test             # engine + server tests

## Real data
The trailer script on the theatre PC uploads to the app whenever something changed.

1. If a proxy login sits in front of the app, let `/api/*` through without it and nothing else. All of it needs a key. The app lives at https://playlist-builder.foldedlettuce.xyz
2. The PC asks to connect on its next run and posts a code to Discord.
3. Open the admin page, Theatre PC. If the code matches, approve it. No other computer can ask after that, until you click "Pair a computer".

The trailer lists and rules are on the admin page under Trailers and Rules.

Fallback only, used until the first upload arrives: `DATA_SOURCE=sheet`, `SHEET_ID`, and a Google service account key saved as
`service-account.json` (share the sheet with its email address, Viewer is enough).

The browser never sees Google credentials. It only calls `/data/rows`.

## Deploy on vm1 with Docker (step by step)

The image is built by GitHub Actions on every push to `main` and published to GitHub Container Registry.
Watchtower then pulls it.

**One time, on GitHub**
1. The repo is https://github.com/FoldedLettuce/playlist-builder (public).
2. Watch the first run under the Actions tab. When it's green, the image exists at `ghcr.io/foldedlettuce/playlist-builder:latest`.
3. A new package is private by default, even in a public repo. Go to your GitHub profile, Packages, `playlist-builder`, Package settings, Change visibility, Public. Then vm1 and Watchtower need no login at all.

**One time, on vm1-public-apps**
1. `mkdir -p ~/stacks/playlist-builder && cd ~/stacks/playlist-builder`
2. Copy `docker-compose.yml` and `.env.example` (as `.env`) here, put the Google key next to them as `service-account.json`, and fill in `.env`.
3. The compose file already points at `ghcr.io/foldedlettuce/playlist-builder:latest`.
4. `docker compose up -d` then check `docker compose ps` shows it `healthy`.
5. In Pangolin add a resource pointing at `<vm1 ip>:3040`. The app has its own staff login, so decide if you also want Pangolin auth in front.
6. Optional: add an Uptime Kuma HTTP monitor on `/healthz` (it needs no login).

**Auto-update with Watchtower**
- The compose file already carries the `com.centurylinklabs.watchtower.enable=true` label. If your Watchtower isn't in label-only mode it's harmless.
- With a public package Watchtower needs no registry login. Nothing secret is in the image, but it does contain the sample data and the theatre's IPs.
- If you ever keep the package private, make a classic token with only `read:packages`, run `docker login ghcr.io` on vm1, and mount `~/.docker/config.json` into Watchtower as `/config.json`. It has to be the plain file with base64 `auths`, a credential helper won't work.
- To deploy immediately instead of waiting for the daily run: `docker compose pull && docker compose up -d`.

**Going back to an older version**

Every version stays on GitHub as its own image, `:sha-` plus the first 7 characters of the commit on `main`. To go back to the one before ShowKeeper, on vm1:

    cd ~/stacks/playlist-builder
    printf 'services:\n  playlist-builder:\n    image: ghcr.io/foldedlettuce/playlist-builder:sha-e410030\n' > docker-compose.override.yml
    docker compose up -d

To return to the newest version:

    rm docker-compose.override.yml
    docker compose pull && docker compose up -d

Saved weeks and the plan in progress stay where they are both ways. This only changes the site. The trailer script on the theatre PC follows `main`, and works with both versions.

**Backups (do this, history is forever)**

    docker run --rm -v playlist-builder_pb-db:/db -v "$PWD":/out alpine tar czf /out/pb-db-$(date +%F).tar.gz -C /db .

The admin page's "Export all" button gives a JSON copy too. Never run `docker compose down -v`, it deletes the volume.

## How the rules are applied (engine.js)
- Playlist start = posted showtime + 10:00 - preshow length. Seconds are exact, e.g. 15:12:36.
- Reframe cues (Projector Flat / Scope / F-200) pause the playlist 10s and are counted in the math.
- Every schedule row is re-verified by re-adding the clips from the start time: feature must start 10:00 after
  showtime and the show must end at feature end + 5s black (within 0.5s, since GDC only takes whole seconds).
- Trailers: same rating first (lower-rated only if there aren't enough), never above, never the film itself,
  soonest N releasing on/after the playlist's first day, played furthest-out first. N is auto (4-5) so the preshow lands in 25-30 min.
- Playlists split on SV week (Monday) and whenever an ad changes mid-week (.5, .6, ...).
- Turnaround: default screens first, swap if under 15 min, accept 5-15 min with a warning, error under 5.
