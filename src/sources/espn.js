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
const { runExclusivePuppeteerTask } = require('../browser/puppeteerManager');
const {
  sleep,
  espnScoreboardUrl,
  espnScoreboardReady,
  apiEventFromScraped,
  parseEspnScoreboardHtml,
} = require('./espnSiteScrape');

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
  constructor({ config, normalizer, browserManager } = {}) {
    this.name = 'espn';
    this.normalizer = normalizer;
    this.browser = browserManager || null;
    this._ownedBrowser = null;
    this.settings = resolveEspnSettings(config);
    const userAgent =
      process.env.USER_AGENT ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    this.client = axios.create({
      timeout: 15000,
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/json',
      },
    });
    this.htmlClient = axios.create({
      timeout: 20000,
      maxRedirects: 5,
      maxContentLength: 5_000_000,
      maxBodyLength: 5_000_000,
      headers: {
        'User-Agent': userAgent,
        Accept: 'text/html,application/xhtml+xml',
      },
    });
  }

  dateKeys() {
    return [todayYangon().toFormat('yyyyMMdd'), tomorrowYangon().toFormat('yyyyMMdd')];
  }

  scrapeDateKeys() {
    const today = todayYangon();
    return [
      today.minus({ days: 1 }).toFormat('yyyyMMdd'),
      today.toFormat('yyyyMMdd'),
      today.plus({ days: 1 }).toFormat('yyyyMMdd'),
    ];
  }

  leagueBySlug() {
    const map = new Map();
    for (const league of this.settings.leagues) {
      map.set(String(league.slug || '').toLowerCase(), league);
    }
    return map;
  }

  fixturesFromScrapedGroups(groups) {
    const bySlug = this.leagueBySlug();
    const fixtures = [];
    for (const group of groups || []) {
      const league = bySlug.get(String(group.slug || '').toLowerCase());
      if (!league) continue;
      const data = {
        events: (group.events || []).map(apiEventFromScraped),
      };
      fixtures.push(...fixturesFromScoreboard(data, league, this.normalizer));
    }
    return fixtures;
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

  async getBrowser() {
    if (this.browser) return this.browser;
    if (!this._ownedBrowser) {
      const { PuppeteerManager } = require('../browser/puppeteerManager');
      this._ownedBrowser = new PuppeteerManager();
    }
    return this._ownedBrowser;
  }

  async closeOwnedBrowser() {
    if (!this._ownedBrowser) return;
    await this._ownedBrowser.close().catch(() => {});
    this._ownedBrowser = null;
  }

  async fetchScoreboardHtmlAxios(url) {
    const res = await this.htmlClient.get(url, {
      validateStatus: (status) => status < 500,
      responseType: 'text',
    });
    const html = typeof res.data === 'string' ? res.data : '';
    if (res.status >= 400 || !espnScoreboardReady(html)) {
      const err = new Error(`ESPN scoreboard HTML blocked (HTTP ${res.status})`);
      err.status = res.status;
      throw err;
    }
    return html;
  }

  async fetchScoreboardHtmlBrowser(url) {
    const browser = await this.getBrowser();
    return runExclusivePuppeteerTask(async () => {
      const page = await browser.newPage();
      try {
        await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: browser.timeout || 45000,
        });
        const deadline = Date.now() + 30000;
        let lastHtml = '';
        while (Date.now() < deadline) {
          try {
            lastHtml = await page.content();
            if (espnScoreboardReady(lastHtml)) return lastHtml;
          } catch (err) {
            if (!/execution context was destroyed|navigation/i.test(String(err.message || ''))) {
              throw err;
            }
          }
          await sleep(1000);
        }
        if (espnScoreboardReady(lastHtml)) return lastHtml;
        throw new Error('ESPN scoreboard page did not render fixture data');
      } finally {
        await browser.safeClosePage(page);
      }
    });
  }

  async fetchScoreboardHtml(url) {
    try {
      return await this.fetchScoreboardHtmlAxios(url);
    } catch (err) {
      logger.warn('ESPN scoreboard HTML axios blocked, trying browser', {
        url,
        error: err.message,
      });
    }
    return this.fetchScoreboardHtmlBrowser(url);
  }

  async scrapeScoreboardDate(dateKey) {
    const allUrl = espnScoreboardUrl(dateKey);
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const html = await this.fetchScoreboardHtml(allUrl);
        const parsed = parseEspnScoreboardHtml(html);
        if (!parsed.ok) throw new Error('ESPN scoreboard HTML had no fixture payload');
        const fixtures = this.fixturesFromScrapedGroups(parsed.groups);
        logger.info('ESPN site scoreboard scraped', {
          dateKey,
          groups: parsed.groups.length,
          kept: fixtures.length,
        });
        return { ok: true, fixtures };
      } catch (err) {
        lastError = err;
        logger.warn('ESPN all-soccer scoreboard scrape failed', {
          dateKey,
          attempt,
          error: err.message,
        });
      }
    }
    logger.warn('ESPN all-soccer scoreboard scrape failed, trying league pages', {
      dateKey,
      error: lastError?.message,
    });

    const fixtures = [];
    let ok = 0;
    for (const league of this.settings.leagues) {
      const url = espnScoreboardUrl(dateKey, league.slug);
      try {
        const html = await this.fetchScoreboardHtml(url);
        const parsed = parseEspnScoreboardHtml(html);
        if (!parsed.ok) throw new Error('ESPN league scoreboard HTML had no fixture payload');
        const groups = parsed.groups.map((group) => ({
          ...group,
          slug: group.slug || league.slug,
        }));
        fixtures.push(...this.fixturesFromScrapedGroups(groups));
        ok += 1;
      } catch (leagueErr) {
        logger.warn('ESPN league scoreboard scrape failed', {
          dateKey,
          league: league.slug,
          error: leagueErr.message,
        });
      }
    }
    if (!ok) {
      return { ok: false, fixtures: [], error: `ESPN site scrape failed for ${dateKey}` };
    }
    return { ok: true, fixtures };
  }

  async scrapeSiteFixtures() {
    const fixtures = [];
    let failed = 0;
    for (const dateKey of this.scrapeDateKeys()) {
      const result = await this.scrapeScoreboardDate(dateKey);
      if (!result.ok) {
        failed += 1;
        continue;
      }
      fixtures.push(...result.fixtures);
    }
    if (failed === this.scrapeDateKeys().length) {
      throw new Error('ESPN site scrape failed for every date');
    }
    logger.info('ESPN site scrape complete', {
      dates: this.scrapeDateKeys().length,
      failed,
      count: fixtures.length,
    });
    return fixtures;
  }

  async collectFixtures() {
    logEvent(events.SCRAPER_START, 'ESPN fallback fixture scrape start', { source: this.name });
    const jobs = [];
    for (const dateKey of this.dateKeys()) {
      for (const league of this.settings.leagues) jobs.push({ dateKey, league });
    }

    try {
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

      let scrapeFailed = false;
      if (failed > 0) {
        logger.warn('ESPN scoreboard API unavailable — scraping the ESPN site', {
          failed,
          requests: jobs.length,
        });
        try {
          const scraped = await this.scrapeSiteFixtures();
          for (const fixture of scraped) {
            if (!byId.has(fixture.matchId)) byId.set(fixture.matchId, fixture);
          }
        } catch (err) {
          scrapeFailed = true;
          logger.warn('ESPN site scrape failed', { error: err.message });
        }
      }

      const fixtures = [...byId.values()];
      logger.info('ESPN fallback fixtures found', {
        count: fixtures.length,
        failed,
        requests: jobs.length,
        scraped: failed > 0 && !scrapeFailed,
      });
      if (!fixtures.length && failed === jobs.length && scrapeFailed) {
        throw new Error('ESPN scoreboard failed for every league');
      }
      await this.enrichFixturesWithH2h(fixtures);
      return fixtures;
    } finally {
      await this.closeOwnedBrowser();
    }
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
