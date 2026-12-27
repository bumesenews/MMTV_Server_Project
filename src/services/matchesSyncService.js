const { logger } = require('../utils/logger');
const { toUtcUnixSeconds, MATCH_LIVE_DURATION_MIN } = require('../utils/time');
const { hasDataChanged, streamIdentityKey } = require('../utils/compare');
const { finalizeStreamList } = require('../utils/streamCloneCleanup');
const { enrichMatchState } = require('./statusService');
const { decryptMatchesList } = require('../utils/streamUrlCrypto');
const { isFalseEnglishPremierLabel } = require('../utils/normalize');
const { isHttp403BlockedStream } = require('../utils/streamExtractPolicy');
const { stripRetiredStreamingMatch } = require('../sources/matchStreamSites');
const {
  PREPARING_LEAD_MIN,
  resolveAutoClockStatus,
} = require('../utils/autoLiveStatus');

/** Seconds after kickoff before a match is removed from matches.json (3 hours). */
const MATCH_EXPIRE_AFTER_SEC = Number(
  process.env.MATCH_EXPIRE_AFTER_SEC || MATCH_LIVE_DURATION_MIN * 60 || 10800
);

/**
 * Kickoff → UTC epoch seconds (null if unparseable).
 */
function kickoffUnixSeconds(match) {
  return toUtcUnixSeconds(match?.kickoff);
}

/**
 * True when currentTime > kickoffTimestamp + 10800 (kickoff + 3 hours).
 */
function isMatchExpired(match, nowSec = Math.floor(Date.now() / 1000)) {
  const kick = kickoffUnixSeconds(match);
  if (kick == null) return false;
  return nowSec > kick + MATCH_EXPIRE_AFTER_SEC;
}

/**
 * True when the match has reached End.
 * No stream ends at kickoff+30. A valid stream ends at kickoff+3h.
 * A locked End status is removed as well. Locked non-End stays until the time backstop.
 */
function isMatchEnded(match, nowSec = Math.floor(Date.now() / 1000)) {
  if (match?.forceEnd) return true;
  if (match?.statusLocked && match.status) return match.status === 'END';
  const kick = kickoffUnixSeconds(match);
  if (kick == null) return match?.status === 'END';
  return resolveAutoClockStatus(kick, nowSec, match, PREPARING_LEAD_MIN) === 'END';
}

/**
 * Drop a SecondLive row when its status is End.
 * Also drop anything still present after kickoff + 3 hours.
 */
function filterExpiredMatches(matches, nowSec = Math.floor(Date.now() / 1000)) {
  const list = Array.isArray(matches) ? matches : [];
  const kept = [];
  let removed = 0;
  for (const m of list) {
    if (isMatchEnded(m, nowSec) || isMatchExpired(m, nowSec)) {
      removed += 1;
      continue;
    }
    kept.push(m);
  }
  return { matches: kept, removed };
}

/**
 * Merge stream lists: keep existing, append new valid URLs, refresh metadata.
 */
function mergeStreamLists(existingStreams = [], incomingStreams = [], match = null) {
  const byKey = new Map();
  for (const s of existingStreams || []) {
    if (!s?.url) continue;
    byKey.set(streamIdentityKey(s), { ...s });
  }

  let added = 0;
  let updated = 0;

  for (const s of incomingStreams || []) {
    if (!s?.url) continue;
    // Skip streams explicitly marked inactive / failed validation
    if (s.active === false) continue;
    if (s.validation && s.validation.ok === false && !isHttp403BlockedStream(s)) continue;

    const key = streamIdentityKey(s);
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { ...s, active: s.active !== false });
      added += 1;
      continue;
    }

    const next = {
      ...prev,
      ...s,
      url: prev.url || s.url,
      active: s.active !== false,
      headers: { ...(prev.headers || {}), ...(s.headers || {}) },
      streamHeaders: {
        ...(prev.streamHeaders || prev.headers || {}),
        ...(s.streamHeaders || s.headers || {}),
      },
    };
    byKey.set(key, next);
    updated += 1;
  }

  return {
    streams: finalizeStreamList([...byKey.values()], match),
    added,
    updated,
  };
}

function fotmobIdentity(match) {
  const id = match?.fotmobMatchId ?? match?.fotmobId;
  if (id == null || id === '') return null;
  return String(id);
}

function findStoredMatch(byId, incoming) {
  const id = String(incoming.matchId);
  if (byId.has(id)) return { key: id, match: byId.get(id) };
  const fm = fotmobIdentity(incoming);
  if (!fm) return null;
  for (const [key, match] of byId) {
    if (fotmobIdentity(match) === fm) return { key, match };
  }
  return null;
}

/**
 * Prefer previous Match URL / stream search state when the incoming scrape
 * only has an empty shell ({ sources: {}, slotsDone: {} }).
 * Per-source: never let a stub without matchUrl wipe a saved URL.
 */
function preferMatchUrlStatus(a, b) {
  const rank = (s) => {
    if (s === 'MATCH_URL_CONFIRMED' || s === 'MATCH_CONFIRMED') return 3;
    if (s === 'MATCH_URL_FOUND') return 2;
    if (s === 'MATCH_URL_SEARCHING') return 1;
    return 0;
  };
  return rank(a) >= rank(b) ? a || b : b || a;
}

function preferStreamStatus(a, b) {
  const rank = (s) => {
    if (s === 'AVAILABLE') return 5;
    if (s === 'BLOCKED') return 4;
    if (s === 'SEARCHING') return 3;
    if (s === 'PREPARING_STREAM' || s === 'PREPARING') return 2;
    if (s === 'FAILED') return 1;
    return 0;
  };
  return rank(a) >= rank(b) ? a || b : b || a;
}

function firstActiveStreamUrl(streams) {
  for (const s of streams || []) {
    if (!s?.url || s.active === false) continue;
    if (s.validation && s.validation.ok === false && !isHttp403BlockedStream(s)) continue;
    return s.url;
  }
  return null;
}

function firstActiveStreamHeaders(streams) {
  for (const s of streams || []) {
    if (!s?.url || s.active === false) continue;
    if (s.validation && s.validation.ok === false && !isHttp403BlockedStream(s)) continue;
    return s.streamHeaders || s.headers || null;
  }
  return null;
}

function mergeSourceSearchEntry(prev, incoming) {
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
    extractPassComplete: Boolean(p.extractPassComplete || n.extractPassComplete),
    // Keep stronger status when incoming has no URL of its own
    status: nextUrl || !prevUrl ? n.status || p.status : p.status || n.status,
    // Admin-stamped URLs must survive empty FotMob / discovery shells
    manual: Boolean(p.manual || n.manual),
    broken: n.broken != null ? Boolean(n.broken) : Boolean(p.broken),
    brokenAt: n.broken === false ? null : n.brokenAt || p.brokenAt || null,
  };
}

function mergeSearchSources(prevSources, nextSources) {
  const names = new Set([
    ...Object.keys(prevSources || {}),
    ...Object.keys(nextSources || {}),
  ]);
  const out = {};
  for (const name of names) {
    out[name] = mergeSourceSearchEntry(prevSources?.[name], nextSources?.[name]);
  }
  return out;
}

function mergeSearchState(prev, incoming) {
  const p = prev && typeof prev === 'object' ? prev : null;
  const n = incoming && typeof incoming === 'object' ? incoming : null;
  if (!p && !n) return undefined;
  if (!p) return n;
  if (!n) return p;
  const prevSources = p.sources && typeof p.sources === 'object' ? p.sources : {};
  const nextSources = n.sources && typeof n.sources === 'object' ? n.sources : {};
  return {
    ...p,
    ...n,
    started: Boolean(n.started || p.started),
    stopped: Boolean(n.stopped || p.stopped),
    stopTime: n.stopTime || p.stopTime || null,
    slotsDone: { ...(p.slotsDone || {}), ...(n.slotsDone || {}) },
    sources: mergeSearchSources(prevSources, nextSources),
  };
}

function dropRemovedManualStreams(streams, incoming) {
  const stripAll = incoming?.stripManualStreams === true;
  const keys = new Set(
    (incoming?.removedManualStreamKeys || []).map((key) => String(key || '')).filter(Boolean)
  );
  if (!stripAll && !keys.size) return streams || [];
  return (streams || []).filter((stream) => {
    if (String(stream?.source || '').toLowerCase() !== 'manual') return true;
    if (stripAll) return false;
    const id = String(stream.manualId || stream.id || '');
    const url = String(stream.url || '');
    if (id && keys.has(id)) return false;
    if (url && keys.has(url)) return false;
    return true;
  });
}

function preferManualStatus(prev, incoming) {
  if (incoming?.statusLocked && (incoming.manualStatus || incoming.status)) {
    return incoming.manualStatus || incoming.status;
  }
  if (prev?.statusLocked && (prev.manualStatus || prev.status)) {
    return prev.manualStatus || prev.status;
  }
  return null;
}

function combineMatchRecords(prev, incoming) {
  const lockedStatus = preferManualStatus(prev, incoming);
  const lockedFields = lockedStatus
    ? { status: lockedStatus, manualStatus: lockedStatus, statusLocked: true }
    : { statusLocked: Boolean(prev?.statusLocked || incoming?.statusLocked) };
  // Admin cleared stream URL(s) for this fixture — do not resurrect from
  // previous matches.json during republish sync.
  if (incoming?.streamsCleared) {
    const next = enrichMatchState({
      ...prev,
      ...incoming,
      matchId: incoming.matchId || prev.matchId,
      manual: Boolean(prev.manual || incoming.manual),
      ...lockedFields,
      pinned: Boolean(prev.pinned || incoming.pinned),
      featured: Boolean(prev.featured || incoming.featured),
      streams: [],
      streamUrl: null,
      streamHeaders: null,
      hasStreams: false,
      streamCount: 0,
      streamStatus: null,
      validationStatus: null,
      validationReason: null,
      streamAttempts: {
        ...(prev.streamAttempts || {}),
        ...(incoming.streamAttempts || {}),
      },
      streamSearch: mergeSearchState(prev.streamSearch, incoming.streamSearch),
      matchUrl: incoming.matchUrl || prev.matchUrl || null,
      matchUrlStatus: preferMatchUrlStatus(
        incoming.matchUrlStatus,
        prev.matchUrlStatus
      ),
      matchUrlAttempts: Math.max(
        Number(incoming.matchUrlAttempts) || 0,
        Number(prev.matchUrlAttempts) || 0
      ),
      lastMatchUrlAttemptAt:
        incoming.lastMatchUrlAttemptAt || prev.lastMatchUrlAttemptAt || null,
      matchUrlSource: incoming.matchUrlSource || prev.matchUrlSource || null,
      matchUrlSearch: mergeSearchState(prev.matchUrlSearch, incoming.matchUrlSearch),
      sourcePages: {
        ...(prev.sourcePages || {}),
        ...(incoming.sourcePages || {}),
      },
      originalNames: {
        ...(prev.originalNames || {}),
        ...(incoming.originalNames || {}),
      },
      attempts: Math.max(Number(incoming.attempts) || 0, Number(prev.attempts) || 0),
      lastAttemptAt: incoming.lastAttemptAt || prev.lastAttemptAt || null,
      h2h: incoming.h2h != null ? incoming.h2h : prev.h2h != null ? prev.h2h : null,
      streamsCleared: true,
    });
    return { next: stripRetiredStreamingMatch(next), streamsAdded: 0 };
  }

  const mergedStreams = mergeStreamLists(prev.streams || [], incoming.streams || [], {
    ...prev,
    ...incoming,
  });
  const keptStreams = dropRemovedManualStreams(mergedStreams.streams, incoming);
  const manualRemoved =
    incoming?.stripManualStreams === true ||
    (Array.isArray(incoming?.removedManualStreamKeys) &&
      incoming.removedManualStreamKeys.length > 0);
  const matchUrl = incoming.matchUrl || prev.matchUrl || null;
  const streamUrl = manualRemoved
    ? firstActiveStreamUrl(keptStreams) || null
    : incoming.streamUrl ||
      prev.streamUrl ||
      firstActiveStreamUrl(keptStreams) ||
      null;
  const streamHeaders = manualRemoved
    ? firstActiveStreamHeaders(keptStreams) || null
    : incoming.streamHeaders ||
      prev.streamHeaders ||
      firstActiveStreamHeaders(keptStreams) ||
      null;
  const next = enrichMatchState({
    ...prev,
    ...incoming,
    matchId: incoming.matchId || prev.matchId,
    manual: Boolean(prev.manual || incoming.manual),
    ...lockedFields,
    pinned: Boolean(prev.pinned || incoming.pinned),
    featured: Boolean(prev.featured || incoming.featured),
    streams: keptStreams,
    streamAttempts: {
      ...(prev.streamAttempts || {}),
      ...(incoming.streamAttempts || {}),
    },
    streamSearch: mergeSearchState(prev.streamSearch, incoming.streamSearch),
    matchUrl,
    matchUrlStatus: (() => {
      if (!matchUrl) {
        return preferMatchUrlStatus(incoming.matchUrlStatus, prev.matchUrlStatus);
      }
      return preferMatchUrlStatus(incoming.matchUrlStatus, prev.matchUrlStatus);
    })(),
    matchUrlAttempts: Math.max(
      Number(incoming.matchUrlAttempts) || 0,
      Number(prev.matchUrlAttempts) || 0
    ),
    lastMatchUrlAttemptAt:
      incoming.lastMatchUrlAttemptAt || prev.lastMatchUrlAttemptAt || null,
    matchUrlSource: incoming.matchUrlSource || prev.matchUrlSource || null,
    matchUrlSearch: mergeSearchState(prev.matchUrlSearch, incoming.matchUrlSearch),
    sourcePages: {
      ...(prev.sourcePages || {}),
      ...(incoming.sourcePages || {}),
    },
    originalNames: {
      ...(prev.originalNames || {}),
      ...(incoming.originalNames || {}),
    },
    // Partial FotMob / progress shells must not null out playback fields
    streamUrl,
    streamHeaders,
    streamStatus: preferStreamStatus(incoming.streamStatus, prev.streamStatus),
    validationStatus: incoming.validationStatus || prev.validationStatus || null,
    validationReason:
      incoming.validationReason != null
        ? incoming.validationReason
        : prev.validationReason != null
          ? prev.validationReason
          : null,
    attempts: Math.max(Number(incoming.attempts) || 0, Number(prev.attempts) || 0),
    lastAttemptAt: incoming.lastAttemptAt || prev.lastAttemptAt || null,
    h2h: incoming.h2h != null ? incoming.h2h : prev.h2h != null ? prev.h2h : null,
  });
  return { next: stripRetiredStreamingMatch(next), streamsAdded: mergedStreams.added };
}

/**
 * One FotMob id → one row. Alias changes (Lyon → Olympique Lyonnais)
 * mint a new matchId; keep the canonical incoming id and drop the stale twin.
 */
function collapseDuplicateFotmobMatches(matches) {
  const byFm = new Map();
  const leftover = [];
  let collapsed = 0;
  for (const raw of matches || []) {
    if (!raw?.matchId) continue;
    const fm = fotmobIdentity(raw);
    if (!fm) {
      leftover.push(raw);
      continue;
    }
    const prev = byFm.get(fm);
    if (!prev) {
      byFm.set(fm, raw);
      continue;
    }
    collapsed += 1;
    byFm.set(fm, combineMatchRecords(prev, raw).next);
  }
  return { matches: [...byFm.values(), ...leftover], collapsed };
}

/**
 * Append / update incoming matches onto the cleaned existing list.
 * - Same matchId → merge streams + refresh fixture fields
 * - Same FotMob id, different matchId (alias rename) → merge onto incoming id
 * - New matchId → append
 */
function mergeIncomingMatches(existingMatches, incomingMatches) {
  const byId = new Map();
  for (const m of existingMatches || []) {
    if (!m?.matchId) continue;
    byId.set(String(m.matchId), { ...m });
  }

  let streamsAdded = 0;
  let matchesAdded = 0;
  let matchesUpdated = 0;

  for (const raw of incomingMatches || []) {
    if (!raw?.matchId) continue;
    const id = String(raw.matchId);
    const incoming = enrichMatchState(raw);
    const stored = findStoredMatch(byId, incoming);

    if (!stored) {
      byId.set(id, incoming);
      matchesAdded += 1;
      streamsAdded += (incoming.streams || []).filter((s) => s?.url).length;
      continue;
    }

    if (stored.key !== id) byId.delete(stored.key);
    const combined = combineMatchRecords(stored.match, incoming);
    streamsAdded += combined.streamsAdded;
    byId.set(id, combined.next);
    matchesUpdated += 1;
  }

  const collapsed = collapseDuplicateFotmobMatches([...byId.values()]);
  return {
    matches: collapsed.matches,
    streamsAdded,
    matchesAdded,
    matchesUpdated,
    duplicatesCollapsed: collapsed.collapsed,
  };
}

/**
 * Repair league labels and drop rows still falsely tagged as EPL
 * (or repaired off EPL onto a non-allowlisted country league).
 * Stale matches.json kept wrong EPL rows even after FotMob stopped emitting them.
 */
function sanitizeLeagueLabels(matches, normalizer = null) {
  const list = Array.isArray(matches) ? matches : [];
  const out = [];
  let repaired = 0;
  let droppedFalseEpl = 0;
  let droppedDisallowed = 0;

  for (const raw of list) {
    let m = raw;
    const wasFalseEpl = isFalseEnglishPremierLabel(m);
    if (normalizer?.repairMatchLeague) {
      const next = normalizer.repairMatchLeague(m);
      if (next?.league && next.league !== m.league) repaired += 1;
      m = next;
    }

    if (m.manual || m.statusLocked) {
      out.push(m);
      continue;
    }

    // Irreparable or still false EPL → drop
    if (isFalseEnglishPremierLabel(m)) {
      droppedFalseEpl += 1;
      continue;
    }

    // Was false EPL, repaired to a country PL that is not on the allow-list → drop
    // (do not keep AZE/EGY/… rows just because the label is no longer EPL).
    if (
      wasFalseEpl &&
      normalizer?.allowedLeagues &&
      m.league &&
      !normalizer.allowedLeagues.has(m.league)
    ) {
      droppedFalseEpl += 1;
      continue;
    }

    if (!matchAllowedOnCurrentList(m, normalizer)) {
      droppedDisallowed += 1;
      continue;
    }

    out.push(m);
  }

  return { matches: out, repaired, droppedFalseEpl, droppedDisallowed };
}

/**
 * Drop leftover rows after the allow-list shrinks (e.g. UKR PL still in matches.json).
 * Also drops mislabeled comps (AUT Bundesliga stored as "Bundesliga").
 */
function matchAllowedOnCurrentList(match, normalizer) {
  if (!normalizer?.allowedLeagues || !normalizer.allowedLeagues.size) return true;
  if (match?.manual || match?.statusLocked) return true;

  const league = match.league || match.leagueName;
  if (league && !normalizer.allowedLeagues.has(league)) return false;

  const fot = match.originalNames?.fotmob || {};
  const raw = fot.league || league;
  if (raw && typeof normalizer.normalizeLeague === 'function') {
    const standard = normalizer.normalizeLeague(raw, {
      fotmobId: fot.leagueId || match.leagueId || match.leagueFotmobId,
      country: fot.country || match.country,
    });
    if (!standard || !normalizer.allowedLeagues.has(standard)) return false;
  }
  return true;
}

/**
 * Full matches.json sync step (before local save + GitHub PUT):
 * 1) Read existing matches
 * 2) Remove matches whose status is End, and anything past kickoff + 3h
 * 3) Merge newly found valid streams / matches
 * 4) Repair false EPL league labels / drop irreparable ones
 * 5) Report whether content actually changed
 *
 * @param {object[]} existingMatches - from data/delivery/matches.json (or cache)
 * @param {object[]} incomingMatches - scraper / publish candidate list
 * @param {{ nowSec?: number, normalizer?: object }} [options]
 */
function syncMatchesForDelivery(existingMatches, incomingMatches, options = {}) {
  const nowSec =
    options.nowSec != null ? Number(options.nowSec) : Math.floor(Date.now() / 1000);

  const cleaned = filterExpiredMatches(existingMatches, nowSec);
  // Also drop expired rows from the incoming scrape set
  const incomingClean = filterExpiredMatches(incomingMatches, nowSec);

  const merged = mergeIncomingMatches(cleaned.matches, incomingClean.matches);
  const sanitized = sanitizeLeagueLabels(merged.matches, options.normalizer || null);

  // Final pass: enrich + drop anything that expired during merge edge cases
  const finalFiltered = filterExpiredMatches(
    (sanitized.matches || []).map((m) => enrichMatchState(m)),
    nowSec
  );

  const previousForCompare = (existingMatches || []).map((m) => enrichMatchState(m));
  const changed = hasDataChanged(
    { matches: previousForCompare },
    { matches: finalFiltered.matches }
  );

  const removed =
    cleaned.removed +
    incomingClean.removed +
    finalFiltered.removed +
    sanitized.droppedFalseEpl +
    (sanitized.droppedDisallowed || 0);

  logger.info('matches.json sync prepared', {
    existing: (existingMatches || []).length,
    incoming: (incomingMatches || []).length,
    removedExpired: removed,
    leaguesRepaired: sanitized.repaired,
    droppedFalseEpl: sanitized.droppedFalseEpl,
    droppedDisallowed: sanitized.droppedDisallowed || 0,
    matchesAdded: merged.matchesAdded,
    matchesUpdated: merged.matchesUpdated,
    duplicatesCollapsed: merged.duplicatesCollapsed || 0,
    streamsAdded: merged.streamsAdded,
    finalCount: finalFiltered.matches.length,
    changed,
  });

  return {
    matches: finalFiltered.matches,
    changed,
    removedExpired: removed,
    streamsAdded: merged.streamsAdded,
    matchesAdded: merged.matchesAdded,
    matchesUpdated: merged.matchesUpdated,
    duplicatesCollapsed: merged.duplicatesCollapsed || 0,
    leaguesRepaired: sanitized.repaired,
    droppedFalseEpl: sanitized.droppedFalseEpl,
    droppedDisallowed: sanitized.droppedDisallowed || 0,
  };
}

/**
 * Resolve the best local baseline for matches.json (delivery file, then cache).
 */
function readExistingMatches(cache) {
  if (!cache) return [];
  const delivery = typeof cache.getDelivery === 'function'
    ? cache.getDelivery('matches')
    : null;
  if (Array.isArray(delivery?.matches) && delivery.matches.length) {
    return decryptMatchesList(delivery.matches);
  }
  const current = typeof cache.getCurrent === 'function' ? cache.getCurrent() : null;
  return Array.isArray(current?.matches) ? current.matches : [];
}

/** True when an empty matches.json is the result of kickoff+3h cleanup, not a failed scrape. */
function allowEmptyMatchesFeed(sync) {
  return Boolean(
    sync &&
      Number(sync.removedExpired) > 0 &&
      Array.isArray(sync.matches) &&
      sync.matches.length === 0
  );
}

module.exports = {
  MATCH_EXPIRE_AFTER_SEC,
  kickoffUnixSeconds,
  isMatchExpired,
  isMatchEnded,
  filterExpiredMatches,
  mergeStreamLists,
  fotmobIdentity,
  collapseDuplicateFotmobMatches,
  mergeIncomingMatches,
  combineMatchRecords,
  sanitizeLeagueLabels,
  matchAllowedOnCurrentList,
  syncMatchesForDelivery,
  readExistingMatches,
  allowEmptyMatchesFeed,
};
