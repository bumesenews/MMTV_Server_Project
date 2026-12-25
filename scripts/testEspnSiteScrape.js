/**
 * ESPN site scrape parser tests.
 * Run: node scripts/testEspnSiteScrape.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DateTime } = require('luxon');
const { Normalizer } = require('../src/utils/normalize');
const { EspnSource, fixturesFromScoreboard } = require('../src/sources/espn');
const {
  extractEspnFitt,
  parseEspnScoreboardHtml,
  apiEventFromScraped,
  espnScoreboardUrl,
  htmlHasEspnScoreboard,
  espnScoreboardReady,
} = require('../src/sources/espnSiteScrape');

let passed = 0;
let failed = 0;

function assert(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function fittHtml(scoreboard) {
  const payload = {
    page: {
      content: { scoreboard },
    },
  };
  return `<html><body><script>window['__espnfitt__']=${JSON.stringify(payload)};</script></body></html>`;
}

function run() {
  console.log('\n=== ESPN site scrape ===');

  const tomorrow = DateTime.now().setZone('Asia/Yangon').plus({ days: 1 }).set({
    hour: 19,
    minute: 0,
    second: 0,
    millisecond: 0,
  });

  const html = fittHtml({
    gmsByLeagueDate: tomorrow.toFormat('yyyyMMdd'),
    gmsByLeague: [
      {
        league: { slug: 'eng.1', name: 'English Premier League' },
        evts: [
          {
            id: '401878737',
            date: tomorrow.toUTC().toISO(),
            status: { state: 'pre', description: 'Scheduled' },
            competitors: [
              {
                id: '362',
                displayName: 'Aston Villa',
                logo: 'https://a.espncdn.com/i/teamlogos/soccer/500/362.png',
                isHome: true,
              },
              {
                id: '357',
                displayName: 'Leeds United',
                logo: 'https://a.espncdn.com/i/teamlogos/soccer/500/357.png',
                isHome: false,
              },
            ],
          },
        ],
      },
      {
        league: { slug: 'sco.1', name: 'Scottish Premiership' },
        evts: [
          {
            id: '1',
            date: tomorrow.toUTC().toISO(),
            competitors: [
              { id: '1', displayName: 'Celtic', isHome: true },
              { id: '2', displayName: 'Rangers', isHome: false },
            ],
          },
        ],
      },
    ],
  });

  assert('detects ESPN scoreboard HTML', htmlHasEspnScoreboard(html));
  assert('treats a scoreboard with fixtures as ready', espnScoreboardReady(html));
  const fitt = extractEspnFitt(html);
  assert('extracts window.__espnfitt__ JSON', Boolean(fitt?.page?.content?.scoreboard));

  const parsed = parseEspnScoreboardHtml(html);
  assert('parses scoreboard groups from page JSON', parsed.ok && parsed.groups.length === 2);
  assert('keeps the ESPN event id from the page payload', parsed.groups[0].events[0].id === '401878737');

  const mapped = apiEventFromScraped(parsed.groups[0].events[0]);
  assert(
    'maps isHome competitors onto home/away',
    mapped.competitions[0].competitors.find((row) => row.homeAway === 'home')?.team?.displayName ===
      'Aston Villa'
  );

  const leagues = require('../config/leagues.json').allowedLeagues;
  const teams = require('../config/teams.json').teams || [];
  const normalizer = new Normalizer({ leagues, teams });
  const source = new EspnSource({
    config: require('../config/sources.json').sources.find((row) => row.name === 'espn'),
    normalizer,
  });
  const fixtures = source.fixturesFromScrapedGroups(parsed.groups);
  assert('keeps the allow-listed Premier League fixture', fixtures.length === 1);
  assert('uses ESPN as the fixture source', fixtures[0]?.source === 'espn');
  assert('stores the ESPN event id', fixtures[0]?.espnEventId === '401878737');
  assert('normalizes the home team', /aston villa/i.test(fixtures[0]?.homeTeam || ''));
  assert(
    'builds the public scoreboard URL for a date',
    espnScoreboardUrl('20261226') === 'https://www.espn.com/soccer/scoreboard/_/date/20261226'
  );

  const empty = parseEspnScoreboardHtml(
    fittHtml({ evts: [], noGmeTxt: 'No games on this date.', gmsByLeagueDate: '20261224' })
  );
  assert('treats an empty ESPN scoreboard page as a successful scrape', empty.ok && empty.empty);
  assert(
    'does not treat a shell page as a finished scoreboard',
    !espnScoreboardReady('<html><body>scoreboard window[\'__espnfitt__\']={"page":{"content":{"scoreboard":{"gmsByLeague":[]}}}}</body></html>')
  );

  const apiEvent = {
    id: '401878737',
    date: tomorrow.toUTC().toISO(),
    competitions: [
      {
        status: { type: { state: 'pre' } },
        competitors: [
          { homeAway: 'home', team: { id: '362', displayName: 'Aston Villa' } },
          { homeAway: 'away', team: { id: '357', displayName: 'Leeds United' } },
        ],
      },
    ],
  };
  const fromApi = fixturesFromScoreboard(
    { events: [apiEvent] },
    { slug: 'eng.1', league: 'English Premier League', country: 'England' },
    normalizer
  );
  assert('API scoreboard mapping still works', fromApi.length === 1);

  const liveHtmlPath = path.join(os.tmpdir(), 'espn-scoreboard-epl.html');
  if (fs.existsSync(liveHtmlPath)) {
    const live = parseEspnScoreboardHtml(fs.readFileSync(liveHtmlPath, 'utf8'));
    const epl = live.groups.find((group) => group.slug === 'eng.1');
    assert('parses a saved ESPN Premier League scoreboard page', Boolean(epl?.events?.length));
    assert(
      'reads Aston Villa vs Leeds from the saved page',
      Boolean(
        epl?.events?.some((evt) =>
          (evt.competitors || []).some((team) => /aston villa/i.test(team.displayName || ''))
        )
      )
    );
  }
}

run();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
