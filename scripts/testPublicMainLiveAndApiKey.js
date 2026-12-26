/**
 * Public MainLive read-time protection and API_KEY fail-closed checks.
 * In-memory cache and localhost HTTP only. No Chrome, scrapers, or GitHub.
 * Run: node scripts/testPublicMainLiveAndApiKey.js
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

const { createApp } = require('../src/app');
const { assertProductionEnv } = require('../src/utils/productionChecks');
const {
  protectPublicMatchesPayload,
  publicPayloadHasPlaintextStream,
  decryptStreamUrl,
  parseStreamUrlKey,
  encryptStreamUrl,
} = require('../src/utils/streamUrlCrypto');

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

const protectedFiles = [
  'data/current.json',
  'data/delivery/matches.json',
  'data/delivery/results.json',
  'data/schedule/morning-retry.json',
  'logs/combined.log',
  'logs/error.log',
  '.env',
  'config/sources.json',
];
const protectedBefore = protectedFiles.map((file) => hashFile(path.resolve(process.cwd(), file)));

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

function productionEnv(overrides = {}) {
  return {
    NODE_ENV: 'production',
    ADMIN_JWT_SECRET: 'local-test-admin-jwt-secret',
    ADMIN_PASSWORD: 'local-test-admin-password',
    API_KEY: 'local-test-api-key',
    ...overrides,
  };
}

async function main() {
  const previousKey = process.env.STREAM_URL_ENCRYPTION_KEY;
  const plainUrl = 'https://cdn.example/mainlive/stream.m3u8';
  const testKey = '22'.repeat(32);
  const parsedKey = parseStreamUrlKey(testKey);
  const encryptedUrl = encryptStreamUrl(plainUrl, parsedKey);

  const storedEncrypted = {
    version: 1,
    timezone: 'Asia/Yangon',
    matchCount: 1,
    meta: { feed: 'mainlive', source: 'admin' },
    matches: [
      {
        matchId: 'ml-enc',
        homeTeam: 'Home',
        awayTeam: 'Away',
        league: 'Cup',
        status: 'LIVE',
        embed: 'https://embed.example/player',
        streamUrl: encryptedUrl,
        streams: [{ source: 'manual', name: 'HD', url: encryptedUrl }],
      },
    ],
  };
  const storedPlain = {
    version: 1,
    timezone: 'Asia/Yangon',
    matchCount: 1,
    meta: { feed: 'mainlive', source: 'admin' },
    matches: [
      {
        matchId: 'ml-plain',
        homeTeam: 'Plain Home',
        awayTeam: 'Plain Away',
        league: 'Cup',
        status: 'LIVE',
        embed: 'https://embed.example/plain',
        streamUrl: plainUrl,
        streams: [{ source: 'manual', name: 'HD', url: plainUrl }],
      },
    ],
  };

  const cacheState = {
    mainlive: storedPlain,
    current: {
      matches: [{ matchId: 'm1', homeTeam: 'Home', streamUrl: plainUrl, streams: [{ url: plainUrl }] }],
    },
    previous: { matches: [] },
    delivery: { matches: { matches: [] }, mainlive: storedPlain },
  };
  const cache = {
    getDelivery: (feed) => (feed === 'mainlive' ? cacheState.mainlive : cacheState.delivery[feed] || null),
    getCurrent: () => cacheState.current,
    getPrevious: () => cacheState.previous,
    getDeliveryBundle: () => cacheState.delivery,
  };

  console.log('\n=== Public MainLive protection ===');
  process.env.STREAM_URL_ENCRYPTION_KEY = testKey;
  cacheState.mainlive = storedEncrypted;
  const encryptedApp = createApp({
    pipeline: {},
    cache,
    env: { API_KEY: 'local-test-api-key', ENABLE_PUBLIC_JSON: 'true' },
  });
  const encryptedServer = await listen(encryptedApp);
  const encryptedResponse = await getJson(encryptedServer, '/flutter/mainlive.json');
  assert(
    'existing encrypted MainLive URL is preserved',
    encryptedResponse.status === 200 &&
      encryptedResponse.json?.matches?.[0]?.streamUrl === encryptedUrl &&
      encryptedResponse.json?.matches?.[0]?.streams?.[0]?.url === encryptedUrl
  );
  assert(
    'unrelated MainLive fields stay present',
    encryptedResponse.json?.matches?.[0]?.matchId === 'ml-enc' &&
      encryptedResponse.json?.matches?.[0]?.embed === 'https://embed.example/player' &&
      encryptedResponse.json?.meta?.feed === 'mainlive'
  );
  encryptedServer.close();

  cacheState.mainlive = storedPlain;
  const plainApp = createApp({
    pipeline: {},
    cache,
    env: { API_KEY: 'local-test-api-key', ENABLE_PUBLIC_JSON: 'true' },
  });
  const plainServer = await listen(plainApp);
  const plainResponse = await getJson(plainServer, '/flutter/mainlive.json');
  const protectedUrl = plainResponse.json?.matches?.[0]?.streamUrl;
  assert(
    'stored plaintext MainLive URL is encrypted on the public response',
    plainResponse.status === 200 &&
      String(protectedUrl || '').startsWith('ENC:v1:') &&
      decryptStreamUrl(protectedUrl, parsedKey) === plainUrl &&
      publicPayloadHasPlaintextStream(plainResponse.json) === false &&
      !plainResponse.body.includes(plainUrl)
  );
  assert(
    'public MainLive response does not mutate the stored payload',
    storedPlain.matches[0].streamUrl === plainUrl &&
      storedPlain.matches[0].streams[0].url === plainUrl &&
      cacheState.mainlive === storedPlain
  );
  const keyedInternal = await getJson(plainServer, '/flutter/mainlive.json', {
    'x-api-key': 'local-test-api-key',
  });
  assert(
    'valid API key keeps internal MainLive access unchanged',
    keyedInternal.status === 200 && keyedInternal.json?.matches?.[0]?.streamUrl === plainUrl
  );
  plainServer.close();

  delete process.env.STREAM_URL_ENCRYPTION_KEY;
  const missingKeyApp = createApp({
    pipeline: {},
    cache,
    env: { API_KEY: 'local-test-api-key', ENABLE_PUBLIC_JSON: 'true' },
  });
  const missingKeyServer = await listen(missingKeyApp);
  const missingKeyResponse = await getJson(missingKeyServer, '/flutter/mainlive.json');
  assert(
    'missing encryption key redacts public MainLive stream URLs',
    missingKeyResponse.status === 200 &&
      missingKeyResponse.json?.matches?.[0]?.streamUrl == null &&
      missingKeyResponse.json?.matches?.[0]?.streams?.[0]?.url == null &&
      missingKeyResponse.json?.matches?.[0]?.embed === 'https://embed.example/plain' &&
      publicPayloadHasPlaintextStream(missingKeyResponse.json) === false &&
      !missingKeyResponse.body.includes(plainUrl)
  );
  missingKeyServer.close();

  const failedProtect = protectPublicMatchesPayload(storedPlain, Buffer.from('short'));
  assert(
    'encryption failure redacts MainLive playback URLs',
    failedProtect.matches[0].streamUrl == null &&
      failedProtect.matches[0].streams[0].url == null &&
      failedProtect.matches[0].homeTeam === 'Plain Home' &&
      publicPayloadHasPlaintextStream(failedProtect) === false
  );
  assert(
    'encryption failure does not mutate the stored MainLive payload',
    storedPlain.matches[0].streamUrl === plainUrl
  );

  console.log('\n=== API_KEY fail-closed behavior ===');
  let missingProduction = false;
  try {
    assertProductionEnv(productionEnv({ API_KEY: '' }));
  } catch (err) {
    missingProduction = /API_KEY/.test(err.message) && !String(err.message).includes('local-test-api-key');
  }
  assert('missing API_KEY is rejected in production', missingProduction);

  let placeholderProduction = false;
  try {
    assertProductionEnv(productionEnv({ API_KEY: 'YOUR_API_KEY' }));
  } catch (err) {
    placeholderProduction = /API_KEY/.test(err.message) && !String(err.message).includes('YOUR_API_KEY');
  }
  assert('placeholder API_KEY is rejected in production', placeholderProduction);

  let validProduction = true;
  try {
    assertProductionEnv(productionEnv());
  } catch {
    validProduction = false;
  }
  assert('valid API_KEY is accepted in production', validProduction);

  const closedApp = createApp({
    pipeline: {},
    cache,
    env: { API_KEY: '', ENABLE_PUBLIC_JSON: 'true', NODE_ENV: 'production' },
  });
  const closedServer = await listen(closedApp);
  const cacheCurrent = await getJson(closedServer, '/api/cache/current');
  const cachePrevious = await getJson(closedServer, '/api/cache/previous');
  const feeds = await getJson(closedServer, '/api/feeds');
  const feedMain = await getJson(closedServer, '/api/feeds/mainlive');
  const publicMatches = await getJson(closedServer, '/api/matches');
  const publicFlutterMatches = await getJson(closedServer, '/flutter/matches.json');
  assert('missing API_KEY rejects /api/cache/current', cacheCurrent.status === 401);
  assert('missing API_KEY rejects /api/cache/previous', cachePrevious.status === 401);
  assert('missing API_KEY rejects /api/feeds', feeds.status === 401);
  assert('missing API_KEY rejects /api/feeds/mainlive', feedMain.status === 401);
  assert(
    'public Matches stays accessible when ENABLE_PUBLIC_JSON=true',
    publicMatches.status === 200 && publicFlutterMatches.status === 200
  );
  closedServer.close();

  process.env.STREAM_URL_ENCRYPTION_KEY = testKey;
  const keyedApp = createApp({
    pipeline: {},
    cache,
    env: { API_KEY: 'local-test-api-key', ENABLE_PUBLIC_JSON: 'true' },
  });
  const keyedServer = await listen(keyedApp);
  const unauthorized = await getJson(keyedServer, '/api/cache/current');
  const authorized = await getJson(keyedServer, '/api/cache/current', {
    'x-api-key': 'local-test-api-key',
  });
  const publicAgain = await getJson(keyedServer, '/api/matches');
  assert('cache request without API key is unauthorized', unauthorized.status === 401);
  assert(
    'valid API key can read internal cache',
    authorized.status === 200 && authorized.json?.matches?.[0]?.matchId === 'm1'
  );
  assert(
    'public Matches remains accessible with ENABLE_PUBLIC_JSON=true',
    publicAgain.status === 200 && publicPayloadHasPlaintextStream(publicAgain.json) === false
  );
  keyedServer.close();

  if (previousKey == null) delete process.env.STREAM_URL_ENCRYPTION_KEY;
  else process.env.STREAM_URL_ENCRYPTION_KEY = previousKey;

  const protectedAfter = protectedFiles.map((file) => hashFile(path.resolve(process.cwd(), file)));
  assert(
    'protected files unchanged',
    protectedBefore.every((hash, index) => hash === protectedAfter[index])
  );

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
