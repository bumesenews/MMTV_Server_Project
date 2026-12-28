# How this project works

Football live-streaming backend for a Flutter app. It scrapes FotMob fixtures and streaming Match URLs / m3u8 streams, builds JSON feeds, serves them over HTTP, and uploads to GitHub when content changes.

| | |
|---|---|
| **Package** | `football-live-streaming-backend` |
| **Timezone** | `Asia/Yangon` (canonical). Streaming URL clocks are often ICT / `Asia/Bangkok` and are converted to Yangon before matching. |
| **Production host** | AWS EC2 (~1GB RAM) + PM2 + low-memory Chromium |
| **Runtime** | Node.js ≥ 18 |
| **Entry** | `src/index.js` (PM2: `ecosystem.config.js`, process `football-streaming`) |

**GitHub is delivery + remote config only — not a database.**  
Working store = local `data/`. Flutter can read this server (`/flutter/*.json`) or GitHub raw URLs after upload.

**Architecture rule:** FotMob is the fixture source of truth. ESPN is the official backup. Streaming sites stay stream sources, except Socolive may supply today/tomorrow matches when both FotMob and ESPN list none.

---

## 1. What the system produces

| Feed | Local file | HTTP | Who owns it |
|------|------------|------|-------------|
| **MainLive** | `data/delivery/mainlive.json` | `/flutter/mainlive.json` | Admin panel only |
| **Matches** (SecondLive) | `data/delivery/matches.json` | `/flutter/matches.json` | Scraper (+ admin overrides / manual) |
| **Highlight 1** | `data/delivery/highlight1.json` | `/flutter/highlight1.json` (also `/flutter/highlight.json`) | Highlight job (Hoofoot) |
| **Highlight 2** | `data/delivery/highlight2.json` | `/flutter/highlight2.json` | Highlight job (Socolive) |
| **App version** | admin store | `/flutter/app-version.json` | Admin |

`mainlive.json` uses the **same match JSON shape** as `matches.json`, but the scraper **never** overwrites it. Admin MainLive is the only writer.

Also useful:

| Path | Role |
|------|------|
| `data/current.json` | Combined local cache (matches + last highlight snapshot) |
| `GET /api/health` | Liveness + last job flags |
| `GET /` | Index of feeds/endpoints |
| `/admin` | Admin UI (`public/admin/`) |
| `/api/admin/*` | Admin JWT API |

Default GitHub delivery repo paths: `matches.json`, `mainlive.json`, `highlight.json` / `highlight1.json`, `highlight2.json`, `results.json`.

---

## 2. Mental model (end-to-end)

```
FotMob fixtures (today + tomorrow)     ← source of truth for teams / date / kickoff
        │
        ▼
Match URL discovery (Today / schedule page per streaming source)
   · −60 / −45 / −30 minutes before kickoff (max 3 pre-kickoff attempts per source)
   · live catch-up: kickoff → +2h if still missing (cooldown ~5 min)
   · identity: home + away + Yangon date + kickoff
   · the first saved Match URL, automatic or admin, stops Match URL search on every website
   · if an admin Match URL stops working, automatic Match URL search starts again
   · Axios on Cakhia and Socolive first; if one list is blocked and no Match URL is saved yet, search the other website; Chrome only if that also fails
        │
        ▼
Stream extract (saved Match URL only)
   · −45 / −30 / −20 / −10 / −5, then every 5 minutes after kickoff  →  STOP at +30
   · a Match URL entered in the admin panel is opened directly, and the stream URL is taken from that page
   · the first playable stream is saved, then search stops for that match on every website
   · Axios first → Puppeteer only if Axios has no *validated* stream
   · Chrome header capture is skipped when the validated stream already has the source publish headers (Referer, User-Agent, Origin; Cookie only when that source requires it)
   · A header-capture timeout closes Chrome immediately so the 1GB host does not keep the browser open
   · header-aware HLS validation (Referer / UA / Origin / Cookie)
   · AVAILABLE only after validation.ok === true
        │
        ▼
matchesSync (expire kickoff+3h, merge streams, preserve Match URL state)
        │
        ▼
Match status (kickoff clock):  Scheduled → PREPARING_STREAM → LIVE → END
Stream status (search):        PREPARING_STREAM / SEARCHING / AVAILABLE / FAILED
        │
        ├──► data/delivery/matches.json  (always)
        └──► GitHub matches.json         (only if changed + auth OK)

Dedicated jobs (own crons, mutually exclusive with pipeline on 1GB):
  · Highlights → highlight1.json + highlight2.json
  · Domain check → Telegram only (never auto-edits sources.json)
```

Example for kickoff **20:00 Yangon**:

| Time | Match URL | Stream extract |
|------|-----------|----------------|
| 19:00 | attempt 1 (−60m) | — |
| 19:15 | attempt 2 (−45m) if still missing | — |
| 19:30 | attempt 3 (−30m) if still missing | starts if Match URL saved (−30 slot) |
| 19:45 | — | retry (−15) if needed |
| 19:55 | — | retry (−5) if needed |
| 20:00 | live hunt if still missing | kickoff extract |
| 20:05 | live hunt (cooldown) | +5 |
| 20:10 | live hunt (cooldown) | +10 |
| 20:15 | live hunt continues until +2h | **STOP** extract |
| 22:00 | live Match URL window ends | — |

---

## 3. Boot sequence

`src/index.js`:

1. Load `.env` (`dotenv`)
2. **`assertProductionEnv`** — in `NODE_ENV=production`, refuse weak/placeholder `ADMIN_JWT_SECRET` and `ADMIN_PASSWORD`
3. Create `Pipeline` → admin context → seed admin if none → attach admin
4. Start monitoring (Telegram, memory, PM2 helpers, domain monitor)
5. Express listen on `HOST`/`PORT` (defaults `0.0.0.0:3000`)
6. Start cron `Scheduler`
7. Staggered boot jobs (**1GB-safe**):
   - **+10s** → `pipeline.run({ forceStreamCheck: false })`
   - then Highlights, Results, and News, one job at a time
8. On SIGINT/SIGTERM → stop scheduler/monitoring, close HTTP + Puppeteer

`forceStreamCheck: false` on boot avoids OOM from deep-scraping every fixture at startup.

---

## 4. Job schedule

All crons use timezone **`Asia/Yangon`**. Module: `src/services/scheduler.js`.

### Production defaults (`ecosystem.config.js`)

| Job | Env | Cron | Output |
|-----|-----|------|--------|
| Main pipeline | `PIPELINE_CRON` | `*/5 * * * *` | `matches.json` (fixtures + Match URL + extract + status + publish) |
| Highlights | `HIGHLIGHT_CRON` | `0 5,8 * * *` | `highlight1.json` + `highlight2.json` (both hours run; 08:00 picks up 02:30 kickoffs) |
| Highlight playback | `HIGHLIGHT_PLAYBACK_CRON` | `0 6,12,16 * * *` | 06:00/16:00 verify and recover failed URLs; 12:00 also discovers new highlights |
| Results | `RESULTS_CRON` | `0 6,10 * * *` | `results.json` |
| News | `NEWS_CRON` | `40 6,12,18 * * *` | news feed inside this process; morning 06:40, midday 12:40, evening 18:40; two articles per run |
| Domain check | `DOMAIN_CHECK_CRON` | `0 * * * *` | Telegram; auto-updates `sources.json` after a confirmed same-site move |

Each pipeline tick also calls `expireStaleMatches()` (remove matches past kickoff+3h) before scrape.

### Code fallbacks if env vars are unset

| Job | Fallback |
|-----|----------|
| Pipeline | every **1** minute |
| Highlights | every **3** hours |
| Domain check | every **1** hour |

**Cadence note:** stream extract slots are 5 minutes apart (`STREAM_SEARCH_INTERVAL_MINUTES=5`). Keep `PIPELINE_CRON` at `*/5` (or tighter) so kickoff / +5 / +10 are not missed. `*/15` will miss slots.

### Mutual exclusion (1GB RAM)

Pipeline ↔ highlights ↔ results ↔ news **never run Chromium-heavy work at the same time**.

| If busy | What happens |
|---------|----------------|
| Highlights tick while pipeline running | **Queued** (`_pendingHighlights`) → drained when free |
| Pipeline tick while highlight running | **Skipped** this tick |
| News cron at `:40` while Matches cron also fires | News keeps the slot. The Matches tick queues and runs after news finishes. A Matches job queued behind news does not pause that news run. |

### Stuck locks

Flags `running`, `highlightRunning`, `resultsRunning`, and `newsRunning` can stick after OOM/crash/hang and starve other feeds.

- Cleared by `_clearStuckJobLocks()` when older than `PIPELINE_MAX_RUN_MS` (default **20 minutes**)
- Orphan locks with no start timestamp are cleared immediately
- Collect timeouts: highlight1 ~90s, highlight2 ~180s

---

## 5. Configuration

### Files (`LOCAL_CONFIG_DIR`, default `./config`)

| File | Purpose |
|------|---------|
| `config/sources.json` | Scrapers, domains, priorities, selectors, `playbackHeaders` |
| `config/leagues.json` | Allowed leagues / aliases / FotMob IDs |
| `config/teams.json` | Team catalog / aliases / logos |
| `.env` | Secrets, crons, Chromium path, GitHub, search slots |
| `src/utils/scraperConfig.js` | Reads search/concurrency env once at process start |

### How config is loaded (`ConfigLoader`)

1. If GitHub credentials exist → try load remote `GITHUB_CONFIG_PATH` (default `config/`)
2. Always load local `./config`
3. Merge rules:
   - **`USE_LOCAL_CONFIG=true` (default):** prefer **local `sources.json`** so a stale GitHub copy cannot re-enable removed scrapers / old domains
   - **Leagues:** merge by name; **local wins** on conflict
   - **Teams:** local list wins if non-empty
4. If GitHub fails → local only

**Deployed `config/sources.json` is authoritative** when `USE_LOCAL_CONFIG` is true. After changing domains on EC2, restart PM2.

### Runtime search settings

| Variable | Default | Meaning |
|----------|---------|---------|
| `MATCH_URL_PRE_KICKOFF_MINUTES` | `60,45,30` | Today-page Match URL slots |
| `MATCH_URL_EARLY_DISCOVERY` | `false` | Optional early slot before −60 |
| `STREAM_EXTRACT_PRE_KICKOFF_MINUTES` | `45,30,20,10,5` | Pre-kickoff m3u8 extract slots |
| `STREAM_SEARCH_INTERVAL_MINUTES` | `5` | Post-kickoff spacing + live Match URL cooldown |
| `STREAM_MAX_ATTEMPTS` | `6` | Post-kickoff extract attempts (0 through +25, every 5 minutes) |
| `STREAM_POST_KICKOFF_MAX_MINUTES` | `30` | Hard stop extract; cancel pending jobs |
| `SCRAPER_CONCURRENCY` | `2` | Max simultaneous extract jobs |
| `PUPPETEER_CONCURRENCY` | `1` | Match URL browser queue |
| `PUPPETEER_MAX_PAGES` | `2` | Max Chromium pages |
| `MATCH_TIME_TOLERANCE_MIN` | `10` | \|FotMob − URL kickoff\| (Yangon) |
| `MAX_STREAM_RETRIES` | `1` | Per-request HTTP/Puppeteer retry — **not** search attempts |
| `PIPELINE_MAX_RUN_MS` | `1200000` (20 min) | Stuck job cancel threshold; an active owner keeps the lock until cleanup |
| `PIPELINE_LOCK_GRACE_MS` | `30000` | After cancel, wait this long before closing Chrome for the stale owner |
| `HEADER_CAPTURE_TIMEOUT_MS` | calculated, at least nav + player wait | Chrome playback-header capture timeout; a smaller value cannot undercut the work budget |
| `STREAM_EXTRACT_TIMEOUT_MS` | calculated, default floor `75000` | Chrome stream-extract timeout, kept below the 180s CDP timeout |
| `PUPPETEER_NAV_TIMEOUT_MS` | `25000` | Match-page navigation timeout |
| `CHROME_HEADER_MIN_FREE_MB` | `120` | Defer optional Chrome header capture below this free RAM |
| `CHROME_EXTRACT_MIN_FREE_MB` | `70` | Defer required Chrome fallback below this free RAM |
| `MATCH_EXPIRE_AFTER_SEC` | `10800` | Expire matches at kickoff+3h |

Do not alias `MAX_STREAM_RETRIES` to `STREAM_MAX_ATTEMPTS`.

---

## 6. Streaming sources (current allowlist)

Match URL and stream URL discovery uses only these two websites:

| Name | Type | Priority | Domain | Notes |
|------|------|----------|--------|-------|
| `fotmob` | fixtures | — | `https://www.fotmob.com` | API today + tomorrow; league fixture pages if the API is blocked |
| `espn` | fixtures | — | `https://www.espn.com` | Backup fixtures; site API first, soccer scoreboard pages if the API is unavailable |
| `cakhia` | streaming | 450 | `https://cakhiazcl.tv/` | axios-first / generic |
| `socolive` | streaming | 300 | `https://socolivezbc.tv/` | custom parser + playback Referer; fixture fallback only when FotMob and ESPN list none |
| `highlight1` | highlights | — | `https://timesoccertv.com/` | → `highlight1.json` |
| `highlight2` | highlights | — | `https://socolivezq.tv/` | → `highlight2.json` |
| `results` | results | — | `https://socolivezcq.tv/kqbd/` | own cron |

`src/sources/matchStreamSites.js` drops any other `type: "streaming"` entry on config load, admin save, and domain rewrite. Admin **Sources** and **Remote Config** show Cakhia and Socolive for match/stream discovery. Remote Config also edits the Highlight 2 website (`https://socolivezq.tv/`) and the Results page (`https://socolivezcq.tv/kqbd/`). Those two feeds keep their own hosts. A Cakhia or Socolive stream-domain change does not rewrite them.

Admin MainLive and SecondLive can also save a Match URL from another website. Those pages are stored as `other:<host>`. Automatic Today-page search stays on Cakhia and Socolive. MainLive does not search for Match URLs. It extracts a stream from each Match URL saved in the admin panel. Stream extract for an other-website page tries Axios first, then Chrome if Axios finds no stream.

Each streaming source has `playbackHeaders` (User-Agent + Referer, Origin/Cookie if required). Those headers are used for **validation and Flutter playback**, not for HTML list-page scraping.

Cakhia uses `GenericStreamingSource`. Socolive uses its own parser.

### Changing the two streaming websites

1. Edit the Cakhia and Socolive URLs on Admin → Remote Config, or update `domains` / `playbackHeaders.Referer` in `config/sources.json`
2. Edit Highlight 2 and Results on the same Remote Config form. Highlight 2 keeps `/video-highlight/` paths. Results keeps `/kqbd/` (or the path you type) and leaves the score API host unchanged.
3. Keep `type: "streaming"` only on `cakhia` and `socolive`
4. Adding another streaming site requires a code change to `MATCH_STREAM_SITES`

---

## 7. Matches pipeline (`matches.json`)

Orchestrated by `src/services/pipeline.js` → `StreamEngine` → `PublishService` / `matchesSyncService` → `GitHubService`.

```
ConfigLoader.load(true)
  → FotMob fixtures (today + tomorrow; API first, league-page scrape if needed; ESPN backup uses the site API, then ESPN scoreboard pages if that API is unavailable; if both list none, Socolive today/tomorrow matches; short day cache for FotMob/ESPN, Socolive fallback is not cached; force refreshes)
  → Admin league filter + merge previous streams / matchUrlSearch / streamSearch / pins
  → buildEngineStreamingSources (priority desc)
  → StreamEngine.collectForFixtures
       · Match URL discovery: one list-page fetch per source for fixtures due
         in −60/−45/−30 (or live window)
       · process matches sequentially
       · enqueue extract jobs only when:
           saved Match URL exists
           current slot is −30/−15/−5 / kickoff / +5 / +10
           the match has no playable stream yet, and the source is not permanently FAILED
           search has not stopped (+15)
       · JobQueue at SCRAPER_CONCURRENCY=2
       · Axios first → Puppeteer fallback → header-aware HLS validate
       · on first validated stream for a match → persist + GitHub immediately
  → Status enrich (Scheduled / PREPARING_STREAM / LIVE / END)
  → PublishService (overrides, logos, sync, expire)
  → data/delivery/matches.json
  → GitHub upload if content changed
```

On fixture failure: **keep previous** data. Never empty-overwrite a previously populated GitHub feed (`refuse_empty`), except intentional expiry cleanup or admin MainLive clear.

The main tick does **not** re-scrape highlights; it reuses the last delivery stores for the combined cache.

**Fixtures-only refresh** (some helper scripts) updates match rows **without** running StreamEngine discovery — that leaves `matchUrl` / `sourcePages` empty even when sites already list the games. Use a full **Run Scraper** / `pipeline.run` for Match URLs.

Manual triggers:

- CLI: `npm run scrape` (`src/cli/runPipeline.js`) — flags `--force`, `--highlights`, `--results`
- Admin: `POST /api/admin/pipeline/run`, `/highlights`, `/results`
- Empty local matches → `restoreMatchesFromGithub` (auto in pipeline + admin endpoint)

---

## 8. Two clocks: Match URL vs stream extract

Defined in `src/utils/scraperConfig.js`, `src/utils/time.js`, `src/utils/matchUrlDiscovery.js`, `src/utils/streamExtractPolicy.js`, `src/services/streamEngine.js`.

Search is driven by each match’s **existing `kickoff`**. There are **no fixed daily wall-clock search times**.

### 8a. Match URL discovery (Today / schedule page)

| When (vs kickoff) | Slot | Attempt |
|-------------------|------|---------|
| −60 min | `t60` | 1 |
| −45 min | `t45` | 2 |
| −30 min | `t30` | 3 |
| Kickoff → +2h (still missing) | `tLive` | liveAttempts (cooldown ~5 min) |
| After a URL is saved | — | no more search for that source |

Rules:

- Max 3 **pre-kickoff** attempts per source (`MATCH_URL_PRE_KICKOFF_MINUTES` length).
- **Stop Match URL search on every website** as soon as one Match URL is saved (`MATCH_URL_FOUND` or `MATCH_URL_CONFIRMED`), including an admin URL.
- An admin Match URL may be a Cakhia page, a Socolive page, or a page on another website.
- If an admin Match URL stops working, automatic Match URL search starts again on Cakhia and Socolive.
- After 3 pre-kickoff misses → `MATCH_URL_FAILED`; live window may still hunt.
- List-page scrape is gated: if no fixture in this cycle still needs discovery, the Today page is not fetched.
- Transient HTTP/DNS/timeout/403/404/Cloudflare errors do **not** burn an attempt.
- Per-source state lives under `match.matchUrlSearch.sources[name]` (`matchUrl`, `status`, `attempts`, `liveAttempts`, `slotsDone`, `lastAttemptAt`, `confidence`).
- Aggregate fields: `matchUrl`, `matchUrlStatus`, `matchUrlAttempts`, `sourcePages`.

States: `MATCH_URL_PENDING` | `MATCH_URL_SEARCHING` | `MATCH_URL_FOUND` | `MATCH_URL_CONFIRMED` | `MATCH_URL_FAILED` (legacy: `MATCH_URL_NOT_FOUND`, `MATCH_CONFIRMED`).

**`attempts: 0` with empty `matchUrlSearch`** usually means discovery **never ran** for that row (wrong time window, stuck pipeline, fixtures-only push) — not “searched and empty”.

### 8b. Stream extract (m3u8)

| When (vs kickoff) | Slot | Attempt |
|-------------------|------|---------|
| −45 / −30 / −20 / −10 / −5 | pre-kickoff | if Match URL already saved |
| Kickoff | `t0` | 1 |
| +5 … +25 min | `tP5` … `tP25` | 2 … 6 |
| +30 min | — | **STOP** — cancel pending extract jobs |

| Rule | Detail |
|------|--------|
| Stop after one stream | The first playable stream is saved and every remaining source is skipped |
| Retry failures | Miss stays `SEARCHING` until attempts exhausted |
| Permanent `FAILED` | Only after **6** post-kickoff misses (`STREAM_MAX_ATTEMPTS`) |
| Stop | `STREAM_POST_KICKOFF_MAX_MINUTES` (30). Keep already-found valid streams. |
| Admin Match URL | Open that saved page and extract the stream from it. Cakhia, Socolive, and other-website pages all use this path |
| No Match URL | Skip extract; do **not** count as FAILED |

Keep **`status`** (match clock) and **`streamStatus`** (search/playback) separate.

### Match-by-match processing

- Do **not** launch all matches in parallel
- Process **Match 1 → Match 2 → …**
- For each match, consider **all** enabled sources
- Extract jobs run through `JobQueue` (concurrency 2)
- If one source finds a playable stream, **stop** the remaining sources for that match

---

## 9. Fixture → Match URL matching

FotMob fixture is the identity. Streaming sites only supply a page URL.

### Identity (all required)

**home + away + Yangon date + kickoff.** Both teams required. League is secondary.

### Scoring (`src/utils/streamUrlHelper.js`)

| Signal | Points |
|--------|--------|
| Home team | 40 |
| Away team | 40 |
| Date (Yangon) | 10 |
| Kickoff time | 10 |

| Total | Result |
|-------|--------|
| 90–100 | `MATCH_URL_CONFIRMED` — accepted |
| 75–89 | possible — extra league check |
| &lt; 75 | reject |

Time tolerance: `MATCH_TIME_TOLERANCE_MIN` (default 10). URL times are parsed as **ICT**, then converted to Yangon before compare.

Team names go through `Normalizer` + `config/teams.json`. Typical slug:

`{home}-vs-{away}-luc-{HHMM}-ngay-{DD}-{MM}-{YYYY}` (ICT clock in the URL)

### MultiMatchScraper (`src/services/multiMatchScraper.js`)

1. Only fixtures that still need Match URL discovery
2. Axios GET list pages (`paths.lists` / `schedule`) on Cakhia and Socolive
3. Extract `truc-tiep/...` style links
4. If one website is empty / Cloudflare-blocked and no Match URL is saved yet, search the other website with Axios
5. Chrome/Puppeteer runs only when the other website also failed to supply a Match URL
6. Score each candidate against the FotMob fixture; keep the best accepted URL
7. Ambiguous close scores → reject (avoid wrong Match URL)

Helper script to verify sites vs today’s fixtures: `node scripts/checkTodayMatchUrls.js`  
(optional `CHECK_SOURCES=cakhia,socolive`).

---

## 10. Dedicated jobs

### Highlights — `Pipeline.runHighlights`

- Cron: 05:00 and 08:00 Asia/Yangon (`HIGHLIGHT_CRON`). The 08:00 scrape always runs so 02:30 kickoffs can land after highlight videos are posted.
- Runs **highlight1** (Hoofoot) then **highlight2** (Socolive video-highlight) sequentially
- Writes `highlight1.json` (+ legacy `highlight.json` mirror) and `highlight2.json`
- Empty / failed scrape → keep previous; GitHub `refuse_empty`
- Playback monitor (`Pipeline.monitorHighlightPlayback`): 06:00, 12:00, and 16:00 Asia/Yangon. Each stored `m3u8` or `mp4` is probed. 06:00 and 16:00 visit a source page only when a stream is unavailable, then replace the URL only after the replacement playlist validates. 12:00 does the same check, then scrapes the highlight sites for new matches. Failed recovery keeps the existing row. Timeouts, HTTP 401/403, and 5xx keep the row. Flutter Highlight 1 stays `highlight.json`. `HIGHLIGHT_PLAYBACK_ENABLED=false` turns the cron off. Manual run: `npm run scrape -- --highlight-playback`

### Domain check

- Telegram alert if enabled streaming domains are down or changed
- The hourly check covers enabled Cakhia, Socolive, Highlight 2, and Results
- If `DOMAIN_AUTO_UPDATE` is not `false`, a confirmed same-site move of that source's own host rewrites local `sources.json` (domains, Referer/Origin, notes, and any other source that still contains the old host string). Highlight 2 and Results update when their own pages redirect. A Socolive stream-host move does not rewrite them while those feeds use different hosts.
- Every automatic `sources.json` domain update sends a Telegram alert. If Telegram does not accept that message, the next domain check sends it again.
- Parking pages, extra redirects, and hosts that do not match the source selectors are alert-only
- `USE_LOCAL_CONFIG=true` keeps the updated local file ahead of a stale GitHub copy
- State: `data/domain-check-state.json`

---

## 11. Publish / GitHub / `refuse_empty`

| Module | Role |
|--------|------|
| `src/admin/services/publishService.js` | Overrides, league filter, logos → sync → local delivery → GitHub |
| `src/services/matchesSyncService.js` | Expire kickoff+3h, merge streams, preserve Match URL / admin flags |
| `src/services/githubService.js` | Change-only PUT; strip volatile timestamps for compare |

**`refuse_empty`:** if payload is empty **and** previous local/remote was populated → skip upload (`reason: 'refuse_empty'`), unless `allowEmpty` (admin clear). Scraper publish **omits** `mainlive` (admin-owned).

Immediate save on first validated stream still goes through sync + refuse rules.

---

## 12. Admin panel

- UI: `http://<host>:3000/admin`
- Auth: JWT (`ADMIN_JWT_SECRET`, `ADMIN_JWT_EXPIRES`, default 12h)
- Seed: first boot from `ADMIN_USERNAME` / `ADMIN_PASSWORD`
- Roles: `viewer` < `editor` < `admin` < `super_admin`

| Area | What it does |
|------|----------------|
| Dashboard | High-level status |
| MainLive | CRUD matches/streams → `mainlive.json` only (UA / Referer / Cookie supported) |
| Matches | View scraped matches, pin, status lock, stream edits, Match URL, restore-from-github |
| Leagues / teams | Catalog + sync helpers |
| Sources | Enable/disable scrapers; edit config |
| Feeds | Publish highlight1/2, results |
| Pipeline | Manual run matches / highlights / results |
| Notifications | FCM templates / send / history |
| News | Manual articles, translations, and manual news push for published items. Automatic Breaking News push stays separate. |
| Logs / users | Action log; user create for super_admin |

---

## 13. Flutter HTTP feeds

| Path | Delivery key |
|------|----------------|
| `/flutter/mainlive.json` | `mainlive` |
| `/flutter/matches.json` | `matches` (fallback `current.json`) |
| `/flutter/highlight.json` / `highlight1.json` | `highlight1` |
| `/flutter/highlight2.json` | `highlight2` |
| `/flutter/results.json` | `results` |
| `/flutter/app-version.json` | app-version store |

`ENABLE_PUBLIC_JSON=true` → unauthenticated GET; else require `x-api-key` / `apiKey`.

### Match JSON (matches / mainlive)

Required Flutter fields that must not disappear: `matchId`, `league`, `homeTeam`, `awayTeam`, `date`, `time`, `kickoff`, `timezone`, `status`, `streams`, `hasStreams`, `streamCount`, `originalNames`, `sourcePages`, `streamAttempts`.

There is **no** duplicate `matchStatus` field — use `status`.  
`streamStatus` = search/playback. `streams[].headers` is what the player should send.

Important Match URL fields:

```json
{
  "matchUrl": "https://cakhiazcl.tv/truc-tiep/...",
  "matchUrlStatus": "MATCH_URL_CONFIRMED",
  "matchUrlAttempts": 1,
  "sourcePages": { "cakhia": "https://cakhiazcl.tv/truc-tiep/..." },
  "matchUrlSearch": {
    "sources": {
      "cakhia": {
        "matchUrl": "https://cakhiazcl.tv/truc-tiep/...",
        "status": "MATCH_URL_CONFIRMED",
        "attempts": 1,
        "liveAttempts": 0
      }
    }
  },
  "streamStatus": "AVAILABLE",
  "streams": [
    {
      "source": "cakhia",
      "type": "m3u8",
      "url": "https://....m3u8",
      "headers": { "User-Agent": "...", "Referer": "..." },
      "active": true
    }
  ]
}
```

MainLive sets `meta.feed = "mainlive"` and `meta.source = "admin"`.

### `highlight1.json` / `highlight2.json`

```json
{
  "generatedAt": "...",
  "count": 8,
  "highlights": [
    {
      "id": "...",
      "title": "...",
      "img": "...",
      "url": "...",
      "m3u8": "...",
      "embed_url": "...",
      "headers": {}
    }
  ]
}
```

---

## 14. Key directories / files

```
AWS_Server/
├── src/index.js                 # boot
├── src/app.js                   # Express + Flutter aliases
├── src/routes/api.js            # public API
├── src/services/
│   ├── pipeline.js              # orchestration + dedicated jobs + stuck locks
│   ├── scheduler.js             # crons
│   ├── streamEngine.js          # Match URL gate + extract queue
│   ├── multiMatchScraper.js     # Today-page discovery + scoring
│   ├── fixtureService.js        # FotMob first, ESPN backup
│   ├── matchesSyncService.js    # expire + merge
│   ├── githubService.js         # PUT if changed / refuse_empty
│   ├── jsonGenerator.js         # Flutter match payload
│   ├── statusService.js         # match clock status
│   ├── streamValidator.js       # header-aware HLS
│   ├── configLoader.js          # local/GitHub merge
│   ├── cacheService.js          # data/ + data/delivery/
│   └── deliveryFormats.js
├── src/utils/
│   ├── scraperConfig.js         # env slots/concurrency
│   ├── matchUrlDiscovery.js     # per-source Match URL state
│   ├── streamExtractPolicy.js   # AVAILABLE/SEARCHING/FAILED
│   ├── streamUrlHelper.js       # parse + score + MATCH_URL_STATUS
│   └── jobQueue.js
├── src/sources/                 # fotmob, espn, generic, socolive, highlight
├── src/admin/                   # routes + publish / mainLive / feeds
├── src/browser/puppeteerManager.js
├── src/monitor/                 # telegram, domain, github, system, pm2
├── config/{sources,leagues,teams}.json
├── data/                        # current.json, previous.json
│   └── delivery/                # matches, mainlive, highlight*, results
├── public/admin/
├── scripts/
│   ├── checkTodayMatchUrls.js   # manual site vs fixture Match URL check
│   └── testMatchUrlMatching.js  # unit tests for matching / slots
├── ecosystem.config.js
└── How_It_works.md              # this file
```

---

## 15. Monitoring / Telegram

Typical alerts: scraper crash, source scrape exception, website timeout, all-sources-failed, GitHub upload failed, high memory, PM2 restart, domain down/changed, daily report.

**Stream validation failures** (HTTP_403, NOT_HLS, empty playlist, …) do **not** send scraper-failed Telegram messages. Those are expected retry states until `STREAM_MAX_ATTEMPTS` is exhausted.

---

## 16. Operational notes (EC2)

| Topic | Detail |
|-------|--------|
| **`USE_LOCAL_CONFIG=true`** | Deployed `config/sources.json` wins over GitHub |
| **Stuck locks** | Clear after ~20 min so highlights and other jobs are not starved |
| **Pending drain** | Dedicated jobs queue behind pipeline, then run |
| **Low memory** | `LOW_MEMORY_MODE`, heap ~256MB, `SCRAPER_CONCURRENCY=2`, `PUPPETEER_MAX_PAGES=2`, Chrome system binary (avoid snap Chromium under PM2), `max_memory_restart` ~350M |
| **Full scrape vs fixtures-only** | Only full `pipeline.run` / Run Scraper fills Match URLs |
| **GitHub from Windows** | Uploads often fail (`ECONNRESET`); refresh on EC2 |
| **Restore** | Empty local matches → pull from GitHub (`POST /api/admin/matches/restore-from-github`) |
| **Domain monitor** | Detects stream-domain moves; auto-updates local `sources.json` after a confirmed same-site check |

### Useful commands

```bash
npm start
npm run pm2:start
npm run scrape
npm run scrape -- --highlights
npm run scrape -- --results
node scripts/checkTodayMatchUrls.js
node scripts/testMatchUrlMatching.js
```

---

## 17. Quick troubleshooting

| Symptom | Likely cause |
|---------|----------------|
| Matches exist but `matchUrl` null, `attempts: 0`, empty `matchUrlSearch` | Discovery never ran (fixtures-only refresh, stuck lock, outside −60…+2h) |
| Sites have `/truc-tiep/...` but feed empty | Same — run full scraper on EC2 |
| Highlights stale | Stuck job lock / mutual exclusion / cron not firing — check `/api/health`, restart PM2 after deploy |
| GitHub `refuse_empty` | Local delivery empty; sync would wipe remote — restore or fix scrape first |
| Wrong / missing Match URL for one team | Scoring reject, name alias gap in `teams.json`, or listing not on Today page yet |
| m3u8 `FAILED` with valid Match URL | Extract slots missed, headers wrong, or stream not live until closer to kickoff |

---

*Keep this document in sync with `ecosystem.config.js`, `config/sources.json`, and `src/services/scheduler.js` when crons or domains change.*
