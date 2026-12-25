/**
 * Parse public ESPN soccer scoreboard HTML.
 * Pages embed window['__espnfitt__'] with the same fixture rows the site API returns.
 */

const SCOREBOARD_BASE = 'https://www.espn.com/soccer/scoreboard';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function espnScoreboardUrl(dateKey, leagueSlug) {
  const date = String(dateKey || '').trim();
  const slug = String(leagueSlug || '').trim();
  if (slug) return `${SCOREBOARD_BASE}/_/date/${date}/league/${encodeURIComponent(slug)}`;
  return `${SCOREBOARD_BASE}/_/date/${date}`;
}

function htmlHasEspnScoreboard(html) {
  const text = String(html || '');
  if (text.length < 500) return false;
  if (text.includes("window['__espnfitt__']") && /scoreboard/i.test(text)) return true;
  if (/No games on this date/i.test(text)) return true;
  if (text.includes('ScoreboardScoreCell')) return true;
  return false;
}

function espnScoreboardReady(html) {
  const parsed = parseEspnScoreboardHtml(html);
  if (!parsed.ok) return false;
  if (parsed.groups.some((group) => group.events.length)) return true;
  return /No games on this date/i.test(String(html || ''));
}

function extractBalancedObject(text, start) {
  if (text[start] !== '{') return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function extractEspnFitt(html) {
  const text = String(html || '');
  const markers = ["window['__espnfitt__']=", 'window["__espnfitt__"]='];
  let idx = -1;
  let marker = '';
  for (const candidate of markers) {
    idx = text.indexOf(candidate);
    if (idx >= 0) {
      marker = candidate;
      break;
    }
  }
  if (idx < 0) return null;
  const jsonText = extractBalancedObject(text, idx + marker.length);
  if (!jsonText) return null;
  try {
    return JSON.parse(jsonText);
  } catch {
    return null;
  }
}

function competitorSide(row) {
  if (!row || typeof row !== 'object') return null;
  if (row.homeAway === 'home' || row.homeAway === 'away') return row.homeAway;
  if (row.isHome === true) return 'home';
  if (row.isHome === false) return 'away';
  return null;
}

function apiCompetitorFromScraped(row) {
  const side = competitorSide(row);
  const team = row?.team && typeof row.team === 'object' ? row.team : row;
  return {
    homeAway: side,
    team: {
      id: team?.id != null ? team.id : null,
      displayName: team?.displayName || team?.name || team?.shortDisplayName || '',
      name: team?.name || team?.displayName || '',
      logo: team?.logo || null,
    },
  };
}

function apiEventFromScraped(evt) {
  const competitors = (evt?.competitors || evt?.teams || []).map(apiCompetitorFromScraped);
  return {
    id: evt?.id != null ? evt.id : null,
    date: evt?.date || null,
    competitions: [
      {
        competitors,
        status: {
          type: evt?.status?.type || evt?.status || {},
        },
      },
    ],
  };
}

function groupsFromScoreboard(scoreboard) {
  if (!scoreboard || typeof scoreboard !== 'object') return [];
  if (Array.isArray(scoreboard.gmsByLeague) && scoreboard.gmsByLeague.length) {
    return scoreboard.gmsByLeague.map((group) => ({
      slug: String(group?.league?.slug || '').trim().toLowerCase(),
      name: String(group?.league?.name || group?.moduleHeader || '').trim(),
      events: Array.isArray(group?.evts) ? group.evts : [],
    }));
  }
  if (Array.isArray(scoreboard.evts)) {
    return [
      {
        slug: String(scoreboard?.league?.slug || '').trim().toLowerCase(),
        name: String(scoreboard?.league?.name || scoreboard?.pgeHding || '').trim(),
        events: scoreboard.evts,
      },
    ];
  }
  return [];
}

function parseEspnScoreboardHtml(html) {
  const text = String(html || '');
  const fitt = extractEspnFitt(text);
  const scoreboard = fitt?.page?.content?.scoreboard;
  if (scoreboard) {
    const groups = groupsFromScoreboard(scoreboard);
    const empty =
      groups.every((group) => !group.events.length) && /No games on this date/i.test(text);
    return {
      ok: true,
      empty,
      dateKey: String(scoreboard.gmsByLeagueDate || scoreboard?.calendarData?.date || ''),
      groups,
    };
  }
  if (/No games on this date/i.test(text)) {
    return { ok: true, empty: true, dateKey: '', groups: [] };
  }
  return { ok: false, empty: false, dateKey: '', groups: [] };
}

module.exports = {
  SCOREBOARD_BASE,
  sleep,
  espnScoreboardUrl,
  htmlHasEspnScoreboard,
  espnScoreboardReady,
  extractEspnFitt,
  apiEventFromScraped,
  parseEspnScoreboardHtml,
};
