/**
 * Socolive fixture fallback parser tests.
 * Run: node scripts/testSocoliveFixtures.js
 */
const { DateTime } = require('luxon');
const { Normalizer } = require('../src/utils/normalize');
const {
  unwrapSocoliveListPayload,
  parseSocoliveListHtml,
  fixturesFromSocoliveRows,
  selectSocoliveFallbackFixtures,
} = require('../src/sources/socoliveFixtures');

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

function card({ runtime, title, href, leagueAttr, leagueText, hot = '0' }) {
  return `<div class="grid-matches__item match-football-item" data-runtime="${runtime}" data-hot="${hot}" data-status="1">
    <a href="${href}" title="${title}"></a>
    <span class="text-ellipsis" data-attr="${leagueAttr}">${leagueText}</span>
  </div>`;
}

function run() {
  console.log('\n=== Socolive fixture fallback ===');
  const kickoff = DateTime.now().setZone('Asia/Yangon').plus({ days: 1 }).set({
    hour: 18,
    minute: 45,
    second: 0,
    millisecond: 0,
  });
  const runtime = Math.floor(kickoff.toUTC().toSeconds());
  const html = [
    card({
      runtime,
      title: 'Công An Hà Nội vs Bắc Ninh lúc 19:15 ngày 25/12/2026',
      href: '/truc-tiep/cong-an-ha-noi-vs-bac-ninh/',
      leagueAttr: 'VIE D1',
      leagueText: 'V.League 1',
      hot: '1',
    }),
    card({
      runtime,
      title: 'Hapoel Azor vs Kiryat Gat lúc 00:00 ngày 25/12/2026',
      href: '/truc-tiep/hapoel-azor-vs-kiryat-gat/',
      leagueAttr: 'ISR CUP',
      leagueText: 'Cúp Israel',
    }),
    card({
      runtime,
      title: 'Nữ Maccabi Holon FC vs Nữ Maccabi Hadera lúc 23:00 ngày 24/12/2026',
      href: '/truc-tiep/nu-maccabi-holon-vs-nu-maccabi-hadera/',
      leagueAttr: 'ISR W1',
      leagueText: 'Israel Women First National',
    }),
  ].join('\n');

  const payload = JSON.stringify({ success: true, data: { count: 3, htmls: [html] } });
  const unwrapped = unwrapSocoliveListPayload(payload);
  assert('unwraps Socolive list JSON into HTML cards', unwrapped.includes('grid-matches__item'));

  const rows = parseSocoliveListHtml(unwrapped, 'https://socoliveza.tv');
  assert('parses today/tomorrow cards from the list HTML', rows.length === 3);
  assert('keeps the Socolive match URL', /cong-an-ha-noi-vs-bac-ninh/.test(rows[0].matchUrl || ''));
  assert('reads the Unix kickoff from data-runtime', rows[0].runtime === runtime);

  const leagues = require('../config/leagues.json').allowedLeagues;
  const teams = require('../config/teams.json').teams || [];
  const normalizer = new Normalizer({ leagues, teams });
  const fixtures = fixturesFromSocoliveRows(rows, normalizer, 'https://socoliveza.tv');
  assert('drops women matches from the fallback set', fixtures.every((row) => !/nữ|women/i.test(row.homeTeam)));
  assert('keeps the V.League match', fixtures.some((row) => row.allowListed && /ha noi|hà nội/i.test(row.homeTeam)));

  const selected = selectSocoliveFallbackFixtures(fixtures);
  assert('prefers allow-listed Socolive matches when any exist', selected.length === 1);
  assert('marks the fallback fixture source as socolive', selected[0]?.source === 'socolive');
  assert('stores the Socolive page for stream extract', Boolean(selected[0]?.sourcePages?.socolive));
  assert('converts the kickoff into Asia/Yangon', selected[0]?.time === '18:45');

  const otherOnly = fixtures.filter((row) => !row.allowListed);
  const some = selectSocoliveFallbackFixtures(otherOnly, 12);
  assert('still returns some Socolive matches when none are allow-listed', some.length === 1);
}

run();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
