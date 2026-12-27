/**
 * Low-RAM live extraction checks. No Chrome launch and no production process control.
 * Run: node scripts/testLowRamLivePipeline.js
 */
const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

const {
  playbackHeadersReady,
  reuseSavedPlaybackHeaders,
  streamsHaveRequiredPlaybackHeaders,
  streamsReadyWithoutBrowserCapture,
} = require('../src/utils/streamHeaders');
const {
  chromeMemoryDecision,
  withTimeout,
  headerCaptureTimeoutMs,
  settleTimedOutWork,
} = require('../src/utils/chromeGuard');
const { resolvePlayerWait } = require('../src/sources/baseStreamingSource');
const { PuppeteerTaskQueue } = require('../src/browser/puppeteerManager');
const { MainLiveService } = require('../src/admin/services/mainLiveService');
const { savedStreamsForPage } = require('../src/admin/services/mainLiveExtract');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  extractStreamsAxiosThenPuppeteer,
  runAxiosThenPuppeteer,
} = require('../src/sources/httpStreamExtractor');
const { mergeStreamLists } = require('../src/services/matchesSyncService');
const { Pipeline } = require('../src/services/pipeline');
const {
  guardTestPipeline,
  installMatchesGateDouble,
  installResultsGateDouble,
  assertRealJobsBlocked,
} = require('./testPipelineGuard');
const { DEFAULT_CRONS } = require('../src/utils/jobSchedule');
const { generateFlutterJson } = require('../src/services/jsonGenerator');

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

const validateOk = async (rows) =>
  (rows || []).map((row) => ({
    ...row,
    active: true,
    validation: { ok: true },
  }));

const readyStream = {
  url: 'https://cdn.example/live.m3u8',
  source: 'cakhia',
  active: true,
  validation: { ok: true },
  keepPlaybackHeaders: true,
  headers: {
    Referer: 'https://ck.example/',
    Origin: 'https://ck.example',
    'User-Agent': 'Mozilla/5.0',
    Cookie: 'sid=saved',
  },
};

function fakeBrowser(onOpen) {
  return {
    timeout: 5000,
    openPages: 0,
    async closeOpenPages() {},
    async safeClosePage() {},
    async newInterceptPage() {
      if (typeof onOpen === 'function') onOpen();
      throw new Error('chrome-opened');
    },
  };
}

async function main() {
  console.log('\n=== Saved headers skip Chrome ===');
  {
    let chromeOpened = 0;
    const streams = await extractStreamsAxiosThenPuppeteer({
      matchPageUrl: 'https://example.test/match',
      sourceName: 'cakhia',
      config: { name: 'cakhia' },
      browser: fakeBrowser(() => {
        chromeOpened += 1;
      }),
      capturePlaybackHeaders: true,
      validateStreams: validateOk,
      axiosExtract: async () => [readyStream],
      savedStreams: [readyStream],
    });
    assert('validated stream with saved headers stays playable', streams[0]?.url === readyStream.url);
    assert('saved cookie is kept', streams[0]?.headers?.Cookie === 'sid=saved');
    assert('Chrome was not opened', chromeOpened === 0);
    assert('headers are complete', streamsHaveRequiredPlaybackHeaders(streams));
  }

  console.log('\n=== Validated publishable stream skips Chrome ===');
  {
    let chromeOpened = 0;
    const publishable = {
      url: 'https://cdn.example/ready.m3u8',
      source: 'cakhia',
      active: true,
      validation: { ok: true },
      headers: {
        Referer: 'https://ck.example/',
        Origin: 'https://ck.example',
        'User-Agent': 'Mozilla/5.0',
      },
    };
    const streams = await extractStreamsAxiosThenPuppeteer({
      matchPageUrl: 'https://example.test/match',
      sourceName: 'cakhia',
      config: { name: 'cakhia' },
      browser: fakeBrowser(() => {
        chromeOpened += 1;
      }),
      capturePlaybackHeaders: true,
      validateStreams: validateOk,
      axiosExtract: async () => [publishable],
    });
    assert('validated Referer/UA/Origin stream stays playable', streams[0]?.url === publishable.url);
    assert(
      'cookie-optional validated stream does not open Chrome',
      chromeOpened === 0 && streamsReadyWithoutBrowserCapture(streams, { name: 'cakhia' })
    );
    assert('skipped capture is not left pending', streams[0]?.headersPending !== true);
  }

  console.log('\n=== Missing headers use Chrome ===');
  {
    let chromeOpened = 0;
    const bare = {
      url: 'https://cdn.example/bare.m3u8',
      source: 'cakhia',
      headers: { Referer: 'https://ck.example/' },
    };
    process.env.CHROME_HEADER_MIN_FREE_MB = '1';
    const streams = await extractStreamsAxiosThenPuppeteer({
      matchPageUrl: 'https://example.test/match',
      sourceName: 'cakhia',
      config: { name: 'cakhia' },
      browser: fakeBrowser(() => {
        chromeOpened += 1;
      }),
      capturePlaybackHeaders: true,
      validateStreams: validateOk,
      axiosExtract: async () => [bare],
    });
    delete process.env.CHROME_HEADER_MIN_FREE_MB;
    assert('missing playback headers open Chrome', chromeOpened === 1);
    assert('axios stream kept after Chrome failure', streams[0]?.url === bare.url);
    assert('failed header capture stays pending for retry', streams.headersPending === true);
  }

  console.log('\n=== Cookie-required source still uses Chrome ===');
  {
    let chromeOpened = 0;
    const noCookie = {
      url: 'https://cdn.example/cookie.m3u8',
      source: 'cookiecdn',
      headers: {
        Referer: 'https://ck.example/',
        Origin: 'https://ck.example',
        'User-Agent': 'Mozilla/5.0',
      },
    };
    process.env.CHROME_HEADER_MIN_FREE_MB = '1';
    const streams = await extractStreamsAxiosThenPuppeteer({
      matchPageUrl: 'https://example.test/match',
      sourceName: 'cookiecdn',
      config: { name: 'cookiecdn', cookieRequired: true },
      browser: fakeBrowser(() => {
        chromeOpened += 1;
      }),
      capturePlaybackHeaders: true,
      validateStreams: validateOk,
      axiosExtract: async () => [noCookie],
    });
    delete process.env.CHROME_HEADER_MIN_FREE_MB;
    assert('cookie-required stream still opens Chrome', chromeOpened === 1);
    assert('cookie-required capture failure stays pending', streams.headersPending === true);
  }

  console.log('\n=== Invalid axios stream keeps Puppeteer fallback ===');
  {
    let puppeteerLaunched = false;
    const result = await runAxiosThenPuppeteer({
      axiosExtract: async () => [{ url: 'https://cdn.example/bad.m3u8' }],
      puppeteerExtract: async () => {
        puppeteerLaunched = true;
        return [{ url: 'https://cdn.example/good.m3u8' }];
      },
      validate: async (rows) =>
        (rows || [])
          .filter((row) => String(row.url).includes('good'))
          .map((row) => ({ ...row, validation: { ok: true }, active: true })),
    });
    assert('invalid axios result falls back to Puppeteer', puppeteerLaunched === true);
    assert('fallback stream is the validated one', result.streams[0]?.url.includes('good.m3u8'));
  }

  console.log('\n=== Timeout cleanup ===');
  {
    let closed = false;
    const browser = {
      async closeOpenPages() {
        closed = true;
      },
    };
    let timedOut = false;
    try {
      await withTimeout(new Promise(() => {}), 20, 'HEADER_CAPTURE_TIMEOUT');
    } catch (err) {
      timedOut = err.code === 'HEADER_CAPTURE_TIMEOUT';
      await browser.closeOpenPages();
    }
    assert('hung work times out', timedOut);
    assert('timeout cleanup closes pages', closed);
  }

  console.log('\n=== Lock recovery and overlap ===');
  {
    const pipeline = new Pipeline({ PIPELINE_MAX_RUN_MS: '300000' });
    guardTestPipeline(pipeline);
    await assertRealJobsBlocked(pipeline);
    installMatchesGateDouble(pipeline);
    pipeline.expireStaleMatches = async () => ({ ok: true });
    pipeline.running = true;
    pipeline._runningSince = Date.now() - 10 * 60 * 1000;
    pipeline._clearStuckJobLocks();
    assert('active pipeline lock is not cleared', pipeline.running === true);
    assert('stale owner cancel is requested', pipeline._jobCancel?.pipeline === true);
    const second = await pipeline.run({ forceStreamCheck: false });
    assert(
      'second Matches cycle does not overlap',
      second?.reason === 'already_running' && pipeline.running === true
    );
    pipeline.running = false;
    pipeline._runningSince = 0;
  }

  console.log('\n=== Low memory defers optional Chrome ===');
  {
    process.env.CHROME_HEADER_MIN_FREE_MB = '1000000';
    const decision = chromeMemoryDecision({ optional: true });
    assert('optional Chrome is refused when free RAM is below the floor', decision.ok === false);
    let chromeOpened = 0;
    const bare = {
      url: 'https://cdn.example/need-cookie.m3u8',
      source: 'cakhia',
      headers: {
        Referer: 'https://ck.example/',
      },
    };
    const streams = await extractStreamsAxiosThenPuppeteer({
      matchPageUrl: 'https://example.test/match',
      sourceName: 'cakhia',
      config: { name: 'cakhia' },
      browser: fakeBrowser(() => {
        chromeOpened += 1;
      }),
      capturePlaybackHeaders: true,
      validateStreams: validateOk,
      axiosExtract: async () => [bare],
    });
    delete process.env.CHROME_HEADER_MIN_FREE_MB;
    assert('low memory does not open Chrome for header capture', chromeOpened === 0);
    assert('validated stream is preserved while headers wait', streams[0]?.url === bare.url);
    assert('deferred capture is marked pending', streams.headersPending === true);
  }

  console.log('\n=== Failed extract keeps saved stream ===');
  {
    const kept = mergeStreamLists([readyStream], []);
    assert(
      'saved stream remains after an empty incoming list',
      kept.streams.some((row) => row.url === readyStream.url)
    );
    assert(
      'saved cookie remains',
      kept.streams[0].headers?.Cookie === 'sid=saved' ||
        kept.streams[0].streamHeaders?.Cookie === 'sid=saved'
    );
  }

  console.log('\n=== Flutter shape and schedules ===');
  {
    const payload = generateFlutterJson([
      {
        matchId: 'shape',
        homeTeam: 'Home',
        awayTeam: 'Away',
        kickoff: '2026-12-28T21:30:00.000+06:30',
        status: 'LIVE',
        streams: [{ ...readyStream, name: 'JOHAN', quality: 'HD JOHAN' }],
      },
    ]);
    const row = payload.matches?.[0];
    assert('Flutter payload still has matches', Array.isArray(payload.matches));
    assert('Flutter match keeps stream list', Array.isArray(row?.streams));
    assert('Flutter stream keeps source name', row?.streams?.[0]?.source === 'cakhia');
    assert('Flutter stream keeps a playback URL field', Boolean(row?.streams?.[0]?.url));
    assert('News cron unchanged', DEFAULT_CRONS.NEWS_CRON === '40 6,9,12,15 * * *');
    assert('Results cron unchanged', DEFAULT_CRONS.RESULTS_CRON === '0 6,10 * * *');
    assert('Highlights cron unchanged', DEFAULT_CRONS.HIGHLIGHT_CRON === '0 5,8 * * *');
    assert(
      'playback cron unchanged',
      DEFAULT_CRONS.HIGHLIGHT_PLAYBACK_CRON === '40 7 * * *;10 13 * * *;0 16 * * *'
    );
    assert('playback headers helper accepts complete headers', playbackHeadersReady(readyStream));
    const reused = reuseSavedPlaybackHeaders(
      [{ url: readyStream.url, source: 'cakhia', headers: { Referer: 'https://ck.example/' } }],
      [readyStream]
    );
    assert('saved headers are copied onto the same playlist', reused[0].headers.Cookie === 'sid=saved');
  }

  console.log('\n=== Header capture budget covers 25s navigation ===');
  {
    const playerWait = resolvePlayerWait({ name: 'cakhia' }, 25000);
    const budget = headerCaptureTimeoutMs({ playerWait, settleMs: 1500 });
    assert('header timeout stays below the 180s CDP timeout', budget < 180000);
    assert(
      'header timeout covers 25s navigation plus player wait',
      budget > 25000 + Number(playerWait.playerWaitTimeoutMs || 0)
    );
    const started = Date.now();
    const finished = await withTimeout(
      new Promise((resolve) => setTimeout(() => resolve('captured'), 25000)),
      budget,
      'HEADER_CAPTURE_TIMEOUT'
    );
    assert('header capture can finish when navigation takes 25 seconds', finished === 'captured');
    assert('25s navigation did not hit the header timeout', Date.now() - started >= 25000);
  }

  console.log('\n=== Header timeout cleanup and queue recovery ===');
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
      await withTimeout(first, 30, 'HEADER_CAPTURE_TIMEOUT');
    } catch (err) {
      timedOut = err.code === 'HEADER_CAPTURE_TIMEOUT';
    }
    assert('hung header capture times out', timedOut);
    let cleaned = false;
    const settled = await settleTimedOutWork(first, {
      cleanup: async () => {
        cleaned = true;
        releaseFirst();
      },
      settleMs: 1000,
    });
    assert('timeout cleanup releases the exclusive task', cleaned && settled === true);
    const second = await queue.run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      active -= 1;
      return 'second';
    });
    assert('next Chrome task runs after timeout cleanup', second === 'second');
    assert('Chrome tasks do not overlap', maxActive === 1);
  }

  console.log('\n=== Pending headers never reach Flutter ===');
  {
    const pending = {
      ...readyStream,
      url: 'https://cdn.example/pending.m3u8',
      name: 'PENDING',
      quality: 'HD PENDING',
      headersPending: true,
      headers: { Referer: 'https://ck.example/' },
    };
    const payload = generateFlutterJson([
      {
        matchId: 'pending-headers',
        homeTeam: 'Home',
        awayTeam: 'Away',
        kickoff: '2026-12-28T21:30:00.000+06:30',
        status: 'LIVE',
        streams: [
          { ...readyStream, name: 'JOHAN', quality: 'HD JOHAN' },
          pending,
        ],
        streamSearch: {
          sources: {
            cakhia: { status: 'SEARCHING', pendingStreams: [pending] },
          },
        },
      },
    ]);
    const row = payload.matches[0];
    assert(
      'Flutter does not publish a headersPending stream',
      !(row.streams || []).some((stream) => String(stream.url || '').includes('pending.m3u8'))
    );
    assert(
      'previously working stream stays published',
      (row.streams || []).some((stream) => stream.source === 'cakhia')
    );
    assert(
      'pending header capture stays off the public streamSearch',
      !row.streamSearch?.sources?.cakhia?.pendingStreams
    );
    const kept = mergeStreamLists(
      [readyStream],
      pending.headersPending ? [] : [pending]
    );
    assert(
      'incomplete extraction preserves the previously saved stream',
      kept.streams.some((stream) => stream.url === readyStream.url)
    );
  }

  console.log('\n=== Source-specific header reuse ===');
  {
    const shared = 'https://cdn.example/shared/live.m3u8';
    const reused = reuseSavedPlaybackHeaders(
      [
        {
          url: shared,
          source: 'socolive',
          headers: { Referer: 'https://xl.example/' },
        },
      ],
      [
        {
          url: shared,
          source: 'cakhia',
          keepPlaybackHeaders: true,
          headers: {
            Referer: 'https://ck.example/',
            Origin: 'https://ck.example',
            'User-Agent': 'Mozilla/5.0',
            Cookie: 'sid=cakhia',
          },
        },
      ]
    );
    assert(
      'same playlist path does not copy another source Cookie',
      reused[0].headers.Cookie == null
    );
    assert(
      'same source still reuses its own saved Cookie',
      reuseSavedPlaybackHeaders(
        [{ url: shared, source: 'cakhia', headers: { Referer: 'https://ck.example/' } }],
        [
          {
            url: shared,
            source: 'cakhia',
            keepPlaybackHeaders: true,
            headers: {
              Referer: 'https://ck.example/',
              Origin: 'https://ck.example',
              'User-Agent': 'Mozilla/5.0',
              Cookie: 'sid=cakhia',
            },
          },
        ]
      )[0].headers.Cookie === 'sid=cakhia'
    );
  }

  console.log('\n=== MainLive preserves saved streams ===');
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mainlive-preserve-'));
    const service = new MainLiveService(dir);
    const page = 'https://cakhiazaa.tv/truc-tiep/preserve';
    const other = 'https://socolive.example/truc-tiep/other';
    service.store.write({
      matches: {
        ml1: {
          matchId: 'ml1',
          matchUrl: page,
          matchUrls: [{ url: page, source: 'cakhia', status: 'AVAILABLE' }],
          streams: [
            {
              url: 'https://cdn.example/mainlive.m3u8',
              source: 'cakhia',
              pageUrl: page,
              headers: { Cookie: 'sid=main' },
            },
          ],
        },
      },
    });
    const deferred = service.applyExtractResult('ml1', {
      matchUrl: page,
      source: 'cakhia',
      ok: false,
      deferred: true,
      preserveExisting: true,
      streams: [],
      error: 'CHROME_DEFERRED_LOW_MEMORY',
    });
    assert(
      'MainLive keeps streams after low-memory deferral',
      deferred.streams[0]?.url === 'https://cdn.example/mainlive.m3u8'
    );
    const failed = service.applyExtractResult('ml1', {
      matchUrl: page,
      source: 'cakhia',
      ok: false,
      streams: [],
      error: 'NOT_FOUND',
    });
    assert(
      'MainLive keeps streams after failed or empty extraction',
      failed.streams[0]?.url === 'https://cdn.example/mainlive.m3u8'
    );
    const pageSaved = savedStreamsForPage(
      [
        { url: 'https://cdn.example/mainlive.m3u8', pageUrl: page, source: 'cakhia' },
        { url: 'https://cdn.example/other.m3u8', pageUrl: other, source: 'socolive' },
      ],
      page
    );
    assert('saved MainLive streams match the current page URL', pageSaved.length === 1 && pageSaved[0].pageUrl === page);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('\n=== Heavy jobs do not overlap ===');
  {
    const pipeline = new Pipeline({ PIPELINE_MAX_RUN_MS: '300000' });
    guardTestPipeline(pipeline);
    await assertRealJobsBlocked(pipeline);
    installMatchesGateDouble(pipeline);
    installResultsGateDouble(pipeline);
    pipeline.expireStaleMatches = async () => ({ ok: true });
    pipeline.playbackRunning = true;
    pipeline._playbackSince = Date.now();
    const duringPlayback = await pipeline.run();
    assert('Matches queue while playback is running', duringPlayback.reason === 'playback_running');
    pipeline.playbackRunning = false;
    pipeline._playbackSince = 0;
    pipeline.resultsRunning = true;
    pipeline._resultsSince = Date.now();
    const duringResults = await pipeline.run();
    assert('Matches queue while results are running', duringResults.reason === 'results_running');
    pipeline.resultsRunning = false;
    pipeline._resultsSince = 0;
    pipeline.running = true;
    pipeline._runningSince = Date.now();
    const resultsWhileMatches = await pipeline.runResults();
    assert(
      'Results defer while Matches are running',
      resultsWhileMatches.reason === 'live_extract' || resultsWhileMatches.reason === 'heavy_job_running'
    );
    pipeline.running = false;
    pipeline._runningSince = 0;
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
