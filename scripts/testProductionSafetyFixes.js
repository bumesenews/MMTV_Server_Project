/**
 * Isolated production-safety checks. No Chrome, scrapers, or runtime writes.
 * Run: node scripts/testProductionSafetyFixes.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;
if (!process.env.STREAM_URL_ENCRYPTION_KEY) process.env.STREAM_URL_ENCRYPTION_KEY = '0'.repeat(64);

const {
  playbackHeadersReady,
  playbackHeaderRules,
  isFlutterPublishableStream,
} = require('../src/utils/streamHeaders');
const { generateFlutterJson, toPublicMatch, toPublicMatchesPayload } = require('../src/services/jsonGenerator');
const { formatMatchesDelivery } = require('../src/services/deliveryFormats');
const { decryptMatchesList } = require('../src/utils/streamUrlCrypto');
const { resolveAutoClockStatus, hasValidStreamUrl } = require('../src/utils/autoLiveStatus');
const { Scheduler } = require('../src/services/scheduler');
const { mergeStreamLists } = require('../src/services/matchesSyncService');
const { MainLiveService } = require('../src/admin/services/mainLiveService');
const {
  PuppeteerManager,
  PuppeteerTaskQueue,
  getGlobalPuppeteerQueue,
  recoverHungExclusiveTask,
} = require('../src/browser/puppeteerManager');
const { settleTimedOutWork, withTimeout } = require('../src/utils/chromeGuard');
const { Pipeline } = require('../src/services/pipeline');
const { DateTime } = require('luxon');
const { guardTestPipeline, restoreIsolatedProductionJob, assertRealJobsBlocked } = require('./testPipelineGuard');
const { HighlightSource } = require('../src/sources/highlight');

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
    'data/current.json',
    'data/schedule/morning-retry.json',
    'data/delivery/matches.json',
    'data/delivery/mainlive.json',
    'data/delivery/highlight.json',
    'data/delivery/highlight1.json',
    'data/delivery/highlight2.json',
    'data/delivery/results.json',
    'logs/combined.log',
    'logs/error.log',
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

function liveMatch(streams, extra = {}) {
  return {
    matchId: extra.matchId || 'safety-match',
    homeTeam: 'Home',
    awayTeam: 'Away',
    kickoff: new Date().toISOString(),
    status: 'LIVE',
    streams,
    ...extra,
  };
}

function publishedUrls(payload) {
  return (payload.matches?.[0]?.streams || []).map((stream) => stream.url);
}

function makeMockPage(owner) {
  const page = {
    __taskOwner: owner,
    __slotHeld: true,
    closed: false,
    isClosed() {
      return this.closed;
    },
    once() {},
    async close() {
      this.closed = true;
    },
  };
  return page;
}

function reserveMockSlot(manager, page) {
  const slot = { held: true };
  manager._slots.add(slot);
  manager.openPages = manager._slots.size;
  page.__slot = slot;
  page.__slotHeld = true;
  return slot;
}

function attachMockBrowser(manager, pages) {
  let closed = 0;
  manager.browser = {
    isConnected: () => closed === 0,
    pages: async () => pages.filter((page) => !page.closed),
    close: async () => {
      closed += 1;
      for (const page of pages) page.closed = true;
    },
    newPage: async () => {
      throw new Error('mock newPage should be stubbed by the page-creation test');
    },
  };
  manager._mockClosed = () => closed;
  return manager;
}

function isolateHighlightPipeline(pipeline, { collect }) {
  const writes = { delivery: 0, generated: 0 };
  pipeline.hasLiveExtractDemand = () => false;
  pipeline.configLoader.load = async () => ({
    sources: {
      sources: [
        {
          name: 'highlight1',
          enabled: true,
          type: 'highlights',
          feed: 'highlight1',
          parser: 'timesoccer',
          domains: ['https://example.test'],
          collectTimeoutMs: 1000,
        },
      ],
    },
  });
  pipeline.configLoader.load.__testDouble = true;
  pipeline.cache.getDeliveryBundle = () => ({});
  pipeline.cache.getDelivery = () => null;
  pipeline.cache.getCurrent = () => null;
  pipeline.cache.saveDeliveryBundle = () => {
    writes.delivery += 1;
  };
  pipeline.cache.saveDeliveryBundle.__testDouble = true;
  pipeline.cache.saveGenerated = () => {
    writes.generated += 1;
  };
  pipeline.cache.saveGenerated.__testDouble = true;
  pipeline.github.uploadJsonIfChanged = async () => ({ uploaded: false, reason: 'unchanged' });
  pipeline.github.uploadJsonIfChanged.__testDouble = true;
  pipeline.github.uploadDeliveryBundle = async () => ({ uploaded: false, reason: 'unchanged' });
  pipeline.github.uploadDeliveryBundle.__testDouble = true;
  HighlightSource.prototype.collect = collect;
  HighlightSource.prototype.collect.__testDouble = true;
  restoreIsolatedProductionJob(pipeline, 'runHighlights');
  return writes;
}

async function highlightsRun({ duringPlayback = false, collect }) {
  const pipeline = new Pipeline({ PIPELINE_MAX_RUN_MS: '300000' });
  guardTestPipeline(pipeline);
  await assertRealJobsBlocked(pipeline);
  const originalCollect = HighlightSource.prototype.collect;
  const pages = duringPlayback
    ? [makeMockPage('playback'), makeMockPage('highlights')]
    : [makeMockPage('highlights')];
  attachMockBrowser(pipeline.browser, pages);
  pipeline.browser.openPages = pages.length;
  const writes = isolateHighlightPipeline(pipeline, { collect });
  try {
    if (duringPlayback) {
      pipeline.playbackRunning = true;
      pipeline._playbackSince = Date.now();
      pipeline.browser.holdBrowser('playback');
      pipeline.browser.beginBrowserTask('playback');
    }
    if (pipeline.runHighlights.__isolatedProduction !== true) {
      throw new Error('TEST_ISOLATION: production runHighlights was not restored');
    }
    const result = await pipeline.runHighlights({
      force: true,
      trackMorningFeed: false,
      fromPlaybackMonitor: duringPlayback,
    });
    return {
      result,
      writes,
      closed: pipeline.browser._mockClosed(),
      playbackPageOpen: pages[0].closed !== true,
      highlightsPageOpen: pages[pages.length - 1].closed !== true,
      playbackRunning: pipeline.playbackRunning,
      highlightRunning: pipeline.highlightRunning,
    };
  } finally {
    HighlightSource.prototype.collect = originalCollect;
  }
}

async function highlightsFailure({ duringPlayback }) {
  return highlightsRun({
    duringPlayback,
    collect: async () => {
      throw new Error('highlights boom');
    },
  });
}

async function main() {
  const before = runtimeSnapshot();

  console.log('\n=== Flutter playback headers ===');
  {
    const optional = {
      source: 'openfeed',
      url: 'https://cdn.example/optional.m3u8',
      quality: 'OPTIONAL',
      active: true,
      validation: { ok: true },
      headers: { ...completeHeaders },
      streamHeaders: { ...completeHeaders },
    };
    assert('cookie-optional source does not require Cookie', playbackHeaderRules(optional).cookie === false);
    assert('valid cookie-optional stream is publishable', isFlutterPublishableStream(optional));
    const optionalPayload = generateFlutterJson([liveMatch([optional])]);
    assert(
      'Flutter publishes a valid Cookie-optional stream',
      publishedUrls(optionalPayload).includes(optional.url)
    );

    const sourceConfigs = {
      cookiecdn: {
        name: 'cookiecdn',
        type: 'streaming',
        cookieRequired: true,
        playbackHeaders: {
          'User-Agent': completeHeaders['User-Agent'],
          Referer: completeHeaders.Referer,
        },
      },
      openfeed: {
        name: 'openfeed',
        type: 'streaming',
        playbackHeaders: {
          'User-Agent': completeHeaders['User-Agent'],
          Referer: completeHeaders.Referer,
        },
      },
    };
    const required = {
      source: 'cookiecdn',
      url: 'https://cdn.example/required.m3u8',
      quality: 'REQUIRED',
      active: true,
      validation: { ok: true },
      headers: { ...completeHeaders, Cookie: 'sid=required' },
      streamHeaders: { ...completeHeaders, Cookie: 'sid=required' },
    };
    assert('cookie-required rule is source-specific', playbackHeaderRules(required, sourceConfigs.cookiecdn).cookie === true);
    assert('valid cookie-required stream is ready', playbackHeadersReady(required));
    const requiredPayload = generateFlutterJson([liveMatch([required], { matchId: 'required' })], { sourceConfigs });
    assert(
      'Flutter publishes a valid Cookie-required stream',
      publishedUrls(requiredPayload).includes(required.url)
    );

    const missingCookie = {
      source: 'cookiecdn',
      url: 'https://cdn.example/missing-cookie.m3u8',
      quality: 'REQUIRED',
      active: true,
      validation: { ok: true },
      headers: { ...completeHeaders },
      streamHeaders: { ...completeHeaders },
    };
    assert(
      'cookie-required source config rejects a Cookie-less automatic stream',
      !isFlutterPublishableStream(missingCookie, sourceConfigs.cookiecdn)
    );
    const missingCookiePayload = generateFlutterJson(
      [liveMatch([missingCookie], { matchId: 'missing-cookie' })],
      { sourceConfigs }
    );
    assert(
      'Flutter does not publish a Cookie-required source without Cookie',
      publishedUrls(missingCookiePayload).length === 0
    );
    const optionalNoCookie = {
      ...optional,
      url: 'https://cdn.example/optional-no-cookie.m3u8',
    };
    const optionalNoCookiePayload = generateFlutterJson(
      [liveMatch([optionalNoCookie], { matchId: 'optional-no-cookie' })],
      { sourceConfigs }
    );
    assert(
      'Flutter publishes a Cookie-optional source without Cookie',
      publishedUrls(optionalNoCookiePayload).includes(optionalNoCookie.url)
    );
    const topLevelRequired = generateFlutterJson(
      [
        liveMatch([], {
          matchId: 'top-required',
          source: 'cookiecdn',
          streamUrl: 'https://cdn.example/top-required.m3u8',
          streamHeaders: { ...completeHeaders },
        }),
      ],
      { sourceConfigs }
    );
    assert(
      'top-level streamUrl uses the Cookie-required source rule',
      publishedUrls(topLevelRequired).length === 0
    );
    const sourcesDocRequired = generateFlutterJson(
      [liveMatch([missingCookie], { matchId: 'sources-doc' })],
      { sourcesDoc: { sources: [sourceConfigs.cookiecdn] } }
    );
    assert(
      'Matches publishing resolves Cookie rules from sourcesDoc',
      publishedUrls(sourcesDocRequired).length === 0
    );
    const publicRequired = toPublicMatch(liveMatch([missingCookie], { matchId: 'public-required' }), {
      sourceConfigs,
    });
    assert(
      'public Matches conversion uses the same Cookie-required source rule',
      (publicRequired.streams || []).length === 0
    );
    const blocked403 = {
      source: 'openfeed',
      url: 'https://cdn.example/blocked.m3u8',
      quality: 'HD',
      active: true,
      validation: { ok: false, state: 'HTTP_403', reason: 'HTTP_403' },
      headers: { Referer: completeHeaders.Referer },
      streamHeaders: { Referer: completeHeaders.Referer },
    };
    const blockedPayload = generateFlutterJson([liveMatch([blocked403], { matchId: 'blocked' })], { sourceConfigs });
    assert('HTTP 403 stream stays published', publishedUrls(blockedPayload).includes(blocked403.url));
    const publicBlocked = toPublicMatchesPayload(blockedPayload, { sourceConfigs });
    assert(
      'public conversion keeps the HTTP 403 stream',
      (publicBlocked.matches?.[0]?.streams || []).some((stream) => stream.url === blocked403.url)
    );
    const publicBlockedMatch = toPublicMatch(
      liveMatch([blocked403], { matchId: 'blocked-public', streamUrl: blocked403.url, streamHeaders: blocked403.headers }),
      { sourceConfigs }
    );
    assert(
      'extracted HTTP 403 stream survives public match conversion',
      publicBlockedMatch.streams?.[0]?.validationStatus === 'HTTP_403'
    );
    const delivered = formatMatchesDelivery(
      { matches: [publicBlockedMatch] },
      { sourceConfigs }
    );
    const restored = decryptMatchesList(delivered.matches || [])[0];
    assert(
      'delivery JSON keeps the HTTP 403 marker after deserialize',
      restored?.streams?.[0]?.validationStatus === 'HTTP_403'
    );
    const republished = generateFlutterJson([restored], { sourceConfigs });
    assert(
      'restored HTTP 403 match stays publishable',
      publishedUrls(republished).includes(blocked403.url) &&
        republished.matches[0].streams[0].validationStatus === 'HTTP_403'
    );
    const secondPublic = toPublicMatch(republished.matches[0], { sourceConfigs });
    const secondDelivery = formatMatchesDelivery({ matches: [secondPublic] }, { sourceConfigs });
    const secondRestored = decryptMatchesList(secondDelivery.matches || [])[0];
    const secondRepublish = generateFlutterJson([secondRestored], { sourceConfigs });
    assert(
      'HTTP 403 marker survives a second full conversion',
      secondRepublish.matches[0].streams[0]?.validationStatus === 'HTTP_403' &&
        publishedUrls(secondRepublish).includes(blocked403.url)
    );
    const ordinaryIncomplete = {
      source: 'openfeed',
      url: 'https://cdn.example/ordinary-incomplete.m3u8',
      quality: 'HD',
      active: true,
      validation: { ok: true, state: 'AVAILABLE' },
      headers: { Referer: completeHeaders.Referer },
      streamHeaders: { Referer: completeHeaders.Referer },
    };
    const mixedPayload = generateFlutterJson(
      [liveMatch([blocked403, ordinaryIncomplete], { matchId: 'mixed-403' })],
      { sourceConfigs }
    );
    const mixedPublic = toPublicMatch(mixedPayload.matches[0], { sourceConfigs });
    assert(
      'ordinary incomplete automatic stream is still rejected beside HTTP 403',
      !(mixedPublic.streams || []).some((stream) => stream.url === ordinaryIncomplete.url)
    );
    assert(
      'HTTP 403 exception does not spread to the ordinary stream',
      (mixedPublic.streams || []).some((stream) => stream.url === blocked403.url) &&
        (mixedPublic.streams || []).every((stream) => stream.url === blocked403.url)
    );
    const kickoff = Date.now() - 10 * 60 * 1000;
    const endedRepublish = generateFlutterJson(
      [
        liveMatch([optional], {
          matchId: 'ended-stream',
          kickoff: new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString(),
          status: 'LIVE',
          streamUrl: optional.url,
          streamHeaders: optional.headers,
        }),
      ],
      { sourceConfigs }
    );
    assert(
      'END match does not republish a previously valid stream',
      endedRepublish.matches[0].status === 'END' &&
        (endedRepublish.matches[0].streams || []).length === 0 &&
        !endedRepublish.matches[0].streamUrl
    );
    assert(
      '403-only match is not treated as a normal valid stream',
      hasValidStreamUrl({ streams: [blocked403], streamUrl: blocked403.url }) === false &&
        resolveAutoClockStatus(Math.floor(kickoff / 1000), Math.floor(Date.now() / 1000), {
          streams: publicBlockedMatch.streams,
          streamUrl: publicBlockedMatch.streamUrl,
        }, 60) !== 'LIVE'
    );

    const missingReferer = {
      ...optional,
      url: 'https://cdn.example/no-referer.m3u8',
      headers: { Origin: completeHeaders.Origin, 'User-Agent': completeHeaders['User-Agent'] },
      streamHeaders: { Origin: completeHeaders.Origin, 'User-Agent': completeHeaders['User-Agent'] },
    };
    const missingUa = {
      ...optional,
      url: 'https://cdn.example/no-ua.m3u8',
      headers: { Referer: completeHeaders.Referer, Origin: completeHeaders.Origin },
      streamHeaders: { Referer: completeHeaders.Referer, Origin: completeHeaders.Origin },
    };
    const missingRefererPayload = generateFlutterJson([liveMatch([missingReferer], { matchId: 'no-referer' })]);
    const missingUaPayload = generateFlutterJson([liveMatch([missingUa], { matchId: 'no-ua' })]);
    assert('missing required Referer is not published', publishedUrls(missingRefererPayload).length === 0);
    assert('missing required User-Agent is not published', publishedUrls(missingUaPayload).length === 0);
    const missingOrigin = {
      ...optional,
      url: 'https://cdn.example/no-origin.m3u8',
      headers: { Referer: 'not-a-url', 'User-Agent': completeHeaders['User-Agent'] },
      streamHeaders: { Referer: 'not-a-url', 'User-Agent': completeHeaders['User-Agent'] },
    };
    const missingOriginPayload = generateFlutterJson([liveMatch([missingOrigin], { matchId: 'no-origin' })]);
    assert('missing required Origin is not published', publishedUrls(missingOriginPayload).length === 0);

    const pending = {
      ...optional,
      url: 'https://cdn.example/pending.m3u8',
      headersPending: true,
    };
    const pendingPayload = generateFlutterJson([
      liveMatch([optional, pending], { matchId: 'pending', streamUrl: pending.url, streamHeaders: pending.headers }),
    ]);
    assert('headersPending stream is not published', !publishedUrls(pendingPayload).includes(pending.url));
    assert('valid stream stays published beside a pending stream', publishedUrls(pendingPayload).includes(optional.url));

    const incompleteTop = generateFlutterJson([
      liveMatch([optional], {
        matchId: 'top-level',
        streamUrl: 'https://cdn.example/incomplete-top.m3u8',
        streamHeaders: { Referer: 'https://player.example/' },
      }),
    ]);
    assert(
      'incomplete top-level streamUrl is not reinserted',
      !publishedUrls(incompleteTop).includes('https://cdn.example/incomplete-top.m3u8')
    );
    assert('valid listed stream survives incomplete top-level URL', publishedUrls(incompleteTop).includes(optional.url));

    const publicIncomplete = toPublicMatch(
      liveMatch([], {
        matchId: 'public-top',
        streamUrl: 'https://cdn.example/incomplete-top.m3u8',
        streamHeaders: { Referer: 'https://player.example/' },
      })
    );
    assert(
      'public delivery does not reinsert an incomplete top-level streamUrl',
      !(publicIncomplete.streams || []).some((stream) => stream.url.includes('incomplete-top'))
    );

    const kept = mergeStreamLists([optional], []);
    const keptPayload = generateFlutterJson([liveMatch(kept.streams, { matchId: 'kept' })]);
    assert(
      'failed or empty extraction keeps the previously published stream',
      publishedUrls(keptPayload).includes(optional.url)
    );

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mainlive-safety-'));
    const service = new MainLiveService(dir);
    service.store.write({
      matches: {
        ml1: {
          matchId: 'ml1',
          matchUrl: 'https://example.test/match',
          streams: [optional],
        },
      },
    });
    const deferred = service.applyExtractResult('ml1', {
      matchUrl: 'https://example.test/match',
      ok: false,
      deferred: true,
      preserveExisting: true,
      streams: [],
      error: 'HEADER_CAPTURE_DEFERRED',
    });
    assert(
      'deferred MainLive extraction preserves the existing published stream',
      deferred.streams[0]?.url === optional.url
    );
    const blockedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mainlive-403-'));
    const blockedService = new MainLiveService(blockedDir);
    blockedService.store.write({
      matches: {
        ml403: {
          matchId: 'ml403',
          matchUrl: 'https://example.test/blocked',
          kickoff: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
          status: 'PREPARING_STREAM',
          streams: [blocked403],
          streamUrl: blocked403.url,
          streamHeaders: blocked403.headers,
        },
      },
    });
    const blockedDelivery = blockedService.toDeliveryPayload();
    const blockedRestored = decryptMatchesList(blockedDelivery.matches || [])[0];
    assert(
      'MainLive delivery keeps the HTTP 403 marker',
      blockedRestored?.streams?.[0]?.validationStatus === 'HTTP_403'
    );
    assert(
      'MainLive Auto status does not treat a 403-only match as LIVE',
      blockedService.all().ml403?.status !== 'LIVE'
    );
    fs.rmSync(blockedDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('\n=== Chrome ownership ===');
  {
    const nested = await highlightsFailure({ duringPlayback: true });
    assert('Highlights failure during Playback does not close Chrome', nested.closed === 0);
    assert('Playback page stays open after nested Highlights failure', nested.playbackPageOpen === true);
    assert('Highlights-owned page is closed after nested Highlights failure', nested.highlightsPageOpen === false);
    assert('Playback still owns the slot after nested Highlights failure', nested.playbackRunning === true);
    assert('Highlights lock is released after nested failure', nested.highlightRunning === false);

    const alone = await highlightsFailure({ duringPlayback: false });
    assert('Highlights failure without another job closes Chrome', alone.closed >= 1);
    assert('Highlights lock is released after a solo failure', alone.highlightRunning === false);

    const today = DateTime.now().setZone('Asia/Yangon').toFormat('yyyy-MM-dd');
    const successCollect = async () => [
      {
        id: 'h1-mock',
        title: 'Home vs Away',
        url: 'https://example.test/h1-mock',
        match_date: today,
        m3u8: 'https://cdn.example/h1.m3u8',
        source: 'highlight1',
      },
    ];
    const nestedSuccess = await highlightsRun({ duringPlayback: true, collect: successCollect });
    assert('successful nested Highlights keeps Playback Chrome open', nestedSuccess.closed === 0);
    assert('successful nested Highlights releases only its own lock', nestedSuccess.highlightRunning === false && nestedSuccess.playbackRunning === true);
    assert('successful nested Highlights writes only through the cache double', nestedSuccess.writes.delivery === 1);

    const soloSuccess = await highlightsRun({ duringPlayback: false, collect: successCollect });
    assert('successful solo Highlights releases its lock', soloSuccess.highlightRunning === false);
    assert('successful solo Highlights closes Chrome after the job', soloSuccess.closed >= 1);
    assert('successful solo Highlights writes only through the cache double', soloSuccess.writes.delivery === 1);

    const cancelPipeline = new Pipeline({ PIPELINE_MAX_RUN_MS: '300000' });
    guardTestPipeline(cancelPipeline);
    await assertRealJobsBlocked(cancelPipeline);
    cancelPipeline.browser.holdBrowser('matches');
    cancelPipeline.browser.beginBrowserTask('matches');
    cancelPipeline.browser.beginBrowserTask('extract');
    const extractPage = makeMockPage(cancelPipeline.browser.pageOwner());
    const playbackOwned = makeMockPage('playback');
    const cancelPages = [extractPage, playbackOwned];
    attachMockBrowser(cancelPipeline.browser, cancelPages);
    reserveMockSlot(cancelPipeline.browser, extractPage);
    reserveMockSlot(cancelPipeline.browser, playbackOwned);
    cancelPipeline._requestJobCancel('pipeline');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert('Matches cancellation closes extract pages owned by the Matches job', extractPage.closed === true);
    assert('Matches cancellation leaves Playback-owned pages open', playbackOwned.closed !== true);
    cancelPipeline._requestJobCancel('pipeline');
    await cancelPipeline.browser.closeOpenPages({ owner: 'matches' });
    assert('repeated Matches cancellation does not close the Playback page', playbackOwned.closed !== true);
    assert('openPages counts reserved slots that are still held', cancelPipeline.browser.openPages === 1);

    const slotManager = new PuppeteerManager({ executablePath: '' });
    slotManager.applyPageDefaults = async () => {};
    slotManager.ensureBrowser = async () => slotManager.browser;
    slotManager.browser = {
      isConnected: () => true,
      newPage: async () => {
        throw new Error('page create failed');
      },
    };
    slotManager._taskEpoch = 0;
    let beforeSlotFailed = false;
    try {
      await slotManager.newPage();
    } catch (err) {
      beforeSlotFailed = err.code === 'CHROME_TASK_RETIRED';
    }
    assert('page creation failure before slot acquisition leaves openPages at 0', beforeSlotFailed && slotManager.openPages === 0);
    slotManager._taskEpoch = slotManager._epoch;
    let afterSlotFailed = false;
    try {
      await slotManager.newPage();
    } catch {
      afterSlotFailed = true;
    }
    assert('page creation failure after slot acquisition releases the slot', afterSlotFailed && slotManager.openPages === 0);

    let created = null;
    slotManager.browser.newPage = async () => {
      created = makeMockPage(null);
      created.once = (event, handler) => {
        created._close = handler;
      };
      created.close = async () => {
        created.closed = true;
        if (created._close) created._close();
      };
      return created;
    };
    slotManager.applyPageDefaults = async () => {
      throw new Error('defaults failed');
    };
    let afterCreateFailed = false;
    try {
      await slotManager.newPage();
    } catch {
      afterCreateFailed = true;
    }
    assert('page creation failure after the page exists releases the slot once', afterCreateFailed && slotManager.openPages === 0);
    slotManager.applyPageDefaults = async () => {};
    slotManager.beginBrowserTask('matches');
    const ownedPage = await slotManager.newPage();
    assert('newPage tags the page with the active job owner', ownedPage.__taskOwner === 'matches' && slotManager.openPages === 1);
    await slotManager.safeClosePage(ownedPage);
    assert('safeClosePage releases the owned page slot once', slotManager.openPages === 0);
    await slotManager.safeClosePage(created);
    assert('double cleanup does not drive openPages negative', slotManager.openPages === 0);

    const reserveManager = new PuppeteerManager({ executablePath: '', maxConcurrentPages: 2 });
    reserveManager.applyPageDefaults = async () => {};
    let finishCreate = null;
    const reserveBrowser = {
      isConnected: () => true,
      pages: async () => [],
      close: async () => {},
      newPage: () =>
        new Promise((resolve) => {
          finishCreate = () => {
            const page = makeMockPage(null);
            page.once = (event, handler) => {
              page._close = handler;
            };
            page.close = async () => {
              page.closed = true;
              if (page._close) page._close();
            };
            resolve(page);
          };
        }),
    };
    reserveManager.browser = reserveBrowser;
    reserveManager.ensureBrowser = async () => reserveBrowser;
    const pendingCreate = reserveManager.newPage();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert(
      'reserved slot is counted before the page is created',
      reserveManager.openPages === 1 && reserveManager.reservedSlotCount() === 1
    );
    finishCreate();
    const reservedPage = await pendingCreate;
    reserveManager.browser.pages = async () => {
      throw new Error('page list failed');
    };
    await reserveManager.closeOpenPages({ owner: 'matches' });
    assert('browser.pages failure keeps the reserved slot count', reserveManager.openPages === 1);
    reserveManager.browser.pages = async () => [reservedPage].filter((page) => !page.closed);
    await reserveManager.safeClosePage(reservedPage);
    assert('cleanup after a reserved page releases the slot once', reserveManager.openPages === 0);
    await reserveManager.safeClosePage(reservedPage);
    assert('repeated cleanup does not release the slot twice', reserveManager.openPages === 0);

    let creates = 0;
    reserveBrowser.newPage = async () => {
      creates += 1;
      if (creates === 1) throw new Error('Protocol error (Target.createTarget): Target closed');
      const page = makeMockPage(null);
      page.once = (event, handler) => {
        page._close = handler;
      };
      page.close = async () => {
        page.closed = true;
        if (page._close) page._close();
      };
      return page;
    };
    reserveManager.browser = reserveBrowser;
    const retried = await reserveManager.newPage();
    assert('page creation retry keeps exactly one reserved slot', creates === 2 && reserveManager.openPages === 1);
    await reserveManager.safeClosePage(retried);

    const concurrent = new PuppeteerManager({ executablePath: '', maxConcurrentPages: 2 });
    concurrent.maxConcurrentPages = 2;
    concurrent.applyPageDefaults = async () => {};
    concurrent.ensureBrowser = async () => concurrent.browser;
    concurrent.browser = {
      isConnected: () => true,
      newPage: async () => {
        const page = makeMockPage(null);
        page.once = () => {};
        return page;
      },
    };
    const [firstOwned, secondOwned] = await Promise.all([concurrent.newPage(), concurrent.newPage()]);
    assert(
      'two concurrent page requests reserve two independent slots',
      concurrent.openPages === 2 && firstOwned.__slot !== secondOwned.__slot
    );
    await concurrent.safeClosePage(firstOwned);
    await concurrent.safeClosePage(secondOwned);
    assert('concurrent slot cleanup returns the count to zero', concurrent.openPages === 0);

    const manager = new PuppeteerManager({ executablePath: '' });
    manager.holdBrowser('playback');
    manager.holdBrowser('highlights');
    let browserClosed = 0;
    manager.browser = {
      isConnected: () => true,
      pages: async () => manager._pages,
      close: async () => {
        browserClosed += 1;
      },
    };
    const playbackPage = {
      __slotHeld: true,
      __taskOwner: 'playback',
      isClosed: () => false,
      close: async () => {
        playbackPage.closed = true;
      },
    };
    const highlightPage = {
      __slotHeld: true,
      __taskOwner: 'highlights',
      isClosed: () => false,
      close: async () => {
        highlightPage.closed = true;
        highlightPage.__slotHeld = false;
      },
    };
    manager._pages = [playbackPage, highlightPage];
    manager.openPages = 2;
    const skipped = await manager.close();
    assert('cleanup does not close Chrome while another owner holds it', skipped === false && browserClosed === 0);
    const ownedOnly = new PuppeteerManager({ executablePath: '' });
    ownedOnly.holdBrowser('matches');
    let ownedClosed = 0;
    ownedOnly.browser = {
      isConnected: () => true,
      pages: async () => [],
      close: async () => {
        ownedClosed += 1;
      },
    };
    const ownedSkip = await ownedOnly.close();
    assert('active Matches owner prevents a normal browser close', ownedSkip === false && ownedClosed === 0);
    const scheduler = new Scheduler({
      monitoring: { domainMonitor: {} },
      browser: ownedOnly,
    });
    await scheduler.closeBrowserAfterProtocolError();
    assert('scheduler cleanup does not close Chrome while Matches owns it', ownedClosed === 0);
    const protocolPipeline = new Pipeline({ PIPELINE_MAX_RUN_MS: '300000' });
    guardTestPipeline(protocolPipeline);
    await assertRealJobsBlocked(protocolPipeline);
    protocolPipeline.browser.holdBrowser('matches');
    protocolPipeline.browser.holdBrowser('playback');
    let protocolClosed = 0;
    protocolPipeline.browser.browser = {
      isConnected: () => true,
      pages: async () => [],
      close: async () => {
        protocolClosed += 1;
      },
    };
    const protocolSkip = await protocolPipeline.browser.close({ owner: 'matches' });
    assert('protocol-error cleanup does not close Chrome while another owner is active', protocolSkip === false && protocolClosed === 0);
    const unauthorizedForce = await protocolPipeline.browser.close({ owner: 'matches', force: true, retire: true });
    assert(
      'force close is refused while another owner still holds Chrome',
      unauthorizedForce === false && protocolClosed === 0
    );
    const retired = await ownedOnly.close({ force: true, retire: true });
    assert('force close is allowed only on the authorized retirement path', retired === true && ownedClosed === 1);
    await manager.closeOpenPages({ owner: 'highlights' });
    assert('cleanup closes only the failing task page', highlightPage.closed === true && playbackPage.closed !== true);
    assert('other owner page stays open', manager._pages.includes(playbackPage));

    manager.releaseHold('highlights');
    manager.releaseHold('playback');
    const closedAfterRelease = await manager.close({ owner: 'playback' });
    assert('browser closes after the final owner releases it', closedAfterRelease === true && browserClosed === 1);

    const hungList = new PuppeteerManager({ executablePath: '' });
    hungList.holdBrowser('matches');
    let hungClosed = 0;
    hungList.browser = {
      isConnected: () => true,
      pages: () => new Promise(() => {}),
      close: async () => {
        hungClosed += 1;
      },
    };
    const hungStarted = Date.now();
    await hungList.closeOpenPages({ owner: 'matches' });
    assert(
      'hung Chrome page list is retired instead of blocking cleanup',
      hungClosed === 1 && Date.now() - hungStarted < 8000
    );
  }

  console.log('\n=== Puppeteer timeout and queue recovery ===');
  {
    const queue = new PuppeteerTaskQueue(1);
    let active = 0;
    let maxActive = 0;
    let releaseFirst = null;
    const first = queue.run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => {
        releaseFirst = resolve;
      });
      active -= 1;
      return 'first';
    });
    let timedOut = false;
    try {
      await withTimeout(first, 20, 'HEADER_CAPTURE_TIMEOUT');
    } catch (err) {
      timedOut = err.code === 'HEADER_CAPTURE_TIMEOUT';
    }
    assert('normal timeout fires', timedOut);
    const settled = await settleTimedOutWork(first, {
      cleanup: async () => releaseFirst(),
      settleMs: 500,
    });
    assert('normal timeout cleanup releases the task', settled === true);
    const second = await queue.run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      active -= 1;
      return 'second';
    });
    assert('next task runs after normal cleanup', second === 'second');
    assert('tasks do not overlap after normal cleanup', maxActive === 1);

    let releaseLate = null;
    const late = queue.run(
      () =>
        new Promise((resolve) => {
          releaseLate = resolve;
        })
    );
    let lateTimedOut = false;
    try {
      await withTimeout(late, 20, 'STREAM_EXTRACT_TIMEOUT');
    } catch (err) {
      lateTimedOut = err.code === 'STREAM_EXTRACT_TIMEOUT';
    }
    const lateSettled = await settleTimedOutWork(late, {
      cleanup: async () => releaseLate('late'),
      settleMs: 500,
    });
    assert('task that settles after timeout is cleaned up', lateTimedOut && lateSettled === true);

    const globalQueue = getGlobalPuppeteerQueue();
    const hung = globalQueue.run(() => new Promise(() => {}));
    hung.catch(() => {});
    let alive = true;
    let retired = 0;
    const browser = {
      canCloseBrowser: () => true,
      async retireUnusableBrowser() {
        retired += 1;
        alive = false;
        return true;
      },
      isBrowserProcessAlive: () => alive,
    };
    const recovery = await recoverHungExclusiveTask(browser, hung, { settleMs: 30 });
    assert('never-settling task retires the browser', retired === 1 && recovery.retired === true);
    assert('queue recovers after browser retirement', recovery.abandoned === true && globalQueue.active === 0);
    let overlap = 0;
    let maxOverlap = 0;
    const after = globalQueue.run(async () => {
      overlap += 1;
      maxOverlap = Math.max(maxOverlap, overlap);
      overlap -= 1;
      return 'recovered';
    });
    assert('next task runs after queue recovery', (await after) === 'recovered');
    assert('recovery does not overlap browser sessions', maxOverlap === 1);

    const blockedQueueTask = globalQueue.run(() => new Promise(() => {}));
    blockedQueueTask.catch(() => {});
    const stuckBrowser = {
      canCloseBrowser: () => true,
      async retireUnusableBrowser() {
        return false;
      },
      isBrowserProcessAlive: () => true,
    };
    const blocked = await recoverHungExclusiveTask(stuckBrowser, blockedQueueTask, { settleMs: 20 });
    assert('cleanup failure keeps ownership while the process is alive', blocked.blocked === true && blocked.abandoned === false);
    assert('queue stays blocked until the original owner is unusable', globalQueue.active === 1);
    stuckBrowser.isBrowserProcessAlive = () => false;
    stuckBrowser.retireUnusableBrowser = async () => true;
    const released = await recoverHungExclusiveTask(stuckBrowser, blockedQueueTask, { settleMs: 20 });
    assert('ownership is released after cleanup confirms the process is dead', released.abandoned === true);
    assert('queue is free after confirmed cleanup', globalQueue.active === 0);
  }

  const after = runtimeSnapshot();
  const changed = Object.keys(before).filter((file) => before[file] !== after[file]);
  assert('runtime data and logs were not modified', changed.length === 0, changed.join(', '));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
