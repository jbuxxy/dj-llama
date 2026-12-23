<p align="center">
  <img src="public/icon.png" alt="" width="112"><br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/wordmark-dark.svg">
    <img src="docs/brand/wordmark-light.svg" alt="DJ Llama" width="300">
  </picture>
</p>

<p align="center"><strong>Plex-native music discovery for your *arr stack.</strong><br>
AI-scored album and artist recommendations, mood search, Plex playlists, and a built-in downloader for anything you're missing. Self-hosted.</p>

<p align="center">
  <a href="https://github.com/jbuxxy/dj-llama/actions/workflows/ci.yml"><img src="https://github.com/jbuxxy/dj-llama/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/jbuxxy/dj-llama/releases"><img src="https://img.shields.io/github/v/release/jbuxxy/dj-llama?color=0cc75c" alt="Latest release"></a>
  <a href="https://github.com/jbuxxy/dj-llama/pkgs/container/dj-llama"><img src="https://img.shields.io/badge/ghcr.io-jbuxxy%2Fdj--llama-0cc75c?logo=docker&logoColor=white" alt="Docker image"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0cc75c" alt="MIT license"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dashboard-dark.png">
  <img src="docs/screenshots/dashboard-light.png" alt="DJ Llama dashboard: today's pick with a Spotify preview, recently approved albums, and listening activity">
</picture>

DJ Llama learns your taste from what you actually play in Plex, asks your AI provider (plus ListenBrainz and YouTube Music) for artists and albums you're missing, scores them, and gives you a review queue. Approve one and DJ Llama downloads it; the rest of your library becomes daily mixes, seasonal playlists, and mood mixes pushed back into Plex.

Your data stays on your server: one container, an embedded database by default, and Plex as the only sign-in.

## Screenshots

| Discover | Search & request |
| --- | --- |
| ![Discover: pending recommendations as cards with genre tags, streaming previews, and approve/reject](docs/screenshots/discover.png) | ![Searching for an album to request](docs/screenshots/search.png) |
| **Playlists** | **Downloads** |
| ![Playlists: Daily Mixes, curated, imported and seasonal playlists in one filterable list, each on its own schedule](docs/screenshots/playlists.png) | ![Downloads on the Requests page: in progress, needs attention, waiting and done, each explained in plain words](docs/screenshots/requests.png) |
| **Library** | **Downloader settings** |
| ![Library: artist and album counts, quality of downloaded songs, recently added covers and an A-Z artist grid](docs/screenshots/library.png) | ![Downloader settings: quality slider with minimum, preferred and maximum, source order and folders](docs/screenshots/downloader.png) |
| **Taste Map** | **AI usage** |
| ![Taste Map: every library artist and recommendation plotted by how they sound](docs/screenshots/taste-map.png) | ![AI usage: spend this month, spend per day, and cost by feature, with an optional budget](docs/screenshots/ai-usage.png) |
| **Analytics** | **Library health** |
| ![Analytics: recommendations per batch, approval rate over time, and top genres by approval rate](docs/screenshots/analytics.png) | ![Library health: downloads that gave up and fake lossless files, each with a one-click fix](docs/screenshots/library-health.png) |

<p align="center">
  <img src="docs/screenshots/mobile-dashboard.png" alt="Mobile dashboard" width="31%">
  <img src="docs/screenshots/mobile-discover.png" alt="Mobile Discover with swipe-to-approve" width="31%">
  <img src="docs/screenshots/mobile-playlists.png" alt="Mobile playlists" width="31%">
</p>
<p align="center"><sub>Installable as a phone app (PWA), with swipe-to-approve on Discover.</sub></p>

## Features

**Discovery**
- **Album-level recommendations.** DJ Llama suggests individual albums, both gap-fills (missing studio albums from artists you own) and net-new finds, without grabbing whole discographies.
- **AI you choose.** Anthropic, OpenAI, Gemini, Ollama, or any OpenAI-compatible endpoint, including local models.
- **Similar-track sources.** ListenBrainz and YouTube Music's song radio (both free, always on) find tracks related to what you play; tracks both agree on rank higher.
- **Weighted scoring that learns.** Consensus, similarity, genre overlap, AI confidence, popularity, and your own approve/reject history all feed the score.
- **Learns from what you keep playing.** Every Plex play is recorded, with skips detected. A month after an approved album lands, DJ Llama checks whether you kept playing it, tried it, or never played it, and tunes your genre scores (and, if you turn it on, your scoring weights) to match. The dashboard's *Did It Stick?* card shows how your picks fared.
- **Sounds like, and a Taste Map.** With a provider that offers embeddings (Gemini, OpenAI, Ollama), artists get a *Sounds like* strip, mood search shows matching library artists instantly, and the Taste Map plots your library against your recommendations.
- **Mood search.** *"Rainy day jazz"* or *"something like Boards of Canada but darker"* is a valid query.
- **Review your way.** Cards, a list, or a card stack on desktop; swipe on mobile; keyboard shortcuts (`j`/`k`, `a`, `r`); an Audition queue that plays every pending preview back-to-back.
- **Auto-request** downloads the recommended album of high-scoring picks without waiting for you (admins and trusted users only; whole discographies are never automatic).
- **Previews** from Spotify, YouTube, Apple Music, and Deezer on every card.

**Library and requests**
- **Built-in downloader.** Missing songs, album requests and approved recommendations are fetched directly from Deezer, Soulseek (slskd), Usenet (Prowlarr + SABnzbd), torrents (Prowlarr + qBittorrent) or YouTube. Members' requests, Discover approvals and playlist downloads wait for an admin unless the admin marks them Auto-Approve; whole discographies and new-release follows always need an admin's confirmed OK. A missing song brings the album it first appeared on, or just the single when that's all there is; an artist approval brings their albums, or follows them: each new release is fetched the day it's out, or waits for your OK if you chose "ask me first". Every file is checked (real quality, length, full decode, and "lossless" files that are really MP3s), tagged, filed with your existing folder layout and scanned into Plex, and duplicates of songs you already own are never downloaded.
- **Quality you choose.** A three-handle slider sets the minimum, preferred and maximum quality (Standard, High, Lossless, Hi-Res); each song is fetched as close to preferred as any source allows, never below the minimum, and songs below preferred are upgraded automatically when a better copy turns up.
- **Failures fix themselves.** Rejected copies are never retried, incomplete albums fetch their missing songs as singles, a broken source (expired login, unreachable server) is set aside while the others keep working, and anything not available yet is checked again automatically. The Requests page shows what's in progress, waiting, done or needs you, in plain words.
- **Search and request** any artist, album or song from the Apple Music catalog, and track it until it lands.
- **Library page.** Every artist and album you own, A-Z, with what was recently added and the quality of downloaded songs.
- **Identify song.** Tap the mic, let it hear what's playing, and DJ Llama (via Shazam) finds the track and offers to request the album.
- **Library sync and health.** Your music folder itself is the record of what you own (read from the files' tags, re-read only when a file changes); Plex syncs per user. Health checks cover downloads that gave up and "lossless" files that are really MP3s, each with a one-click fix.

**Playlists, pushed to Plex**
- **Daily Mixes** split your liked, recent, and popular tracks into genre mixes, refreshed every day from your own library.
- **Sequenced like a DJ set.** Generated playlists flow by harmonic key, beat-matched tempo steps and an energy arc that peaks about two-thirds through, with no artist back to back. Tempo, key and energy come from a short excerpt of each track, plus Plex's own loudness, mood and (with Plex Pass) sonic analysis. Tracks you keep skipping turn up less. Any playlist can switch to shuffle.
- **Curated playlists** (Weekly Digest, Genre Focus, Mood Mix, Rediscover) on their own schedules.
- **Seasonal playlists** (Halloween, Christmas, Summer, and more) appear when the season starts and retire when it ends.
- **Discover Mix**: describe a vibe and the AI picks albums from your library and approved recommendations.
- **Import a playlist** from Spotify, Deezer, YouTube Music, or Apple Music; songs Plex already has are added in the source's order, and the rest are listed as missing. Missing songs are traced to the album they first appeared on (Apple Music's catalog, keyed by ISRC) and downloaded, and they fill in on the playlist automatically. Matching copes with featured-artist credits and censored titles.

**Running it**
- **Multi-user through Plex.** Anyone with access to your Plex server signs in with their Plex account and gets their own queue, weights, and playlists. Their album requests wait for an admin's approval unless you mark them trusted.
- **Activity center.** Everything running (scans, syncs, playlist builds) shows in the header with progress, and pages refresh themselves when it lands.
- **AI cost control.** Every AI call is metered: spend per day and by feature, with an optional monthly budget that pauses AI features once it's reached. Scheduled scans can go through Gemini or Anthropic batch APIs at about half price.
- **Notifications** via Discord or JSON webhooks, ntfy, Telegram, Pushover, or Apprise (80+ services), for finished scans, scheduled digests and a reached AI budget.
- **Analytics** on approval rates, genre trends, and time-to-act.
- **Ops built in.** Backup and restore, pre-migration auto-backups, job history, system health, and an embedded-to-PostgreSQL migration tool.
- **Export** recommendations as JSON, CSV, M3U, or XSPF.

## Quick start

DJ Llama ships as a Docker image with an embedded database (PGlite), so there's no separate PostgreSQL to run:

```sh
mkdir dj-llama && cd dj-llama
curl -fsSLO https://raw.githubusercontent.com/jbuxxy/dj-llama/main/deploy/docker/docker-compose.pglite.yml
(umask 077 && echo "DJLLAMA_ENCRYPTION_KEY=$(openssl rand -hex 32)" > .env)
docker compose -f docker-compose.pglite.yml up -d
```

Open `http://localhost:3000` and sign in with Plex. The first account to sign in becomes the admin, and the setup wizard walks you through your AI provider; download sources and your music folder are set under Settings > Downloader. Database migrations run automatically on every start.

**External PostgreSQL** instead of the embedded database:

```sh
git clone https://github.com/jbuxxy/dj-llama.git
cd dj-llama/deploy/docker
mkdir -p secrets && chmod 700 secrets
(umask 077 && printf '%s\n' 'change-this-password' > secrets/postgres_password)
cp .env.example .env
echo "DJLLAMA_ENCRYPTION_KEY=$(openssl rand -hex 32)" >> .env
docker compose up -d
```

To move an embedded install to PostgreSQL later, use **Settings → Administration → Move to PostgreSQL**. It copies everything to the target and leaves the embedded database untouched.

**Downloads** need your music library mounted into the container (read-write) and a scratch folder for downloads in progress; uncomment the `/music` and `/downloads` lines in the compose file, then pick sources under Settings > Downloader.

**Coming from Lidarr?** Tick *Coming from Lidarr?* in the setup wizard, or use **Settings → Downloader → Import from Lidarr** on an existing install. DJ Llama reads Lidarr once: its monitored albums that never arrived become requests the built-in downloader fetches (artists are not followed; following is a separate choice in DJ Llama). Nothing from Lidarr is kept (no URL, key or Lidarr ids), and older MusicBrainz-keyed picks and requests are moved onto Apple Music catalog ids in the background. Mount your music folder as above; the first library scan reads every file once (roughly 15 files a second). Requests an older install sent to Lidarr show up on the Requests page with a **Hand to Downloader** button.

**Build from source** instead of pulling the image: add `-f docker-compose.dev.yml` to either command above, plus `--build`.

### Image tags

| Tag | What it is |
| --- | --- |
| `:stable` | The newest release. Recommended. |
| `:2026.11.6` | A specific release, for pinning. |
| `:latest` | Every commit to `main`, between releases. |

## Requirements

| Service | Required | Purpose |
| --- | --- | --- |
| **Plex** | Yes | Sign-in, listening history, library sync, playlist export. Plex Pass sonic analysis improves playlist ordering when present |
| **AI provider** | Yes | Anthropic, OpenAI, Gemini, Ollama, or any OpenAI-compatible endpoint |
| **slskd** | Optional | Soulseek source for the built-in downloader |
| **Prowlarr + SABnzbd** | Optional | Usenet source for the built-in downloader (whole albums). Give DJ Llama addresses each one accepts: an IP, or a host in Prowlarr's Allowed Hosts / SABnzbd's whitelist. Downloads use their own SABnzbd category (`djllama`) so nothing else picks them up |
| **Prowlarr + qBittorrent** | Optional | Torrent source for the built-in downloader. Uses the torrent indexers already enabled in Prowlarr. qBittorrent's WebUI must accept DJ Llama (its subnet whitelist, or a username and password) |
| **Database** | Built in | Embedded PGlite by default, or external PostgreSQL via `DATABASE_URL` / `DB_*` |

### Integrations

| Service | Used for | Setup |
| --- | --- | --- |
| **ListenBrainz** | Similar tracks | None; always on |
| **YouTube Music** | Similar tracks (song radio) | None; always on |
| **Wikidata** | Artist bios and external links | None |
| **Fanart.tv / TheAudioDB** | Artist images | Optional, admin-configured |
| **Shazam** | Identify song | None |
| **Spotify, Deezer, YouTube Music, Apple Music** | Previews and playlist import | None; public endpoints, no account connection |

## How it works

1. **Collect** what you own (your music folder).
2. **Analyze** your Plex listening history into a taste profile.
3. **Discover** candidates from the AI, ListenBrainz, YouTube Music, and your own library.
4. **Resolve** each one against the Apple Music catalog, with images and genre-aware disambiguation.
5. **Score** with the weighted formula, tuned by your past decisions.
6. **Filter** out what you already own, artists you rejected recently, and low scores.
7. **Store** the batch for review.

The pipeline runs on the schedule you set in **Settings → Schedule**, or on demand from the scan button in the header.

## Configuration

Most configuration lives in the web UI: connections, discovery preferences, schedules, and administration. For zero-touch setup, set `AI_PROVIDER` and `AI_MODEL` (plus `AI_API_KEY`) in `.env`; see [`deploy/docker/.env.example`](deploy/docker/.env.example) for everything else.

**Encrypt your credentials.** With `DJLLAMA_ENCRYPTION_KEY` set, Plex tokens and API keys are encrypted at rest with AES-256-GCM; without it they're stored in plain text. Use a long random value (`openssl rand -hex 32`), keep it out of version control, and back it up: a restore under a different key lists the credentials you'll need to re-enter, and `scripts/rotate-encryption-key.ts` rotates it in place.

**Behind a reverse proxy**, set `ALLOWED_ORIGIN` to the exact public origin, such as `https://dj-llama.example.com`. It drives CORS, CSRF checks, and the session cookie. Cookies stay `Secure` in production; if you really run over plain HTTP, set `DJLLAMA_ALLOW_INSECURE_COOKIES=true` with a matching `http://` origin and accept that the session cookie can be intercepted.

**Dashboards.** Other apps, such as [Marquee](https://github.com/jbuxxy/marquee), can show DJ Llama's recommendations. **Settings → Administration → API Key** has the key to give them and the feed to read (`GET /api/v1/integrations/recommendations` with `Authorization: Bearer <key>`); **Make a New Key** replaces it. To manage it yourself, set `DJLLAMA_INTEGRATIONS_TOKEN` instead.

**Local and OpenAI-compatible AI.** For Open WebUI, choose **OpenAI-Compatible** with a base URL ending in `/api` (for example `http://<open-webui-host>:<port>/api`). Other compatible servers take their root or a `/v1` base. If a local model is slow to load, raise `DJLLAMA_AI_TIMEOUT_SECONDS` (for example `180`).

## Backup and restore

From **Settings → Administration**, or the API:

- **Backup:** `POST /api/v1/admin/backup` returns a JSON file with configuration, users, targets, and recommendation history. Add `?includeCaches=true` to include artist and genre caches.
- **Restore:** `POST /api/v1/admin/restore` takes that file and applies it in one transaction, so a failure rolls back cleanly.
- **Before migrations:** when an upgrade has pending database migrations, DJ Llama saves a backup to `DJLLAMA_BACKUP_DIR` (default `./backups/`) first and keeps the last 14. Disable with `DJLLAMA_AUTO_BACKUP=false`.

## Versioning

Releases use calendar versions: `YEAR.MONTH.N`, so `2026.10.1` is the first release of October 2026. Each release is a `vYYYY.M.N` tag on `main`, published as `ghcr.io/jbuxxy/dj-llama:YYYY.M.N` and `:stable`. Every other commit to `main` publishes `:latest`, whose footer shows the commit beside the version.

## Development

```sh
git clone https://github.com/jbuxxy/dj-llama.git
cd dj-llama
./scripts/dev-setup.sh   # PostgreSQL in Docker, dependencies, migrations, .env
bun run dev
```

Before committing: `bun run lint`, `bun run typecheck`, and `bun run test`. The database-backed tests need `DATABASE_URL` pointing at a Postgres you don't mind them creating and dropping databases on.

Commits follow [Conventional Commits](https://www.conventionalcommits.org/) (`type(scope): description`), enforced by `.githooks/commit-msg`. Turn it on once per clone with `git config --local core.hooksPath .githooks`.

Documentation screenshots come from `scripts/capture-screenshots.ts`, which borrows a signed-in session and scrubs usernames, emails, and hostnames before capturing.

> **Built with AI.** A human sets the direction, designs the architecture, and reviews the output; most code and tests are AI-generated.

## Security

Please report vulnerabilities privately. See [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE). DJ Llama began as a fork of [Digarr](https://github.com/iuliandita/digarr) and has since been reworked around Plex-first sign-in and a smaller, focused feature set.
