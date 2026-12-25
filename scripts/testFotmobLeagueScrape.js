/**
 * FotMob league-page scrape parser tests.
 * Run: node scripts/testFotmobLeagueScrape.js
 */
const { DateTime } = require('luxon');
const { Normalizer } = require('../src/utils/normalize');
const { FotMobSource } = require('../src/sources/fotmob');
const {
  extractNextData,
  parseLeagueFixtureHtml,
  pagesForAllowedLeagues,
  leagueFixtureUrl,
} = require('../src/sources/fotmobLeagueScrape');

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

function nextHtml(pageProps) {
  return `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps },
  })}</script></html>`;
}

function run() {
  console.log('\n=== FotMob league page scrape ===');

  const tomorrow = DateTime.now().setZone('Asia/Yangon').plus({ days: 1 }).set({
    hour: 18,
    minute: 45,
    second: 0,
    millisecond: 0,
  });
  const html = nextHtml({
    details: { id: 9088, name: 'V-League', country: 'VIE' },
    fixtures: {
      allMatches: [
        {
          id: '6095814',
          home: { name: 'Công An Hà Nội', id: '614354' },
          away: { name: 'Bac Ninh', id: '1801359' },
          status: {
            utcTime: tomorrow.toUTC().toISO(),
            started: false,
            finished: false,
          },
        },
      ],
    },
  });

  const next = extractNextData(html);
  assert('extracts __NEXT_DATA__ from league HTML', Boolean(next?.props?.pageProps?.fixtures));

  const parsed = parseLeagueFixtureHtml(html);
  assert('reads V-League matches from scraped HTML', parsed.matches.length === 1);
  assert('keeps FotMob match id from the page payload', parsed.matches[0].id === '6095814');

  const leagues = require('../config/leagues.json').allowedLeagues;
  const teams = require('../config/teams.json').teams || [];
  const normalizer = new Normalizer({ leagues, teams });
  const source = new FotMobSource({
    config: { domains: ['https://www.fotmob.com'] },
    normalizer,
  });
  const fixture = source.parseMatch(
    parsed.matches[0],
    'V.League 1 (Vietnam)',
    parsed.name,
    null,
    parsed.country,
    parsed.pageId
  );
  assert('converts a scraped page match into a today/tomorrow fixture', Boolean(fixture));
  assert('keeps scraped FotMob match id on the fixture', fixture?.fotmobId === '6095814');
  assert('uses the allow-list league name', fixture?.league === 'V.League 1 (Vietnam)');

  const pages = pagesForAllowedLeagues(normalizer.allowedLeagues);
  assert(
    'scrapes K League 1 from page 9080, not feed id 121',
    pages.some((page) => page.standardName === 'K League 1 (KOR D1)' && page.pageId === 9080)
  );
  assert(
    'scrapes Club Friendlies from page 489',
    pages.some((page) => page.standardName === 'Club Friendlies' && page.pageId === 489)
  );
  assert(
    'builds the public league fixtures URL',
    leagueFixtureUrl('https://www.fotmob.com', 47) ===
      'https://www.fotmob.com/leagues/47/fixtures'
  );

  const empty = parseLeagueFixtureHtml('<html><body>No data found</body></html>');
  assert('returns no matches when the page has neither NEXT_DATA nor fixture rows', empty.matches.length === 0);
}

run();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
