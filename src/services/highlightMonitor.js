/**
 * Highlight playback monitoring policy (Asia/Yangon).
 *
 * Scraping stays on HIGHLIGHT_CRON 05:00 and 08:00.
 * This monitor runs at 07:40, 13:10, and 16:00:
 *   07:40 / 16:00 — playback check; visit a source page only to recover a failed match
 *   13:10 — playback check, recover failed matches, then discover new highlight data
 */
const { DateTime } = require('luxon');
const { ZONE } = require('../utils/time');

const MONITOR_CRON = '40 7 * * *;10 13 * * *;0 16 * * *';
const MONITOR_HOURS = Object.freeze([7, 13, 16]);
const FEED_KEYS = Object.freeze(['highlight1', 'highlight2']);

function toYangonHour(when = null) {
  if (when == null) return DateTime.now().setZone(ZONE).hour;
  if (DateTime.isDateTime(when)) return when.setZone(ZONE).hour;
  if (when instanceof Date) return DateTime.fromJSDate(when, { zone: 'utc' }).setZone(ZONE).hour;
  if (typeof when === 'number') {
    const ms = when < 1e12 ? when * 1000 : when;
    return DateTime.fromMillis(ms, { zone: 'utc' }).setZone(ZONE).hour;
  }
  const iso = DateTime.fromISO(String(when), { setZone: true });
  if (iso.isValid) return iso.setZone(ZONE).hour;
  return DateTime.now().setZone(ZONE).hour;
}

function yangonStamp(when = null) {
  if (when == null) return DateTime.now().setZone(ZONE).toISO();
  if (DateTime.isDateTime(when)) return when.setZone(ZONE).toISO();
  if (when instanceof Date) return DateTime.fromJSDate(when, { zone: 'utc' }).setZone(ZONE).toISO();
  return DateTime.now().setZone(ZONE).toISO();
}

/**
 * @param {number|null} hour Yangon hour. Manual runs outside 07/13/16 use playback+recover only.
 */
function monitorPlanForHour(hour) {
  const h = Number(hour);
  if (h === 13) {
    return {
      hour: 13,
      slot: '13:10',
      checkPlayback: true,
      recoverFailed: true,
      discoverNew: true,
      websiteAccess: 'recover_then_discover',
    };
  }
  if (h === 7 || h === 16) {
    return {
      hour: h,
      slot: h === 7 ? '07:40' : '16:00',
      checkPlayback: true,
      recoverFailed: true,
      discoverNew: false,
      websiteAccess: 'only_if_failed',
    };
  }
  return {
    hour: Number.isFinite(h) ? h : null,
    slot: 'manual',
    checkPlayback: true,
    recoverFailed: true,
    discoverNew: false,
    websiteAccess: 'only_if_failed',
  };
}

function matchKey(highlight) {
  const id = String(highlight?.id || '').trim();
  if (id) return `id:${id}`;
  const url = String(highlight?.url || '').trim();
  if (url) return `url:${url}`;
  return `title:${String(highlight?.title || '').trim().toLowerCase()}`;
}

function isUnavailableVerdict(verdict) {
  return Boolean(verdict && verdict.remove === true);
}

function isInvalidPlaylistVerdict(verdict) {
  const state = String(verdict?.state || '');
  const reason = String(verdict?.reason || '');
  return (
    state === 'EMPTY_PLAYLIST' ||
    state === 'NO_SEGMENTS' ||
    state === 'NOT_HLS' ||
    /empty_playlist|no_segments|not_hls|invalid_url|no_media/i.test(reason)
  );
}

function emptyFeedStats() {
  return {
    checked: 0,
    working: 0,
    unavailable: 0,
    invalidPlaylists: 0,
  };
}

function createMonitorReport(plan, when = null) {
  return {
    executionTime: yangonStamp(when),
    timezone: ZONE,
    slot: plan.slot,
    hour: plan.hour,
    playback: {
      highlight1: emptyFeedStats(),
      highlight2: emptyFeedStats(),
      working: 0,
      unavailable: 0,
      invalidPlaylists: 0,
      successful: false,
    },
    website: {
      accessed: false,
      reason: 'not_needed',
      affectedMatches: [],
      newDataDiscovered: false,
      newMatches: 0,
      updatedMatches: 0,
    },
    recovery: {
      retrieved: 0,
      validated: 0,
      successful: 0,
      unsuccessful: 0,
      failures: [],
    },
    json: {
      highlightJsonUpdated: false,
      highlight2JsonUpdated: false,
      unchanged: true,
      github: 'not_applicable',
    },
    outcome: 'playback_successful',
    deferred: false,
    deferReason: null,
  };
}

function recordPlaybackResult(report, feedKey, verdict) {
  const bucket = report.playback[feedKey] || emptyFeedStats();
  bucket.checked += 1;
  if (isUnavailableVerdict(verdict)) {
    bucket.unavailable += 1;
    report.playback.unavailable += 1;
    if (isInvalidPlaylistVerdict(verdict)) {
      bucket.invalidPlaylists += 1;
      report.playback.invalidPlaylists += 1;
    }
  } else {
    bucket.working += 1;
    report.playback.working += 1;
  }
  report.playback[feedKey] = bucket;
}

/**
 * Apply a validated replacement onto a feed list. Returns a new array.
 * Unverified or failed recoveries leave the original row untouched.
 */
function applyRecoveredUrl(list, original, replacement) {
  const key = matchKey(original);
  return (list || []).map((row) => {
    if (matchKey(row) !== key) return row;
    return {
      ...row,
      m3u8: replacement.m3u8,
      embed_url: replacement.embed_url || replacement.embedUrl || row.embed_url || row.embedUrl || null,
      headers: replacement.headers || row.headers || null,
    };
  });
}

function findDuplicate(list, candidate) {
  const key = matchKey(candidate);
  return (list || []).some((row) => matchKey(row) === key);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetries(fn, { attempts = 2, delayMs = 400, retryOn } = {}) {
  const max = Math.max(1, Number(attempts) || 1);
  let last;
  for (let i = 0; i < max; i += 1) {
    last = await fn(i);
    const shouldRetry = typeof retryOn === 'function' ? retryOn(last) : false;
    if (!shouldRetry || i === max - 1) return last;
    if (delayMs > 0) await sleep(delayMs);
  }
  return last;
}

/**
 * Testable monitor runner. Production wiring lives on Pipeline.
 *
 * deps:
 *   readFeeds()
 *   checkPlayable(highlight)
 *   recoverMatch(highlight, feedKey)
 *   validateReplacement(highlight)
 *   discoverNew()
 *   writeFeeds(feeds, meta)
 *   liveBusy()
 *   recoveryBlocked()
 *   closeBrowser()
 */
async function executeHighlightMonitor(plan, deps, { when = null } = {}) {
  const report = createMonitorReport(plan, when);
  const snapshot = await deps.readFeeds();
  const feeds = {
    highlight1: [...(snapshot.highlight1 || [])],
    highlight2: [...(snapshot.highlight2 || [])],
  };

  const failed = [];
  try {
    for (const feedKey of FEED_KEYS) {
      for (const highlight of feeds[feedKey]) {
        let verdict;
        try {
          verdict = await withRetries(() => deps.checkPlayable(highlight), {
            attempts: deps.probeAttempts || 2,
            delayMs: deps.retryDelayMs == null ? 250 : deps.retryDelayMs,
            retryOn: (result) => result && result.remove === false && /timeout|check_failed/i.test(String(result.reason || '')),
          });
        } catch (err) {
          verdict = { remove: false, reason: 'check_failed', state: null, error: err.message };
        }
        recordPlaybackResult(report, feedKey, verdict);
        if (isUnavailableVerdict(verdict)) {
          failed.push({
            feedKey,
            highlight,
            reason: verdict.reason || verdict.state || 'unavailable',
          });
        }
      }
    }

    report.playback.successful = report.playback.unavailable === 0;
    const feedsDirty = { highlight1: false, highlight2: false };
    let recoveryPersisted = false;

    const needsRecovery = plan.recoverFailed && failed.length > 0;
    const needsDiscover = Boolean(plan.discoverNew);
    const liveBusy =
      needsRecovery || needsDiscover
        ? typeof deps.liveBusy === 'function'
          ? await deps.liveBusy()
          : false
        : false;
    const recoveryBlocked =
      needsRecovery || needsDiscover
        ? typeof deps.recoveryBlocked === 'function'
          ? await deps.recoveryBlocked()
          : false
        : false;

    if ((needsRecovery || needsDiscover) && (liveBusy || recoveryBlocked)) {
      report.deferred = true;
      report.deferReason = liveBusy ? 'live_busy' : 'resource_protection';
      report.website.reason = liveBusy ? 'deferred_live' : 'deferred_resources';
      report.outcome = 'deferred';
    } else {
      if (needsRecovery) {
        report.website.accessed = true;
        report.website.reason = 'recover_failed_playback';
        report.website.affectedMatches = failed.map((row) => row.highlight?.title || row.highlight?.id || '');
        for (const row of failed) {
          if (typeof deps.liveBusy === 'function' && (await deps.liveBusy())) {
            report.deferred = true;
            report.deferReason = 'live_busy';
            report.recovery.unsuccessful += 1;
            report.recovery.failures.push({
              feed: row.feedKey,
              id: row.highlight?.id || null,
              title: row.highlight?.title || '',
              reason: 'deferred_live',
            });
            continue;
          }
          let recovered = null;
          try {
            recovered = await withRetries(() => deps.recoverMatch(row.highlight, row.feedKey), {
              attempts: deps.recoverAttempts || 2,
              delayMs: deps.retryDelayMs == null ? 400 : deps.retryDelayMs,
              retryOn: (result) => !result || !result.m3u8,
            });
          } catch (err) {
            recovered = { ok: false, reason: err.message };
          }
          if (recovered?.m3u8) report.recovery.retrieved += 1;
          let valid = false;
          if (recovered?.m3u8 && typeof deps.validateReplacement === 'function') {
            const check = await deps.validateReplacement({
              ...row.highlight,
              m3u8: recovered.m3u8,
              headers: recovered.headers || row.highlight.headers,
              embed_url: recovered.embed_url || recovered.embedUrl || row.highlight.embed_url,
            });
            valid = Boolean(check && check.remove === false && check.reason !== 'no_media');
          }
          if (valid) {
            report.recovery.validated += 1;
            report.recovery.successful += 1;
            feeds[row.feedKey] = applyRecoveredUrl(feeds[row.feedKey], row.highlight, recovered);
            feedsDirty[row.feedKey] = true;
          } else {
            report.recovery.unsuccessful += 1;
            report.recovery.failures.push({
              feed: row.feedKey,
              id: row.highlight?.id || null,
              title: row.highlight?.title || '',
              reason: recovered?.reason || 'replacement_invalid',
            });
          }
        }
      } else if (!needsDiscover) {
        report.website.accessed = false;
        report.website.reason = 'all_streams_working';
      }

      if ((feedsDirty.highlight1 || feedsDirty.highlight2) && typeof deps.writeFeeds === 'function') {
        const written = (await deps.writeFeeds(feeds, { feedsDirty })) || {};
        recoveryPersisted = true;
        report.json.highlightJsonUpdated = Boolean(written.highlightJsonUpdated || feedsDirty.highlight1);
        report.json.highlight2JsonUpdated = Boolean(written.highlight2JsonUpdated || feedsDirty.highlight2);
        report.json.unchanged = !(report.json.highlightJsonUpdated || report.json.highlight2JsonUpdated);
        if (written.github) report.json.github = written.github;
      }

      if (needsDiscover) {
        report.website.accessed = true;
        report.website.reason = needsRecovery
          ? 'recover_failed_playback_and_discover'
          : 'noon_discovery';
        const discovered = (await deps.discoverNew()) || {};
        report.website.newMatches = Number(discovered.newMatches) || 0;
        report.website.updatedMatches = Number(discovered.updatedMatches) || 0;
        report.website.newDataDiscovered = Boolean(
          discovered.newDataDiscovered || report.website.newMatches || report.website.updatedMatches
        );
        if (discovered.highlight1) feeds.highlight1 = discovered.highlight1;
        if (discovered.highlight2) feeds.highlight2 = discovered.highlight2;
        if (discovered.highlight1Changed) {
          report.json.highlightJsonUpdated = true;
          report.json.unchanged = false;
        }
        if (discovered.highlight2Changed) {
          report.json.highlight2JsonUpdated = true;
          report.json.unchanged = false;
        }
        if (discovered.github) report.json.github = discovered.github;
      }
    }

    if (!recoveryPersisted && (feedsDirty.highlight1 || feedsDirty.highlight2)) {
      const written = (await deps.writeFeeds(feeds, { feedsDirty })) || {};
      report.json.highlightJsonUpdated = Boolean(written.highlightJsonUpdated || feedsDirty.highlight1);
      report.json.highlight2JsonUpdated = Boolean(written.highlight2JsonUpdated || feedsDirty.highlight2);
      report.json.unchanged = !(report.json.highlightJsonUpdated || report.json.highlight2JsonUpdated);
      if (written.github) report.json.github = written.github;
    }

    if (report.deferred) {
      report.outcome = 'deferred';
    } else if (report.playback.unavailable > 0 && report.recovery.successful > 0 && report.recovery.unsuccessful === 0) {
      report.outcome = 'recovery_successful';
    } else if (report.playback.unavailable > 0 && report.recovery.successful > 0) {
      report.outcome = 'recovery_partial';
    } else if (report.playback.unavailable > 0) {
      report.outcome = report.recovery.unsuccessful ? 'recovery_unsuccessful' : 'playback_failed';
    } else if (report.website.newDataDiscovered) {
      report.outcome = 'new_data';
    } else if (plan.discoverNew && report.website.accessed) {
      report.outcome = 'no_new_data';
    } else {
      report.outcome = 'playback_successful';
    }

    return { ok: true, report, feeds, failed };
  } finally {
    if (typeof deps.closeBrowser === 'function') {
      try {
        await deps.closeBrowser();
      } catch {
        // Browser cleanup must not hide the monitor result.
      }
    }
  }
}

module.exports = {
  MONITOR_CRON,
  MONITOR_HOURS,
  FEED_KEYS,
  toYangonHour,
  yangonStamp,
  monitorPlanForHour,
  matchKey,
  isUnavailableVerdict,
  isInvalidPlaylistVerdict,
  createMonitorReport,
  recordPlaybackResult,
  applyRecoveredUrl,
  findDuplicate,
  withRetries,
  executeHighlightMonitor,
};
