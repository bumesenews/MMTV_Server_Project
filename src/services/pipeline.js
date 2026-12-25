const os = require('os');
const { logger, logEvent, events } = require('../utils/logger');
const { Normalizer } = require('../utils/normalize');
const { todayYangon, isTodayOrTomorrow } = require('../utils/time');
const {
  isFootballPeakWindow,
  mayRunLowPriorityHeavyJob,
} = require('../utils/jobSchedule');
const {
  markMorningFeed,
  morningFeedIsFresh,
} = require('../utils/morningRetry');
const { PuppeteerManager } = require('../browser/puppeteerManager');
const { ConfigLoader } = require('./configLoader');
const { FixtureService, normalizeFixtureSource } = require('./fixtureService');
const { StreamEngine } = require('./streamEngine');
const { CacheService } = require('./cacheService');
const { GitHubService } = require('./githubService');
const { generateFlutterJson } = require('./jsonGenerator');
const { buildDeliveryBundle, formatTipsDelivery } = require('./deliveryFormats');
const { filterTipsToMatchFixtures } = require('./tipsMatchFilter');
const { filterResultsToMatchFixtures } = require('./results/resultsMatchFilter');
const { enrichMatchState } = require('./statusService');
const { hasDataChanged, hashPayload } = require('../utils/compare');
const { HighlightSource } = require('../sources/highlight');
const { isDirectMediaUrl } = require('../sources/highlightMedia');
const { TipsSource, resolveTipsDay } = require('../sources/tips');
const { buildEngineStreamingSources } = require('../sources/registry');
const { HighlightManager } = require('./highlightManager');
const {
  checkHighlightPlayable,
  markPlaybackChecked,
} = require('./highlightPlayback');
const {
  executeHighlightMonitor,
  monitorPlanForHour,
  toYangonHour,
} = require('./highlightMonitor');
const { getScraperMonitor, isTimeoutError } = require('../monitor/scraper.monitor');
const { getGithubMonitor } = require('../monitor/github.monitor');
const { getTelegramService } = require('./telegram.service');
const { isBrowserProtocolError } = require('../utils/streamExtractPolicy');
const {
  syncMatchesForDelivery,
  readExistingMatches,
  filterExpiredMatches,
  allowEmptyMatchesFeed,
} = require('./matchesSyncService');
const { adminMatchFileName } = require('../utils/adminMatch');
const { decryptMatchesList } = require('../utils/streamUrlCrypto');

function tipsHaveNewData(previous, next) {
  const count = Number(next?.count) || 0;
  if (!count) return false;
  if (!previous) return true;
  const strip = (value) => {
    const clone = JSON.parse(JSON.stringify(value));
    delete clone.scraped_at;
    delete clone.generatedAt;
    return clone;
  };
  return hashPayload(strip(previous)) !== hashPayload(strip(next));
}

/**
 * Main AWS processing pipeline (matches.json):
 * Load config → FotMob fixtures every run (today+tomorrow, Asia/Yangon) →
 * kickoff-relative Match URL discovery (−60/−45/−30) then stream extract
 * starting at kickoff−30m; LIVE until +120m, then END and remove the row →
 * sync matches.json (remove End rows, merge streams) → GitHub PUT if changed
 *
 * Separate jobs (non-peak — see jobSchedule.DEFAULT_CRONS):
 * - Highlights 05:00 and 08:00 (08:00 collects late 02:30 kickoffs)
 * - Results 06:00, again 10:00 when the 06:00 scrape stored nothing new
 * - Tips 07:00, again 11:00 when the 07:00 scrape stored nothing new
 * - Highlight playback monitor 06:00 / 12:00 / 16:00: verify streams, recover failed URLs, discover at noon
 * Peak 17:00–03:00 Yangon: Matches only among heavy scrapers.
 */
class Pipeline {
  constructor(env = process.env, admin = null) {
    this.env = env;
    this.configLoader = new ConfigLoader(env);
    this.cache = new CacheService();
    this.github = new GitHubService(env);
    this.browser = new PuppeteerManager();
    this.normalizer = new Normalizer();
    this.admin = admin;
    this.monitoring = null;
    this.running = false;
    this.highlightRunning = false;
    this.playbackRunning = false;
    this._playbackSince = 0;
    this.lastRun = null;
    this.lastHighlightRun = null;
    this.lastPlaybackRun = null;
    this.lastTipsRun = null;
    this.tipsRunning = false;
    this.resultsRunning = false;
    this._resultsSince = 0;
    this.lastResultsRun = null;
    this._expiring = false;
    this._runningSince = 0;
    this._highlightSince = 0;
    this._tipsSince = 0;
    this._pendingTips = false;
    this._tipsRunOpts = null;
    this._pendingHighlights = false;
    this._highlightRunOpts = null;
    this._pendingMatches = false;
    /** Next queued Matches run should force stream extract (Admin Match URL). */
    this._pendingForceStreamCheck = false;
    /** Admin saved a MainLive URL while this Matches run owned the browser. */
    this._pendingMainLiveExtract = false;
    /** MainLive pages were already searched before the matches stream pass. */
    this._mainLiveExtractDone = false;
    /** Read-only activity counter for in-flight MainLive extraction. */
    this._mainLiveExtractActive = 0;
    this._drainingQueued = false;
    this.lastDiscoveryAt = null;
    this.lastDiscoverySummary = null;
    this.lastExtractAt = null;
    this.lastExtractSummary = null;
    /** Today+tomorrow fixtures. Short TTL so evening runs still pick up tomorrow. */
    this.fixtureCache = { dayKey: null, cacheKey: null, fixtures: [], fetchedAt: 0 };
  }

  attachAdmin(admin) {
    this.admin = admin;
  }

  attachMonitoring(monitoring) {
    this.monitoring = monitoring || null;
  }

  _jobMaxRunMs() {
    return Math.max(
      5 * 60 * 1000,
      Number(this.env.PIPELINE_MAX_RUN_MS || 20 * 60 * 1000)
    );
  }

  /**
   * Clear job locks left true after OOM/crash/hang so highlight and tips
   * are not starved forever behind a dead tipsRunning/highlightRunning flag.
   */
  _clearStuckJobLocks() {
    const maxMs = this._jobMaxRunMs();
    const now = Date.now();
    const locks = [
      ['running', '_runningSince', 'pipeline'],
      ['highlightRunning', '_highlightSince', 'highlight'],
      ['playbackRunning', '_playbackSince', 'highlight_playback'],
      ['tipsRunning', '_tipsSince', 'tips'],
    ];
    for (const [flag, sinceKey, label] of locks) {
      if (!this[flag]) continue;
      const started = Number(this[sinceKey]) || 0;
      if (!started) {
        logger.warn('Stale lock recovery', {
          lock: label,
          previousTimestamp: null,
          ageSec: null,
          reason: 'orphan_no_timestamp',
          maxRuntimeMs: maxMs,
        });
        this[flag] = false;
        this[sinceKey] = 0;
        continue;
      }
      const ageMs = now - started;
      if (ageMs > maxMs) {
        logger.warn('Stale lock recovery', {
          lock: label,
          previousTimestamp: new Date(started).toISOString(),
          ageSec: Math.round(ageMs / 1000),
          reason: 'exceeded_max_runtime',
          maxRuntimeMs: maxMs,
        });
        this[flag] = false;
        this[sinceKey] = 0;
      }
    }
  }

  /**
   * Runtime diagnostics for /api/health and admin dashboard (1GB ops).
   */
  getRuntimeDiagnostics() {
    const now = Date.now();
    const lockAge = (since) => {
      const started = Number(since) || 0;
      if (!started) return null;
      return Math.round((now - started) / 1000);
    };
    return {
      timezone: 'Asia/Yangon',
      running: Boolean(this.running),
      tipsRunning: Boolean(this.tipsRunning),
      highlightRunning: Boolean(this.highlightRunning),
      playbackRunning: Boolean(this.playbackRunning),
      locks: {
        pipeline: {
          active: Boolean(this.running),
          since: this._runningSince || null,
          ageSec: lockAge(this._runningSince),
        },
        tips: {
          active: Boolean(this.tipsRunning),
          since: this._tipsSince || null,
          ageSec: lockAge(this._tipsSince),
        },
        highlight: {
          active: Boolean(this.highlightRunning),
          since: this._highlightSince || null,
          ageSec: lockAge(this._highlightSince),
        },
        highlightPlayback: {
          active: Boolean(this.playbackRunning),
          since: this._playbackSince || null,
          ageSec: lockAge(this._playbackSince),
        },
      },
      pending: {
        matches: Boolean(this._pendingMatches),
        forceStreamCheck: Boolean(this._pendingForceStreamCheck),
        highlights: Boolean(this._pendingHighlights),
        tips: Boolean(this._pendingTips),
      },
      lastRun: this.lastRun || null,
      lastHighlightRun: this.lastHighlightRun || null,
      lastPlaybackRun: this.lastPlaybackRun || null,
      lastTipsRun: this.lastTipsRun || null,
      lastDiscoveryAt: this.lastDiscoveryAt || null,
      lastDiscoverySummary: this.lastDiscoverySummary || null,
      lastExtractAt: this.lastExtractAt || null,
      lastExtractSummary: this.lastExtractSummary || null,
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      uptimeSec: Math.floor(process.uptime()),
    };
  }

  buildStreamingSources(sourcesDoc) {
    let doc = sourcesDoc;
    if (this.admin?.sources) {
      doc = this.admin.sources.applyToSourcesDoc(sourcesDoc);
    }

    // Config-driven: every enabled type=streaming source (except soco/http)
    // is collected in parallel across matches — never stop after first hit.
    return buildEngineStreamingSources(doc, {
      browserManager: this.browser,
      normalizer: this.normalizer,
      isEnabled: (name) =>
        this.admin?.sources ? this.admin.sources.isEnabled(name) : true,
    });
  }

  /**
   * MainLive is a short list, searched before the matches feed when both are due.
   * A saved Match URL is searched from kickoff−30 until kickoff+30, every 15 minutes.
   */
  _beginMainLiveExtract() {
    this._mainLiveExtractActive = Math.max(0, Number(this._mainLiveExtractActive) || 0) + 1;
  }

  _endMainLiveExtract() {
    this._mainLiveExtractActive = Math.max(0, (Number(this._mainLiveExtractActive) || 0) - 1);
  }

  async retryPendingMainLiveExtracts({ actor = 'scraper', force = false } = {}) {
    const {
      needsMainLiveExtract,
      matchUrlEntries,
      urlExtractPlan,
    } = require('../admin/services/mainLiveExtractPolicy');
    const { extractMainLiveStreams } = require('../admin/services/mainLiveExtract');
    const mainLive = this.admin?.mainLive;
    if (!mainLive || !this.admin?.publish) {
      return { attempted: 0, found: 0 };
    }
    this._beginMainLiveExtract();
    try {
      return await this._retryPendingMainLiveExtractsLocked({ actor, force });
    } finally {
      this._endMainLiveExtract();
    }
  }

  async _retryPendingMainLiveExtractsLocked({ actor = 'scraper', force = false } = {}) {
    const {
      needsMainLiveExtract,
      matchUrlEntries,
      urlExtractPlan,
    } = require('../admin/services/mainLiveExtractPolicy');
    const { extractMainLiveStreams } = require('../admin/services/mainLiveExtract');
    const mainLive = this.admin?.mainLive;
    if (!mainLive || !this.admin?.publish) {
      return { attempted: 0, found: 0 };
    }
    // Drop kickoff+3h rows even when no stream search is due, then publish
    // so GitHub does not keep the old mainlive.json.
    const purged =
      typeof mainLive.purgeExpired === 'function' ? mainLive.purgeExpired() : [];
    const pending = mainLive.list().filter((m) => needsMainLiveExtract(m, { force }));
    if (!pending.length) {
      if (purged.length) {
        await this.admin.publish.publishMainLive({ actor });
        logger.info('MainLive expired matches removed', { removed: purged.length });
      }
      return { attempted: 0, found: 0, purged: purged.length };
    }

    let found = 0;
    for (const row of pending) {
      let current = mainLive.get(row.matchId) || row;
      const due = matchUrlEntries(current).filter(
        (entry) => urlExtractPlan(current, entry, { force }).due
      );
      for (const entry of due) {
        mainLive.markExtractStatus(row.matchId, { status: 'SEARCHING', url: entry.url });
        let extraction;
        try {
          extraction = await extractMainLiveStreams({
            pipeline: this,
            matchUrl: entry.url,
            sourceName: entry.source,
          });
        } catch (err) {
          extraction = {
            ok: false,
            source: entry.source,
            streams: [],
            error: err.message || 'EXTRACT_FAILED',
          };
        }
        extraction.matchUrl = entry.url;
        const next = mainLive.applyExtractResult(row.matchId, extraction);
        current = next;
        if (extraction.ok || (next.streams || []).length > (row.streams || []).length) {
          found += 1;
        }
      }
    }
    if (found > 0 || pending.length) {
      await this.admin.publish.publishMainLive({ actor });
    }
    logger.info('MainLive match URL extract retry', {
      attempted: pending.length,
      found,
    });
    return { attempted: pending.length, found, purged: purged.length };
  }

  /**
   * Persist + publish MainLive auto status for unlocked matches at any kickoff.
   * Lightweight JSON rewrite; no extra stream checks.
   */
  async refreshMainLiveAutoStatuses({ actor = 'scraper' } = {}) {
    const mainLive = this.admin?.mainLive;
    if (!mainLive || typeof mainLive.applyAutoStatuses !== 'function' || !this.admin?.publish) {
      return { changed: 0 };
    }
    const changed = mainLive.applyAutoStatuses();
    if (changed > 0) {
      await this.admin.publish.publishMainLive({ actor });
      logger.info('MainLive auto status published', { changed });
    }
    return { changed };
  }

  /**
   * When local matches.json is empty but GitHub still has rows, pull them back
   * so admin/Flutter are not stuck on a blank feed after expire cleanup.
   */
  async restoreMatchesFromGithub({ actor = 'system' } = {}) {
    if (!this.github?.enabled) {
      return { ok: false, reason: 'github_not_configured', restored: 0 };
    }
    const publicPath = this.github.paths?.matches || this.github.dataPath || 'matches.json';
    const adminPath = `${this.env.GITHUB_CONFIG_PATH || 'config'}/${adminMatchFileName(this.env)}`.replace(/\/+/g, '/');
    let remote;
    let restoreSource = 'matches.json';
    try {
      const existingPreview = readExistingMatches(this.cache);
      if (!existingPreview.length) {
        const adminRemote = await this.github.getFileSha(adminPath);
        if (Array.isArray(adminRemote?.content?.matches) && adminRemote.content.matches.length) {
          remote = adminRemote;
          restoreSource = 'admin-match.json';
        }
      }
      if (!remote) {
        remote = await this.github.getFileSha(publicPath);
      }
    } catch (err) {
      return { ok: false, reason: 'github_error', error: err.message, restored: 0 };
    }
    const remoteMatchesRaw = Array.isArray(remote?.content?.matches)
      ? remote.content.matches
      : [];
    const remoteMatches =
      restoreSource === 'matches.json'
        ? decryptMatchesList(remoteMatchesRaw)
        : remoteMatchesRaw;
    const { matches: liveRemote, removed: expiredRemote } = filterExpiredMatches(remoteMatches);
    if (!liveRemote.length) {
      return {
        ok: false,
        reason: expiredRemote > 0 ? 'remote_expired' : 'remote_empty',
        restored: 0,
      };
    }

    const extras = {
      highlights: this.cache.getCurrent()?.highlights || [],
      channels: this.cache.getCurrent()?.channels || [],
    };

    // Local state is authoritative when present. Merge remote into local so a
    // sparse GitHub delivery cannot wipe Match URL / stream / Admin fields.
    // When local is empty (true recovery), take remote then stamp overrides.
    await this._ensureNormalizerLoaded().catch(() => null);
    const existing = readExistingMatches(this.cache);
    let mergedMatches;
    if (existing.length) {
      mergedMatches = syncMatchesForDelivery(existing, liveRemote, {
        normalizer: this.normalizer,
      }).matches;
    } else {
      mergedMatches = liveRemote.map((m) => enrichMatchState(m));
    }
    if (this.admin?.overrides) {
      mergedMatches = this.admin.overrides.applyToMatches(mergedMatches);
    }
    if (this.admin?.adminMatches) {
      await this.admin.adminMatches.load();
      mergedMatches = this.admin.adminMatches.applyToMatches(mergedMatches);
    }

    const payload = generateFlutterJson(
      mergedMatches,
      {
        configOrigin: 'github_restore',
        sources: [],
        restoredBy: actor,
        mergedWithLocal: existing.length > 0,
      },
      extras
    );
    const { payload: cached } = this.cache.saveGenerated(payload);
    const delivery = buildDeliveryBundle({
      matchesPayload: cached,
      highlights: extras.highlights,
      channels: extras.channels,
    });
    this.cache.saveDeliveryBundle(delivery);
    logger.info('Restored matches from GitHub', {
      restored: liveRemote.length,
      restoreSource,
      localBaseline: existing.length,
      finalCount: cached.matches?.length || mergedMatches.length,
      actor,
    });
    return {
      ok: true,
      restored: liveRemote.length,
      matchCount: cached.matches?.length || mergedMatches.length,
      payload: cached,
    };
  }

  /**
   * Drop matches whose status is End and refresh Scheduled/PREPARING/LIVE
   * from the clock. Runs even when a scrape is still in progress so a hung
   * Puppeteer cycle cannot leave stale status in matches.json.
   */
  async expireStaleMatches({ actor = 'expire' } = {}) {
    if (this._expiring) {
      return { ok: true, changed: false, reason: 'expire_already_running' };
    }
    this._expiring = true;
    try {
      await this._ensureNormalizerLoaded();
      let existing = readExistingMatches(this.cache);
      if (!existing.length) {
        const restored = await this.restoreMatchesFromGithub({
          actor: `${actor}:auto`,
        });
        if (restored.ok) {
          existing = readExistingMatches(this.cache);
        }
        if (!existing.length) {
          return { ok: true, changed: false, removed: 0, restored };
        }
      }

      const extras = {
        highlights: this.cache.getCurrent()?.highlights || [],
        channels: this.cache.getCurrent()?.channels || [],
      };

      const sync = syncMatchesForDelivery(existing, [], {
        normalizer: this.normalizer,
      });
      // Status-only ticks must not GitHub-publish a fixtures shell before
      // StreamEngine has written Match URLs. Pipeline.run publishes status.
      if (!(sync.removedExpired > 0)) {
        return {
          ok: true,
          changed: false,
          removed: 0,
          reason: 'no_expiry',
        };
      }
      let matchesOut = sync.matches;
      if (this.admin?.overrides) {
        matchesOut = this.admin.overrides.applyToMatches(matchesOut);
      }
      if (this.admin?.adminMatches) {
        await this.admin.adminMatches.load();
        matchesOut = this.admin.adminMatches.applyToMatches(matchesOut);
      }
      const payload = generateFlutterJson(
        matchesOut,
        { configOrigin: 'expire', sources: [] },
        extras
      );
      const previous = this.cache.getCurrent();
      if (
        !hasDataChanged(
          { matches: previous?.matches || existing },
          { matches: payload.matches }
        )
      ) {
        return { ok: true, changed: false, removed: sync.removedExpired || 0 };
      }

      // Allow clearing when every row expired; refuse empty only when nothing expired
      // (that usually means a bad scrape would wipe a good feed).
      if (
        this.cache.isEmptyPayload(payload) &&
        (previous?.matches?.length || existing.length) &&
        !(sync.removedExpired > 0)
      ) {
        logger.warn('Expire would empty matches.json — keeping previous feed', {
          removedExpired: sync.removedExpired,
          previousCount: previous?.matches?.length || existing.length,
        });
        return {
          ok: true,
          changed: false,
          removed: sync.removedExpired || 0,
          reason: 'refuse_empty',
        };
      }

      logger.info('Refreshing matches.json (expire/status)', {
        removedExpired: sync.removedExpired,
        matchCount: matchesOut.length,
      });

      if (this.admin?.publish) {
        const published = await this.admin.publish.publish(
          matchesOut,
          { configOrigin: 'expire', sources: [] },
          { actor, extras }
        );
        return {
          ok: published.ok !== false,
          changed: Boolean(published.changed),
          removed: sync.removedExpired || 0,
          github: published.github,
          reason: published.reason,
        };
      }

      const previousCache = this.cache.getCurrent();
      if (
        this.cache.isEmptyPayload(payload) &&
        previousCache?.matches?.length &&
        !allowEmptyMatchesFeed(sync)
      ) {
        return { ok: false, reason: 'empty_payload', removed: sync.removedExpired };
      }

      const { payload: cached } = this.cache.saveGenerated(payload);
      const delivery = buildDeliveryBundle({
        matchesPayload: cached,
        highlights: extras.highlights,
        channels: extras.channels,
      });
      const { previous: prevDelivery } = this.cache.saveDeliveryBundle(delivery);
      let github = { uploaded: false, reason: 'local_unchanged', feeds: {} };
      try {
        github = await this.github.uploadDeliveryBundle(delivery, prevDelivery, {
          allowEmptyFeeds: allowEmptyMatchesFeed(sync) ? ['matches'] : [],
        });
      } catch (err) {
        github = {
          uploaded: false,
          reason: 'github_error',
          error: err.message,
          feeds: {},
        };
      }
      return {
        ok: true,
        changed: true,
        removed: sync.removedExpired || 0,
        github,
      };
    } finally {
      this._expiring = false;
    }
  }

  async run({ forceStreamCheck = false } = {}) {
    try {
      await this.expireStaleMatches();
    } catch (err) {
      logger.warn('Expire-before-scrape failed', { error: err.message });
    }

    this._clearStuckJobLocks();
    if (this.running) {
      // Admin Match URL / force extract must not be dropped while a cycle is mid-flight.
      this._pendingMatches = true;
      if (forceStreamCheck) this._pendingForceStreamCheck = true;
      logger.warn('Pipeline skip', { reason: 'already_running', queued: true });
      return { ok: false, reason: 'already_running', queued: true };
    }
    // Never share Chromium / heavy work with the highlight job on 1GB hosts.
    // Queue Matches so drain runs it before any lower-priority job.
    if (this.highlightRunning) {
      this._pendingMatches = true;
      if (forceStreamCheck) this._pendingForceStreamCheck = true;
      logger.warn('Pipeline skip', { reason: 'highlight_running', queued: true });
      return { ok: false, reason: 'highlight_running', queued: true };
    }
    if (this.tipsRunning) {
      this._pendingMatches = true;
      if (forceStreamCheck) this._pendingForceStreamCheck = true;
      logger.warn('Pipeline skip', { reason: 'tips_running', queued: true });
      return { ok: false, reason: 'tips_running', queued: true };
    }

    this.running = true;
    this._runningSince = Date.now();
    this._mainLiveExtractDone = false;
    const startedAt = Date.now();
    logEvent(events.SCRAPER_START, 'Pipeline start');

    try {
      if (!readExistingMatches(this.cache).length) {
        await this.restoreMatchesFromGithub({ actor: 'pipeline:auto' }).catch(
          () => null
        );
      }
      const config = await this.configLoader.load(true);
      let leagues = config.leagues?.allowedLeagues || config.leagues?.leagues || [];
      if (this.admin?.leagues) {
        leagues = this.admin.leagues.filterAllowedLeagueDefs(leagues);
      }
      const teams = config.teams?.teams || [];
      this.normalizer.reload({ leagues, teams });
      const leaguesFingerprint = leagues
        .map((l) => `${l.standardName}:${(l.fotmobIds || []).join(',')}`)
        .sort()
        .join('|');
      if (this._leaguesFingerprint !== leaguesFingerprint) {
        // Allow-list / aliases changed — drop once-per-day fixture cache so labels re-map.
        this.fixtureCache = { dayKey: null, cacheKey: null, fixtures: [], fetchedAt: 0 };
        this._leaguesFingerprint = leaguesFingerprint;
        logger.info('League config changed — cleared FotMob fixture cache');
      }

      const sourcesDoc = config.sources || {};
      const fixtureSource = normalizeFixtureSource(sourcesDoc.fixtureSource);
      const fotmobConfig = this.configLoader.getSourceConfig(sourcesDoc, 'fotmob') || {
        name: 'fotmob',
        domains: ['https://www.fotmob.com'],
        api: { matches: 'https://www.fotmob.com/api/data/matches' },
      };
      const espnConfig = this.configLoader.getSourceConfig(sourcesDoc, 'espn') || {};
      const socoliveConfig = this.configLoader.getSourceConfig(sourcesDoc, 'socolive') || {};

      let fixtures;
      try {
        fixtures = await this._collectFixturesTodayTomorrow(
          { fotmobConfig, espnConfig, socoliveConfig, fixtureSource },
          { force: forceStreamCheck }
        );
        if (this.admin?.leagues) {
          fixtures = this.admin.leagues.filterMatches(fixtures);
        }
        fixtures = this._unionTodayTomorrowFixtures(fixtures);
        // Carry forward streams/sourcePages from previous matches.json
        fixtures = this._mergePreviousMatchState(fixtures);
        if (this.admin?.overrides) {
          fixtures = fixtures.map((f) =>
            this.admin.overrides.applyManualMatchUrlsToFixture(f)
          );
        }
        if (this.admin?.adminMatches) {
          await this.admin.adminMatches.load();
          fixtures = this.admin.adminMatches.applyToMatches(fixtures);
        }
      } catch (err) {
        logEvent(events.SCRAPER_ERROR, 'Fixture collection failed — keep previous data', {
          error: err.message,
        });
        const failedSource = fixtureSource === 'espn' ? 'espn' : 'fotmob';
        const scraperMonitor = this.monitoring?.scraperMonitor || getScraperMonitor();
        if (isTimeoutError(err)) {
          await scraperMonitor
            .notifyTimeout(
              failedSource === 'espn'
                ? espnConfig.api?.scoreboard || 'espn'
                : fotmobConfig.domains?.[0] || 'fotmob',
              err
            )
            .catch(() => {});
        } else {
          await scraperMonitor.notifySourceFailed(failedSource, err).catch(() => {});
        }
        if (this.admin?.logService) {
          this.admin.logService.add({
            category: 'scraper',
            action: 'fixture_failure',
            message: err.message,
          });
        }
        const kept = this.cache.keepPreviousOnFailure();
        this.lastRun = { ok: false, reason: 'fixture_failure', at: new Date().toISOString() };
        return { ok: false, reason: 'fixture_failure', kept };
      }

      const streamingSources = this.buildStreamingSources(config.sources);
      const scraperMonitor = this.monitoring?.scraperMonitor || getScraperMonitor();
      scraperMonitor.beginCycle();

      const progressMeta = {
        configOrigin: config.origin,
        sources: streamingSources.map((s) => s.name).filter(Boolean),
        sourcesDoc: config.sources,
      };

      const engine = new StreamEngine({
        sources: streamingSources,
        scraperMonitor,
        onMatchUpdated: (match) => this._persistMatchProgress(match, progressMeta),
      });

      // MainLive has few rows. Search those pages before matches.json so the
      // shared browser is not held by the larger feed first.
      await this.retryPendingMainLiveExtracts({ actor: 'scraper' }).catch((err) => {
        logger.warn('MainLive extract before matches failed', { error: err.message });
      });
      this._mainLiveExtractDone = true;

      let matches;
      try {
        matches = await engine.collectForFixtures(fixtures, { force: forceStreamCheck });
        this._recordSourceStats(matches);
        this.lastDiscoveryAt = engine.lastDiscoveryAt || this.lastDiscoveryAt;
        this.lastDiscoverySummary =
          engine.lastDiscoverySummary || this.lastDiscoverySummary;
        this.lastExtractAt = engine.lastExtractAt || this.lastExtractAt;
        this.lastExtractSummary =
          engine.lastExtractSummary || this.lastExtractSummary;
      } catch (err) {
        logEvent(events.SCRAPER_ERROR, 'Stream engine failed — fixtures only payload', {
          error: err.message,
        });
        await scraperMonitor.notifySourceFailed('streamEngine', err).catch(() => {});
        matches = fixtures;
      }

      const previous = this.cache.getCurrent();
      const enabledStreamNames = streamingSources.map((s) => s.name).filter(Boolean);
      await scraperMonitor.evaluateCycle({ enabledSources: enabledStreamNames }).catch(() => {});

      // Highlights stay on their own job. This pass only keeps the saved list.
      const extras = await this._collectExtraContent(config.sources, previous);

      const sourceNames = [
        ...streamingSources.map((s) => s.name),
        ...(this._isSourceEnabled(config.sources, 'highlight1') ||
        this._isSourceEnabled(config.sources, 'highlight') ||
        this._isSourceEnabled(config.sources, 'highlight2')
          ? ['highlight']
          : []),
      ];

      // Publish through admin layer when available (overrides + league filter + GitHub)
      if (this.admin?.publish) {
        const published = await this.admin.publish.publish(
          matches,
          {
            configOrigin: config.origin,
            sources: sourceNames,
            sourcesDoc: config.sources,
          },
          { actor: 'scraper', extras }
        );

        if (!published.ok && published.reason === 'refuse_empty') {
          this.lastRun = {
            ok: false,
            reason: 'empty_payload',
            at: new Date().toISOString(),
          };
          return { ok: false, reason: 'empty_payload', previous: published.payload };
        }

        await (this.monitoring?.githubMonitor || getGithubMonitor())
          .inspectResult(published.github)
          .catch(() => {});

        const durationMs = Date.now() - startedAt;
        logEvent(events.SCRAPER_SUCCESS, 'Pipeline success', {
          matchCount: published.payload?.matches?.length || 0,
          highlightCount: published.payload?.highlights?.length || 0,
          channelCount: published.payload?.channels?.length || 0,
          changed: published.changed,
          github: published.github,
          durationMs,
        });

        this.lastRun = {
          ok: true,
          matchCount: published.payload?.matches?.length || 0,
          changed: published.changed,
          github: published.github,
          durationMs,
          at: new Date().toISOString(),
        };

        await this.refreshMainLiveAutoStatuses({ actor: 'scraper' }).catch((err) => {
          logger.warn('MainLive auto status refresh failed', { error: err.message });
        });

        try {
          await this._alignResultsWithMatches(published.payload?.matches || []);
        } catch (err) {
          logger.warn('Results were not aligned to matches.json', { error: err.message });
        }

        return {
          ok: true,
          payload: published.payload,
          changed: published.changed,
          github: published.github,
          durationMs,
        };
      }

      // Fallback without admin context — same expire/merge sync as publish
      const sync = syncMatchesForDelivery(readExistingMatches(this.cache), matches, {
        normalizer: this.normalizer,
      });
      const payload = generateFlutterJson(
        sync.matches,
        {
          configOrigin: config.origin,
          sources: sourceNames,
        },
        extras
      );
      const previousCache = this.cache.getCurrent();
      if (
        this.cache.isEmptyPayload(payload) &&
        previousCache?.matches?.length &&
        !allowEmptyMatchesFeed(sync)
      ) {
        logger.warn('Generated empty payload — keeping previous valid data');
        logEvent(events.GITHUB_SKIPPED, 'Skip upload — empty generation');
        this.lastRun = {
          ok: false,
          reason: 'empty_payload',
          at: new Date().toISOString(),
        };
        return { ok: false, reason: 'empty_payload', previous: previousCache };
      }

      const { changed, payload: cached } = this.cache.saveGenerated(payload);
      const delivery = buildDeliveryBundle({
        matchesPayload: cached,
        highlights: extras.highlights || [],
        channels: extras.channels || [],
      });
      const { previous: prevDelivery } = this.cache.saveDeliveryBundle(delivery);
      let githubResult = { uploaded: false, reason: 'local_unchanged', feeds: {} };
      try {
        githubResult = await this.github.uploadDeliveryBundle(delivery, prevDelivery, {
          allowEmptyFeeds: allowEmptyMatchesFeed(sync) ? ['matches'] : [],
        });
      } catch (err) {
        githubResult = {
          uploaded: false,
          reason: 'github_error',
          error: err.message,
          feeds: {},
        };
      }
      await (this.monitoring?.githubMonitor || getGithubMonitor())
        .inspectResult(githubResult)
        .catch(() => {});

      try {
        await this._alignTipsWithMatches(delivery.matches?.matches || []);
      } catch (err) {
        logger.warn('Tips were not aligned to matches.json', { error: err.message });
      }
      try {
        await this._alignResultsWithMatches(delivery.matches?.matches || []);
      } catch (err) {
        logger.warn('Results were not aligned to matches.json', { error: err.message });
      }

      const durationMs = Date.now() - startedAt;
      this.lastRun = {
        ok: true,
        matchCount: cached.matches.length,
        changed,
        github: githubResult,
        durationMs,
        at: new Date().toISOString(),
      };

      return {
        ok: true,
        payload: cached,
        delivery,
        changed,
        github: githubResult,
        durationMs,
      };
    } catch (err) {
      logEvent(events.SCRAPER_ERROR, 'Pipeline fatal error', { error: err.message });
      if (isBrowserProtocolError(err)) {
        logger.warn('Pipeline browser protocol error — recycling browser', {
          error: err.message,
        });
        try {
          await this.browser?.close();
        } catch {
          // next scrape launches a fresh browser
        }
      } else {
        await getTelegramService().serverCrash(err).catch(() => {});
      }
      const kept = this.cache.keepPreviousOnFailure();
      this.lastRun = {
        ok: false,
        reason: err.message,
        at: new Date().toISOString(),
      };
      return { ok: false, reason: err.message, kept };
    } finally {
      this.running = false;
      this._runningSince = 0;
      await this._drainQueuedJobs().catch((err) => {
        logger.error('Queued job drain failed', { error: err.message });
      });
      const queuedMainLive = this._pendingMainLiveExtract;
      const mainLiveAlreadyRan = this._mainLiveExtractDone;
      this._pendingMainLiveExtract = false;
      this._mainLiveExtractDone = false;
      if (queuedMainLive || !mainLiveAlreadyRan) {
        await this.retryPendingMainLiveExtracts({
          actor: queuedMainLive ? 'admin' : 'scraper',
          force: Boolean(queuedMainLive),
        }).catch((err) => {
          logger.warn('MainLive extract retry failed', { error: err.message });
        });
      }
      // Only tear down Chromium when no other scrape owns it
      if (!this.highlightRunning && !this.tipsRunning) {
        try {
          await this.browser.close();
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Today + tomorrow fixtures (Asia/Yangon) from the source selected in sources.json.
   * Cached briefly so cron ticks still refresh evening fixtures.
   */
  async _collectFixturesTodayTomorrow(
    { fotmobConfig, espnConfig, socoliveConfig, fixtureSource },
    { force = false } = {}
  ) {
    const dayKey = todayYangon().toFormat('yyyy-MM-dd');
    const cacheKey = [
      fixtureSource,
      fotmobConfig?.api?.matches || '',
      espnConfig?.api?.scoreboard || '',
      (espnConfig?.leagues || []).map((league) => league.slug).join(','),
      (socoliveConfig?.domains || []).join(','),
    ].join('|');
    const ttlMs = Math.max(
      0,
      Number(this.env.FOTMOB_FIXTURE_CACHE_MS || 5 * 60 * 1000)
    );
    const cacheAge = Date.now() - (Number(this.fixtureCache.fetchedAt) || 0);
    if (
      !force &&
      ttlMs > 0 &&
      this.fixtureCache.dayKey === dayKey &&
      this.fixtureCache.cacheKey === cacheKey &&
      Array.isArray(this.fixtureCache.fixtures) &&
      this.fixtureCache.fixtures.length &&
      cacheAge < ttlMs
    ) {
      logger.info('Using cached fixtures', {
        dayKey,
        fixtureSource,
        count: this.fixtureCache.fixtures.length,
        ageSec: Math.round(cacheAge / 1000),
      });
      return this.fixtureCache.fixtures.map((f) =>
        this.normalizer.repairMatchLeague({
          ...f,
          streams: [],
          streamAttempts: f.streamAttempts || {},
        })
      );
    }

    const fixtureService = new FixtureService({
      config: fotmobConfig,
      espnConfig,
      socoliveConfig,
      fixtureSource,
      normalizer: this.normalizer,
      browserManager: this.browser,
      socoliveEnabled: this.admin?.sources ? this.admin.sources.isEnabled('socolive') : true,
    });
    const fixtures = await fixtureService.collect();
    const todayTomorrow = (fixtures || []).filter((f) => isTodayOrTomorrow(f.kickoff));
    const socoliveOnly =
      todayTomorrow.length > 0 && todayTomorrow.every((fixture) => fixture.source === 'socolive');

    this.fixtureCache = {
      dayKey,
      cacheKey,
      fetchedAt: socoliveOnly ? 0 : Date.now(),
      fixtures: socoliveOnly
        ? []
        : todayTomorrow.map((f) => ({
            ...f,
            streams: [],
            streamAttempts: {},
          })),
    };

    logger.info('Fixtures scraped (today + tomorrow)', {
      dayKey,
      fixtureSource,
      count: todayTomorrow.length,
      source: todayTomorrow[0]?.source || fixtureSource,
    });

    return todayTomorrow.map((f) =>
      this.normalizer.repairMatchLeague({ ...f })
    );
  }

  async _ensureNormalizerLoaded() {
    try {
      const config = await this.configLoader.load(false);
      let leagues = config.leagues?.allowedLeagues || config.leagues?.leagues || [];
      if (this.admin?.leagues) {
        leagues = this.admin.leagues.filterAllowedLeagueDefs(leagues);
      }
      const teams = config.teams?.teams || [];
      this.normalizer.reload({ leagues, teams });
    } catch (err) {
      logger.warn('Could not reload league config before expire', { error: err.message });
    }
  }

  /**
   * A short FotMob payload must not drop other today/tomorrow allow-list matches
   * already in matches.json (e.g. ASEAN / UCL qualification listed under a
   * different tournament id).
   */
  _unionTodayTomorrowFixtures(scraped) {
    const byKey = new Map();
    const remember = (row) => {
      if (!row?.matchId || !isTodayOrTomorrow(row.kickoff)) return;
      const fm = row.fotmobMatchId || row.fotmobId;
      const key = fm != null && fm !== '' ? `fm:${fm}` : `id:${row.matchId}`;
      if (!byKey.has(key)) byKey.set(key, row);
    };
    for (const f of scraped || []) remember(f);
    for (const m of this.cache.getCurrent()?.matches || []) remember(m);
    return [...byKey.values()];
  }

  /**
   * Re-attach streams / sourcePages / streamAttempts / streamSearch from previous
   * matches.json so fixture-only refreshes do not wipe discovered URLs or search state.
   */
  _mergePreviousMatchState(fixtures) {
    const previous = this.cache.getCurrent()?.matches || [];
    const byId = new Map(previous.map((m) => [m.matchId, m]));
    const byFotmob = new Map();
    for (const m of previous) {
      const fm = m.fotmobMatchId || m.fotmobId;
      if (fm == null || fm === '') continue;
      if (!byFotmob.has(String(fm))) byFotmob.set(String(fm), m);
    }

    const mergeSourceEntry = (prev, incoming) => {
      const p = prev && typeof prev === 'object' ? prev : null;
      const n = incoming && typeof incoming === 'object' ? incoming : null;
      if (!p) return n;
      if (!n) return p;
      const prevUrl = String(p.matchUrl || '').trim();
      const nextUrl = String(n.matchUrl || '').trim();
      return {
        ...p,
        ...n,
        matchUrl: nextUrl || prevUrl || null,
        attempts: Math.max(Number(n.attempts) || 0, Number(p.attempts) || 0),
        liveAttempts: Math.max(Number(n.liveAttempts) || 0, Number(p.liveAttempts) || 0),
        confidence: Math.max(Number(n.confidence) || 0, Number(p.confidence) || 0),
        lastAttemptAt: n.lastAttemptAt || p.lastAttemptAt || null,
        slotsDone: { ...(p.slotsDone || {}), ...(n.slotsDone || {}) },
        status: nextUrl || !prevUrl ? n.status || p.status : p.status || n.status,
        manual: Boolean(p.manual || n.manual),
      };
    };
    const mergeSearch = (prev, incoming) => {
      const p = prev && typeof prev === 'object' ? prev : null;
      const n = incoming && typeof incoming === 'object' ? incoming : null;
      if (!p && !n) return undefined;
      if (!p) return n;
      if (!n) return p;
      const prevSources = p.sources && typeof p.sources === 'object' ? p.sources : {};
      const nextSources = n.sources && typeof n.sources === 'object' ? n.sources : {};
      const names = new Set([...Object.keys(prevSources), ...Object.keys(nextSources)]);
      const sources = {};
      for (const name of names) {
        sources[name] = mergeSourceEntry(prevSources[name], nextSources[name]);
      }
      return {
        ...p,
        ...n,
        started: Boolean(n.started || p.started),
        stopped: Boolean(n.stopped || p.stopped),
        stopTime: n.stopTime || p.stopTime || null,
        slotsDone: { ...(p.slotsDone || {}), ...(n.slotsDone || {}) },
        sources,
      };
    };

    return (fixtures || []).map((f) => {
      const fm = f.fotmobMatchId || f.fotmobId;
      const prev =
        byId.get(f.matchId) ||
        (fm != null && fm !== '' ? byFotmob.get(String(fm)) : null);
      const repaired = this.normalizer.repairMatchLeague(f);
      if (!prev) return enrichMatchState(repaired);

      return enrichMatchState({
        ...repaired,
        streams: Array.isArray(prev.streams) ? prev.streams : [],
        sourcePages: { ...(prev.sourcePages || {}), ...(repaired.sourcePages || {}) },
        originalNames: {
          ...(prev.originalNames || {}),
          ...(repaired.originalNames || {}),
        },
        streamAttempts: {
          ...(prev.streamAttempts || {}),
          ...(repaired.streamAttempts || {}),
        },
        streamSearch: mergeSearch(prev.streamSearch, repaired.streamSearch),
        matchUrl: repaired.matchUrl || prev.matchUrl || null,
        matchUrlStatus: (() => {
          const url = repaired.matchUrl || prev.matchUrl || null;
          const a = repaired.matchUrlStatus || null;
          const b = prev.matchUrlStatus || null;
          if (!url) return a || b || null;
          const rank = (s) => {
            if (s === 'MATCH_URL_CONFIRMED' || s === 'MATCH_CONFIRMED') return 3;
            if (s === 'MATCH_URL_FOUND') return 2;
            if (s === 'MATCH_URL_SEARCHING') return 1;
            return 0;
          };
          return rank(a) >= rank(b) ? a || b : b || a;
        })(),
        matchUrlAttempts: Math.max(
          Number(repaired.matchUrlAttempts) || 0,
          Number(prev.matchUrlAttempts) || 0
        ),
        lastMatchUrlAttemptAt:
          repaired.lastMatchUrlAttemptAt || prev.lastMatchUrlAttemptAt || null,
        matchUrlSource: repaired.matchUrlSource || prev.matchUrlSource || null,
        matchUrlSearch: mergeSearch(prev.matchUrlSearch, repaired.matchUrlSearch),
        // Keep last good H2H when this scrape could not fetch matchDetails
        h2h: repaired.h2h != null ? repaired.h2h : prev.h2h != null ? prev.h2h : null,
        streamUrl: repaired.streamUrl || prev.streamUrl || null,
        streamHeaders: repaired.streamHeaders || prev.streamHeaders || null,
        streamStatus: repaired.streamStatus || prev.streamStatus || null,
        validationStatus: repaired.validationStatus || prev.validationStatus || null,
        validationReason:
          repaired.validationReason != null
            ? repaired.validationReason
            : prev.validationReason != null
              ? prev.validationReason
              : null,
        attempts: Math.max(Number(repaired.attempts) || 0, Number(prev.attempts) || 0),
        lastAttemptAt: repaired.lastAttemptAt || prev.lastAttemptAt || null,
        status: prev.statusLocked && (prev.manualStatus || prev.status)
          ? prev.manualStatus || prev.status
          : repaired.status,
        manualStatus: prev.statusLocked && (prev.manualStatus || prev.status)
          ? prev.manualStatus || prev.status
          : repaired.manualStatus,
        statusLocked: Boolean(prev.statusLocked),
        manual: Boolean(prev.manual || repaired.manual),
        pinned: Boolean(prev.pinned || repaired.pinned),
        featured: Boolean(prev.featured || repaired.featured),
      });
    });
  }

  /**
   * Immediate matches.json save + GitHub sync when a verified stream is found.
   * Updates only the changed match inside the current payload.
   */
  async _persistMatchProgress(match, meta = {}) {
    if (!match?.matchId) return;

    const current = this.cache.getCurrent();
    // Publish path runs full sync (expire + merge streams) against matches.json
    const incoming = [match];

    const extras = {
      highlights: current?.highlights || [],
      channels: current?.channels || [],
    };

    if (this.admin?.publish) {
      await this.admin.publish.publish(
        incoming,
        {
          configOrigin: meta.configOrigin || 'runtime',
          sources: meta.sources || [],
          sourcesDoc: meta.sourcesDoc || null,
        },
        { actor: 'stream-search', extras }
      );
      return;
    }

    const existing = readExistingMatches(this.cache);
    const sync = syncMatchesForDelivery(existing, incoming, {
      normalizer: this.normalizer,
    });

    const payload = generateFlutterJson(
      sync.matches,
      {
        configOrigin: meta.configOrigin || 'runtime',
        sources: meta.sources || [],
      },
      extras
    );
    const { payload: cached } = this.cache.saveGenerated(payload);
    const delivery = buildDeliveryBundle({
      matchesPayload: cached,
      highlights: extras.highlights,
      channels: extras.channels,
    });
    const { previous: prevDelivery } = this.cache.saveDeliveryBundle(delivery);
    try {
      // uploadJsonIfChanged → PUT only when content changed
      await this.github.uploadDeliveryBundle(delivery, prevDelivery);
    } catch (err) {
      logger.warn('Immediate GitHub sync failed', { error: err.message });
    }
  }

  _recordSourceStats(matches) {
    if (!this.admin?.sources) return;
    const counts = {};
    for (const m of matches || []) {
      for (const s of m.streams || []) {
        const name = String(s.source || '').toLowerCase();
        if (!name || s.active === false) continue;
        counts[name] = (counts[name] || 0) + 1;
      }
    }
    for (const [name, count] of Object.entries(counts)) {
      if (count > 0) this.admin.sources.recordSuccess(name, count);
    }
  }

  _isSourceEnabled(sourcesDoc, name) {
    const cfg = this.configLoader.getSourceConfig(sourcesDoc, name);
    if (cfg && cfg.enabled === false) return false;
    if (this.admin?.sources && typeof this.admin.sources.isEnabled === 'function') {
      try {
        return this.admin.sources.isEnabled(name);
      } catch {
        return true;
      }
    }
    return true;
  }

  /**
   * Highlights: dedicated morning job (runHighlights).
   * Main pipeline only reuses the last successful highlight store.
   */
  async _collectExtraContent(sourcesDoc, previous) {
    const deliveryHighlight =
      this.cache.getDelivery('highlight1') || this.cache.getDelivery('highlight');
    const manager = new HighlightManager({
      retentionDays: Number(
        this.configLoader.getSourceConfig(sourcesDoc, 'highlight1')?.retentionDays ||
          this.configLoader.getSourceConfig(sourcesDoc, 'highlight')?.retentionDays ||
          this.configLoader.getSourceConfig(sourcesDoc, 'highlight')?.recentDays ||
          7
      ),
    });

    const existing = manager.extractList(deliveryHighlight).length
      ? manager.extractList(deliveryHighlight)
      : previous?.highlights || [];

    const pruned = manager.merge({
      existing,
      scraped: [],
      retentionDays: manager.retentionDays,
    });

    return {
      highlights: pruned.highlights,
    };
  }

  _highlightConfigs(sourcesDoc) {
    const list = sourcesDoc?.sources || [];
    const typed = list.filter(
      (s) => s && (s.type === 'highlights' || s.type === 'highlight') && s.enabled !== false
    );
    if (typed.length) {
      const enabled = typed.filter((s) => this._isSourceEnabled(sourcesDoc, s.name));
      // sources.json order: highlight1 then highlight2. Never reorder.
      return enabled;
    }
    const legacy = this.configLoader.getSourceConfig(sourcesDoc, 'highlight');
    if (legacy && this._isSourceEnabled(sourcesDoc, 'highlight')) return [legacy];
    return [];
  }

  _highlightFeedKey(cfg = {}) {
    const feed = String(cfg.feed || cfg.name || '').toLowerCase();
    if (feed === 'highlight2' || cfg.parser === 'socolive') return 'highlight2';
    if (feed === 'highlight1' || feed === 'highlight' || cfg.parser === 'hoofoot') {
      return 'highlight1';
    }
    return feed.startsWith('highlight') ? feed : 'highlight1';
  }

  _queueHighlights({ force = false, slot = null } = {}) {
    this._pendingHighlights = true;
    this._highlightRunOpts = { force: Boolean(force), slot: slot || null };
  }

  _queueTips({ force = false, slot = null } = {}) {
    this._pendingTips = true;
    this._tipsRunOpts = { force: Boolean(force), slot: slot || null };
  }

  /**
   * Dedicated highlight job (HIGHLIGHT_CRON):
   * 05:00 and 08:00 Asia/Yangon. The 08:00 run always scrapes so matches that
   * kicked off at 02:30 can land after their highlight videos are posted.
   * highlight1 (Hoofoot) then highlight2 (Socolive), one after the other on 1GB RAM.
   * If highlight1 hangs or fails, highlight2 still runs.
   */
  async runHighlights({
    force = false,
    slot = null,
    trackMorningFeed = true,
    fromPlaybackMonitor = false,
  } = {}) {
    this._clearStuckJobLocks();
    if (!mayRunLowPriorityHeavyJob(null, { force })) {
      this._pendingHighlights = false;
      this._highlightRunOpts = null;
      logger.info('Peak football window — skip Highlights (no backlog)');
      return { ok: false, reason: 'peak_window' };
    }
    if (this.highlightRunning) {
      logger.warn('Highlight job already running — skip overlapping run');
      return { ok: false, reason: 'already_running' };
    }
    if (this.playbackRunning && !fromPlaybackMonitor) {
      this._queueHighlights({ force, slot });
      logger.warn('Highlight playback check active — queue highlight job');
      return { ok: false, reason: 'playback_running', queued: true };
    }
    if (this.running) {
      this._queueHighlights({ force, slot });
      logger.warn('Pipeline active — queue highlight job');
      return { ok: false, reason: 'pipeline_running', queued: true };
    }
    if (this.tipsRunning) {
      this._queueHighlights({ force, slot });
      logger.warn('Tips job active — queue highlight job');
      return { ok: false, reason: 'tips_running', queued: true };
    }

    this.highlightRunning = true;
    this._highlightSince = Date.now();
    const startedAt = Date.now();

    logEvent(events.SCRAPER_START, 'Highlight scraper started', {
      force,
      slot,
      timezone: 'Asia/Yangon',
    });

    let trackMorning = false;
    let morningFresh = false;
    try {
      const config = await this.configLoader.load(true);
      const configs = this._highlightConfigs(config.sources);
      if (!configs.length) {
        logger.info('Highlight sources disabled — skip');
        return { ok: true, reason: 'disabled' };
      }
      trackMorning = trackMorningFeed !== false;

      const bundle = this.cache.getDeliveryBundle();
      const feedResults = {};
      let anyUploaded = false;
      let lastHighlights = [];
      const githubFeeds = {};

      for (const cfg of configs) {
        const feedKey = this._highlightFeedKey(cfg);
        const sourceManager = new HighlightManager({
          retentionDays: Number(cfg.retentionDays ?? cfg.recentDays ?? 7),
        });
        const previousDelivery =
          this.cache.getDelivery(feedKey) ||
          (feedKey === 'highlight1' ? this.cache.getDelivery('highlight') : null);
        let existing = [...sourceManager.extractList(previousDelivery)];
        if (!existing.length && feedKey === 'highlight1') {
          existing = [...sourceManager.extractList(this.cache.getCurrent())];
        }

        let scraped = [];
        try {
          const existingById = new Map(
            existing
              .filter((h) => h && h.id != null)
              .map((h) => [String(h.id), h])
          );
          const skipEnrichIds = force
            ? new Set()
            : new Set(
                existing
                  .filter((h) => h && h.id != null && isDirectMediaUrl(h.m3u8))
                  .map((h) => String(h.id))
              );

          const source = new HighlightSource({
            config: { ...cfg, recentDays: sourceManager.retentionDays },
            browserManager: this.browser,
          });
          const collectMs = Number(
            cfg.collectTimeoutMs ||
              (feedKey === 'highlight1'
                ? process.env.HIGHLIGHT1_TIMEOUT_MS || 150000
                : process.env.HIGHLIGHT2_TIMEOUT_MS || 300000)
          );
          scraped = await Promise.race([
            source.collect({
              extractM3u8: true,
              skipEnrichIds,
            }),
            new Promise((_, reject) => {
              setTimeout(
                () =>
                  reject(
                    new Error(
                      `${cfg.name} timed out after ${collectMs}ms — continuing to next highlight source`
                    )
                  ),
                collectMs
              );
            }),
          ]);
          scraped = scraped.map((h) => {
            const prev = existingById.get(String(h.id || ''));
            if (!prev) return h;
            return {
              ...h,
              m3u8: isDirectMediaUrl(h.m3u8) || isDirectMediaUrl(prev.m3u8) || null,
              embedUrl: h.embedUrl || prev.embedUrl || prev.embed_url || null,
              headers: h.headers || prev.headers || null,
            };
          });
          logEvent(events.SCRAPER_SUCCESS, `${cfg.name} scrape completed`, {
            feed: feedKey,
            totalHighlightsFound: scraped.length,
            withM3u8: scraped.filter((h) => h.m3u8).length,
            skippedEnrich: skipEnrichIds.size,
          });
        } catch (err) {
          logEvent(events.SCRAPER_ERROR, `${cfg.name} scrape failed — keep previous data`, {
            feed: feedKey,
            error: err.message,
          });
          if (this.admin?.sources) this.admin.sources.recordError(cfg.name, err.message);
          feedResults[feedKey] = { ok: false, reason: 'scrape_failed', error: err.message };
          try {
            await this.browser.close();
          } catch {
            // ignore
          }
          continue;
        }

        if (!scraped.length && existing.length) {
          logger.warn(`${cfg.name} scrape empty — keep previous ${feedKey}.json`);
          feedResults[feedKey] = { ok: true, reason: 'empty_scrape_keep_previous' };
          continue;
        }
        if (!scraped.length && !existing.length) {
          feedResults[feedKey] = { ok: false, reason: 'empty' };
          continue;
        }

        const { highlights, stats } = sourceManager.merge({
          existing,
          scraped,
          retentionDays: sourceManager.retentionDays,
        });
        if (!highlights.length && existing.length) {
          feedResults[feedKey] = { ok: false, reason: 'refuse_empty' };
          continue;
        }

        const nextDelivery = sourceManager.buildDelivery(highlights, {
          source: (cfg.domains && cfg.domains[0]) || '',
          scraped_at: new Date().toISOString(),
        });
        if (sourceManager.hasChanged(previousDelivery, nextDelivery)) morningFresh = true;
        bundle[feedKey] = nextDelivery;
        if (feedKey === 'highlight1') {
          lastHighlights = highlights;
          // App Highlight 1 plays highlight.json, not highlight1.json.
          bundle.highlight = nextDelivery;
        }

        let github = { uploaded: false, reason: 'unchanged' };
        try {
          github = await this.github.uploadJsonIfChanged(this.github.paths[feedKey], nextDelivery, {
            previousLocal: previousDelivery,
            feedKey,
          });
          if (feedKey === 'highlight1') {
            try {
              githubFeeds.highlight = await this.github.uploadJsonIfChanged(
                this.github.paths.highlight,
                nextDelivery,
                {
                  previousLocal: this.cache.getDelivery('highlight'),
                  feedKey: 'highlight',
                }
              );
              if (githubFeeds.highlight?.uploaded) anyUploaded = true;
            } catch (legacyErr) {
              githubFeeds.highlight = {
                uploaded: false,
                reason: 'github_error',
                error: legacyErr.message,
              };
            }
          }
          if (github.uploaded) {
            anyUploaded = true;
            logEvent(events.GITHUB_UPLOAD, `${feedKey} updated successfully.`, {
              commit: github.commit,
              count: nextDelivery.count,
            });
          } else if (github.reason === 'unchanged') {
            logEvent(
              events.GITHUB_SKIPPED,
              `No ${feedKey} changes on GitHub. Upload skipped.`
            );
          }
        } catch (err) {
          github = { uploaded: false, reason: 'github_error', error: err.message };
          logEvent(events.SCRAPER_ERROR, `${feedKey} GitHub upload failed`, {
            error: err.message,
          });
        }
        githubFeeds[feedKey] = github;
        await getGithubMonitor().inspectResult(github).catch(() => {});

        if (this.admin?.sources) {
          this.admin.sources.recordSuccess(
            cfg.name,
            highlights.filter((h) => h.m3u8).length
          );
        }
        feedResults[feedKey] = {
          ok: true,
          reason: github.uploaded ? 'updated' : github.reason,
          uploaded: Boolean(github.uploaded),
          stats,
          count: nextDelivery.count,
        };
      }

      this.cache.saveDeliveryBundle(bundle);
      if (lastHighlights.length) {
        const current = this.cache.getCurrent();
        if (current) {
          this.cache.saveGenerated({
            ...current,
            highlights: lastHighlights,
            highlightCount: lastHighlights.length,
          });
        }
      }

      const anyOk = Object.values(feedResults).some((r) => r.ok);
      this.lastHighlightRun = {
        ok: anyOk,
        reason: anyUploaded ? 'updated' : 'completed',
        uploaded: anyUploaded,
        feeds: feedResults,
        github: { uploaded: anyUploaded, feeds: githubFeeds },
        at: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
      };
      logEvent(events.SCRAPER_SUCCESS, 'Highlight job completed', this.lastHighlightRun);
      return {
        ok: anyOk,
        uploaded: anyUploaded,
        feeds: feedResults,
        github: this.lastHighlightRun.github,
      };
    } catch (err) {
      logEvent(events.SCRAPER_ERROR, 'Highlight job fatal error', { error: err.message });
      this.lastHighlightRun = {
        ok: false,
        reason: err.message,
        at: new Date().toISOString(),
      };
      return { ok: false, reason: err.message };
    } finally {
      if (trackMorning) markMorningFeed('highlights', { fresh: morningFresh });
      this.highlightRunning = false;
      this._highlightSince = 0;
      await this._drainQueuedJobs().catch((err) => {
        logger.error('Queued job drain failed', { error: err.message });
      });
      if (!this.running && !this.tipsRunning && !this.playbackRunning) {
        try {
          await this.browser.close();
        } catch {
          // ignore
        }
      }
    }
  }

  _highlightMonitorFreeMb() {
    return os.freemem() / (1024 * 1024);
  }

  _highlightMonitorMemoryOk() {
    const minMb = Number(this.env.HIGHLIGHT_MONITOR_MIN_FREE_MB || 120);
    return this._highlightMonitorFreeMb() >= minMb;
  }

  _readHighlightMonitorFeeds() {
    const highlight1Delivery =
      this.cache.getDelivery('highlight1') || this.cache.getDelivery('highlight');
    const highlight2Delivery = this.cache.getDelivery('highlight2');
    return {
      highlight1: Array.isArray(highlight1Delivery?.highlights) ? highlight1Delivery.highlights : [],
      highlight2: Array.isArray(highlight2Delivery?.highlights) ? highlight2Delivery.highlights : [],
      highlight1Delivery,
      highlight2Delivery,
    };
  }

  async _recoverHighlightMatch(highlight, feedKey) {
    const config = await this.configLoader.load(false);
    const cfg = this._highlightConfigs(config.sources).find(
      (row) => this._highlightFeedKey(row) === feedKey
    );
    if (!cfg) return { ok: false, reason: 'source_disabled' };
    if (!highlight?.url) return { ok: false, reason: 'missing_source_url' };
    const source = new HighlightSource({
      config: cfg,
      browserManager: this.browser,
    });
    const refreshed = await source.refreshPlayback(highlight);
    if (!refreshed?.m3u8) {
      return { ok: false, reason: refreshed?.error || 'replacement_not_found', m3u8: null };
    }
    return {
      ok: true,
      m3u8: refreshed.m3u8,
      embed_url: refreshed.embed_url || refreshed.embedUrl || null,
      headers: refreshed.headers || highlight.headers || null,
    };
  }

  async _writeRecoveredHighlightFeeds(feeds, { feedsDirty } = {}) {
    const manager = new HighlightManager();
    const github = {};
    const result = {
      highlightJsonUpdated: false,
      highlight2JsonUpdated: false,
      github: 'unchanged',
    };
    if (feedsDirty?.highlight1) {
      const previous =
        this.cache.getDelivery('highlight1') || this.cache.getDelivery('highlight');
      const nextDelivery = manager.buildDelivery(feeds.highlight1, {
        source: previous?.source || '',
        scraped_at: new Date().toISOString(),
      });
      this.cache.writeJson(this.cache.deliveryFiles.highlight1, nextDelivery);
      this.cache.writeJson(this.cache.deliveryFiles.highlight, nextDelivery);
      const current = this.cache.getCurrent();
      if (current) {
        this.cache.saveGenerated({
          ...current,
          highlights: feeds.highlight1,
          highlightCount: feeds.highlight1.length,
        });
      }
      result.highlightJsonUpdated = true;
      try {
        github.highlight1 = await this.github.uploadJsonIfChanged(
          this.github.paths.highlight1,
          nextDelivery,
          { previousLocal: previous, feedKey: 'highlight1' }
        );
        github.highlight = await this.github.uploadJsonIfChanged(
          this.github.paths.highlight,
          nextDelivery,
          { previousLocal: previous, feedKey: 'highlight' }
        );
      } catch (err) {
        github.highlight1 = { uploaded: false, reason: 'github_error', error: err.message };
      }
    }
    if (feedsDirty?.highlight2) {
      const previous = this.cache.getDelivery('highlight2');
      const nextDelivery = manager.buildDelivery(feeds.highlight2, {
        source: previous?.source || '',
        scraped_at: new Date().toISOString(),
      });
      this.cache.writeJson(this.cache.deliveryFiles.highlight2, nextDelivery);
      result.highlight2JsonUpdated = true;
      try {
        github.highlight2 = await this.github.uploadJsonIfChanged(
          this.github.paths.highlight2,
          nextDelivery,
          { previousLocal: previous, feedKey: 'highlight2' }
        );
      } catch (err) {
        github.highlight2 = { uploaded: false, reason: 'github_error', error: err.message };
      }
    }
    const uploads = Object.values(github);
    if (!uploads.length) result.github = 'not_applicable';
    else if (uploads.some((row) => row?.reason === 'github_error')) result.github = 'failed';
    else if (uploads.some((row) => row?.uploaded)) result.github = 'updated';
    else result.github = 'unchanged';
    result.githubFeeds = github;
    return result;
  }

  /**
   * Playback monitor. Does not delete highlight rows.
   * Failed streams are recovered from the original match page; unverified URLs are never written.
   */
  async monitorHighlightPlayback({ force = false, hour = null } = {}) {
    this._clearStuckJobLocks();
    if (!mayRunLowPriorityHeavyJob(null, { force })) {
      logger.info('Peak football window — skip highlight playback check');
      return { ok: false, reason: 'peak_window' };
    }
    if (this.playbackRunning) {
      logger.warn('Highlight playback monitor already running — skip overlapping run');
      return { ok: false, reason: 'already_running' };
    }

    const plan = monitorPlanForHour(hour == null ? toYangonHour() : hour);
    this.playbackRunning = true;
    this._playbackSince = Date.now();
    const startedAt = Date.now();
    let usedBrowser = false;

    try {
      const executed = await executeHighlightMonitor(
        plan,
        {
          probeAttempts: Number(this.env.HIGHLIGHT_PLAYBACK_PROBE_ATTEMPTS || 2),
          recoverAttempts: Number(this.env.HIGHLIGHT_PLAYBACK_RECOVER_ATTEMPTS || 2),
          retryDelayMs: Number(this.env.HIGHLIGHT_PLAYBACK_RETRY_DELAY_MS || 400),
          readFeeds: async () => this._readHighlightMonitorFeeds(),
          checkPlayable: (highlight) => checkHighlightPlayable(highlight),
          liveBusy: async () => Boolean(this.running),
          recoveryBlocked: async () => {
            if (this.running) return true;
            if (!this._highlightMonitorMemoryOk()) return true;
            if (this.resultsRunning || this.tipsRunning || this.highlightRunning) {
              const idle = await this._waitForHighlightChromeSlot(180000);
              if (!idle) return true;
            }
            return Boolean(this.running) || !this._highlightMonitorMemoryOk();
          },
          recoverMatch: async (highlight, feedKey) => {
            usedBrowser = true;
            return this._recoverHighlightMatch(highlight, feedKey);
          },
          validateReplacement: (highlight) => checkHighlightPlayable(highlight),
          discoverNew: async () => {
            usedBrowser = true;
            const before = this._readHighlightMonitorFeeds();
            const beforeIds = {
              highlight1: new Set(before.highlight1.map((row) => String(row.id || row.url || ''))),
              highlight2: new Set(before.highlight2.map((row) => String(row.id || row.url || ''))),
            };
            const discovery = await this.runHighlights({
              force: false,
              slot: 'playback-discover',
              trackMorningFeed: false,
              fromPlaybackMonitor: true,
            });
            const after = this._readHighlightMonitorFeeds();
            const keyOf = (row) => String(row.id || row.url || '');
            const countNew = (prev, next) => next.filter((row) => !prev.has(keyOf(row))).length;
            const countUpdated = (prevList, nextList) => {
              const prevMap = new Map(prevList.map((row) => [keyOf(row), row]));
              return nextList.filter((row) => {
                const prev = prevMap.get(keyOf(row));
                if (!prev) return false;
                return (
                  String(prev.m3u8 || '') !== String(row.m3u8 || '') ||
                  String(prev.title || '') !== String(row.title || '') ||
                  String(prev.url || '') !== String(row.url || '')
                );
              }).length;
            };
            const new1 = countNew(beforeIds.highlight1, after.highlight1);
            const new2 = countNew(beforeIds.highlight2, after.highlight2);
            const updated1 = countUpdated(before.highlight1, after.highlight1);
            const updated2 = countUpdated(before.highlight2, after.highlight2);
            return {
              newMatches: new1 + new2,
              updatedMatches: updated1 + updated2,
              newDataDiscovered: new1 + new2 + updated1 + updated2 > 0,
              highlight1: after.highlight1,
              highlight2: after.highlight2,
              highlight1Changed: new1 > 0,
              highlight2Changed: new2 > 0,
              github: discovery?.github?.uploaded ? 'updated' : discovery?.reason || 'unchanged',
              discovery,
            };
          },
          writeFeeds: (feeds, meta) => this._writeRecoveredHighlightFeeds(feeds, meta),
          closeBrowser: async () => {
            if (!usedBrowser) return;
            if (this.running || this.highlightRunning || this.tipsRunning) return;
            try {
              await this.browser.close();
            } catch {
              // ignore
            }
          },
        },
        { when: new Date() }
      );

      const report = executed.report;
      markPlaybackChecked(
        {
          removed: 0,
          kept: report.playback.working,
          recovered: report.recovery.successful,
          unavailable: report.playback.unavailable,
          slot: plan.slot,
        },
        new Date()
      );

      this.lastPlaybackRun = {
        ok: true,
        reason: report.outcome,
        slot: plan.slot,
        report,
        at: report.executionTime,
        durationMs: Date.now() - startedAt,
      };
      logEvent(events.SCRAPER_SUCCESS, 'Highlight playback monitor completed', this.lastPlaybackRun);
      logger.info('Highlight playback monitor report', report);
      return { ok: true, ...this.lastPlaybackRun };
    } catch (err) {
      this.lastPlaybackRun = {
        ok: false,
        reason: err.message,
        at: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
      };
      logEvent(events.SCRAPER_ERROR, 'Highlight playback monitor failed', { error: err.message });
      return { ok: false, reason: err.message };
    } finally {
      this.playbackRunning = false;
      this._playbackSince = 0;
      if (usedBrowser && !this.running && !this.highlightRunning && !this.tipsRunning) {
        try {
          await this.browser.close();
        } catch {
          // ignore
        }
      }
      await this._drainQueuedJobs().catch((err) => {
        logger.error('Queued job drain failed', { error: err.message });
      });
    }
  }

  async _waitForHighlightChromeSlot(maxMs = 180000) {
    const start = Date.now();
    while (this.resultsRunning || this.tipsRunning || this.highlightRunning) {
      if (this.running) return false;
      if (Date.now() - start >= maxMs) return false;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return !this.running;
  }

  /** @deprecated Use monitorHighlightPlayback. Kept for admin/CLI compatibility. */
  async pruneUnplayableHighlights(opts = {}) {
    return this.monitorHighlightPlayback({ force: opts.force !== false, hour: opts.hour });
  }

  async _drainQueuedJobs() {
    if (this._drainingQueued) return;
    this._drainingQueued = true;
    try {
      for (;;) {
        if (this.running || this.highlightRunning || this.tipsRunning || this.playbackRunning) {
          return;
        }

        // Peak: never drain lower-priority scrapers (avoid Match resource steal / backlog).
        if (isFootballPeakWindow()) {
          if (this._pendingHighlights || this._pendingTips) {
            logger.info('Peak window — dropping queued Highlights/Tips');
          }
          this._pendingHighlights = false;
          this._highlightRunOpts = null;
          this._pendingTips = false;
          this._tipsRunOpts = null;
        }

        // P0 Matches first — never permanently starved behind lower jobs.
        if (this._pendingMatches) {
          const forceStreamCheck = this._pendingForceStreamCheck;
          this._pendingMatches = false;
          this._pendingForceStreamCheck = false;
          logger.info('Running queued Matches pipeline', { forceStreamCheck });
          const queuedResult = await this.run({ forceStreamCheck });
          // If this drain attempt was re-queued (lock contention), keep force flag.
          if (forceStreamCheck && queuedResult?.queued) {
            this._pendingForceStreamCheck = true;
          }
          continue;
        }

        // Highlights, then tips (only outside peak)
        if (!isFootballPeakWindow()) {
          if (this._pendingHighlights) {
            const opts = this._highlightRunOpts || { force: false };
            this._pendingHighlights = false;
            this._highlightRunOpts = null;
            logger.info('Running queued highlight job');
            await this.runHighlights(opts);
            continue;
          }
          if (this._pendingTips) {
            const opts = this._tipsRunOpts || { force: false };
            this._pendingTips = false;
            this._tipsRunOpts = null;
            logger.info('Running queued tips job');
            await this.runTips(opts);
            continue;
          }
        }
        return;
      }
    } finally {
      this._drainingQueued = false;
    }
  }

  _keepPreviousChannelStreams(scraped, previousList) {
    const byTitle = new Map(
      (previousList || []).map((c) => [String(c.title || '').toLowerCase(), c])
    );
    return (scraped || []).map((c) => {
      if (c?.streamUrl) return c;
      const prev = byTitle.get(String(c?.title || '').toLowerCase());
      if (!prev?.streamUrl) return c;
      return {
        ...c,
        streamUrl: prev.streamUrl,
        headers: c.headers || prev.headers || null,
        active: true,
      };
    });
  }

  /**
   * Drop tips whose fixture is no longer in matches.json.
   * A failed tips scrape is left untouched. Match publish calls this so an
   * expired fixture disappears from tips.json before the next tips run.
   */
  async _alignTipsWithMatches(matches) {
    if (!Array.isArray(matches)) return;
    const previous = this.cache.getDelivery('tips');
    if (!previous) return;
    const next = filterTipsToMatchFixtures(previous, matches, this.normalizer);
    const signature = (payload) =>
      ['today', 'tomorrow']
        .map((day) =>
          (payload[day]?.tips || [])
            .map(
              (tip) =>
                `${tip.id || `${tip.homeTeam}|${tip.awayTeam}|${tip.date}`}|${tip.homeLogo || ''}|${tip.awayLogo || ''}`
            )
            .join(',')
        )
        .join(';');
    if (signature(previous) === signature(next)) return;

    this.cache.saveDeliveryBundle({ tips: next });
    const github = await this.github.uploadJsonIfChanged(this.github.paths.tips, next, {
      previousLocal: previous,
      feedKey: 'tips',
      allowEmpty: true,
    });
    logger.info('Tips realigned to matches.json', {
      kept: next.count,
      github: github.reason || (github.uploaded ? 'changed' : 'skipped'),
    });
  }

  /**
   * Copy team names and logos from matches.json onto the saved results.
   * Scores stay in the feed when a club is not in matches.json.
   */
  async _alignResultsWithMatches(matches) {
    if (!Array.isArray(matches)) return;
    const previous = this.cache.getDelivery('results');
    if (!previous) return;
    const next = filterResultsToMatchFixtures(previous, matches, this.normalizer);
    const signature = (payload) =>
      (payload.results || [])
        .map(
          (row) =>
            `${row.id}|${row.homeTeam}|${row.awayTeam}|${row.homeLogo || ''}|${row.awayLogo || ''}|${row.homeScore}|${row.awayScore}|${row.status}`
        )
        .join(';');
    if (signature(previous) === signature(next)) return;

    this.cache.saveDeliveryBundle({ results: next });
    const github = await this.github.uploadJsonIfChanged(this.github.paths.results, next, {
      previousLocal: previous,
      feedKey: 'results',
      allowEmpty: true,
    });
    logger.info('Results realigned to matches.json', {
      kept: next.count,
      github: github.reason || (github.uploaded ? 'changed' : 'skipped'),
    });
  }

  /**
   * Dedicated PredictZ tips job (today + tomorrow).
   * 07:00 Asia/Yangon, and 11:00 when that scrape stored no new tips.
   * Axios first, Puppeteer if blocked. Never overwrite with empty on failure.
   * Published tips are limited to fixtures present in matches.json.
   */
  async runTips({ force = false, slot = null } = {}) {
    this._clearStuckJobLocks();
    if (slot === 'retry' && morningFeedIsFresh('tips')) {
      this._pendingTips = false;
      this._tipsRunOpts = null;
      logger.info('Tips already have new data today — skip 11:00 run');
      return { ok: true, reason: 'already_fresh' };
    }
    if (!mayRunLowPriorityHeavyJob(null, { force })) {
      this._pendingTips = false;
      this._tipsRunOpts = null;
      logger.info('Peak football window — skip Tips (no backlog)');
      return { ok: false, reason: 'peak_window' };
    }
    if (this.tipsRunning) {
      logger.warn('Tips job already running — skip overlapping run');
      return { ok: false, reason: 'already_running' };
    }
    if (this.running) {
      this._queueTips({ force, slot });
      logger.warn('Pipeline active — queue tips job');
      return { ok: false, reason: 'pipeline_running', queued: true };
    }
    if (this.highlightRunning) {
      this._queueTips({ force, slot });
      logger.warn('Highlight job active — queue tips job');
      return { ok: false, reason: 'highlight_running', queued: true };
    }
    this.tipsRunning = true;
    this._tipsSince = Date.now();
    const startedAt = Date.now();
    logEvent(events.SCRAPER_START, 'PredictZ tips scraper started', {
      force,
      slot,
      timezone: 'Asia/Yangon',
    });

    let trackMorning = false;
    let morningFresh = false;
    try {
      const config = await this.configLoader.load(true);
      this.normalizer.reload({
        leagues: config.leagues?.allowedLeagues || config.leagues?.leagues || [],
        teams: config.teams?.teams || [],
      });
      if (!this._isSourceEnabled(config.sources, 'tips')) {
        logger.info('Tips source disabled — skip');
        return { ok: true, reason: 'disabled' };
      }

      const cfg = this.configLoader.getSourceConfig(config.sources, 'tips') || {
        name: 'tips',
        domains: ['https://www.predictz.com/'],
      };

      const previousDelivery = this.cache.getDelivery('tips');
      trackMorning = true;

      let scraped = null;
      try {
        const source = new TipsSource({ config: cfg, browserManager: this.browser });
        const collectMs = Number(process.env.TIPS_TIMEOUT_MS || 180000);
        scraped = await Promise.race([
          source.collect(),
          new Promise((_, reject) => {
            setTimeout(
              () => reject(new Error(`Tips collect timeout after ${collectMs}ms`)),
              collectMs
            );
          }),
        ]);
      } catch (err) {
        logEvent(events.SCRAPER_ERROR, 'Tips scrape failed — keep previous data', {
          error: err.message,
        });
        if (this.admin?.sources) this.admin.sources.recordError('tips', err.message);
        this.lastTipsRun = {
          ok: false,
          reason: 'scrape_failed',
          error: err.message,
          at: new Date().toISOString(),
        };
        return {
          ok: false,
          reason: 'scrape_failed',
          kept: previousDelivery,
          error: err.message,
        };
      }

      const formatted = formatTipsDelivery(scraped);
      const expectedToday = todayYangon().toFormat('yyyy-MM-dd');
      const expectedTomorrow = todayYangon().plus({ days: 1 }).toFormat('yyyy-MM-dd');
      const today = resolveTipsDay({
        scraped: formatted.today,
        previousSame: previousDelivery?.today,
        previousOther: previousDelivery?.tomorrow,
        expectedDate: expectedToday,
        day: 'today',
      });
      const tomorrow = resolveTipsDay({
        scraped: formatted.tomorrow,
        previousSame: previousDelivery?.tomorrow,
        expectedDate: expectedTomorrow,
        day: 'tomorrow',
      });
      const tomorrowHasTips = (tomorrow?.tips?.length || 0) > 0;
      if (!today && !tomorrowHasTips) {
        logger.warn('Tips pages were not the predictions tables — keep previous tips.json', {
          todayLabel: formatted.today?.label || null,
          tomorrowLabel: formatted.tomorrow?.label || null,
        });
        logEvent(events.GITHUB_SKIPPED, 'Tips pages unavailable. GitHub upload skipped.', {
          feed: 'tips',
          label: formatted.today?.label || null,
        });
        this.lastTipsRun = {
          ok: false,
          reason: 'today_page_unavailable',
          today: 0,
          tomorrow: 0,
          at: new Date().toISOString(),
        };
        morningFresh = false;
        return {
          ok: false,
          reason: 'today_page_unavailable',
          kept: previousDelivery,
        };
      }
      const todayBlock = today || {
        day: 'today',
        date: expectedToday,
        label: null,
        pageUrl: formatted.today?.pageUrl || null,
        count: 0,
        tips: [],
      };
      const tomorrowBlock = tomorrow || {
        day: 'tomorrow',
        date: expectedTomorrow,
        label: null,
        pageUrl: formatted.tomorrow?.pageUrl || null,
        count: 0,
        tips: [],
      };
      const scrapedDelivery = {
        ...formatted,
        today: todayBlock,
        tomorrow: tomorrowBlock,
        count: (todayBlock.tips?.length || 0) + (tomorrowBlock.tips?.length || 0),
      };
      if (!scrapedDelivery.count && previousDelivery?.count) {
        logger.warn('Tips scrape returned empty — keep previous tips.json');
        logEvent(events.GITHUB_SKIPPED, 'No tips changes detected. GitHub upload skipped.', {
          feed: 'tips',
        });
        morningFresh = false;
        return { ok: true, reason: 'empty_keep_previous', kept: previousDelivery };
      }

      const matchesPayload = this.cache.getDelivery('matches');
      if (!matchesPayload || !Array.isArray(matchesPayload.matches)) {
        logger.warn('matches.json unavailable — skip tips publish');
        this.lastTipsRun = {
          ok: false,
          reason: 'matches_unavailable',
          at: new Date().toISOString(),
        };
        morningFresh = false;
        return { ok: false, reason: 'matches_unavailable', kept: previousDelivery };
      }

      const nextDelivery = filterTipsToMatchFixtures(
        scrapedDelivery,
        matchesPayload.matches,
        this.normalizer
      );
      logger.info('Tips limited to matches.json fixtures', {
        scraped: scrapedDelivery.count,
        kept: nextDelivery.count,
      });

      if (!nextDelivery.count && !previousDelivery?.count) {
        logger.warn('Tips scrape returned empty and no previous data — skip upload');
        return { ok: false, reason: 'empty', uploaded: false };
      }

      const bundle = this.cache.getDeliveryBundle();
      bundle.tips = nextDelivery;
      this.cache.saveDeliveryBundle(bundle);

      let github = { uploaded: false, reason: 'skipped' };
      try {
        github = await this.github.uploadJsonIfChanged(this.github.paths.tips, nextDelivery, {
          previousLocal: previousDelivery,
          feedKey: 'tips',
          allowEmpty: scrapedDelivery.count > 0 && nextDelivery.count === 0,
        });
        if (!github.uploaded) {
          logEvent(
            events.GITHUB_SKIPPED,
            github.reason === 'unchanged'
              ? 'No tips changes detected. GitHub upload skipped.'
              : `Tips GitHub skipped (${github.reason})`
          );
        }
      } catch (err) {
        logEvent(events.SCRAPER_ERROR, 'Tips GitHub upload failed', { error: err.message });
        github = { uploaded: false, reason: 'github_error', error: err.message };
      }
      await getGithubMonitor().inspectResult(github).catch(() => {});

      if (this.admin?.sources) {
        this.admin.sources.recordSuccess('tips', nextDelivery.count);
      }

      this.lastTipsRun = {
        ok: true,
        uploaded: Boolean(github.uploaded),
        today: nextDelivery.today.count,
        tomorrow: nextDelivery.tomorrow.count,
        count: nextDelivery.count,
        durationMs: Date.now() - startedAt,
        at: new Date().toISOString(),
      };

      logEvent(events.SCRAPER_SUCCESS, 'Tips job completed', this.lastTipsRun);
      morningFresh = tipsHaveNewData(previousDelivery, nextDelivery);
      return {
        ok: true,
        uploaded: Boolean(github.uploaded),
        delivery: nextDelivery,
        github,
      };
    } catch (err) {
      logEvent(events.SCRAPER_ERROR, 'Tips job fatal error', { error: err.message });
      this.lastTipsRun = {
        ok: false,
        reason: err.message,
        at: new Date().toISOString(),
      };
      morningFresh = false;
      return { ok: false, reason: err.message };
    } finally {
      if (trackMorning) markMorningFeed('tips', { fresh: morningFresh });
      this.tipsRunning = false;
      this._tipsSince = 0;
      await this._drainQueuedJobs().catch((err) => {
        logger.error('Queued job drain failed', { error: err.message });
      });
      if (!this.running && !this.highlightRunning) {
        try {
          await this.browser.close();
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Football results from the live Socolive /kqbd/ page.
   * 06:00 Asia/Yangon, and 10:00 when that scrape stored no new results.
   * Defers while a match, highlight, or tips job is in progress.
   */
  async runResults({ slot = null } = {}) {
    if (slot === 'retry' && morningFeedIsFresh('results')) {
      logger.info('Results already have new data today — skip 10:00 run');
      return { ok: true, reason: 'already_fresh' };
    }
    if (this.resultsRunning) {
      return { ok: false, reason: 'already_running' };
    }
    const { createResultsPipeline } = require('./results/resultsPipeline');
    if (!this._resultsPipeline) {
      this._resultsPipeline = createResultsPipeline({
        env: this.env,
        cache: this.cache,
        github: this.github,
      });
    }
    this.resultsRunning = true;
    this._resultsSince = Date.now();
    try {
      const config = await this.configLoader.load(true);
      this.normalizer.reload({
        leagues: config.leagues?.allowedLeagues || config.leagues?.leagues || [],
        teams: config.teams?.teams || [],
      });
      const matchList = this.cache.getDelivery('matches')?.matches;
      const result = await this._resultsPipeline.run({
        matches: Array.isArray(matchList) ? matchList : null,
        normalizer: this.normalizer,
        sourceConfig: this.configLoader.getSourceConfig(config.sources, 'results'),
        isHigherPriorityBusy: () =>
          Boolean(
            this.running ||
              this.highlightRunning ||
              this.tipsRunning
          ),
      });
      this.lastResultsRun = {
        ok: Boolean(result.ok),
        reason: result.reason || null,
        deferred: Boolean(result.deferred),
        at: new Date().toISOString(),
      };
      if (result.reason !== 'deferred' && result.reason !== 'already_running') {
        markMorningFeed('results', { fresh: Boolean(result.changed) });
      }
      return result;
    } catch (err) {
      logger.error('Results job failed', { stage: 'results', error: err.message });
      this.lastResultsRun = { ok: false, reason: err.message, at: new Date().toISOString() };
      markMorningFeed('results', { fresh: false });
      return { ok: false, reason: err.message };
    } finally {
      this.resultsRunning = false;
      this._resultsSince = 0;
    }
  }
}

module.exports = { Pipeline };

