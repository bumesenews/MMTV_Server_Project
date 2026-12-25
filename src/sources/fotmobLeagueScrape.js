const { load } = require('cheerio');

/**
 * Public FotMob league fixture pages. These HTML documents still include the
 * season list when `/api/data/matches` is blocked by Turnstile.
 *
 * Page ids are the website league ids. Some differ from the matches-feed ids
 * in config/leagues.json (K League 1 feed id 121 is a different competition
 * page; Club Friendlies and ASEAN use the logo/page ids).
 */
const FOTMOB_LEAGUE_PAGES = [
  { standardName: 'UEFA Champions League', pageId: 42, name: 'Champions League', country: 'INT' },
  {
    standardName: 'UEFA Champions League',
    pageId: 10611,
    name: 'Champions League Qualification',
    country: 'INT',
  },
  { standardName: 'UEFA Europa League', pageId: 73, name: 'Europa League', country: 'INT' },
  {
    standardName: 'UEFA Europa League Qualification',
    pageId: 10613,
    name: 'Europa League Qualification',
    country: 'INT',
  },
  { standardName: 'English Premier League (EPL)', pageId: 47, name: 'Premier League', country: 'ENG' },
  { standardName: 'English Championship (ENG LCH)', pageId: 48, name: 'Championship', country: 'ENG' },
  { standardName: 'EFL Cup (ENG LC)', pageId: 133, name: 'EFL Cup', country: 'ENG' },
  { standardName: 'Liga Portugal (PRO D1)', pageId: 61, name: 'Liga Portugal', country: 'POR' },
  { standardName: 'La Liga', pageId: 87, name: 'LaLiga', country: 'ESP' },
  { standardName: 'Serie A', pageId: 55, name: 'Serie A', country: 'ITA' },
  { standardName: 'Bundesliga', pageId: 54, name: 'Bundesliga', country: 'GER' },
  { standardName: 'Ligue 1', pageId: 53, name: 'Ligue 1', country: 'FRA' },
  { standardName: 'ASEAN Championship', pageId: 9265, name: 'ASEAN Championship', country: 'INT' },
  { standardName: 'K League 1 (KOR D1)', pageId: 9080, name: 'K League 1', country: 'KOR' },
  { standardName: 'Brazil Serie A (BRA D1)', pageId: 268, name: 'Série A', country: 'BRA' },
  { standardName: 'UEFA Euro', pageId: 50, name: 'EURO', country: 'INT' },
  { standardName: 'Copa América', pageId: 44, name: 'Copa America', country: 'INT' },
  { standardName: 'Club Friendlies', pageId: 489, name: 'Club Friendlies', country: 'INT' },
  { standardName: 'V.League 1 (Vietnam)', pageId: 9088, name: 'V-League', country: 'VIE' },
];

function leagueFixtureUrl(domain, pageId) {
  const base = String(domain || 'https://www.fotmob.com').replace(/\/$/, '');
  return `${base}/leagues/${pageId}/fixtures`;
}

function extractNextData(html) {
  const match = String(html || '').match(
    /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/
  );
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function matchesFromNextData(html) {
  const props = extractNextData(html)?.props?.pageProps || {};
  const details = props.details || {};
  const fixtures = props.fixtures || {};
  const matches = fixtures.allMatches || fixtures.matches || [];
  return {
    name: details.name || null,
    country: details.country || details.countryCode || null,
    pageId: details.id || details.leagueId || null,
    matches: Array.isArray(matches) ? matches : [],
  };
}

function matchIdFromHref(href) {
  const raw = String(href || '');
  const hash = raw.match(/#(\d{4,})/);
  if (hash) return hash[1];
  const path = raw.match(/\/(?:matches|match)\/[^/]+\/[^#/?]*?#?(\d{4,})?/);
  return path?.[1] || null;
}

/**
 * Visible fixture rows, used only when the HTML has no `__NEXT_DATA__`.
 * FotMob often renders those rows after JavaScript, so this is a backup.
 */
function matchesFromVisibleHtml(html) {
  const $ = load(String(html || ''));
  const matches = [];
  $('a[href*="/matches/"], a[href*="/match/"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (!text) return;
    const parts = text.split(/\s+vs\s+|\s+-\s+/i);
    if (parts.length < 2) return;
    matches.push({
      id: matchIdFromHref(href),
      pageUrl: href,
      home: { name: parts[0] },
      away: { name: parts[1] },
      status: {},
    });
  });
  return matches;
}

function parseLeagueFixtureHtml(html) {
  const fromNext = matchesFromNextData(html);
  if (fromNext.matches.length) return fromNext;
  return {
    ...fromNext,
    matches: matchesFromVisibleHtml(html),
  };
}

function pagesForAllowedLeagues(allowedLeagues) {
  const allowed =
    allowedLeagues instanceof Set
      ? allowedLeagues
      : new Set(Array.isArray(allowedLeagues) ? allowedLeagues : []);
  if (!allowed.size) return FOTMOB_LEAGUE_PAGES.slice();
  return FOTMOB_LEAGUE_PAGES.filter((page) => allowed.has(page.standardName));
}

async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), list.length) }, async () => {
    while (next < list.length) {
      const index = next;
      next += 1;
      results[index] = await fn(list[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

module.exports = {
  FOTMOB_LEAGUE_PAGES,
  leagueFixtureUrl,
  extractNextData,
  matchesFromNextData,
  matchesFromVisibleHtml,
  parseLeagueFixtureHtml,
  pagesForAllowedLeagues,
  mapLimit,
};
