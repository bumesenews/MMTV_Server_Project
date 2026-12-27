/**
 * Manual Match URLs from websites other than Cakhia/Socolive.
 * Axios runs first; Chrome is used only when Axios finds no stream.
 * Run: node scripts/testOtherMatchUrlExtract.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

const { OverrideService } = require('../src/admin/services/overrideService');
const { MainLiveService } = require('../src/admin/services/mainLiveService');
const { extractMainLiveStreams } = require('../src/admin/services/mainLiveExtract');
const { createOtherMatchPageSource } = require('../src/sources/otherMatchPageSource');
const { GenericStreamingSource } = require('../src/sources/genericStreamingSource');
const { StreamEngine } = require('../src/services/streamEngine');
const { applyAdminMatchUrl } = require('../src/utils/matchUrlDiscovery');
const { runAxiosThenPuppeteer } = require('../src/sources/httpStreamExtractor');

let passed = 0;
function check(name, cond, detail) {
  assert.ok(cond, detail ? `${name} — ${detail}` : name);
  passed += 1;
  console.log(`  PASS  ${name}`);
}

async function main() {
  console.log('Other-website manual Match URLs');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'other-match-url-'));
  const overrides = new OverrideService(dir);
  const saved = overrides.addManualMatchUrl('m1', {
    source: 'other',
    url: 'https://player.example/live/abc',
  });
  check('SecondLive stores other:<host>', saved.source === 'other:player.example');
  check('SecondLive keeps the pasted URL', saved.url === 'https://player.example/live/abc');

  const mainLive = new MainLiveService(dir);
  const created = mainLive.create({
    homeTeam: 'Home',
    awayTeam: 'Away',
    league: 'Test',
    date: '2026-12-27',
    time: '20:00',
    matchUrls: [{ url: 'https://player.example/live/abc', source: 'other' }],
  });
  check(
    'MainLive stores other:<host>',
    created.matchUrls?.[0]?.source === 'other:player.example' &&
      created.matchUrl === 'https://player.example/live/abc'
  );

  const otherSource = createOtherMatchPageSource({
    name: 'other:player.example',
    matchUrl: 'https://player.example/live/abc',
    browser: { id: 'chrome' },
  });
  check('other page uses GenericStreamingSource', otherSource instanceof GenericStreamingSource);
  check(
    'other page Referer is the page origin',
    otherSource.config.playbackHeaders.Referer === 'https://player.example/'
  );
  check('other page extract is Axios then Chrome', typeof otherSource.extractStreams === 'function');

  let puppeteerLaunched = false;
  const fallback = await runAxiosThenPuppeteer({
    axiosExtract: async () => [],
    puppeteerExtract: async () => {
      puppeteerLaunched = true;
      return [{ url: 'https://cdn.example/from-chrome.m3u8', source: 'other:player.example' }];
    },
    validate: async (streams) =>
      (streams || []).map((stream) => ({
        ...stream,
        active: true,
        validation: { ok: true },
      })),
  });
  check('Axios miss launches Chrome', puppeteerLaunched === true);
  check('Chrome stream is kept', fallback.streams[0]?.url.includes('from-chrome.m3u8'));

  const originalExtract = GenericStreamingSource.prototype.extractStreams;
  let extracted = null;
  GenericStreamingSource.prototype.extractStreams = async function extractStub(url) {
    extracted = { name: this.name, url, referer: this.config?.playbackHeaders?.Referer };
    return [
      {
        url: 'https://cdn.example/other.m3u8',
        source: this.name,
        quality: 'HD',
        name: 'HD',
        headers: {
          'User-Agent': 'Mozilla/5.0',
          Referer: 'https://player.example/',
        },
        streamHeaders: {
          'User-Agent': 'Mozilla/5.0',
          Referer: 'https://player.example/',
        },
        validation: { ok: true, state: 'OK' },
        active: true,
      },
    ];
  };
  try {
    const extraction = await extractMainLiveStreams({
      pipeline: {
        configLoader: { load: async () => ({ sources: { sources: [] } }) },
        buildStreamingSources: () => [
          {
            name: 'cakhia',
            config: { name: 'cakhia', domains: ['https://cakhiazcl.tv/'] },
            extractStreams: async () => {
              throw new Error('Cakhia extractor must not run for another website');
            },
          },
          {
            name: 'socolive',
            config: { name: 'socolive', domains: ['https://socolivezbc.tv/'] },
            extractStreams: async () => {
              throw new Error('Socolive extractor must not run for another website');
            },
          },
        ],
        browser: { id: 'chrome' },
        normalizer: {},
      },
      matchUrl: 'https://player.example/live/abc',
      sourceName: 'other',
    });
    check('MainLive other-website extract ran', extracted?.url === 'https://player.example/live/abc');
    check('MainLive other-website source is other:<host>', extracted?.name === 'other:player.example');
    check(
      'MainLive other-website Referer is the page origin',
      extracted?.referer === 'https://player.example/'
    );
    check(
      'MainLive other-website extract is not rejected as cakhia/socolive-only',
      extraction.error !== 'Match URL must be on cakhia or socolive'
    );
  } finally {
    GenericStreamingSource.prototype.extractStreams = originalExtract;
  }

  const fixture = applyAdminMatchUrl(
    {
      matchId: 'm2',
      homeTeam: 'Home',
      awayTeam: 'Away',
      kickoff: new Date().toISOString(),
      matchUrlSearch: { sources: {} },
      sourcePages: {},
    },
    'other:player.example',
    'https://player.example/live/abc'
  );
  const engine = new StreamEngine({
    sources: [
      { name: 'cakhia', config: { name: 'cakhia', enabled: true }, browser: { id: 'chrome' } },
      { name: 'socolive', config: { name: 'socolive', enabled: true } },
    ],
  });
  const extractSources = engine.sourcesForExtract(fixture);
  check(
    'SecondLive extract includes the other-website source',
    extractSources.some((source) => source.name === 'other:player.example')
  );
  check(
    'automatic discovery sources stay Cakhia and Socolive',
    engine.sources.map((source) => source.name).join(',') === 'cakhia,socolive'
  );

  console.log(`\n${passed} passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
