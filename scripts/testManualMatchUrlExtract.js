/**
 * SecondLive opens a manually entered Match URL and extracts the stream from that page.
 * Run: node scripts/testManualMatchUrlExtract.js
 */
const assert = require('assert');
const { DateTime } = require('luxon');
const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

const { StreamEngine } = require('../src/services/streamEngine');
const {
  applyAdminMatchUrl,
  getSourceMatchUrlState,
  sourceHasSavedMatchUrl,
} = require('../src/utils/matchUrlDiscovery');
const {
  applyAdminMatchDocToMatches,
  preserveDiscoveredFields,
  toAdminMatchDoc,
  upsertAdminEntry,
  emptyAdminMatchDoc,
} = require('../src/utils/adminMatch');
const { generateFlutterJson } = require('../src/services/jsonGenerator');
const { GenericStreamingSource } = require('../src/sources/genericStreamingSource');

let passed = 0;
function check(name, cond, detail) {
  assert.ok(cond, detail ? `${name} — ${detail}` : name);
  passed += 1;
  console.log(`  PASS  ${name}`);
}

class FakeValidator {
  async fastHealthCheckMany(streams) {
    return (streams || []).map((stream) => ({
      ...stream,
      active: true,
      validation: { ok: true, reason: 'ok' },
    }));
  }
  async validateMany(streams) {
    return this.fastHealthCheckMany(streams);
  }
  dedupeAndRank(streams) {
    return streams || [];
  }
}

function playable(source, referer) {
  return {
    url: `https://cdn.example/${source}.m3u8`,
    source,
    quality: 'HD',
    validation: { ok: true, state: 'OK' },
    active: true,
    headers: {
      'User-Agent': 'Mozilla/5.0',
      Referer: referer,
      Origin: referer.replace(/\/$/, ''),
    },
    streamHeaders: {
      'User-Agent': 'Mozilla/5.0',
      Referer: referer,
      Origin: referer.replace(/\/$/, ''),
    },
  };
}

function fixtureAt(minsUntilKick) {
  const kick = DateTime.now().setZone('Asia/Yangon').plus({ minutes: minsUntilKick });
  return {
    matchId: `manual-${minsUntilKick}`,
    homeTeam: 'Home',
    awayTeam: 'Away',
    kickoff: kick.toISO(),
    status: minsUntilKick <= 0 ? 'LIVE' : 'Scheduled',
    streams: [],
    sourcePages: {},
    matchUrlSearch: { sources: {}, slotsDone: {} },
    streamSearch: { sources: {}, slotsDone: {}, started: false, stopped: false },
  };
}

function siteSource(name, opened) {
  return {
    name,
    config: {
      name,
      enabled: true,
      playbackHeaders: { Referer: `https://${name}.example/` },
    },
    extractStreams: async (url) => {
      opened.push({ name, url });
      return [playable(name, `https://${name}.example/`)];
    },
    discoverMatchesForFixtures: async () => {
      throw new Error(`${name} must not search for a Match URL after a manual page is saved`);
    },
    discoverMatches: async () => {
      throw new Error(`${name} must not search for a Match URL after a manual page is saved`);
    },
  };
}

async function extractSavedPage(sourceName, page, minsUntilKick = 20) {
  const opened = [];
  let fixture = applyAdminMatchUrl(fixtureAt(minsUntilKick), sourceName, page);
  const engine = new StreamEngine({
    sources: [siteSource('cakhia', opened), siteSource('socolive', opened)],
    validator: new FakeValidator(),
  });
  const [out] = await engine.collectForFixtures([fixture], { force: true });
  return { opened, out, fixture };
}

async function main() {
  console.log('SecondLive manual Match URL extract');

  const cakhiaPage = 'https://cakhiazcl.tv/truc-tiep/manual-cakhia/';
  const cakhia = await extractSavedPage('cakhia', cakhiaPage);
  check(
    'Cakhia extract opens the manually entered page',
    cakhia.opened.length === 1 &&
      cakhia.opened[0].name === 'cakhia' &&
      cakhia.opened[0].url === cakhiaPage,
    JSON.stringify(cakhia.opened)
  );
  check(
    'Cakhia manual page saves the stream from that page',
    cakhia.out?.streamUrl === 'https://cdn.example/cakhia.m3u8'
  );

  const socolivePage = 'https://socolivezbc.tv/truc-tiep/manual-socolive/';
  const socolive = await extractSavedPage('socolive', socolivePage);
  check(
    'Socolive extract opens the manually entered page',
    socolive.opened.length === 1 &&
      socolive.opened[0].name === 'socolive' &&
      socolive.opened[0].url === socolivePage,
    JSON.stringify(socolive.opened)
  );
  check(
    'Socolive manual page saves the stream from that page',
    socolive.out?.streamUrl === 'https://cdn.example/socolive.m3u8'
  );

  const openedOther = [];
  const originalExtract = GenericStreamingSource.prototype.extractStreams;
  GenericStreamingSource.prototype.extractStreams = async function extractStub(url) {
    openedOther.push({ name: this.name, url });
    return [playable(this.name, 'https://player.example/')];
  };
  try {
    const otherPage = 'https://player.example/live/manual';
    const otherFixture = applyAdminMatchUrl(
      fixtureAt(20),
      'other:player.example',
      otherPage
    );
    const engine = new StreamEngine({
      sources: [siteSource('cakhia', openedOther), siteSource('socolive', openedOther)],
      validator: new FakeValidator(),
    });
    const [otherOut] = await engine.collectForFixtures([otherFixture], { force: true });
    check(
      'other-website extract opens the manually entered page',
      openedOther.length === 1 &&
        openedOther[0].name === 'other:player.example' &&
        openedOther[0].url === otherPage,
      JSON.stringify(openedOther)
    );
    check(
      'other-website manual page saves the stream from that page',
      otherOut?.streamUrl === 'https://cdn.example/other:player.example.m3u8'
    );
  } finally {
    GenericStreamingSource.prototype.extractStreams = originalExtract;
  }

  const dropped = {
    ...fixtureAt(20),
    matchId: 'manual-aggregate',
    matchUrl: cakhiaPage,
    matchUrlSource: 'cakhia',
    matchUrlStatus: 'MATCH_URL_CONFIRMED',
    adminManual: { matchUrl: cakhiaPage, streamUrl: '', source: 'cakhia' },
  };
  check(
    'dropped per-source row still counts as a saved manual page',
    sourceHasSavedMatchUrl(getSourceMatchUrlState(dropped, 'cakhia')) &&
      getSourceMatchUrlState(dropped, 'cakhia').matchUrl === cakhiaPage
  );
  const openedDropped = [];
  const droppedEngine = new StreamEngine({
    sources: [siteSource('cakhia', openedDropped), siteSource('socolive', openedDropped)],
    validator: new FakeValidator(),
  });
  check(
    'manual page inside the extract window is eligible',
    droppedEngine.shouldExtractStreams(dropped, { force: true }) === true &&
      droppedEngine.lateUrlExtractCatchup(dropped) === true
  );
  const [droppedOut] = await droppedEngine.collectForFixtures([dropped], { force: true });
  check(
    'extract opens a manual Match URL that lost its per-source row',
    openedDropped.some((row) => row.url === cakhiaPage),
    JSON.stringify(openedDropped)
  );
  check(
    'stream is saved from that restored manual page',
    droppedOut?.streamUrl === 'https://cdn.example/cakhia.m3u8'
  );

  const early = applyAdminMatchUrl(fixtureAt(60), 'cakhia', cakhiaPage);
  const earlyEngine = new StreamEngine({
    sources: [siteSource('cakhia', []), siteSource('socolive', [])],
    validator: new FakeValidator(),
  });
  check(
    'manual page saved before −45 waits for the extract window',
    earlyEngine.shouldExtractStreams(early, { force: true }) === false
  );

  const fullDoc = toAdminMatchDoc({
    matches: [
      {
        ...fixtureAt(20),
        matchId: 'manual-keep',
        homeTeam: 'Home',
        awayTeam: 'Away',
      },
    ],
  });
  const saved = upsertAdminEntry(fullDoc, {
    matchId: 'manual-keep',
    source: 'cakhia',
    matchUrl: cakhiaPage,
  });
  const published = generateFlutterJson([
    {
      ...saved.matches[0],
      matchId: 'manual-keep',
    },
  ]);
  const kept = preserveDiscoveredFields(saved, published);
  check(
    'republish keeps the admin Match URL marker',
    kept.matches[0].adminManual?.matchUrl === cakhiaPage
  );

  const scraped = {
    ...fixtureAt(20),
    matchId: 'manual-keep',
    matchUrl: null,
    sourcePages: {},
    matchUrlSearch: { sources: {} },
  };
  const restored = applyAdminMatchDocToMatches(
    [scraped],
    toAdminMatchDoc({
      matches: [
        {
          ...published.matches[0],
          matchId: 'manual-keep',
          homeTeam: 'Home',
          matchUrlSearch: {
            sources: {
              cakhia: {
                matchUrl: cakhiaPage,
                status: 'MATCH_URL_CONFIRMED',
                manual: true,
              },
            },
          },
        },
      ],
    })
  )[0];
  check(
    'a published manual Match URL is applied again on the next scrape',
    restored.matchUrl === cakhiaPage &&
      getSourceMatchUrlState(restored, 'cakhia').manual === true
  );

  console.log(`\n${passed} passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
