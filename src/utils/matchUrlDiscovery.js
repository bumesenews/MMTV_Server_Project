const { logger } = require('./logger');
const {
  resolveMatchUrlSearchSlot,
  resolveMatchUrlLiveSlot,
  resolveAnyMatchUrlSlot,
  minutesUntilKickoff,
  MATCH_URL_MAX_ATTEMPTS,
  MATCH_URL_SEARCH_SLOTS,
  STREAM_SEARCH_INTERVAL_MINUTES,
  MATCH_URL_SEARCH_INTERVAL_MINUTES,
  MATCH_URL_LEAD_MIN,
  STREAM_SEARCH_STOP_AFTER_MIN,
} = require('./time');
const { MATCH_URL_STATUS } = require('./streamUrlHelper');

function isConfirmedMatchUrlStatus(status) {
  return (
    status === MATCH_URL_STATUS.CONFIRMED ||
    status === MATCH_URL_STATUS.CONFIRMED_LEGACY
  );
}

function isSavedMatchUrlStatus(status) {
  return status === MATCH_URL_STATUS.FOUND || isConfirmedMatchUrlStatus(status);
}

function isFailedMatchUrlStatus(status) {
  return status === MATCH_URL_STATUS.FAILED;
}

/**
 * Unique Match URL job: matchId + source + operation + attempt.
 * Same attempt must not run twice simultaneously.
 */
function matchUrlJobKey(matchId, sourceName, attemptOrSlot) {
  let attemptLabel = 'attempt1';
  if (attemptOrSlot && typeof attemptOrSlot === 'object') {
    const n = Number(attemptOrSlot.attempt);
    attemptLabel = n > 0 ? `attempt${n}` : `attempt:${attemptOrSlot.id || 'none'}`;
  } else if (typeof attemptOrSlot === 'number' && attemptOrSlot > 0) {
    attemptLabel = `attempt${attemptOrSlot}`;
  } else if (attemptOrSlot) {
    const raw = String(attemptOrSlot);
    attemptLabel = raw.startsWith('attempt') ? raw : `attempt:${raw}`;
  }
  return `${matchId || 'unknown'}:${sourceName || 'source'}:match-url:${attemptLabel}`;
}

function isTransientDiscoverError(err) {
  const cls = classifySourceError(err);
  return (
    cls === 'DNS_ERROR' ||
    cls === 'TIMEOUT' ||
    cls === 'HTTP_ERROR' ||
    cls === 'NETWORK_ERROR'
  );
}

/**
 * Classify discovery/extract failures for isolation + observability.
 * Does not invent SUCCESS for empty/not-found results — callers pass those explicitly.
 */
function classifySourceError(err) {
  if (err == null || err === '') return 'EXTRACT_ERROR';
  const code = String(err?.code || err?.cause?.code || '').toUpperCase();
  const msg = String(err?.message || err || '');
  const lower = msg.toLowerCase();

  if (
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    /enotfound|getaddrinfo|dns/.test(lower)
  ) {
    return 'DNS_ERROR';
  }
  if (
    code === 'ETIMEDOUT' ||
    code === 'ESOCKETTIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    /timeout|timed out|econnaborted/.test(lower)
  ) {
    return 'TIMEOUT';
  }
  if (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'ENETUNREACH' ||
    code === 'EHOSTUNREACH' ||
    /econnreset|econnrefused|socket hang up|network|ehostunreach|enetunreach/.test(
      lower
    )
  ) {
    return 'NETWORK_ERROR';
  }
  if (
    /\b(401|403|404|429|502|503|520|521|522|523|524)\b/.test(msg) ||
    /status code 4\d\d|status code 5\d\d|http_40|http_50/.test(lower) ||
    /antibot|cloudflare|access denied|just a moment/.test(lower)
  ) {
    return 'HTTP_ERROR';
  }
  if (
    /parse|parser|selector|cheerio|invalid html|empty today|no candidates|json/.test(
      lower
    )
  ) {
    return 'PARSER_ERROR';
  }
  if (/not_found|no stream|no_valid_stream|empty_playlist|not_hls/.test(lower)) {
    return 'NOT_FOUND';
  }
  return 'EXTRACT_ERROR';
}

function slotLeadLabel(slot) {
  if (!slot) return 'unknown';
  if (slot.early) return 'early';
  if (slot.live) return 'live (kickoff to +3h)';
  const n = Number(slot.maxInclusive);
  return Number.isFinite(n) ? `-${n} minutes` : String(slot.id || 'unknown');
}

function nextMatchUrlSlot(slot) {
  if (!slot?.id) return null;
  const slots = MATCH_URL_SEARCH_SLOTS || [];
  const idx = slots.findIndex((s) => s.id === slot.id);
  if (idx < 0 || idx + 1 >= slots.length) return null;
  return slots[idx + 1];
}

function logMatchUrlDiscovery({
  fixture,
  sourceName,
  slot,
  attempt,
  result,
  matchUrl = null,
  errorClass = null,
} = {}) {
  const home = fixture?.homeTeam || '?';
  const away = fixture?.awayTeam || '?';
  const time = fixture?.kickoffTime || fixture?.time || '';
  const matchId = fixture?.matchId || '?';
  const classPart = errorClass ? ` Class: ${errorClass}` : '';
  logger.info(
    `[ MATCH URL DISCOVERY ] MatchId: ${matchId} Match: ${home} vs ${away} Kickoff: ${time} Source: ${sourceName} Attempt: ${attempt}/${MATCH_URL_MAX_ATTEMPTS} Scheduled: ${slotLeadLabel(slot)} Result: ${result}${classPart}`
  );
  if (matchUrl && (result === 'FOUND' || result === 'CONFIRMED')) {
    logger.info(
      `[ MATCH URL FOUND ] Source: ${sourceName} MatchId: ${matchId} Match: ${home} vs ${away} Match URL: ${matchUrl} Attempt: ${attempt}/${MATCH_URL_MAX_ATTEMPTS} Status: ${
        result === 'CONFIRMED'
          ? MATCH_URL_STATUS.CONFIRMED
          : MATCH_URL_STATUS.FOUND
      }`
    );
  }
}

function logMatchUrlFallback({ sourceName, previousSlot, nextSlot } = {}) {
  if (!nextSlot) return;
  logger.info(
    `[ MATCH URL FALLBACK ] Source: ${sourceName} Previous attempt: ${slotLeadLabel(previousSlot)} NOT_FOUND Next attempt: ${slotLeadLabel(nextSlot)}`
  );
}

function logMatchUrlFailed({ sourceName, attempts } = {}) {
  logger.info(
    `[ MATCH URL FAILED ] Source: ${sourceName} Attempts: ${attempts}/${MATCH_URL_MAX_ATTEMPTS} Result: ${MATCH_URL_STATUS.FAILED}`
  );
}

/**
 * Per-source Match URL discovery state on a FotMob fixture.
 * Today-page search: −60 / −50 / −40 / −30, then every 10 minutes until kickoff.
 * Once a URL is saved, that source is not searched again.
 */
function ensureMatchUrlSearch(fixture) {
  const prev =
    fixture?.matchUrlSearch && typeof fixture.matchUrlSearch === 'object'
      ? fixture.matchUrlSearch
      : {};
  return {
    slotsDone: { ...(prev.slotsDone || {}) },
    sources: { ...(prev.sources || {}) },
  };
}

function repairSlotsDone(slotsDone, attempts, hasUrl) {
  const next = { ...(slotsDone || {}) };
  const n = Number(attempts) || 0;
  if (hasUrl || n >= MATCH_URL_MAX_ATTEMPTS) return next;
  // Legacy tEarly rows marked t30 done after one miss and never ran −60/−45.
  if (next.tEarly && !next.t60 && !next.t45 && !next.t50 && !next.t40) {
    delete next.tEarly;
    delete next.t30;
  }
  return next;
}

function discoveredMatchUrl(raw) {
  const url = String(raw?.matchUrl || '').trim();
  return url || null;
}

function normalizeMatchUrlSource(name) {
  return String(name || '')
    .trim()
    .toLowerCase();
}

/**
 * A Match URL saved on the match itself, used when the per-source search row
 * was dropped. Admin URLs win. An automatic saved URL is used only for its
 * own source.
 */
function savedMatchUrlForSource(fixture, sourceName) {
  const source = normalizeMatchUrlSource(sourceName);
  if (!source || !fixture) return null;

  const adminUrl = String(fixture.adminManual?.matchUrl || '').trim();
  const adminSource = normalizeMatchUrlSource(
    fixture.adminManual?.source || fixture.matchUrlSource
  );
  if (adminUrl && adminSource === source) {
    return { url: adminUrl, manual: true };
  }

  const page = String(fixture.matchUrl || '').trim();
  const pageSource = normalizeMatchUrlSource(fixture.matchUrlSource);
  if (!page || pageSource !== source) return null;
  const adminSaved = String(fixture.adminManual?.matchUrl || '').trim() === page;
  if (!adminSaved && !isSavedMatchUrlStatus(fixture.matchUrlStatus)) return null;
  return { url: page, manual: adminSaved || Boolean(fixture.adminManual?.matchUrl) };
}

/**
 * sourcePages must follow per-source discovery. Keep previously saved pages
 * unless a source explicitly cleared/failed without a URL — never drop all
 * pages just because matchUrlSearch.sources has empty stubs.
 */
function sanitizeSourcePages(fixture) {
  const { isRetiredStreamingSourceName } = require('../sources/matchStreamSites');
  const search = ensureMatchUrlSearch(fixture);
  const prev = Object.fromEntries(
    Object.entries(fixture.sourcePages || {}).filter(([name]) => !isRetiredStreamingSourceName(name))
  );
  const names = Object.keys(search.sources || {});
  if (!names.length) return prev;

  const next = {};
  for (const name of names) {
    const raw = search.sources[name] || {};
    const url = discoveredMatchUrl(raw);
    if (url) {
      next[name] = url;
      continue;
    }
    // Keep last known page while still pending/searching (or legacy page-only rows)
    if (prev[name] && !isFailedMatchUrlStatus(raw.status) && raw.status !== MATCH_URL_STATUS.NOT_FOUND) {
      next[name] = prev[name];
    }
  }
  // Preserve pages for sources not present in this search object
  for (const [name, url] of Object.entries(prev)) {
    if (!url || next[name]) continue;
    if (!names.includes(name)) next[name] = url;
  }
  return next;
}

function getSourceMatchUrlState(fixture, sourceName) {
  const search = ensureMatchUrlSearch(fixture);
  const source = normalizeMatchUrlSource(sourceName);
  const raw = search.sources?.[sourceName] || search.sources?.[source] || {};
  const pageUrl =
    fixture?.sourcePages?.[sourceName] || fixture?.sourcePages?.[source] || null;
  const discovered = discoveredMatchUrl(raw);
  // Confirmed/search rows must still extract from sourcePages if search.matchUrl is empty.
  const blockedPage =
    raw.status === MATCH_URL_STATUS.NOT_FOUND || isFailedMatchUrlStatus(raw.status);
  const recovered = savedMatchUrlForSource(fixture, source);
  // A manually entered Match URL is the page to open, even if discovery marked
  // this source missing or the per-source row was dropped on publish.
  const url =
    discovered ||
    (blockedPage ? null : pageUrl) ||
    recovered?.url ||
    null;
  let status = raw.status || null;
  if (!status) {
    status = url ? MATCH_URL_STATUS.FOUND : MATCH_URL_STATUS.PENDING;
  } else if (
    discovered &&
    (status === MATCH_URL_STATUS.NOT_FOUND ||
      status === MATCH_URL_STATUS.PENDING ||
      status === MATCH_URL_STATUS.SEARCHING)
  ) {
    status = MATCH_URL_STATUS.FOUND;
  } else if (status === MATCH_URL_STATUS.NOT_FOUND && !discovered) {
    const attempts = Number(raw.attempts) || 0;
    status =
      attempts >= MATCH_URL_MAX_ATTEMPTS
        ? MATCH_URL_STATUS.FAILED
        : MATCH_URL_STATUS.PENDING;
  } else if (status === MATCH_URL_STATUS.CONFIRMED_LEGACY) {
    status = MATCH_URL_STATUS.CONFIRMED;
  }
  if (url && recovered?.url === url && !isSavedMatchUrlStatus(status)) {
    status = recovered.manual
      ? MATCH_URL_STATUS.CONFIRMED
      : isSavedMatchUrlStatus(fixture?.matchUrlStatus)
        ? fixture.matchUrlStatus
        : MATCH_URL_STATUS.FOUND;
  }
  const attempts = Number(raw.attempts) || 0;
  return {
    matchUrl: url || null,
    status,
    attempts,
    liveAttempts: Number(raw.liveAttempts) || 0,
    lastAttemptAt: raw.lastAttemptAt || null,
    slotsDone: repairSlotsDone(raw.slotsDone, attempts, Boolean(url)),
    confidence: Number(raw.confidence) || 0,
    manual: Boolean(raw.manual || recovered?.manual),
    broken: Boolean(raw.broken),
    brokenAt: raw.brokenAt || null,
  };
}

function sourceHasSavedMatchUrl(state) {
  if (!state?.matchUrl) return false;
  return isSavedMatchUrlStatus(state.status);
}

function inMatchUrlHuntWindow(kickoff, nowSec) {
  const mins = minutesUntilKickoff(kickoff, nowSec);
  if (mins == null) return false;
  // Open at kickoff−90m (MATCH_URL_LEAD_MIN). Closed once kickoff is reached.
  if (mins > MATCH_URL_LEAD_MIN) return false;
  if (mins <= 0) return false;
  return true;
}

function neverSearchedMatchUrl(state) {
  if (sourceHasSavedMatchUrl(state) || state?.manual) return false;
  return (Number(state?.attempts) || 0) === 0 && !state?.lastAttemptAt;
}

/** Used when a fixture is already PREPARING/LIVE but no discrete −60/−50/−40/−30 slot resolved. */
function matchUrlHuntCatchupSlot(kickoff, nowSec) {
  if (resolveAnyMatchUrlSlot(kickoff, nowSec)) return resolveAnyMatchUrlSlot(kickoff, nowSec);
  if (!inMatchUrlHuntWindow(kickoff, nowSec)) return null;
  const mins = minutesUntilKickoff(kickoff, nowSec);
  if (mins > 0) {
    return {
      id: 'tHunt',
      attempt: 1,
      minExclusive: 0,
      maxInclusive: MATCH_URL_LEAD_MIN,
    };
  }
  return resolveMatchUrlLiveSlot(kickoff, nowSec);
}

function lastAttemptAgeSec(lastAttemptAt, nowSec) {
  if (!lastAttemptAt) return Number.POSITIVE_INFINITY;
  const ms = Date.parse(lastAttemptAt);
  if (!Number.isFinite(ms)) return Number.POSITIVE_INFINITY;
  return nowSec - Math.floor(ms / 1000);
}

function sourceManualMatchUrlIsBroken(raw) {
  return Boolean(raw?.manual && raw?.broken && String(raw.matchUrl || '').trim());
}

function fixtureHasBrokenManualMatchUrl(fixture) {
  const sources = fixture?.matchUrlSearch?.sources || {};
  return Object.values(sources).some((raw) => sourceManualMatchUrlIsBroken(raw));
}

function fixtureHasManualMatchUrl(fixture) {
  const sources = fixture?.matchUrlSearch?.sources || {};
  for (const raw of Object.values(sources)) {
    if (raw?.manual && String(raw.matchUrl || '').trim() && !raw.broken) return true;
  }
  const adminUrl = String(fixture?.adminManual?.matchUrl || '').trim();
  if (!adminUrl) return false;
  const source = String(fixture?.adminManual?.source || '').trim().toLowerCase();
  const st = source ? sources[source] : null;
  return !st?.broken;
}

function fixtureHasAnySavedMatchUrl(fixture) {
  if (fixtureHasManualMatchUrl(fixture)) return true;
  const sources = fixture?.matchUrlSearch?.sources || {};
  for (const raw of Object.values(sources)) {
    if (raw?.broken) continue;
    if (sourceHasSavedMatchUrl(raw)) return true;
  }
  if (fixtureHasBrokenManualMatchUrl(fixture)) return false;
  if (
    String(fixture?.matchUrl || '').trim() &&
    isSavedMatchUrlStatus(fixture?.matchUrlStatus)
  ) {
    return true;
  }
  const pages = fixture?.sourcePages || {};
  for (const url of Object.values(pages)) {
    if (String(url || '').trim()) return true;
  }
  return false;
}

function inManualMatchUrlRecoveryWindow(kickoff, nowSec) {
  const mins = minutesUntilKickoff(kickoff, nowSec);
  if (mins == null) return false;
  if (mins > MATCH_URL_LEAD_MIN) return false;
  if (mins <= -STREAM_SEARCH_STOP_AFTER_MIN) return false;
  return true;
}

function brokenManualMatchUrlState(fixture) {
  const sources = fixture?.matchUrlSearch?.sources || {};
  for (const raw of Object.values(sources)) {
    if (sourceManualMatchUrlIsBroken(raw)) return raw;
  }
  return null;
}

/**
 * True when this source should scrape the Today page for this FotMob fixture.
 * The first saved Match URL, automatic or admin, locks discovery for every site.
 * A broken admin Match URL unlocks automatic search again.
 */
function needsMatchUrlDiscovery(fixture, sourceName, nowSec) {
  const st = getSourceMatchUrlState(fixture, sourceName);
  if (st.manual && !st.broken) return false;
  if (sourceHasSavedMatchUrl(st) && !st.broken) return false;
  if (fixtureHasAnySavedMatchUrl(fixture)) return false;

  const cooldownSec = Math.max(1, MATCH_URL_SEARCH_INTERVAL_MINUTES) * 60;
  if (fixtureHasBrokenManualMatchUrl(fixture)) {
    if (!inManualMatchUrlRecoveryWindow(fixture?.kickoff, nowSec)) return false;
    const broken = brokenManualMatchUrlState(fixture);
    const brokenAt = Date.parse(broken?.brokenAt || '') || 0;
    const last = Date.parse(st.lastAttemptAt || '') || 0;
    if (!last || last < brokenAt) return true;
    return lastAttemptAgeSec(st.lastAttemptAt, nowSec) >= cooldownSec;
  }
  const liveSlot = resolveMatchUrlLiveSlot(fixture?.kickoff, nowSec);
  if (liveSlot) {
    if ((Number(st.liveAttempts) || 0) >= MATCH_URL_MAX_ATTEMPTS) return false;
    return lastAttemptAgeSec(st.lastAttemptAt, nowSec) >= cooldownSec;
  }

  const slot = resolveMatchUrlSearchSlot(fixture?.kickoff, nowSec);
  if (!slot) {
    // Newly added PREPARING fixtures (or a slot gap) must still hunt Today pages.
    if (!inMatchUrlHuntWindow(fixture?.kickoff, nowSec)) return false;
    if (neverSearchedMatchUrl(st)) return true;
    if ((Number(st.attempts) || 0) >= MATCH_URL_MAX_ATTEMPTS) return false;
    return lastAttemptAgeSec(st.lastAttemptAt, nowSec) >= cooldownSec;
  }

  // Listings often appear after the −30 miss. Keep hunting in the last
  // pre-kickoff window even after MATCH_URL_FAILED, with the same cooldown.
  if (isFailedMatchUrlStatus(st.status) || st.attempts >= MATCH_URL_MAX_ATTEMPTS) {
    if (slot.early) return false;
    return lastAttemptAgeSec(st.lastAttemptAt, nowSec) >= cooldownSec;
  }

  if (slot.early) {
    return !st.slotsDone[slot.id];
  }
  if (!st.slotsDone[slot.id]) return true;

  // Leftover budget: old tEarly/t30 rows marked the slot done after 1 miss,
  // skipping −60/−45. Keep searching until 3 attempts, with interval cooldown.
  return lastAttemptAgeSec(st.lastAttemptAt, nowSec) >= cooldownSec;
}

function applySourceDiscoveryResult(fixture, sourceName, hit, slot, nowIso) {
  const search = ensureMatchUrlSearch(fixture);
  const prev = getSourceMatchUrlState(fixture, sourceName);
  if (prev.manual && prev.matchUrl && !prev.broken) {
    return skipDiscoveryKeepKnown(fixture, sourceName);
  }
  let attempts = prev.attempts;
  let liveAttempts = prev.liveAttempts;
  if (slot?.early) {
    attempts = prev.attempts;
  } else if (slot?.live) {
    liveAttempts = Math.min(MATCH_URL_MAX_ATTEMPTS, (Number(prev.liveAttempts) || 0) + 1);
    // Surface live hunts on matchUrlAttempts (was stuck at 0 → looked like "never searched")
    attempts = Math.max(Number(prev.attempts) || 0, liveAttempts);
  } else {
    attempts = Math.min(MATCH_URL_MAX_ATTEMPTS, prev.attempts + 1);
  }
  const slotsDone = { ...prev.slotsDone };
  if (slot?.id) slotsDone[slot.id] = true;

  let status = prev.status;
  let matchUrl = prev.matchUrl;
  let confidence = prev.confidence;
  let resultLabel = 'NOT_FOUND';

  if (hit?.matchUrl && hit.accepted !== false) {
    matchUrl = hit.matchUrl;
    confidence = Number(hit.confidence || hit.score || 0) || confidence;
    const confirmed =
      isConfirmedMatchUrlStatus(hit.status) ||
      Number(confidence) >= 90;
    status = confirmed ? MATCH_URL_STATUS.CONFIRMED : MATCH_URL_STATUS.FOUND;
    resultLabel = confirmed ? 'CONFIRMED' : 'FOUND';
  } else if (
    !matchUrl &&
    ((slot?.live && liveAttempts >= MATCH_URL_MAX_ATTEMPTS) ||
      (!slot?.live && !slot?.early && attempts >= MATCH_URL_MAX_ATTEMPTS))
  ) {
    status = MATCH_URL_STATUS.FAILED;
    resultLabel = 'FAILED';
  } else if (!matchUrl) {
    status = slot?.live ? MATCH_URL_STATUS.SEARCHING : MATCH_URL_STATUS.PENDING;
    resultLabel = 'NOT_FOUND';
  }

  const replacedBrokenManual = Boolean(prev.manual && prev.broken && hit?.matchUrl && hit.accepted !== false);
  search.sources[sourceName] = {
    matchUrl,
    status,
    attempts,
    liveAttempts,
    lastAttemptAt: nowIso,
    slotsDone,
    confidence,
    manual: replacedBrokenManual ? false : Boolean(prev.manual && matchUrl),
    broken: replacedBrokenManual ? false : Boolean(prev.broken && matchUrl),
    brokenAt: replacedBrokenManual ? null : prev.brokenAt || null,
  };
  if (slot?.id) search.slotsDone[slot.id] = true;

  const sourcePages = { ...(fixture.sourcePages || {}) };
  if (matchUrl) sourcePages[sourceName] = matchUrl;
  else delete sourcePages[sourceName];

  logMatchUrlDiscovery({
    fixture,
    sourceName,
    slot,
    attempt: slot?.live ? liveAttempts : attempts,
    result: resultLabel,
    matchUrl,
  });
  if (resultLabel === 'NOT_FOUND') {
    logMatchUrlFallback({
      sourceName,
      previousSlot: slot,
      nextSlot: nextMatchUrlSlot(slot),
    });
  }
  if (resultLabel === 'FAILED') {
    logMatchUrlFailed({ sourceName, attempts });
  }

  return aggregateMatchUrlFields({
    ...fixture,
    sourcePages,
    matchUrlSearch: search,
    lastMatchUrlAttemptAt: nowIso,
  });
}

function skipDiscoveryKeepKnown(fixture, sourceName) {
  const st = getSourceMatchUrlState(fixture, sourceName);
  const sourcePages = { ...(fixture.sourcePages || {}) };
  if (sourceHasSavedMatchUrl(st) && st.matchUrl) {
    sourcePages[sourceName] = st.matchUrl;
  } else {
    delete sourcePages[sourceName];
  }
  return aggregateMatchUrlFields({
    ...fixture,
    sourcePages,
    matchUrlSearch: ensureMatchUrlSearch(fixture),
  });
}

/**
 * After kickoff (or 3 failed slots), never leave an unknown status.
 */
function finalizeMatchUrlStatus(fixture, nowSec) {
  const next = aggregateMatchUrlFields(fixture);
  if (next.matchUrl && next.matchUrlStatus !== MATCH_URL_STATUS.FAILED) {
    return next;
  }
  const mins = minutesUntilKickoff(fixture?.kickoff, nowSec);
  if (mins != null && mins <= 0) {
    return {
      ...next,
      matchUrlStatus: MATCH_URL_STATUS.FAILED,
    };
  }
  // Misses before kickoff are not terminal — the hour-before window can retry.
  if (
    !next.matchUrl &&
    next.matchUrlStatus === MATCH_URL_STATUS.FAILED &&
    mins != null &&
    mins > 0
  ) {
    return {
      ...next,
      matchUrlStatus: MATCH_URL_STATUS.SEARCHING,
    };
  }
  return {
    ...next,
    matchUrlStatus: next.matchUrlStatus || MATCH_URL_STATUS.PENDING,
  };
}

function aggregateMatchUrlFields(fixture) {
  const search = ensureMatchUrlSearch(fixture);
  const sourcePages = sanitizeSourcePages(fixture);

  let bestUrl = fixture.matchUrl || null;
  let bestStatus = isSavedMatchUrlStatus(fixture.matchUrlStatus)
    ? isConfirmedMatchUrlStatus(fixture.matchUrlStatus)
      ? MATCH_URL_STATUS.CONFIRMED
      : MATCH_URL_STATUS.FOUND
    : MATCH_URL_STATUS.PENDING;
  let bestScore = bestUrl ? 1 : -1;
  let bestSource = fixture.matchUrlSource || null;
  let maxAttempts = 0;
  let lastAt = fixture.lastMatchUrlAttemptAt || null;
  let allFailed = true;
  let anySearching = false;
  let sourceCount = 0;

  for (const [name, raw] of Object.entries(search.sources || {})) {
    sourceCount += 1;
    const url = discoveredMatchUrl(raw) || sourcePages[name] || null;
    const attempts = Math.max(
      Number(raw.attempts) || 0,
      Number(raw.liveAttempts) || 0
    );
    if (attempts > maxAttempts) maxAttempts = attempts;
    if (raw.lastAttemptAt && (!lastAt || raw.lastAttemptAt > lastAt)) {
      lastAt = raw.lastAttemptAt;
    }
    const conf = Number(raw.confidence) || 0;
    let status = raw.status || (url ? MATCH_URL_STATUS.FOUND : MATCH_URL_STATUS.PENDING);
    if (status === MATCH_URL_STATUS.CONFIRMED_LEGACY) status = MATCH_URL_STATUS.CONFIRMED;
    if (status === MATCH_URL_STATUS.NOT_FOUND && url) status = MATCH_URL_STATUS.FOUND;
    if (status === MATCH_URL_STATUS.NOT_FOUND && !url) {
      status =
        attempts >= MATCH_URL_MAX_ATTEMPTS
          ? MATCH_URL_STATUS.FAILED
          : MATCH_URL_STATUS.PENDING;
    }
    if (status === MATCH_URL_STATUS.SEARCHING) anySearching = true;
    if (status !== MATCH_URL_STATUS.FAILED) allFailed = false;
    const rank = isConfirmedMatchUrlStatus(status)
      ? 200 + conf
      : status === MATCH_URL_STATUS.FOUND
        ? 100 + conf
        : 0;
    if (url && rank > bestScore) {
      bestUrl = url;
      bestStatus = isConfirmedMatchUrlStatus(status)
        ? MATCH_URL_STATUS.CONFIRMED
        : status;
      bestScore = rank;
      bestSource = name;
    }
  }

  if (!bestUrl) {
    for (const [name, url] of Object.entries(sourcePages)) {
      if (url) {
        bestUrl = url;
        bestStatus = MATCH_URL_STATUS.FOUND;
        bestSource = name;
        break;
      }
    }
  }

  if (typeof fixture.matchUrlAttempts === 'number' && fixture.matchUrlAttempts > maxAttempts) {
    maxAttempts = fixture.matchUrlAttempts;
  }

  let matchUrlStatus = bestUrl ? bestStatus : MATCH_URL_STATUS.PENDING;
  if (!bestUrl && allFailed && sourceCount) {
    matchUrlStatus = MATCH_URL_STATUS.FAILED;
  } else if (!bestUrl && anySearching) {
    // Live-slot misses use SEARCHING — do not collapse back to PENDING
    matchUrlStatus = MATCH_URL_STATUS.SEARCHING;
  } else if (!bestUrl && sourceCount) {
    const anyLiveHunt = Object.values(search.sources || {}).some(
      (s) => (Number(s?.liveAttempts) || 0) > 0
    );
    if (anyLiveHunt) {
      matchUrlStatus =
        maxAttempts >= MATCH_URL_MAX_ATTEMPTS
          ? MATCH_URL_STATUS.FAILED
          : MATCH_URL_STATUS.SEARCHING;
    }
  }

  return {
    ...fixture,
    sourcePages,
    matchUrlSearch: search,
    matchUrl: bestUrl || null,
    matchUrlStatus,
    matchUrlAttempts: maxAttempts,
    lastMatchUrlAttemptAt: lastAt || null,
    matchUrlSource: bestUrl ? bestSource : null,
  };
}

/**
 * Admin-supplied Match URL for one site. That site is confirmed.
 * The saved URL locks Match URL search for every website.
 */
function applyAdminMatchUrl(fixture, sourceName, matchUrl, nowIso) {
  const url = String(matchUrl || '').trim();
  const source = String(sourceName || '').trim().toLowerCase();
  if (!url || !source) return fixture;

  const search = ensureMatchUrlSearch(fixture);
  const prev = getSourceMatchUrlState(fixture, source);
  const stampAt = nowIso || new Date().toISOString();
  const sameUrl = Boolean(prev.manual && prev.matchUrl === url);
  const stampMs = Date.parse(stampAt) || 0;
  const brokenMs = Date.parse(prev.brokenAt || '') || 0;
  const keepBroken = Boolean(sameUrl && prev.broken && !(stampMs && brokenMs && stampMs > brokenMs));
  search.sources[source] = {
    matchUrl: url,
    status: MATCH_URL_STATUS.CONFIRMED,
    attempts: prev.attempts,
    liveAttempts: prev.liveAttempts,
    lastAttemptAt: stampAt,
    slotsDone: prev.slotsDone,
    confidence: 100,
    manual: true,
    broken: keepBroken,
    brokenAt: keepBroken ? prev.brokenAt : null,
  };

  const sourcePages = { ...(fixture.sourcePages || {}), [source]: url };
  logger.info(
    `[ MATCH URL MANUAL ] Source: ${source} Match: ${fixture?.homeTeam || '?'} vs ${fixture?.awayTeam || '?'} Match URL: ${url}`
  );

  return aggregateMatchUrlFields({
    ...fixture,
    sourcePages,
    matchUrlSearch: search,
    lastMatchUrlAttemptAt: nowIso || new Date().toISOString(),
  });
}

function markManualMatchUrlBroken(fixture, sourceName, nowIso) {
  const source = String(sourceName || '').trim().toLowerCase();
  if (!source) return fixture;
  const search = ensureMatchUrlSearch(fixture);
  const prev = getSourceMatchUrlState(fixture, source);
  if (!prev.manual || !prev.matchUrl) return fixture;
  search.sources[source] = {
    ...(search.sources[source] || {}),
    matchUrl: prev.matchUrl,
    status: prev.status,
    attempts: prev.attempts,
    liveAttempts: prev.liveAttempts,
    lastAttemptAt: prev.lastAttemptAt,
    slotsDone: prev.slotsDone,
    confidence: prev.confidence,
    manual: true,
    broken: true,
    brokenAt: nowIso || new Date().toISOString(),
  };
  logger.info(
    `[ MATCH URL MANUAL BROKEN ] Source: ${source} Match: ${fixture?.homeTeam || '?'} vs ${fixture?.awayTeam || '?'} Match URL: ${prev.matchUrl}`
  );
  return aggregateMatchUrlFields({
    ...fixture,
    matchUrlSearch: search,
  });
}

function clearManualMatchUrlBroken(fixture, sourceName) {
  const source = String(sourceName || '').trim().toLowerCase();
  if (!source) return fixture;
  const search = ensureMatchUrlSearch(fixture);
  const prev = getSourceMatchUrlState(fixture, source);
  if (!prev.manual || !prev.broken) return fixture;
  search.sources[source] = {
    ...(search.sources[source] || {}),
    matchUrl: prev.matchUrl,
    status: prev.status,
    attempts: prev.attempts,
    liveAttempts: prev.liveAttempts,
    lastAttemptAt: prev.lastAttemptAt,
    slotsDone: prev.slotsDone,
    confidence: prev.confidence,
    manual: true,
    broken: false,
    brokenAt: null,
  };
  return aggregateMatchUrlFields({
    ...fixture,
    matchUrlSearch: search,
  });
}

function manualMatchUrlStoppedWorking({
  playableCount = 0,
  error = null,
  minutesUntilKickoff: mins = null,
  hadValidatedStream = false,
} = {}) {
  if (Number(playableCount) > 0) return false;
  const reason = String(error || '').toUpperCase();
  if (reason === 'HTTP_404' || reason === 'HTTP_410' || reason === 'INVALID_URL') return true;
  if (
    reason === 'TIMEOUT' ||
    reason === 'HTTP_403' ||
    reason === 'BROWSER_ERROR' ||
    reason === 'HEADER_CAPTURE_DEFERRED'
  ) {
    return false;
  }
  if (hadValidatedStream) return true;
  if (mins != null && mins <= 0) return true;
  return false;
}

function clearSourceMatchUrl(fixture, sourceName) {
  const source = String(sourceName || '').trim().toLowerCase();
  if (!source) return fixture;

  const search = ensureMatchUrlSearch(fixture);
  delete search.sources[source];
  const sourcePages = { ...(fixture.sourcePages || {}) };
  delete sourcePages[source];

  return aggregateMatchUrlFields({
    ...fixture,
    sourcePages,
    matchUrlSearch: search,
  });
}

module.exports = {
  MATCH_URL_STATUS,
  MATCH_URL_MAX_ATTEMPTS,
  ensureMatchUrlSearch,
  getSourceMatchUrlState,
  savedMatchUrlForSource,
  sourceHasSavedMatchUrl,
  neverSearchedMatchUrl,
  fixtureHasManualMatchUrl,
  fixtureHasAnySavedMatchUrl,
  fixtureHasBrokenManualMatchUrl,
  markManualMatchUrlBroken,
  clearManualMatchUrlBroken,
  manualMatchUrlStoppedWorking,
  matchUrlHuntCatchupSlot,
  inMatchUrlHuntWindow,
  needsMatchUrlDiscovery,
  applySourceDiscoveryResult,
  applyAdminMatchUrl,
  clearSourceMatchUrl,
  skipDiscoveryKeepKnown,
  finalizeMatchUrlStatus,
  aggregateMatchUrlFields,
  matchUrlJobKey,
  isTransientDiscoverError,
  classifySourceError,
  isConfirmedMatchUrlStatus,
  isSavedMatchUrlStatus,
  sanitizeSourcePages,
  slotLeadLabel,
  nextMatchUrlSlot,
};
