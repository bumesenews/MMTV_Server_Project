const { minutesUntilKickoff, nowUtcUnixSeconds } = require('../../utils/time');
const { isPlayableSavedStream } = require('../../utils/streamExtractPolicy');

/** First MainLive m3u8 search opens this many minutes before kickoff. */
const MAINLIVE_EXTRACT_LEAD_MIN = 45;
/** Last search is this many minutes after kickoff. Then stop if nothing was found. */
const MAINLIVE_EXTRACT_FOLLOW_MIN = 30;
/** Repeat a miss every this many minutes inside that window. */
const MAINLIVE_EXTRACT_RETRY_MIN = 15;
/** Kept for callers. A miss no longer stops the search; the live window does. */
const MAINLIVE_EXTRACT_MAX_ATTEMPTS = 2;

function looksLikeM3u8(url) {
  return /\.m3u8(\?|#|$)/i.test(String(url || '').trim());
}

function hostOf(url) {
  try {
    return new URL(String(url || '').trim()).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

function sourceHosts(config = {}) {
  const hosts = [];
  for (const d of [].concat(config.domains || [], config.mirrorDomains || [])) {
    const raw = String(d || '').trim();
    if (!raw) continue;
    const host = hostOf(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (host) hosts.push(host);
  }
  return hosts;
}

function hostMatches(pageHost, sourceHost) {
  if (!pageHost || !sourceHost) return false;
  return pageHost === sourceHost || pageHost.endsWith(`.${sourceHost}`) || sourceHost.endsWith(`.${pageHost}`);
}

function resolveSourceFromUrl(sources, matchUrl, preferredName) {
  const list = Array.isArray(sources) ? sources : [];
  const pref = String(preferredName || '').trim().toLowerCase();
  if (pref && pref !== 'auto') {
    const named = list.find((s) => String(s.name || '').toLowerCase() === pref);
    if (named) return named;
  }
  const host = hostOf(matchUrl);
  if (host) {
    const hit = list.find((s) =>
      sourceHosts(s.config || s).some((h) => hostMatches(host, h))
    );
    if (hit) return hit;
  }
  // Unknown hosts must not inherit sources[0] (often Cakhia). Caller uses
  // the generic m3u8 sniff, which is what a pasted third-party page needs.
  return null;
}

/**
 * Extract uses the page host. A Cakhia/Socolive dropdown value must not send
 * another website through those parsers. Mock sources with no domains still
 * match a preferred name so existing extract tests keep working.
 */
function resolveMainLiveExtractSource(sources, matchUrl, preferredName) {
  const list = Array.isArray(sources) ? sources : [];
  const hostHit = resolveSourceFromUrl(list, matchUrl, '');
  if (hostHit) return hostHit;

  const pref = String(preferredName || '').trim().toLowerCase();
  if (!pref || pref === 'auto' || pref === 'other' || pref.startsWith('other:')) {
    return null;
  }
  const named = list.find((s) => String(s.name || '').toLowerCase() === pref);
  if (!named) return null;
  const hosts = sourceHosts(named.config || named);
  const host = hostOf(matchUrl);
  if (!hosts.length || !host) return named;
  if (hosts.some((h) => hostMatches(host, h))) return named;
  return null;
}

/**
 * Page Match URLs: search from kickoff−45 through kickoff+30, every 15 minutes.
 * Stop when that hour ends if no playable stream was stored. A pasted .m3u8 is stored immediately.
 */
function matchUrlEntries(match) {
  const rows = [];
  const push = (row, fallback = {}) => {
    const url = String(
      typeof row === 'string' ? row : row?.url || row?.matchUrl || ''
    ).trim();
    if (!url || rows.some((item) => item.url === url)) return;
    rows.push({
      url,
      source: String(row?.source || row?.matchUrlSource || fallback.source || '').trim() || null,
      status: row?.status || fallback.status || null,
      error: row?.error || fallback.error || null,
      attempts: Number(row?.attempts ?? fallback.attempts) || 0,
      extractedAt: row?.extractedAt || fallback.extractedAt || null,
    });
  };
  if (Array.isArray(match?.matchUrls)) {
    for (const row of match.matchUrls) push(row);
  }
  const primary = String(match?.matchUrl || '').trim();
  if (primary && !rows.some((item) => item.url === primary)) {
    rows.unshift({
      url: primary,
      source: match?.matchUrlSource || null,
      status: match?.matchUrlStatus || null,
      error: match?.matchUrlExtractError || null,
      attempts: Number(match?.matchUrlExtractAttempts) || 0,
      extractedAt: match?.matchUrlExtractAt || null,
    });
  }
  return rows;
}

/** A playable stream already saved from this admin Match URL. */
function pageHasPlayableStream(match, pageUrl) {
  const page = String(pageUrl || '').trim();
  if (!page) return false;
  const entries = matchUrlEntries(match);
  return (match?.streams || []).some((stream) => {
    if (!isPlayableSavedStream(stream)) return false;
    const savedPage = String(stream.pageUrl || stream.matchPageUrl || '').trim();
    if (savedPage) return savedPage === page;
    return entries.length <= 1;
  });
}

function urlExtractPlan(match, entry, { force = false, nowSec = nowUtcUnixSeconds() } = {}) {
  if (!match) return { due: false, reason: 'no_match' };
  const url = String(entry?.url || '').trim();
  if (!url) return { due: false, reason: 'no_match_url' };
  if (String(match.status || '') === 'END') return { due: false, reason: 'ended' };
  if (looksLikeM3u8(url)) {
    const hasUrl = (match.streams || []).some((s) => String(s.url || '').trim() === url);
    return hasUrl
      ? { due: false, reason: 'already_m3u8' }
      : { due: true, reason: 'already_m3u8' };
  }
  if (pageHasPlayableStream(match, url)) return { due: false, reason: 'found' };
  const listed = Array.isArray(match.matchUrls) ? match.matchUrls.length : 0;
  const single = listed <= 1;

  const mins = minutesUntilKickoff(match.kickoff, nowSec);
  if (mins == null || mins > MAINLIVE_EXTRACT_LEAD_MIN) {
    return { due: false, reason: 'before_lead' };
  }
  // Search only from 45 minutes before kickoff until 30 minutes after.
  // mins === -30 is still inside the window; anything later stops.
  if (mins < -MAINLIVE_EXTRACT_FOLLOW_MIN) {
    return { due: false, reason: 'ended' };
  }
  if (force) return { due: true, reason: 'force' };

  const attempts = single
    ? Number(match.matchUrlExtractAttempts) || Number(entry.attempts) || 0
    : Number(entry.attempts) || 0;
  const at = Date.parse((single ? match.matchUrlExtractAt : entry.extractedAt) || '');
  if (!Number.isFinite(at)) {
    return { due: true, reason: attempts <= 0 ? 'lead' : 'retry' };
  }
  const waitedMs = nowSec * 1000 - at;
  if (waitedMs < MAINLIVE_EXTRACT_RETRY_MIN * 60 * 1000) {
    return { due: false, reason: 'retry_wait' };
  }
  return { due: true, reason: attempts <= 0 ? 'lead' : 'retry' };
}

function mainLiveExtractPlan(match, options = {}) {
  const entries = matchUrlEntries(match);
  if (!entries.length) return { due: false, reason: 'no_match_url' };
  let blocked = null;
  for (const entry of entries) {
    const plan = urlExtractPlan(match, entry, options);
    if (plan.due) return { ...plan, url: entry.url };
    if (!blocked) blocked = plan;
  }
  return blocked || { due: false, reason: 'no_match_url' };
}

function needsMainLiveExtract(match, options) {
  return mainLiveExtractPlan(match, options).due;
}

module.exports = {
  looksLikeM3u8,
  hostOf,
  resolveSourceFromUrl,
  resolveMainLiveExtractSource,
  matchUrlEntries,
  pageHasPlayableStream,
  urlExtractPlan,
  mainLiveExtractPlan,
  needsMainLiveExtract,
  MAINLIVE_EXTRACT_LEAD_MIN,
  MAINLIVE_EXTRACT_FOLLOW_MIN,
  MAINLIVE_EXTRACT_RETRY_MIN,
  MAINLIVE_EXTRACT_MAX_ATTEMPTS,
};
