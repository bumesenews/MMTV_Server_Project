const axios = require('axios');
const { DateTime } = require('luxon');
const { ZONE, nowYangon } = require('../../utils/time');

const SOURCE_PAGE = 'https://socolivezcq.tv/kqbd/';
const API_ROOT = 'https://fb-api.apiscoreflow.com/football/match/recent/';
const TEAM_LOGO_ROOT = 'https://imgts.sportpulseapiz.com/football/team/';
const LIVE_PAGE_TTL_MS = 10 * 60 * 1000;
const livePageCache = { from: null, to: null, at: 0 };

const STATUS_LABEL = {
  2: '1H',
  3: 'HT',
  4: '2H',
  5: 'ET',
  6: 'ET',
  7: 'Pen',
  8: 'FT',
};

function splitRows(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split('!!')
    .filter(Boolean)
    .map((row) => row.split('^'));
}

function listSetting(value, fallback) {
  if (Array.isArray(value)) {
    const items = value.map((item) => String(item || '').trim()).filter(Boolean);
    return items.length ? items : fallback;
  }
  if (typeof value === 'string') {
    const items = value.split(',').map((item) => item.trim()).filter(Boolean);
    return items.length ? items : fallback;
  }
  return fallback;
}

function resolveResultsSource(config = null) {
  const cfg = config && typeof config === 'object' ? config : {};
  // Pipeline passes the already-resolved { page, api } object back into fetch.
  // Keep that page. Falling through to SOURCE_PAGE sent the old host as Referer
  // and the score API answered 403.
  const page =
    String(cfg.paths?.page || cfg.page || (cfg.domains || [])[0] || SOURCE_PAGE).trim() || SOURCE_PAGE;
  let api = String(cfg.paths?.api || cfg.api || API_ROOT).trim() || API_ROOT;
  if (!api.endsWith('/')) api = `${api}/`;
  const logoTemplate = String(
    cfg.logoUrl || cfg.logoTemplate || `${TEAM_LOGO_ROOT}{id}/image/small`
  ).trim();
  return {
    page,
    api,
    logoTemplate,
    selectors: {
      card: listSetting(cfg.selectors?.card, ['.as-match']),
    },
    attrs: {
      href: listSetting(cfg.attrs?.href, ['href', 'data-href']),
      src: listSetting(cfg.attrs?.src, ['src', 'data-src']),
    },
  };
}

function teamLogoUrl(teamId, template) {
  const id = String(teamId || '').trim();
  if (!id) return null;
  const pattern = String(template || `${TEAM_LOGO_ROOT}{id}/image/small`);
  if (pattern.includes('{id}')) return pattern.split('{id}').join(encodeURIComponent(id));
  return `${pattern.replace(/\/$/, '')}/${encodeURIComponent(id)}/image/small`;
}

function parseResultsPayload(data, source = null) {
  const competitions = new Map();
  for (const row of splitRows(data?.competitions)) {
    if (row[0]) competitions.set(row[0], row[1] || row[2] || '');
  }

  const results = [];
  for (const row of splitRows(data?.matches)) {
    const statusId = Number(row[5]);
    const status = STATUS_LABEL[statusId];
    if (!status) continue;
    const homeTeam = String(row[7] || '').trim();
    const awayTeam = String(row[17] || '').trim();
    const logoTemplate = source?.logoTemplate;
    const homeLogo = teamLogoUrl(row[6], logoTemplate);
    const awayLogo = teamLogoUrl(row[16], logoTemplate);
    const homeScore = Number(row[8]);
    const awayScore = Number(row[18]);
    const kickoffSec = Number(row[1]);
    if (!homeTeam || !awayTeam) continue;
    if (!Number.isFinite(homeScore) || !Number.isFinite(awayScore)) continue;
    if (!Number.isFinite(kickoffSec)) continue;
    const kickoff = DateTime.fromSeconds(kickoffSec, { zone: 'utc' });
    if (!kickoff.isValid) continue;
    results.push({
      id: row[0],
      competition: competitions.get(row[3]) || '',
      homeTeam,
      awayTeam,
      homeLogo,
      awayLogo,
      homeScore,
      awayScore,
      status,
      kickoff: kickoff.toISO(),
      date: kickoff.setZone(ZONE).toISODate(),
    });
  }

  results.sort((a, b) => String(b.kickoff).localeCompare(String(a.kickoff)));
  return results;
}

function resultDates(now = null) {
  const today = (now && DateTime.isDateTime(now) ? now.setZone(ZONE) : nowYangon()).startOf('day');
  return [today.toISODate(), today.minus({ days: 1 }).toISODate()];
}

function resultsUserAgent(env = process.env) {
  return (
    env.USER_AGENT ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
  );
}

function responseFinalUrl(res, fallback) {
  const raw =
    res?.request?.res?.responseUrl ||
    res?.request?.responseURL ||
    res?.request?._redirectable?._currentUrl ||
    '';
  const value = String(raw || '').trim();
  if (!value) return fallback;
  try {
    return new URL(value).href;
  } catch {
    return fallback;
  }
}

/**
 * Socolive rotates the public host. The score API accepts the live /kqbd/
 * address as Referer and rejects a retired host with 403.
 */
async function resolveLiveResultsPage(pageUrl, env = process.env, { force = false } = {}) {
  const start = String(pageUrl || SOURCE_PAGE).trim() || SOURCE_PAGE;
  if (
    !force &&
    livePageCache.from === start &&
    livePageCache.to &&
    Date.now() - livePageCache.at < LIVE_PAGE_TTL_MS
  ) {
    return livePageCache.to;
  }
  try {
    const response = await axios.get(start, {
      timeout: Number(env.RESULTS_HTTP_TIMEOUT_MS || 20000),
      maxRedirects: 5,
      headers: {
        'User-Agent': resultsUserAgent(env),
        Accept: 'text/html,application/xhtml+xml',
      },
      validateStatus: (status) => status >= 200 && status < 400,
    });
    const live = responseFinalUrl(response, start);
    livePageCache.from = start;
    livePageCache.to = live;
    livePageCache.at = Date.now();
    return live;
  } catch {
    return start;
  }
}

function refererOrigin(referer) {
  try {
    return new URL(referer).origin;
  } catch {
    return undefined;
  }
}

async function requestResultsDay(date, env, source, referer) {
  const origin = refererOrigin(referer);
  return axios.get(`${source.api}${date}`, {
    timeout: Number(env.RESULTS_HTTP_TIMEOUT_MS || 20000),
    headers: {
      'User-Agent': resultsUserAgent(env),
      Accept: 'application/json',
      Referer: referer,
      ...(origin ? { Origin: origin } : {}),
    },
    validateStatus: () => true,
  });
}

async function fetchRecentResults(date, env = process.env, sourceConfig = null) {
  const source = resolveResultsSource(sourceConfig);
  let referer = await resolveLiveResultsPage(source.page, env);
  let response = await requestResultsDay(date, env, source, referer);
  if (response.status === 401 || response.status === 403) {
    referer = await resolveLiveResultsPage(source.page, env, { force: true });
    response = await requestResultsDay(date, env, source, referer);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status}`);
  }
  if (!response.data || response.data.code !== 0) {
    throw new Error(response.data?.message || 'results_api_error');
  }
  return parseResultsPayload(response.data.data, source);
}

function buildResultsDelivery(results, { generatedAt, source = SOURCE_PAGE } = {}) {
  const list = results || [];
  return {
    source,
    timezone: ZONE,
    generatedAt: generatedAt || nowYangon().toISO(),
    count: list.length,
    results: list,
  };
}

module.exports = {
  SOURCE_PAGE,
  API_ROOT,
  STATUS_LABEL,
  resolveResultsSource,
  resolveLiveResultsPage,
  teamLogoUrl,
  parseResultsPayload,
  resultDates,
  fetchRecentResults,
  buildResultsDelivery,
};
