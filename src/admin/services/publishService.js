const { generateFlutterJson } = require('../../services/jsonGenerator');
const { buildDeliveryBundle } = require('../../services/deliveryFormats');
const { isDeliveryEncryptionError } = require('../../utils/streamUrlCrypto');
const { priorityMapFromSourcesDoc } = require('../../sources/registry');
const { getGithubMonitor } = require('../../monitor/github.monitor');
const { enrichMatchState } = require('../../services/statusService');
const { resolveLeagueIcon } = require('../../utils/fotmobLogos');
const {
  syncMatchesForDelivery,
  readExistingMatches,
  allowEmptyMatchesFeed,
} = require('../../services/matchesSyncService');
const { logger } = require('../../utils/logger');
const {
  assertFeedKey,
  normalizeFeed,
  feedSummary,
  FEED_META,
  isPublishedNewer,
} = require('./feedAdminService');

/**
 * Applies admin overrides + league filters, writes local cache, uploads GitHub if changed.
 * Publishes Flutter feeds: matches, highlight, results.
 * mainlive.json is published separately via publishMainLive().
 *
 * matches.json sync before save/GitHub:
 * - read existing delivery matches
 * - drop expired (kickoff + 3h)
 * - merge newly found valid stream URLs
 * - GitHub PUT only when content actually changed
 */
class PublishService {
  constructor({
    cache,
    github,
    overrideService,
    leagueAdminService,
    manualMatchService = null,
    adminMatchService = null,
    mainLiveService = null,
    teamAdminService = null,
    logService = null,
    normalizer = null,
  }) {
    this.cache = cache;
    this.github = github;
    this.overrides = overrideService;
    this.leagues = leagueAdminService;
    this.manualMatches = manualMatchService;
    this.adminMatches = adminMatchService;
    this.mainLive = mainLiveService;
    this.teams = teamAdminService;
    this.logService = logService;
    this.normalizer = normalizer;
    this.lastGithub = null;
  }

  /**
   * Publish admin-owned mainlive.json only (does not touch matches).
   */
  async publishMainLive({ actor = 'admin' } = {}) {
    if (!this.mainLive) {
      return { ok: false, reason: 'mainlive_not_configured' };
    }

    // Drop MainLive rows whose kickoff was 3+ hours ago before publishing.
    const purgedExpired =
      typeof this.mainLive.purgeExpired === 'function'
        ? this.mainLive.purgeExpired()
        : [];
    if (purgedExpired.length && this.logService) {
      this.logService.add({
        category: 'admin',
        action: 'mainlive_purge_expired',
        message: `Purged ${purgedExpired.length} MainLive match(es) older than 3 hours before publish`,
        actor,
        meta: { matchIds: purgedExpired },
      });
    }

    let delivery;
    try {
      delivery = { mainlive: this.mainLive.toDeliveryPayload() };
    } catch (err) {
      if (!isDeliveryEncryptionError(err)) throw err;
      logger.error('MainLive delivery encryption failed — keeping previous delivery', {
        error: err.code || err.message,
      });
      return { ok: false, reason: err.code || err.message };
    }
    const { previous: prevDelivery } = this.cache.saveDeliveryBundle(delivery);

    let github = { uploaded: false, reason: 'local_unchanged', feeds: {} };
    try {
      github = await this.github.uploadDeliveryBundle(delivery, prevDelivery, {
        allowEmptyFeeds: ['mainlive'],
      });
      this.lastGithub = { ...github, at: new Date().toISOString() };
    } catch (err) {
      github = {
        uploaded: false,
        reason: 'github_error',
        error: err.message,
        hint: err.hint || null,
        status: err.status || null,
        feeds: {},
      };
      this.lastGithub = { ...github, at: new Date().toISOString() };
      if (this.logService) {
        this.logService.add({
          category: 'github',
          action: 'upload_failed',
          message: err.message,
          actor,
          meta: { feed: 'mainlive', ...github },
        });
      }
    }

    await getGithubMonitor().inspectResult(github).catch(() => {});

    if (this.logService) {
      this.logService.add({
        category: 'github',
        action: github.uploaded ? 'upload' : 'skip',
        message: `Publish mainlive.json matches=${delivery.mainlive.matchCount} (github: ${github.reason}${github.error ? ` - ${github.error}` : ''})`,
        actor,
        meta: { github, feed: 'mainlive' },
      });
    }

    return {
      ok: true,
      delivery: delivery.mainlive,
      github,
      warning: githubPublishWarning(github),
    };
  }

  /**
   * Admin Delivery Feeds screen. Prefer the published GitHub file when it is
   * newer than data/delivery, and refresh the local cache so the editor
   * matches what the app plays.
   */
  async readFeed(feedKey) {
    const key = assertFeedKey(feedKey);
    const local = this._localFeed(key);
    let published = null;
    let githubPath = null;

    try {
      const remote = await this._fetchPublishedFeed(key);
      published = remote?.content ?? null;
      githubPath = remote?.path || null;
    } catch (err) {
      logger.warn('Published feed fetch failed', { feed: key, error: err.message });
    }

    const refreshed = published != null && isPublishedNewer(local, published);
    const data = refreshed ? published : local ?? published;
    if (refreshed) {
      const bundle = { [key]: published };
      if (key === 'highlight1') bundle.highlight = published;
      this.cache.saveDeliveryBundle(bundle);
    }

    return {
      feedKey: key,
      data,
      summary: {
        ...feedSummary(key, data),
        origin: refreshed ? 'github' : 'local',
        githubPath,
        refreshedFromGithub: refreshed,
      },
    };
  }

  _localFeed(key) {
    const local = this.cache.getDelivery(key);
    if (key !== 'highlight1') return local;
    const legacy = this.cache.getDelivery('highlight');
    if (isPublishedNewer(local, legacy)) return legacy;
    return local ?? legacy;
  }

  async _fetchPublishedFeed(key) {
    if (!this.github?.enabled || typeof this.github.getFileSha !== 'function') {
      return null;
    }
    const paths =
      key === 'highlight1'
        ? [this.github.paths.highlight, this.github.paths.highlight1]
        : [this.github.paths[key]];
    let best = null;
    for (const filePath of paths) {
      if (!filePath) continue;
      const file = await this.github.getFileSha(filePath);
      if (file?.content == null) continue;
      if (!best || isPublishedNewer(best.content, file.content)) {
        best = { content: file.content, path: filePath };
      }
    }
    return best;
  }

  /**
   * Admin publish for highlight1, highlight2, or results feeds.
   */
  async publishFeed(feedKey, rawPayload, { actor = 'admin' } = {}) {
    const key = assertFeedKey(feedKey);
    const delivery = normalizeFeed(key, rawPayload);
    const previous = this.cache.getDelivery(key);

    const bundle = { [key]: delivery };
    if (key === 'highlight1') {
      bundle.highlight = delivery;
    }
    this.cache.saveDeliveryBundle(bundle);

    if (key === 'highlight1' && Array.isArray(delivery.highlights)) {
      const current = this.cache.getCurrent();
      if (current) {
        this.cache.saveGenerated({
          ...current,
          highlights: delivery.highlights,
          highlightCount: delivery.count,
        });
      }
    }

    const githubFeeds = {};
    let github = { uploaded: false, reason: 'not_configured', feeds: {} };

    try {
      github = await this.github.uploadJsonIfChanged(this.github.paths[key], delivery, {
        previousLocal: previous,
        feedKey: key,
        allowEmpty: true,
      });
      githubFeeds[key] = github;

      if (key === 'highlight1') {
        const ghLegacy = await this.github.uploadJsonIfChanged(
          this.github.paths.highlight,
          delivery,
          { previousLocal: this.cache.getDelivery('highlight'), feedKey: 'highlight', allowEmpty: true }
        );
        githubFeeds.highlight = ghLegacy;
      }
    } catch (err) {
      github = {
        uploaded: false,
        reason: 'github_error',
        error: err.message,
        hint: err.hint || null,
        status: err.status || null,
        feeds: githubFeeds,
      };
      if (this.logService) {
        this.logService.add({
          category: 'github',
          action: 'upload_failed',
          message: err.message,
          actor,
          meta: { feed: key, ...github },
        });
      }
    }

    this.lastGithub = { ...github, at: new Date().toISOString() };
    await getGithubMonitor().inspectResult(github).catch(() => {});

    if (this.logService) {
      this.logService.add({
        category: 'github',
        action: github.uploaded ? 'upload' : 'skip',
        message: `Publish ${key}.json (${feedSummary(key, delivery).count} items, github: ${github.reason}${github.error ? ` - ${github.error}` : ''})`,
        actor,
        meta: { feed: key, github, summary: feedSummary(key, delivery) },
      });
    }

    return {
      ok: true,
      feedKey: key,
      label: FEED_META[key]?.label || key,
      delivery,
      summary: feedSummary(key, delivery),
      github,
      warning: githubPublishWarning(github),
    };
  }

  /**
   * @param {object[]} matches - raw/scraper matches (or current cache matches)
   * @param {object} meta
   * @param {object} extras - { highlights }
   */
  async publish(matches, meta = {}, { actor = 'system', extras = {} } = {}) {
    let merged = this.manualMatches
      ? this.manualMatches.mergeInto(matches || [])
      : matches || [];

    // Fill league icons / team logos from admin catalogs when missing
    merged = merged.map((m) => {
      const repaired = this.normalizer?.repairMatchLeague
        ? this.normalizer.repairMatchLeague(m)
        : m;
      const leagueIcon =
        repaired.leagueIcon ||
        this.leagues.getIcon?.(repaired.league) ||
        resolveLeagueIcon(repaired);
      const homeLogo =
        repaired.homeLogo || this.teams?.findLogo?.(repaired.homeTeam) || null;
      const awayLogo =
        repaired.awayLogo || this.teams?.findLogo?.(repaired.awayTeam) || null;
      return { ...repaired, leagueIcon, homeLogo, awayLogo };
    });

    const filteredLeagues = this.leagues.filterMatches(merged);
    // Kickoff-window status (Scheduled / PREPARING_STREAM / LIVE / END)
    const statusFixed = (filteredLeagues || []).map((m) => enrichMatchState(m));
    const priorityMap = priorityMapFromSourcesDoc(meta.sourcesDoc || null);
    let withOverrides = this.overrides.applyToMatches(statusFixed, priorityMap);
    if (this.adminMatches) {
      await this.adminMatches.load();
      withOverrides = this.adminMatches.applyToMatches(withOverrides);
    }

    const previous = this.cache.getCurrent();
    const existingMatches = readExistingMatches(this.cache);

    // Sync vs matches.json: expire kickoff+3h, merge new valid streams
    const sync = syncMatchesForDelivery(existingMatches, withOverrides, {
      normalizer: this.normalizer,
    });

    const extrasMerged = {
      highlights: extras.highlights ?? previous?.highlights ?? [],
    };

    // Source rules are used for Flutter header validation, then stripped from the public feed.
    const { sourcesDoc = null, ...publicMeta } = meta || {};

    const payload = generateFlutterJson(
      sync.matches,
      {
        ...publicMeta,
        sourcesDoc,
        adminApplied: true,
        sync: {
          removedExpired: sync.removedExpired,
          streamsAdded: sync.streamsAdded,
          matchesAdded: sync.matchesAdded,
        },
      },
      extrasMerged
    );

    // Refuse accidental empty scrape overwrite. Allow clearing when every
    // remaining row was removed as ended or past kickoff+3h, including a
    // manual End of the last match still present in the pre-sync list.
    const intentionalEmptyCleanup = allowEmptyMatchesFeed(sync);
    if (
      this.cache.isEmptyPayload(payload) &&
      previous?.matches?.length &&
      !intentionalEmptyCleanup
    ) {
      return {
        ok: false,
        reason: 'refuse_empty',
        payload: previous,
        changed: false,
        github: { uploaded: false, reason: 'refuse_empty' },
      };
    }

    const { changed, payload: cached } = this.cache.saveGenerated(payload);

    let payloadForDelivery = cached;
    if (this.adminMatches) {
      try {
        const saved = await this.adminMatches.saveFullPayload(cached, { actor });
        if (Array.isArray(saved?.doc?.matches)) {
          payloadForDelivery = {
            ...cached,
            matches: saved.doc.matches,
            matchCount: saved.doc.matches.length,
          };
        }
      } catch (err) {
        if (this.logService) {
          this.logService.add({
            category: 'github',
            action: 'admin_match_sync_failed',
            message: err.message,
            actor,
          });
        }
      }
    }

    let delivery;
    try {
      delivery = buildDeliveryBundle({
        matchesPayload: payloadForDelivery,
        highlights: extrasMerged.highlights,
        sourcesDoc,
      });
    } catch (err) {
      if (!isDeliveryEncryptionError(err)) throw err;
      logger.error('Matches delivery encryption failed — keeping previous delivery', {
        error: err.code || err.message,
      });
      return {
        ok: false,
        reason: err.code || err.message,
        payload: cached,
        changed: false,
        github: { uploaded: false, reason: err.code || 'encryption_failed' },
      };
    }

    const { previous: prevDelivery } = this.cache.saveDeliveryBundle(delivery);

    // GitHub REST PUT only when matches (or other feeds) actually changed
    let github = { uploaded: false, reason: 'local_unchanged', feeds: {} };
    try {
      github = await this.github.uploadDeliveryBundle(delivery, prevDelivery, {
        allowEmptyFeeds: allowEmptyMatchesFeed(sync) ? ['matches'] : [],
      });
      this.lastGithub = { ...github, at: new Date().toISOString() };
    } catch (err) {
      github = {
        uploaded: false,
        reason: 'github_error',
        error: err.message,
        hint: err.hint || null,
        status: err.status || null,
        feeds: {},
      };
      this.lastGithub = { ...github, at: new Date().toISOString() };
      if (this.logService) {
        this.logService.add({
          category: 'github',
          action: 'upload_failed',
          message: err.message,
          actor,
          meta: github,
        });
      }
    }

    await getGithubMonitor().inspectResult(github).catch(() => {});

    if (this.logService) {
      this.logService.add({
        category: 'github',
        action: github.uploaded ? 'upload' : 'skip',
        message: `Publish matches=${cached.matches.length} (github: ${github.reason}${github.error ? ` - ${github.error}` : ''})`,
        actor,
        meta: { changed, github },
      });
    }

    return {
      ok: true,
      payload: cached,
      delivery,
      changed,
      github,
      warning: githubPublishWarning(github),
    };
  }

  /**
   * Re-publish from current cache matches (after admin edits).
   */
  async republishFromCache({ actor = 'admin', meta = {} } = {}) {
    const current = this.cache.getCurrent();
    const matches = current?.matches || [];
    return this.publish(
      matches,
      {
        ...(current?.meta || {}),
        ...meta,
        republishedAt: new Date().toISOString(),
      },
      {
        actor,
        extras: {
          highlights: current?.highlights || [],
        },
      }
    );
  }
}

function githubPublishWarning(github) {
  if (!github || github.uploaded) return null;
  const reason = github.reason || '';
  if (reason === 'unchanged' || reason === 'local_unchanged' || reason === 'missing') {
    return null;
  }
  if (reason === 'not_configured') {
    return 'GitHub token is not loaded. Put the new token in the server .env, then start PM2 again so it replaces the old token.';
  }
  return github.error || github.hint || `GitHub upload failed (${reason})`;
}

module.exports = { PublishService, githubPublishWarning };
