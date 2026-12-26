/**
 * Isolated checks for Results overwrite, public Matches URLs, lock/hold recovery,
 * hung-job fencing, and MainLive disconnect ownership.
 * No Chrome, scrapers, GitHub, or runtime data writes.
 * Run: node scripts/testHighRiskAuditFixes.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { DateTime } = require('luxon');

const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

const { CacheService } = require('../src/services/cacheService');
const { createResultsPipeline } = require('../src/services/results/resultsPipeline');
const { createApp } = require('../src/app');
const { Pipeline } = require('../src/services/pipeline');
const { PuppeteerManager } = require('../src/browser/puppeteerManager');
const {
  protectPublicMatchesPayload,
  publicPayloadHasPlaintextStream,
  decryptStreamUrl,
  parseStreamUrlKey,
} = require('../src/utils/streamUrlCrypto');
const { guardTestPipeline, assertRealJobsBlocked } = require('./testPipelineGuard');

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
    'data/delivery/mainlive.json',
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

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function getJson(server, urlPath, headers = {}) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(body);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, json, body });
      });
    });
    req.on('error', reject);
  });
}

const NOW = DateTime.fromISO('2026-10-21T08:00:00.000+06:30', { setZone: true });
const SAVED_RESULTS = {
  timezone: 'Asia/Yangon',
  count: 1,
  results: [
    {
      id: 'saved',
      date: '2026-10-20',
      homeTeam: 'Home',
      awayTeam: 'Away',
      homeScore: 1,
      awayScore: 0,
      status: 'FT',
      kickoff: '2026-10-20T12:00:00.000Z',
    },
  ],
};
const FRESH_ROW = {
  id: 'fresh',
  date: '2026-10-21',
  homeTeam: 'Fresh Home',
  awayTeam: 'Fresh Away',
  homeScore: 2,
  awayScore: 2,
  status: 'FT',
  kickoff: '2026-10-21T10:00:00.000Z',
};

async function runResultsCase({ previous, rows, allowEmpty = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'results-guard-'));
  const cache = new CacheService(dir);
  if (previous) cache.saveDeliveryBundle({ results: previous });
  const uploads = [];
  const pipeline = createResultsPipeline({
    env: { RESULTS_STATE_PATH: path.join(dir, 'status.json') },
    cache,
    github: {
      paths: { results: 'results.json' },
      uploadJsonIfChanged: async (_file, payload, opts) => {
        uploads.push({ payload, opts });
        return { uploaded: false, reason: 'test_double' };
      },
    },
    resolvePage: async (page) => page,
    fetchDay: async () => rows,
  });
  const result = await pipeline.run({ now: NOW, allowEmpty });
  const saved = cache.getDelivery('results');
  fs.rmSync(dir, { recursive: true, force: true });
  return { result, saved, uploads };
}

async function main() {
  const before = runtimeSnapshot();
  const previousKey = process.env.STREAM_URL_ENCRYPTION_KEY;

  console.log('\n=== Results empty overwrite ===');
  const emptyKept = await runResultsCase({ previous: SAVED_RESULTS, rows: [] });
  assert(
    'empty scrape keeps previous results',
    emptyKept.result.reason === 'empty_keep_previous' &&
      emptyKept.saved?.results?.[0]?.id === 'saved' &&
      emptyKept.uploads.length === 0
  );

  const malformed = await runResultsCase({ previous: SAVED_RESULTS, rows: null });
  assert(
    'malformed scrape keeps previous results',
    malformed.result.ok === false && malformed.saved?.results?.[0]?.id === 'saved'
  );

  const valid = await runResultsCase({ previous: SAVED_RESULTS, rows: [FRESH_ROW] });
  assert(
    'valid scrape replaces results',
    valid.result.ok === true && valid.saved?.results?.[0]?.id === 'fresh' && valid.uploads[0]?.opts?.allowEmpty === false
  );

  const cleanup = await runResultsCase({ previous: SAVED_RESULTS, rows: [], allowEmpty: true });
  assert(
    'intentional cleanup can publish empty results',
    cleanup.result.ok === true &&
      Array.isArray(cleanup.saved?.results) &&
      cleanup.saved.results.length === 0 &&
      cleanup.uploads[0]?.opts?.allowEmpty === true
  );

  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'results-cache-'));
  const guardCache = new CacheService(cacheDir);
  guardCache.saveDeliveryBundle({ results: SAVED_RESULTS });
  guardCache.saveDeliveryBundle({ results: { count: 0, results: [] } });
  assert(
    'cache refuses empty Results overwrite',
    guardCache.getDelivery('results')?.results?.[0]?.id === 'saved'
  );
  guardCache.saveDeliveryBundle({ results: { count: 0, results: [] } }, { allowEmptyResults: true });
  assert(
    'cache allows explicit empty Results cleanup',
    Array.isArray(guardCache.getDelivery('results')?.results) &&
      guardCache.getDelivery('results').results.length === 0
  );
  fs.rmSync(cacheDir, { recursive: true, force: true });

  console.log('\n=== Public Matches URLs ===');
  const plainUrl = 'https://cdn.example/live/stream.m3u8';
  const current = {
    version: 1,
    generatedAt: '2026-10-21T08:00:00.000+06:30',
    timezone: 'Asia/Yangon',
    matchCount: 1,
    matchUrl: undefined,
    matches: [
      {
        matchId: 'm1',
        homeTeam: 'Home',
        awayTeam: 'Away',
        status: 'LIVE',
        matchUrl: 'https://source.example/match',
        streamUrl: plainUrl,
        streams: [{ source: 'cakhia', name: 'HD', url: plainUrl }],
      },
    ],
    highlights: [{ id: 'h1', m3u8: plainUrl }],
  };
  const cache = {
    getCurrent: () => current,
    getDelivery: () => null,
    getDeliveryBundle: () => ({}),
    getPrevious: () => null,
  };

  process.env.STREAM_URL_ENCRYPTION_KEY = '11'.repeat(32);
  const key = parseStreamUrlKey(process.env.STREAM_URL_ENCRYPTION_KEY);
  const encryptedApp = createApp({
    pipeline: {},
    cache,
    env: { API_KEY: '', ENABLE_PUBLIC_JSON: 'true' },
  });
  const encryptedServer = await listen(encryptedApp);
  const publicMatches = await getJson(encryptedServer, '/api/matches');
  const publicFlutter = await getJson(encryptedServer, '/flutter/matches.json');
  const encryptedUrl = publicMatches.json?.matches?.[0]?.streamUrl;
  assert('public /api/matches stays available', publicMatches.status === 200);
  assert(
    'public /api/matches keeps non-stream fields',
    publicMatches.json?.matches?.[0]?.matchId === 'm1' &&
      publicMatches.json?.matches?.[0]?.matchUrl === 'https://source.example/match' &&
      publicMatches.json?.matches?.[0]?.homeTeam === 'Home'
  );
  assert(
    'public /api/matches encrypts stream URLs',
    String(encryptedUrl || '').startsWith('ENC:v1:') &&
      publicPayloadHasPlaintextStream(publicMatches.json) === false &&
      decryptStreamUrl(encryptedUrl, key) === plainUrl
  );
  assert(
    'public Flutter fallback does not expose plaintext streams',
    publicFlutter.status === 200 && publicPayloadHasPlaintextStream(publicFlutter.json) === false
  );
  encryptedServer.close();

  delete process.env.STREAM_URL_ENCRYPTION_KEY;
  const missingApp = createApp({
    pipeline: {},
    cache,
    env: { API_KEY: '', ENABLE_PUBLIC_JSON: 'true' },
  });
  const missingServer = await listen(missingApp);
  const missingMatches = await getJson(missingServer, '/api/matches');
  assert(
    'missing encryption key redacts public stream URLs',
    missingMatches.status === 200 &&
      missingMatches.json?.matches?.[0]?.streamUrl == null &&
      missingMatches.json?.matches?.[0]?.streams?.[0]?.url == null &&
      missingMatches.json?.highlights?.[0]?.m3u8 == null &&
      publicPayloadHasPlaintextStream(missingMatches.json) === false &&
      !String(missingMatches.body).includes(plainUrl)
  );
  missingServer.close();

  const failedProtect = protectPublicMatchesPayload(current, null);
  assert(
    'encryption failure path does not return plaintext',
    failedProtect.matches[0].streamUrl == null && publicPayloadHasPlaintextStream(failedProtect) === false
  );

  console.log('\n=== Lock and Chrome hold recovery ===');
  const pipeline = new Pipeline({
    PIPELINE_MAX_RUN_MS: String(60 * 1000),
    PIPELINE_LOCK_GRACE_MS: '15000',
  });
  guardTestPipeline(pipeline);
  await assertRealJobsBlocked(pipeline);
  pipeline.browser.close = async () => true;
  pipeline.browser.closeIfIdle = async () => false;

  const orphanGate = pipeline._acquireHeavyJob('highlights');
  pipeline._highlightSince = 0;
  pipeline._heavyJobActive.highlights = false;
  pipeline.browser.releaseHold('highlights');
  pipeline._clearStuckJobLocks();
  assert(
    'orphan lock without owner resources is released with its hold',
    orphanGate.ok === true &&
      pipeline.highlightRunning === false &&
      pipeline.browser._holds.has('highlights') === false
  );

  pipeline._acquireHeavyJob('matches');
  pipeline.browser.holdBrowser('matches');
  pipeline._runningSince = 0;
  pipeline._clearStuckJobLocks();
  assert(
    'missing timestamp keeps an active Matches lock and hold',
    pipeline.running === true &&
      pipeline._runningSince > 0 &&
      pipeline.browser._holds.has('matches') === true
  );

  pipeline._acquireHeavyJob('mainLive', { allowMatchesOwner: true });
  assert(
    'nested MainLive can own Chrome under Matches',
    pipeline.mainLiveRunning === true &&
      pipeline.browser._holds.has('matches') &&
      pipeline.browser._holds.has('mainLive')
  );
  pipeline._mainLiveSince = 0;
  pipeline._clearStuckJobLocks();
  assert(
    'nested MainLive missing timestamp does not release Matches',
    pipeline.running === true &&
      pipeline.mainLiveRunning === true &&
      pipeline.browser._holds.has('matches') &&
      pipeline.browser._holds.has('mainLive')
  );
  pipeline._releaseHeavyJob('mainLive');
  assert(
    'releasing nested MainLive leaves the Matches hold',
    pipeline.mainLiveRunning === false &&
      pipeline.running === true &&
      pipeline.browser._holds.has('matches') &&
      pipeline.browser._holds.has('mainLive') === false
  );
  pipeline._releaseHeavyJob('matches');
  assert(
    'normal Matches cleanup releases flag and hold',
    pipeline.running === false && pipeline.browser._holds.has('matches') === false
  );

  pipeline._acquireHeavyJob('results');
  pipeline._resultsSince = Date.now() - 8 * 60 * 1000;
  pipeline._clearStuckJobLocks();
  assert(
    'stale active lock stays held after cancel',
    pipeline.resultsRunning === true &&
      pipeline._jobCancel?.results === true &&
      pipeline.browser._holds.has('results')
  );
  const blocked = pipeline._acquireHeavyJob('news');
  assert('hung Results still blocks another heavy job', blocked.ok === false && pipeline.newsRunning === false);

  pipeline._resultsSince = Date.now() - 8 * 60 * 1000;
  pipeline._clearStuckJobLocks();
  assert(
    'hung job is not released while the owner is still active',
    pipeline.resultsRunning === true && pipeline._heavyJobActive.results === true
  );
  pipeline._releaseHeavyJob('results');
  const afterCleanup = pipeline._acquireHeavyJob('news');
  assert(
    'queue recovers only after the owner releases',
    pipeline.resultsRunning === false && afterCleanup.ok === true && pipeline.newsRunning === true
  );
  pipeline._releaseHeavyJob('news');

  pipeline._acquireHeavyJob('highlights');
  pipeline._releaseHeavyJob('highlights');
  pipeline._releaseHeavyJob('highlights');
  assert(
    'double release does not disturb another job',
    pipeline.highlightRunning === false && pipeline.browser._holds.size === 0
  );

  console.log('\n=== MainLive disconnect ownership ===');
  const manager = new PuppeteerManager({ executablePath: process.execPath });
  let launched = 0;
  let killed = 0;
  const fakeBrowser = {
    isConnected: () => true,
    pages: async () => [],
    close: async () => {},
    on: () => {},
    process: () => null,
  };
  manager.forceKillPid = () => {
    killed += 1;
  };
  manager.launchBrowserProcess = async () => {
    launched += 1;
    manager.browser = fakeBrowser;
    return fakeBrowser;
  };
  manager.browser = fakeBrowser;
  manager.browserPid = 4242;
  manager.holdBrowser('mainLive');
  manager.handleBrowserDisconnected();
  assert(
    'disconnect during MainLive keeps the hold and does not launch',
    manager.mainLiveOwnsBrowser() === true && manager.browser == null && launched === 0 && killed === 1
  );
  let launchBlocked = false;
  try {
    await manager.launch();
  } catch (err) {
    launchBlocked = err.code === 'CHROME_MAINLIVE_OWNED';
  }
  assert('replacement launch stays blocked while MainLive owns the hold', launchBlocked && launched === 0);
  manager.releaseHold('mainLive');
  const relaunched = await manager.launch();
  assert(
    'launch succeeds after MainLive ownership is released',
    manager.mainLiveOwnsBrowser() === false && relaunched === fakeBrowser && launched === 1
  );

  if (previousKey == null) delete process.env.STREAM_URL_ENCRYPTION_KEY;
  else process.env.STREAM_URL_ENCRYPTION_KEY = previousKey;

  const after = runtimeSnapshot();
  for (const file of Object.keys(before)) {
    assert(`runtime file unchanged: ${file}`, before[file] === after[file]);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
