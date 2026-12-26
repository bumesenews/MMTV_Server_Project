/**
 * MainLive HTTP 403 preservation and Chrome ownership.
 * Mocked rows and fake browser objects only.
 * Run: node scripts/testMainLive403AndChrome.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;
if (!process.env.STREAM_URL_ENCRYPTION_KEY) process.env.STREAM_URL_ENCRYPTION_KEY = '0'.repeat(64);

const { mapExtractedStream, extractMainLiveStreams } = require('../src/admin/services/mainLiveExtract');
const { MainLiveService } = require('../src/admin/services/mainLiveService');
const {
  isFlutterPublishableStream,
  isHttp403PlaybackStream,
  isGenuineHttp403PlaybackStream,
} = require('../src/utils/streamHeaders');
const { resolveMainLiveAutoStatus } = require('../src/admin/services/mainLiveStatus');
const { hasValidStreamUrl } = require('../src/utils/autoLiveStatus');
const { toPublicMatch } = require('../src/services/jsonGenerator');
const { formatMainLiveDelivery } = require('../src/services/deliveryFormats');
const { decryptMatchesList } = require('../src/utils/streamUrlCrypto');
const { PuppeteerManager } = require('../src/browser/puppeteerManager');
const { recoverHungExclusiveTask, getGlobalPuppeteerQueue } = require('../src/browser/puppeteerManager');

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

function hashFile(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

function runtimeSnapshot() {
  const files = [
    'data/schedule/morning-retry.json',
    'data/cache/fotmob-sign.json',
    'data/current.json',
    'data/delivery/matches.json',
    'data/delivery/results.json',
    'data/results/status.json',
    'logs/combined.log',
    'logs/error.log',
    '.env',
    'config/sources.json',
  ];
  const out = {};
  for (const file of files) out[file] = hashFile(path.resolve(process.cwd(), file));
  return out;
}

const completeHeaders = {
  Referer: 'https://player.example/',
  Origin: 'https://player.example',
  'User-Agent': 'Mozilla/5.0 Test',
};

function mapRow(raw) {
  return mapExtractedStream(raw, {
    sourceName: 'generic',
    matchUrl: 'https://player.example/match/live',
    sourceConfig: { name: 'generic' },
  });
}

function mockExtractPipeline(rows, sourceConfig = { name: 'generic' }) {
  return {
    configLoader: {
      load: async () => ({ sources: { sources: [] } }),
    },
    buildStreamingSources: () => [
      {
        name: sourceConfig.name || 'generic',
        config: sourceConfig,
        extractStreams: async () => rows,
      },
    ],
    browser: {},
    normalizer: {},
  };
}

function blocked403(extra = {}) {
  return {
    url: 'https://cdn.example/live/index.m3u8',
    source: 'generic',
    quality: 'HD',
    headers: extra.headers || {},
    streamHeaders: extra.headers || {},
    validation: {
      ok: false,
      state: 'HTTP_403',
      reason: 'HTTP_403',
      statusCode: 403,
    },
    ...extra,
  };
}

async function main() {
  const before = runtimeSnapshot();

  console.log('\n=== MainLive HTTP 403 mapping ===');
  const incomplete403 = mapRow(blocked403());
  assert(
    'HTTP 403 with incomplete headers survives MainLive mapping',
    incomplete403.validationStatus === 'HTTP_403' &&
      incomplete403.validationReason === 'HTTP_403' &&
      incomplete403.validation?.state === 'HTTP_403' &&
      incomplete403.validation?.reason === 'HTTP_403' &&
      isFlutterPublishableStream(
        {
          ...incomplete403,
          headers: {},
          streamHeaders: {},
        },
        {}
      )
  );

  const complete403 = mapRow(blocked403({ headers: completeHeaders, streamHeaders: completeHeaders }));
  assert(
    'HTTP 403 with complete headers keeps its marker',
    complete403.validationStatus === 'HTTP_403' &&
      complete403.validation?.state === 'HTTP_403' &&
      isHttp403PlaybackStream(complete403)
  );

  const unauthorizedExtract = await extractMainLiveStreams({
    pipeline: mockExtractPipeline([
      {
        url: 'https://cdn.example/live/unauthorized.m3u8',
        source: 'generic',
        quality: 'HD',
        headers: {},
        validation: { ok: true, state: 'HTTP_401', reason: 'HTTP_401', statusCode: 401 },
        validationStatus: 'HTTP_403',
        validationReason: 'HTTP_403',
      },
    ]),
    matchUrl: 'https://player.example/match/live',
    sourceName: 'generic',
  });
  assert(
    'HTTP 401 does not survive as an HTTP 403 MainLive stream',
    unauthorizedExtract.streams.length === 0 &&
      unauthorizedExtract.streams.every((stream) => stream.validationStatus !== 'HTTP_403')
  );

  const unauthorized = mapRow({
    url: 'https://cdn.example/live/index.m3u8',
    source: 'generic',
    quality: 'HD',
    headers: {},
    validation: { ok: false, state: 'HTTP_401', reason: 'HTTP_401', statusCode: 401 },
    validationStatus: 'HTTP_403',
    validationReason: 'HTTP_403',
  });
  assert(
    'HTTP 401 does not receive the HTTP 403 exception',
    unauthorized.validationStatus !== 'HTTP_403' &&
      unauthorized.validation?.state !== 'HTTP_403' &&
      !isGenuineHttp403PlaybackStream({
        ...unauthorized,
        validation: { ok: false, state: 'HTTP_401', reason: 'HTTP_401', statusCode: 401 },
      }) &&
      !isFlutterPublishableStream(
        { url: unauthorized.url, source: 'generic', headers: {}, validation: { ok: false, state: 'HTTP_401' } },
        {}
      )
  );

  const arbitrary = mapRow({
    url: 'https://cdn.example/live/index.m3u8',
    source: 'generic',
    quality: 'HD',
    headers: {},
    validationStatus: 'please-allow',
    validationReason: 'blocked',
  });
  assert(
    'arbitrary marker strings do not bypass MainLive validation',
    arbitrary.validationStatus !== 'HTTP_403' &&
      arbitrary.validation?.state !== 'HTTP_403' &&
      !isGenuineHttp403PlaybackStream(arbitrary) &&
      !isFlutterPublishableStream(
        {
          url: arbitrary.url,
          source: 'generic',
          headers: {},
          validationStatus: 'please-allow',
          validationReason: 'blocked',
        },
        {}
      )
  );

  const ordinaryRaw = {
    url: 'https://cdn.example/live/ordinary.m3u8',
    source: 'generic',
    quality: 'HD',
    headers: { Referer: 'https://player.example/' },
    streamHeaders: { Referer: 'https://player.example/' },
    validation: { ok: true, state: 'OK', reason: 'OK' },
  };
  const ordinaryExtract = await extractMainLiveStreams({
    pipeline: mockExtractPipeline([ordinaryRaw]),
    matchUrl: 'https://player.example/match/live',
    sourceName: 'generic',
  });
  const ordinaryMapped = mapRow(ordinaryRaw);
  assert(
    'ordinary incomplete automatic streams remain rejected after MainLive mapping',
    ordinaryExtract.streams.length === 0 &&
      ordinaryMapped.validationStatus !== 'HTTP_403' &&
      !ordinaryMapped.headers?.['User-Agent'] &&
      !isFlutterPublishableStream(ordinaryMapped, { name: 'generic' })
  );

  const capturedExtract = await extractMainLiveStreams({
    pipeline: mockExtractPipeline([
      {
        url: 'https://cdn.example/live/captured.m3u8',
        source: 'generic',
        quality: 'HD',
        headers: completeHeaders,
        streamHeaders: completeHeaders,
        validation: { ok: true, state: 'OK', reason: 'OK' },
      },
    ]),
    matchUrl: 'https://player.example/match/live',
    sourceName: 'generic',
  });
  assert(
    'a stream with genuine captured required headers remains publishable',
    capturedExtract.streams.length === 1 &&
      capturedExtract.streams[0].headers.Referer === completeHeaders.Referer &&
      capturedExtract.streams[0].headers['User-Agent'] === completeHeaders['User-Agent']
  );

  const sourceConfigExtract = await extractMainLiveStreams({
    pipeline: mockExtractPipeline(
      [
        {
          url: 'https://cdn.example/live/source.m3u8',
          source: 'club',
          quality: 'HD',
          headers: {},
          validation: { ok: true, state: 'OK', reason: 'OK' },
        },
      ],
      {
        name: 'club',
        playbackHeaders: {
          Referer: 'https://club.example/player/',
          Origin: 'https://club.example',
          'User-Agent': 'Mozilla/5.0 Club',
        },
      }
    ),
    matchUrl: 'https://club.example/match/live',
    sourceName: 'club',
  });
  assert(
    'explicit source-config headers follow the source contract',
    sourceConfigExtract.streams.length === 1 &&
      sourceConfigExtract.streams[0].headers.Referer === 'https://club.example/player/' &&
      sourceConfigExtract.streams[0].headers['User-Agent'] === 'Mozilla/5.0 Club'
  );

  const unrelatedExtract = await extractMainLiveStreams({
    pipeline: mockExtractPipeline(
      [
        {
          url: 'https://cdn.example/live/other.m3u8',
          source: 'xoilac',
          quality: 'HD',
          headers: {},
          validation: { ok: true, state: 'OK', reason: 'OK' },
        },
      ],
      { name: 'xoilac', domains: ['https://xoilac.example/'] }
    ),
    matchUrl: 'https://xoilac.example/match/live',
    sourceName: 'xoilac',
  });
  assert(
    'an unrelated source stays unpublished without captured headers',
    unrelatedExtract.streams.length === 0
  );

  const unrelated = mapExtractedStream(
    {
      url: 'https://cdn.example/live/other.m3u8',
      source: 'xoilac',
      headers: {},
      validation: { ok: true, state: 'OK', reason: 'OK' },
    },
    {
      sourceName: 'xoilac',
      matchUrl: 'https://xoilac.example/match/live',
      sourceConfig: { name: 'xoilac', domains: ['https://xoilac.example/'] },
    }
  );
  assert(
    'a non-Socolive source cannot receive a Socolive or Cakhia-specific Referer',
    unrelated.headers?.Referer !== 'https://ck.hexvaridstreamnode.com/' &&
      unrelated.headers?.Referer !== 'https://soco.textliveupdaterz.com/' &&
      unrelated.headers?.Origin !== 'https://ck.hexvaridstreamnode.com' &&
      unrelated.headers?.Origin !== 'https://soco.textliveupdaterz.com'
  );

  const manual = mapExtractedStream(
    { url: 'https://cdn.example/live/manual.m3u8', source: 'manual', headers: {} },
    { sourceName: 'manual', matchUrl: 'https://cdn.example/live/manual.m3u8', sourceConfig: {} }
  );
  assert(
    'manual streams remain unaffected',
    isFlutterPublishableStream(manual, {}) === true && manual.source === 'manual'
  );

  const blockedExtract = await extractMainLiveStreams({
    pipeline: mockExtractPipeline([blocked403()]),
    matchUrl: 'https://player.example/match/live',
    sourceName: 'generic',
  });
  assert(
    'genuine HTTP 403 still survives the MainLive extract path',
    blockedExtract.streams[0]?.validationStatus === 'HTTP_403' &&
      blockedExtract.streams[0]?.validationReason === 'HTTP_403'
  );

  const neighbor403 = mapRow(blocked403());
  const neighborOrdinary = mapRow({
    url: 'https://cdn.example/live/neighbor.m3u8',
    source: 'xoilac',
    quality: 'HD',
    headers: {},
    validation: { ok: true, state: 'OK', reason: 'OK' },
  });
  assert(
    'the 403 exception does not spread to neighboring streams',
    neighbor403.validationStatus === 'HTTP_403' &&
      neighborOrdinary.validationStatus !== 'HTTP_403' &&
      !isGenuineHttp403PlaybackStream(neighborOrdinary) &&
      !isFlutterPublishableStream(
        { url: neighborOrdinary.url, source: 'generic', headers: {} },
        {}
      )
  );

  console.log('\n=== MainLive status, publish, and delivery ===');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-403-'));
  const service = new MainLiveService(dir);
  const kickoff = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  const created = service.create({
    homeTeam: 'Blocked Home',
    awayTeam: 'Blocked Away',
    league: '403 League',
    kickoff,
    status: 'PREPARING_STREAM',
    statusLocked: false,
    matchUrl: 'https://player.example/match/live',
  });
  const stored = service.applyExtractResult(created.matchId, {
    ok: true,
    source: 'generic',
    matchUrl: 'https://player.example/match/live',
    streams: [incomplete403],
  });
  const auto = resolveMainLiveAutoStatus(stored, { nowSec: Math.floor(Date.now() / 1000) });
  assert('a 403-only MainLive match cannot become LIVE', auto !== 'LIVE' && hasValidStreamUrl(stored) === false);
  assert(
    '403-only top-level streamUrl is not treated as a valid stream',
    hasValidStreamUrl({
      streams: [],
      streamUrl: incomplete403.url,
      validationStatus: 'HTTP_403',
      validationReason: 'HTTP_403',
    }) === false
  );

  const publicOnce = toPublicMatch(stored);
  const publicTwice = toPublicMatch(publicOnce);
  assert(
    'repeated public conversion preserves the marker',
    publicOnce.streams?.[0]?.validationStatus === 'HTTP_403' &&
      publicTwice.streams?.[0]?.validationStatus === 'HTTP_403' &&
      publicTwice.streams?.[0]?.validationReason === 'HTTP_403'
  );

  const delivery = formatMainLiveDelivery({ matches: [publicOnce] });
  const restored = decryptMatchesList(delivery.matches || []);
  const restoredAgain = toPublicMatch(restored[0] || {});
  assert(
    'delivery serialization and restoration preserve the genuine 403 marker',
    restoredAgain.streams?.[0]?.validationStatus === 'HTTP_403' &&
      restoredAgain.streams?.[0]?.validationReason === 'HTTP_403'
  );

  const ended = toPublicMatch({ ...stored, status: 'END' });
  assert(
    'END matches do not republish stale streamUrl values',
    ended.streamUrl == null && Array.isArray(ended.streams) && ended.streams.length === 0
  );
  fs.rmSync(dir, { recursive: true, force: true });

  console.log('\n=== MainLive Chrome restart and retirement ===');
  const manager = new PuppeteerManager({ executablePath: '' });
  let closed = 0;
  let launched = 0;
  const fakeBrowser = {
    isConnected: () => true,
    pages: async () => [],
    close: async () => {
      closed += 1;
    },
    on: () => {},
    process: () => null,
  };
  manager.browser = fakeBrowser;
  manager.browserPid = null;
  manager.executablePath = process.execPath;
  manager.launchBrowserProcess = async () => {
    launched += 1;
    manager.browser = fakeBrowser;
    return fakeBrowser;
  };
  manager.holdBrowser('mainLive');
  let restartBlocked = false;
  try {
    await manager.restart({ force: true });
  } catch (err) {
    restartBlocked = err.code === 'CHROME_MAINLIVE_OWNED' && err.blocked === true;
  }
  assert(
    'restart is refused during active MainLive ownership',
    restartBlocked && closed === 0 && launched === 0 && manager.browser === fakeBrowser
  );
  manager.browser = { isConnected: () => false, pages: async () => [], close: async () => { closed += 1; } };
  let launchBlocked = false;
  let ensureBlocked = false;
  try {
    await manager.launch();
  } catch (err) {
    launchBlocked = err.code === 'CHROME_MAINLIVE_OWNED';
  }
  try {
    await manager.ensureBrowser();
  } catch (err) {
    ensureBlocked = err.code === 'CHROME_MAINLIVE_OWNED' && err.blocked === true;
  }
  assert(
    'disconnected browser with active MainLive hold does not launch a replacement',
    launchBlocked && launched === 0 && closed === 0
  );
  assert('active MainLive hold makes ensureBrowser return a safe blocked result', ensureBlocked && launched === 0);
  const disconnectedBrowser = manager.browser;
  const retiredWhileOwned = await manager.retireUnusableBrowser();
  assert(
    'retirement is refused during active MainLive ownership',
    retiredWhileOwned === false && closed === 0 && manager.browser === disconnectedBrowser
  );
  const forceClose = await manager.close({ owner: 'mainLive', force: true, retire: true });
  assert('force close is refused while MainLive owns Chrome', forceClose === false && closed === 0);

  const queue = getGlobalPuppeteerQueue();
  const hung = queue.run(() => new Promise(() => {}));
  hung.catch(() => {});
  const recovery = await recoverHungExclusiveTask(manager, hung, { settleMs: 20 });
  assert(
    'hung MainLive keeps the queue blocked and does not start a replacement browser',
    recovery.blocked === true && recovery.retired === false && launched === 0 && queue.active === 1
  );
  manager.isBrowserProcessAlive = () => false;
  manager.canRetireBrowser = () => true;
  manager.retireUnusableBrowser = async () => true;
  const released = await recoverHungExclusiveTask(manager, hung, { settleMs: 20 });
  assert('queue is released only after retirement is proven', released.abandoned === true && queue.active === 0);

  manager.releaseHold('mainLive');
  manager.browser = null;
  manager.canRetireBrowser = PuppeteerManager.prototype.canRetireBrowser.bind(manager);
  manager.retireUnusableBrowser = PuppeteerManager.prototype.retireUnusableBrowser.bind(manager);
  const launchedAfterRelease = await manager.ensureBrowser();
  assert(
    'MainLive release allows a normal launch',
    launched === 1 && launchedAfterRelease === fakeBrowser && manager.browser === fakeBrowser
  );
  const sameBrowser = await manager.ensureBrowser();
  assert('normal launch does not start a duplicate Chrome process', sameBrowser === fakeBrowser && launched === 1);

  const other = new PuppeteerManager({ executablePath: process.execPath });
  let otherRetired = 0;
  other.browser = {
    isConnected: () => true,
    pages: async () => [],
    close: async () => {
      otherRetired += 1;
    },
  };
  other.browserPid = null;
  other.holdBrowser('highlights');
  const otherCanRetire = other.canRetireBrowser();
  other.isBrowserProcessAlive = () => false;
  const otherRetiredOk = await other.retireUnusableBrowser();
  assert(
    'other jobs can still retire Chrome when MainLive does not own it',
    otherCanRetire === true && otherRetiredOk === true && otherRetired === 1
  );

  const after = runtimeSnapshot();
  const changed = Object.keys(before).filter((file) => before[file] !== after[file]);
  assert('runtime data, logs, and protected config were not modified', changed.length === 0, changed.join(', '));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
