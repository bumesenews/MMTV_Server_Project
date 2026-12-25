const { load } = require('cheerio');
const { logger } = require('../utils/logger');
const { generateMatchId } = require('../utils/matchId');
const { cleanText, isWomensCompetition } = require('../utils/normalize');
const {
  toYangon,
  formatDate,
  formatTime,
  isTodayOrTomorrow,
} = require('../utils/time');
const { resolveLeagueIcon } = require('../utils/fotmobLogos');
const { MATCH_URL_STATUS } = require('../utils/streamUrlHelper');
const { axiosGetPage } = require('./httpStreamExtractor');
const { runExclusivePuppeteerTask } = require('../browser/puppeteerManager');

const DEFAULT_DOMAIN = 'https://socoliveza.tv';
const DEFAULT_LISTS = ['/sport/football/filter/today', '/sport/football/filter/tomorrow'];
const FALLBACK_LIMIT = 12;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function unwrapSocoliveListPayload(raw) {
  const text = String(raw || '');
  const trimmed = text.trim();
  let jsonText = '';
  if (trimmed.startsWith('{')) {
    jsonText = trimmed;
  } else {
    const start = trimmed.indexOf('{"success"');
    if (start >= 0) {
      const end = trimmed.lastIndexOf('}');
      if (end > start) jsonText = trimmed.slice(start, end + 1);
    }
  }
  if (!jsonText) return text;
  try {
    const json = JSON.parse(jsonText);
    const htmls = json?.data?.htmls;
    if (Array.isArray(htmls) && htmls.length) return htmls.filter(Boolean).join('\n');
  } catch {
    // list page was HTML, not JSON
  }
  return text;
}

function resolveSocoliveFixtureSettings(config = {}) {
  const domain = String((config.domains && config.domains[0]) || DEFAULT_DOMAIN).replace(/\/$/, '');
  const lists =
    Array.isArray(config?.paths?.lists) && config.paths.lists.length
      ? config.paths.lists
      : DEFAULT_LISTS;
  const urls = [];
  for (const path of lists) {
    try {
      urls.push(new URL(path, `${domain}/`).toString());
    } catch {
      // skip bad path
    }
  }
  return { domain, urls: [...new Set(urls)] };
}

function teamsFromTitle(title) {
  const raw = cleanText(title);
  const parts = raw.split(/\s+vs\s+/i);
  if (parts.length < 2) return { home: raw, away: '' };
  return {
    home: cleanText(parts[0]),
    away: cleanText(parts.slice(1).join(' vs ').replace(/\s+lúc\s+\d{1,2}:\d{2}.*$/i, '')),
  };
}

function absoluteMatchUrl(href, domain) {
  const raw = String(href || '').trim();
  if (!raw) return null;
  try {
    return new URL(raw, `${domain}/`).toString();
  } catch {
    return null;
  }
}

function isYouthCompetition(value) {
  return /\b(u1[5-9]|u2[0-3]|youth|trẻ)\b/i.test(String(value || ''));
}

function parseSocoliveListHtml(html, domain = DEFAULT_DOMAIN) {
  const $ = load(String(html || ''));
  const rows = [];
  $('.grid-matches__item, .match-football-item').each((_, el) => {
    const node = $(el);
    const link = node.find('a[href*="/truc-tiep/"]').first();
    const title = cleanText(link.attr('title') || '');
    const href = link.attr('href') || '';
    const leagueAttr = cleanText(node.find('[data-attr]').attr('data-attr') || '');
    const leagueText = cleanText(node.find('[data-attr]').first().text());
    const fromTitle = teamsFromTitle(title);
    const runtime = Number(node.attr('data-runtime') || 0);
    if (!fromTitle.home || !fromTitle.away || !runtime) return;
    rows.push({
      homeRaw: fromTitle.home,
      awayRaw: fromTitle.away,
      leagueAttr,
      leagueText,
      runtime,
      hot: String(node.attr('data-hot') || '') === '1',
      statusCode: String(node.attr('data-status') || ''),
      matchUrl: absoluteMatchUrl(href, domain),
      title,
    });
  });
  return rows;
}

function fixturesFromSocoliveRows(rows, normalizer, domain = DEFAULT_DOMAIN) {
  const fixtures = [];
  const seen = new Set();
  for (const row of rows || []) {
    const kickoff = toYangon(row.runtime);
    if (!kickoff || !isTodayOrTomorrow(kickoff)) continue;
    const leagueBlob = `${row.leagueText} ${row.leagueAttr} ${row.homeRaw} ${row.awayRaw}`;
    if (isWomensCompetition(leagueBlob) || isYouthCompetition(leagueBlob)) continue;

    const allowed =
      normalizer.filterAllowedLeague(row.leagueText) ||
      normalizer.filterAllowedLeague(row.leagueAttr);
    const league = allowed || cleanText(row.leagueText) || cleanText(row.leagueAttr);
    const homeTeam = normalizer.normalizeTeam(row.homeRaw);
    const awayTeam = normalizer.normalizeTeam(row.awayRaw);
    if (!league || !homeTeam || !awayTeam) continue;

    const matchId = generateMatchId(homeTeam, awayTeam, kickoff);
    if (seen.has(matchId)) continue;
    seen.add(matchId);

    const matchUrl = row.matchUrl || absoluteMatchUrl(row.href, domain);
    fixtures.push({
      matchId,
      league,
      country: null,
      leagueFotmobId: null,
      homeTeam,
      awayTeam,
      homeTeamId: null,
      awayTeamId: null,
      homeLogo: null,
      awayLogo: null,
      leagueIcon: resolveLeagueIcon({ league }),
      date: formatDate(kickoff),
      time: formatTime(kickoff),
      kickoff: kickoff.toISO(),
      status: 'Scheduled',
      source: 'socolive',
      fotmobId: null,
      h2h: null,
      hot: Boolean(row.hot),
      allowListed: Boolean(allowed),
      matchUrl: matchUrl || null,
      matchUrlSource: matchUrl ? 'socolive' : null,
      matchUrlStatus: matchUrl ? MATCH_URL_STATUS.FOUND : MATCH_URL_STATUS.PENDING,
      sourcePages: matchUrl ? { socolive: matchUrl } : {},
      originalNames: {
        socolive: {
          league: cleanText(row.leagueText || row.leagueAttr),
          homeTeam: cleanText(row.homeRaw),
          awayTeam: cleanText(row.awayRaw),
        },
      },
      streams: [],
    });
  }
  return fixtures;
}

function selectSocoliveFallbackFixtures(fixtures, limit = FALLBACK_LIMIT) {
  const list = Array.isArray(fixtures) ? fixtures : [];
  const allowListed = list.filter((row) => row.allowListed);
  const pool = allowListed.length ? allowListed : list;
  return pool
    .slice()
    .sort((a, b) => {
      if (Boolean(b.hot) !== Boolean(a.hot)) return Number(b.hot) - Number(a.hot);
      return String(a.kickoff).localeCompare(String(b.kickoff));
    })
    .slice(0, Math.max(1, Number(limit) || FALLBACK_LIMIT))
    .map((row) => {
      const { hot, allowListed, ...fixture } = row;
      return fixture;
    });
}

class SocoliveFixtureSource {
  constructor({ config, normalizer, browserManager } = {}) {
    this.name = 'socolive';
    this.normalizer = normalizer;
    this.browser = browserManager || null;
    this.settings = resolveSocoliveFixtureSettings(config);
  }

  async fetchListHtml(url) {
    try {
      const page = await axiosGetPage(url, {
        referer: `${this.settings.domain}/`,
        timeout: 25000,
        retries: 2,
      });
      const html = unwrapSocoliveListPayload(page.html);
      if (parseSocoliveListHtml(html, this.settings.domain).length) return html;
      logger.warn('Socolive fixture list axios returned no match cards', { url });
    } catch (err) {
      logger.warn('Socolive fixture list axios failed', {
        url,
        error: err.message || err.code || 'fetch failed',
      });
    }

    if (!this.browser) throw new Error(`Socolive fixture list unavailable: ${url}`);

    return runExclusivePuppeteerTask(async () => {
      const page = await this.browser.newPage();
      try {
        await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: this.browser.timeout || 45000,
        });
        await sleep(2500);
        const html = unwrapSocoliveListPayload(await page.content());
        if (!parseSocoliveListHtml(html, this.settings.domain).length) {
          throw new Error('Socolive fixture list had no match cards');
        }
        return html;
      } finally {
        await this.browser.safeClosePage(page);
      }
    });
  }

  async collectFixtures() {
    const rows = [];
    let failed = 0;
    for (const url of this.settings.urls) {
      try {
        const html = await this.fetchListHtml(url);
        rows.push(...parseSocoliveListHtml(html, this.settings.domain));
      } catch (err) {
        failed += 1;
        logger.warn('Socolive fixture page failed', { url, error: err.message });
      }
    }
    if (!rows.length && failed === this.settings.urls.length) {
      throw new Error('Socolive fixture lists failed');
    }
    const parsed = fixturesFromSocoliveRows(rows, this.normalizer, this.settings.domain);
    const selected = selectSocoliveFallbackFixtures(parsed);
    logger.info('Socolive fallback fixtures selected', {
      parsed: parsed.length,
      selected: selected.length,
      allowListed: parsed.filter((row) => row.allowListed).length,
    });
    return selected;
  }
}

module.exports = {
  SocoliveFixtureSource,
  resolveSocoliveFixtureSettings,
  unwrapSocoliveListPayload,
  parseSocoliveListHtml,
  fixturesFromSocoliveRows,
  selectSocoliveFallbackFixtures,
  FALLBACK_LIMIT,
};
