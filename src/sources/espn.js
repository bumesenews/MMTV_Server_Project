const axios = require('axios');
const { logger, logEvent, events } = require('../utils/logger');
const { generateMatchId } = require('../utils/matchId');
const { cleanText } = require('../utils/normalize');
const {
  toYangon,
  formatDate,
  formatTime,
  isTodayOrTomorrow,
  todayYangon,
  tomorrowYangon,
} = require('../utils/time');
const { resolveLeagueIcon } = require('../utils/fotmobLogos');
const {
  h2hPairKey,
  buildH2hFromEspnSummary,
  reorientH2h,
} = require('../utils/fotmobH2h');

/**
 * ESPN scoreboard fixtures. The scoreboard URL and league list come from the
 * espn entry in sources.json. fixtureSource on that file chooses FotMob, ESPN,
 * or FotMob with ESPN as the backup.
 */
const DEFAULT_SCOREBOARD_URL =
  'https://site.api.espn.com/apis/site/v2/sports/soccer/{league}/scoreboard?dates={date}';

const FIXTURE_SOURCES = ['auto', 'fotmob', 'espn'];

const ESPN_LEAGUES = [
  { slug: 'eng.1', league: 'English Premier League', country: 'England' },
  { slug: 'eng.2', league: 'English Championship', country: 'England' },
  { slug: 'eng.league_cup', league: 'EFL Cup', country: 'England' },
  { slug: 'esp.1', league: 'La Liga', country: 'Spain' },
  { slug: 'ita.1', league: 'Italian Serie A', country: 'Italy' },
  { slug: 'ger.1', league: 'German Bundesliga', country: 'Germany' },
  { slug: 'fra.1', league: 'French Ligue 1', country: 'France' },
  { slug: 'por.1', league: 'Primeira Liga', country: 'Portugal' },
  { slug: 'uefa.champions', league: 'UEFA Champions League', country: 'Europe' },
  { slug: 'uefa.europa', league: 'UEFA Europa League', country: 'Europe' },
  { slug: 'uefa.champions_qual', league: 'UEFA Champions League Qualification', country: 'Europe' },
  { slug: 'uefa.europa_qual', league: 'UEFA Europa League Qualification', country: 'Europe' },
  { slug: 'bra.1', league: 'Brazilian Serie A', country: 'Brazil' },
  { slug: 'uefa.euro', league: 'UEFA European Championship', country: 'Europe' },
  { slug: 'conmebol.america', league: 'Copa America', country: 'South America' },
  { slug: 'aff.championship', league: 'ASEAN Championship', country: 'Asia' },
  { slug: 'club.friendly', league: 'Club Friendlies', country: 'International' },
];

function normalizeFixtureSource(value) {
  const key = String(value || '').trim().toLowerCase();
  return FIXTURE_SOURCES.includes(key) ? key : 'auto';
}

function normalizeEspnLeague(row) {
  if (!row || typeof row !== 'object') return null;
  const slug = String(row.slug || '').trim();
  const league = String(row.league || row.name || '').trim();
  const country = String(row.country || '').trim();
  if (!slug || !league) return null;
  return { slug, league, country };
}

function resolveEspnSettings(config = {}) {
  const template = String(config?.api?.scoreboard || '').trim() || DEFAULT_SCOREBOARD_URL;
  const configured = Array.isArray(config?.leagues)
    ? config.leagues.map(normalizeEspnLeague).filter(Boolean)
    : [];
  return {
    scoreboardUrl: template,
    leagues: configured.length ? configured : ESPN_LEAGUES.map((row) => ({ ...row })),
  };
}

function buildScoreboardUrl(template, slug, dateKey) {
  const raw = String(template || DEFAULT_SCOREBOARD_URL);
  return raw
    .split('{league}')
    .join(encodeURIComponent(slug))
    .split('{slug}')
    .join(encodeURIComponent(slug))
    .split('{date}')
    .join(String(dateKey));
}

function buildSummaryUrl(template, slug, eventId) {
  const sample = buildScoreboardUrl(template, slug, '20000101');
  try {
    const url = new URL(sample);
    url.pathname = url.pathname.replace(/\/scoreboard\/?$/i, '/summary');
    if (!/\/summary$/i.test(url.pathname)) {
      url.pathname = `/apis/site/v2/sports/soccer/${encodeURIComponent(slug)}/summary`;
    }
    url.search = `?event=${encodeURIComponent(eventId)}`;
    return url.toString();
  } catch {
    return `https://site.api.espn.com/apis/site/v2/sports/soccer/${encodeURIComponent(slug)}/summary?event=${encodeURIComponent(eventId)}`;
  }
}

function espnStatus(type) {
  const state = String(type?.state || '').toLowerCase();
  const name = String(type?.name || '');
  if (type?.completed || state === 'post' || /FINAL|FULL_TIME|STATUS_FINAL/i.test(name)) {
    return 'END';
  }
  if (state === 'in' || /IN_PROGRESS|HALFTIME/i.test(name)) return 'LIVE';
  return 'Scheduled';
}

function fixturesFromScoreboard(data, league, normalizer) {
  const events = data?.events || [];
  if (!events.length) return [];
  const standard = normalizer.filterAllowedLeague(league.league, { country: league.country });
  if (!standard) return [];

  const fixtures = [];
  for (const event of events) {
    const competition = event?.competitions?.[0];
    const teams = competition?.competitors || [];
    const home = teams.find((team) => team.homeAway === 'home') || teams[0];
    const away = teams.find((team) => team.homeAway === 'away') || teams[1];
    const homeRaw = home?.team?.displayName || home?.team?.name || '';
    const awayRaw = away?.team?.displayName || away?.team?.name || '';
    const homeTeam = normalizer.normalizeTeam(homeRaw);
    const awayTeam = normalizer.normalizeTeam(awayRaw);
    if (!homeTeam || !awayTeam) continue;

    const kickoff = toYangon(event.date);
    if (!kickoff || !isTodayOrTomorrow(kickoff)) continue;

    const country = cleanText(league.country);
    fixtures.push({
      matchId: generateMatchId(homeTeam, awayTeam, kickoff),
      league: standard,
      country: country || null,
      leagueFotmobId: null,
      homeTeam,
      awayTeam,
      homeTeamId: null,
      awayTeamId: null,
      espnEventId: event?.id != null ? String(event.id) : null,
      espnLeagueSlug: league.slug,
      espnHomeTeamId: home?.team?.id != null ? String(home.team.id) : null,
      espnAwayTeamId: away?.team?.id != null ? String(away.team.id) : null,
      homeLogo: home?.team?.logo || null,
      awayLogo: away?.team?.logo || null,
      leagueIcon: resolveLeagueIcon({ league: standard }),
      date: formatDate(kickoff),
      time: formatTime(kickoff),
      kickoff: kickoff.toISO(),
      status: espnStatus(competition?.status?.type),
      source: 'espn',
      fotmobId: null,
      h2h: null,
      originalNames: {
        espn: {
          league: cleanText(league.league),
          country: country || null,
          homeTeam: cleanText(homeRaw),
          awayTeam: cleanText(awayRaw),
        },
      },
      streams: [],
    });
  }
  return fixtures;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

class EspnSource {
  constructor({ config, normalizer } = {}) {
    this.name = 'espn';
    this.normalizer = normalizer;
    this.settings = resolveEspnSettings(config);
    this.client = axios.create({
      timeout: 15000,
      headers: {
        'User-Agent':
          process.env.USER_AGENT ||
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'application/json',
      },
    });
  }

  dateKeys() {
    return [todayYangon().toFormat('yyyyMMdd'), tomorrowYangon().toFormat('yyyyMMdd')];
  }

  async fetchJob({ dateKey, league }) {
    const url = buildScoreboardUrl(this.settings.scoreboardUrl, league.slug, dateKey);
    try {
      const res = await this.client.get(url, { validateStatus: (status) => status < 500 });
      if (res.status >= 400) return { error: `HTTP ${res.status}`, fixtures: [] };
      return { fixtures: fixturesFromScoreboard(res.data, league, this.normalizer) };
    } catch (err) {
      return { error: err.message, fixtures: [] };
    }
  }

  async fetchH2h(fixture) {
    const url = buildSummaryUrl(
      this.settings.scoreboardUrl,
      fixture.espnLeagueSlug,
      fixture.espnEventId
    );
    const res = await this.client.get(url, { validateStatus: (status) => status < 500 });
    if (res.status >= 400) return null;
    const built = buildH2hFromEspnSummary(
      res.data,
      fixture.espnHomeTeamId,
      fixture.espnAwayTeamId,
      fixture.league
    );
    return { matches: built.matches };
  }

  async enrichFixturesWithH2h(fixtures) {
    const list = Array.isArray(fixtures) ? fixtures : [];
    const cache = new Map();
    await mapLimit(list, 3, async (fixture) => {
      const homeId = fixture.espnHomeTeamId;
      const awayId = fixture.espnAwayTeamId;
      if (!fixture.espnEventId || !fixture.espnLeagueSlug || homeId == null || awayId == null) {
        fixture.h2h = null;
        return;
      }
      const key = h2hPairKey(homeId, awayId) || `${fixture.espnLeagueSlug}:${fixture.espnEventId}`;
      if (!cache.has(key)) {
        cache.set(
          key,
          this.fetchH2h(fixture).catch((err) => {
            logger.warn('ESPN H2H fetch failed', {
              matchId: fixture.matchId,
              error: err.message,
            });
            return null;
          })
        );
      }
      const base = await cache.get(key);
      fixture.h2h = base ? reorientH2h(base, homeId, awayId) : null;
    });
    const withHistory = list.filter((fixture) => fixture.h2h?.matches?.length).length;
    logger.info('ESPN H2H enrich complete', {
      fixtures: list.length,
      withHistory,
      failed: list.filter((fixture) => fixture.h2h == null).length,
    });
    return list;
  }

  async collectFixtures() {
    logEvent(events.SCRAPER_START, 'ESPN fallback fixture scrape start', { source: this.name });
    const jobs = [];
    for (const dateKey of this.dateKeys()) {
      for (const league of this.settings.leagues) jobs.push({ dateKey, league });
    }

    const results = await mapLimit(jobs, 4, (job) => this.fetchJob(job));
    const byId = new Map();
    let failed = 0;
    for (const result of results) {
      if (result?.error) {
        failed += 1;
        continue;
      }
      for (const fixture of result?.fixtures || []) {
        if (!byId.has(fixture.matchId)) byId.set(fixture.matchId, fixture);
      }
    }

    const fixtures = [...byId.values()];
    logger.info('ESPN fallback fixtures found', {
      count: fixtures.length,
      failed,
      requests: jobs.length,
    });
    if (!fixtures.length && failed === jobs.length) {
      throw new Error('ESPN scoreboard failed for every league');
    }
    await this.enrichFixturesWithH2h(fixtures);
    return fixtures;
  }
}

module.exports = {
  EspnSource,
  ESPN_LEAGUES,
  DEFAULT_SCOREBOARD_URL,
  normalizeFixtureSource,
  resolveEspnSettings,
  buildScoreboardUrl,
  buildSummaryUrl,
  fixturesFromScoreboard,
};
