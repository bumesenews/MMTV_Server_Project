const { nowYangon } = require('../utils/time');
const { hashPayload, sanitizeForCompare } = require('../utils/compare');
const { toPublicMatchesPayload } = require('./jsonGenerator');
const { encryptPublicMatchesPayload } = require('../utils/streamUrlCrypto');
const { isDirectMediaUrl } = require('../sources/highlightMedia');

/**
 * Split Flutter delivery feeds:
 * - mainlive.json → admin-managed MainLive feed (separate from scraper)
 * - matches.json  → scraped fixtures + merged streams (FotMob, etc.)
 * - highlight.json
 */

/**
 * Scraped matches feed — matches only (no highlights nested).
 */
function formatMatchesDelivery(matchesPayload, meta = {}) {
  const publicPayload = toPublicMatchesPayload({
    version: matchesPayload?.version || 1,
    generatedAt: matchesPayload?.generatedAt || nowYangon().toISO(),
    timezone: matchesPayload?.timezone || 'Asia/Yangon',
    matches: matchesPayload?.matches || [],
  }, meta);
  return encryptPublicMatchesPayload(publicPayload);
}

/**
 * Admin MainLive feed — same JSON shape as matches.json, separate file.
 */
function formatMainLiveDelivery(matchesPayload) {
  const matches = matchesPayload?.matches || [];
  const payload = {
    version: matchesPayload?.version || 1,
    generatedAt: matchesPayload?.generatedAt || nowYangon().toISO(),
    timezone: 'Asia/Yangon',
    matchCount: matches.length,
    matches,
    meta: {
      ...(matchesPayload?.meta || {}),
      feed: 'mainlive',
      source: matchesPayload?.meta?.source || 'admin',
      liveCount: matches.filter((m) => m.status === 'LIVE').length,
      scheduledCount: matches.filter((m) => m.status === 'Scheduled').length,
      endedCount: matches.filter((m) => m.status === 'END').length,
    },
  };
  payload.meta.checksum = hashPayload(sanitizeForCompare(payload));
  return encryptPublicMatchesPayload(payload);
}

/**
 * Highlights feed (MM_TV.Pro highlight.json shape).
 */
function formatHighlightsDelivery(highlights = [], meta = {}) {
  const list = (highlights || []).map((h) => ({
    id: h.id || null,
    title: h.title || '',
    img: h.img || null,
    url: h.url || null,
    match_date: h.match_date || h.matchDate || null,
    embed_url: h.embed_url || h.embedUrl || null,
    m3u8: isDirectMediaUrl(h.m3u8) || null,
    headers: h.headers || null,
    source: h.source || 'highlight',
    homeTeam: h.homeTeam || null,
    awayTeam: h.awayTeam || null,
    homeLogo: h.homeLogo || null,
    awayLogo: h.awayLogo || null,
  }));

  return {
    source: meta.source || 'https://hoofoot.com/',
    scraped_at: meta.scraped_at || new Date().toISOString(),
    count: list.length,
    highlights: list,
  };
}

/**
 * Build scraper delivery files from pipeline outputs.
 * mainlive.json is admin-owned and omitted here so publish does not overwrite it.
 */
function buildDeliveryBundle({
  matchesPayload,
  highlights,
  sourcesDoc = null,
  sourceConfigs = null,
  // Match publish must not rebuild highlight.json.
  // Those files are owned by their own jobs and GitHub is often newer
  // than this server's data/delivery cache.
  includeSideFeeds = false,
}) {
  const bundle = {
    matches: formatMatchesDelivery(matchesPayload, {
      sourcesDoc: sourcesDoc || undefined,
      sourceConfigs: sourceConfigs || undefined,
    }),
  };
  if (includeSideFeeds) {
    bundle.highlight = formatHighlightsDelivery(highlights || []);
  }
  return bundle;
}

module.exports = {
  formatMatchesDelivery,
  formatMainLiveDelivery,
  formatHighlightsDelivery,
  buildDeliveryBundle,
};
