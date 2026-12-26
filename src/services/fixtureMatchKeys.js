const { formatDate } = require('../utils/time');
const { teamMatchKey } = require('../utils/normalize');

function yangonDateFromMatch(match) {
  if (!match || typeof match !== 'object') return null;
  const fromKickoff = formatDate(match.kickoff);
  if (fromKickoff) return fromKickoff;
  const raw = String(match.date || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const display = raw.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (!display) return null;
  const day = display[1].padStart(2, '0');
  const month = display[2].padStart(2, '0');
  return `${display[3]}-${month}-${day}`;
}

function pairKey(homeTeam, awayTeam, normalizer) {
  const home = teamMatchKey(normalizer.normalizeTeam(homeTeam));
  const away = teamMatchKey(normalizer.normalizeTeam(awayTeam));
  if (!home || !away) return null;
  return [home, away].sort().join('|');
}

function fixtureKey(homeTeam, awayTeam, date, normalizer) {
  const day = String(date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const pair = pairKey(homeTeam, awayTeam, normalizer);
  if (!pair) return null;
  return `${day}|${pair}`;
}

module.exports = {
  yangonDateFromMatch,
  fixtureKey,
};
