/**
 * Heavy-job ownership: one job at a time, recheck after News waits.
 * Run: node scripts/testHeavyJobConcurrency.js
 */
const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

const { Pipeline } = require('../src/services/pipeline');
const {
  guardTestPipeline,
  installTestDouble,
  installMatchesGateDouble,
  installHighlightsGateDouble,
  installPlaybackGateDouble,
  installResultsGateDouble,
  installNewsGateDouble,
  assertRealJobsBlocked,
} = require('./testPipelineGuard');
const { DEFAULT_CRONS, ZONE } = require('../src/utils/jobSchedule');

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function activeHeavyJobs(pipeline) {
  return [
    pipeline.running,
    pipeline.highlightRunning,
    pipeline.resultsRunning,
    pipeline.playbackRunning,
    pipeline.newsRunning,
  ].filter(Boolean).length;
}

function makePipeline() {
  const pipeline = new Pipeline({
    PIPELINE_MAX_RUN_MS: '300000',
    NEWS_ENABLED: 'true',
  });
  pipeline.expireStaleMatches = async () => ({ ok: true });
  pipeline.hasLiveExtractDemand = () => Boolean(pipeline.running);
  pipeline.configLoader.load = async () => ({
    leagues: { allowedLeagues: [] },
    teams: { teams: [] },
    sources: { sources: [] },
  });
  pipeline.normalizer.reload = () => {};
  pipeline.cache.getDelivery = () => ({ matches: [] });
  pipeline.browser.close = async () => {};
  pipeline.browser.closeIfIdle = async () => false;
  guardTestPipeline(pipeline, { stubDemand: false });
  installMatchesGateDouble(pipeline);
  installHighlightsGateDouble(pipeline);
  installPlaybackGateDouble(pipeline);
  installResultsGateDouble(pipeline);
  installNewsGateDouble(pipeline);
  pipeline.browser.close = async () => {};
  pipeline.browser.closeIfIdle = async () => false;
  return pipeline;
}

function stubResults(pipeline, { delayMs = 0, fail = false } = {}) {
  pipeline._resultsPipeline = {
    __testDouble: true,
    run: async () => {
      if (delayMs) await sleep(delayMs);
      if (fail) throw new Error('results boom');
      return { ok: true, reason: 'deferred', changed: false };
    },
  };
}

async function main() {
  {
    const isolated = new Pipeline({ PIPELINE_MAX_RUN_MS: '300000', NEWS_ENABLED: 'true' });
    guardTestPipeline(isolated);
    await assertRealJobsBlocked(isolated);
  }

  console.log('\n=== Results waiting for News while Matches starts ===');
  {
    const pipeline = makePipeline();
    stubResults(pipeline);
    pipeline.newsRunning = true;
    pipeline._newsSince = Date.now();
    const pending = pipeline.runResults();
    await sleep(30);
    assert('Results has not taken the lock while News is running', pipeline.resultsRunning === false);
    pipeline.running = true;
    pipeline._runningSince = Date.now();
    pipeline.newsRunning = false;
    pipeline._newsSince = 0;
    const result = await pending;
    assert(
      'Results defer after News wait when Matches started',
      result.deferred === true && (result.reason === 'live_extract' || result.reason === 'heavy_job_running'),
      result.reason
    );
    assert('Results did not clear the Matches lock', pipeline.running === true);
    assert('Results lock stayed free', pipeline.resultsRunning === false);
    assert('Results queued for later drain', pipeline._pendingResults === true);
    pipeline.running = false;
    pipeline._runningSince = 0;
  }

  console.log('\n=== Playback waiting for News while Matches starts ===');
  {
    const pipeline = makePipeline();
    pipeline.newsRunning = true;
    pipeline._newsSince = Date.now();
    const pending = pipeline.monitorHighlightPlayback({ force: true, hour: 7 });
    await sleep(30);
    assert('Playback has not taken the lock while News is running', pipeline.playbackRunning === false);
    pipeline.running = true;
    pipeline._runningSince = Date.now();
    pipeline.newsRunning = false;
    pipeline._newsSince = 0;
    const result = await pending;
    assert(
      'Playback defers after News wait when Matches started',
      result.deferred === true && result.queued === true,
      result.reason
    );
    assert('Playback did not clear the Matches lock', pipeline.running === true);
    assert('Playback lock stayed free', pipeline.playbackRunning === false);
    assert('Playback queued for later drain', pipeline._pendingPlayback === true);
    pipeline.running = false;
    pipeline._runningSince = 0;
  }

  console.log('\n=== Highlights versus Results ===');
  {
    const pipeline = makePipeline();
    pipeline.resultsRunning = true;
    pipeline._resultsSince = Date.now();
    const highlights = await pipeline.runHighlights({ force: true });
    assert('Highlights queue while Results are running', highlights.reason === 'results_running' && highlights.queued === true);
    assert('Highlights did not start during Results', pipeline.highlightRunning === false);
    assert('Results lock stayed held', pipeline.resultsRunning === true);
    pipeline.resultsRunning = false;
    pipeline._resultsSince = 0;

    pipeline.highlightRunning = true;
    pipeline._highlightSince = Date.now();
    const results = await pipeline.runResults();
    assert(
      'Results defer while Highlights are running',
      results.deferred === true && results.reason === 'heavy_job_running',
      results.reason
    );
    assert('Results did not start during Highlights', pipeline.resultsRunning === false);
    assert('Highlights lock stayed held', pipeline.highlightRunning === true);
    pipeline.highlightRunning = false;
    pipeline._highlightSince = 0;
  }

  console.log('\n=== Simultaneous cron ticks ===');
  {
    const pipeline = makePipeline();
    stubResults(pipeline, { delayMs: 40 });
    pipeline.running = true;
    pipeline._runningSince = Date.now();
    const ticks = await Promise.all([
      pipeline.run(),
      pipeline.runHighlights({ force: true }),
      pipeline.runResults(),
      pipeline.monitorHighlightPlayback({ force: true, hour: 7 }),
      pipeline.runNews(),
    ]);
    assert('second Matches tick queues', ticks[0].queued === true);
    assert('Highlights queue on the simultaneous tick', ticks[1].queued === true);
    assert('Results defer on the simultaneous tick', ticks[2].queued === true);
    assert('Playback defers on the simultaneous tick', ticks[3].queued === true);
    assert('News queues on the simultaneous tick', ticks[4].queued === true);
    assert('Matches lock was not cleared by the other ticks', pipeline.running === true);
    assert('no lower-priority job acquired the pipeline', activeHeavyJobs(pipeline) === 1);
    pipeline.running = false;
    pipeline._runningSince = 0;
  }

  console.log('\n=== Failure releases only its own lock ===');
  {
    const pipeline = makePipeline();
    stubResults(pipeline, { fail: true });
    pipeline.highlightRunning = false;
    const failedRun = await pipeline.runResults();
    assert('failed Results returns the error', failedRun.ok === false && failedRun.reason === 'results boom');
    assert('failed Results released its own lock', pipeline.resultsRunning === false);
    assert('failed Results left other locks clear', activeHeavyJobs(pipeline) === 0);
  }

  console.log('\n=== Queue recovery and Matches priority ===');
  {
    const pipeline = makePipeline();
    const order = [];
    installTestDouble(pipeline, 'run', async () => {
      order.push('matches');
      pipeline.running = true;
      pipeline.running = false;
      return { ok: true };
    });
    installTestDouble(pipeline, 'runHighlights', async () => {
      order.push('highlights');
      return { ok: true };
    });
    installTestDouble(pipeline, 'runNews', async () => {
      order.push('news');
      return { ok: true };
    });
    installTestDouble(pipeline, 'runResults', async () => {
      order.push('results');
      return { ok: true };
    });
    installTestDouble(pipeline, 'monitorHighlightPlayback', async () => {
      order.push('playback');
      return { ok: true };
    });
    pipeline._pendingResults = true;
    pipeline._pendingPlayback = true;
    pipeline._pendingMatches = true;
    await pipeline._drainQueuedJobs();
    assert('queued Matches run before lower-priority jobs', order[0] === 'matches', order.join(','));
    assert(
      'queued jobs resume after the owner finishes',
      order.join(',') === 'matches,results,playback',
      order.join(',')
    );
    assert('drain released its own busy flag', pipeline._drainingQueued === false);
  }

  console.log('\n=== No overlapping heavy jobs ===');
  {
    const pipeline = makePipeline();
    let overlap = false;
    pipeline._resultsPipeline = {
      __testDouble: true,
      run: async () => {
        if (activeHeavyJobs(pipeline) !== 1 || !pipeline.resultsRunning) overlap = true;
        await sleep(40);
        if (pipeline.highlightRunning || pipeline.running || pipeline.playbackRunning || pipeline.newsRunning) {
          overlap = true;
        }
        return { ok: true, reason: 'deferred', changed: false };
      },
    };
    const resultsPromise = pipeline.runResults();
    await sleep(10);
    assert('Results holds the heavy-job lock', pipeline.resultsRunning === true);
    const highlights = await pipeline.runHighlights({ force: true });
    const playback = await pipeline.monitorHighlightPlayback({ force: true, hour: 7 });
    const news = await pipeline.runNews();
    const matches = await pipeline.run();
    // Results finally drains the queue. Keep that drain off the live scraper.
    installTestDouble(pipeline, 'run', async () => ({ ok: true, reason: 'stubbed_drain' }));
    const results = await resultsPromise;
    assert('Highlights cannot overlap Results', highlights.queued === true && highlights.reason === 'results_running');
    assert('Playback cannot overlap Results', playback.queued === true);
    assert('News cannot overlap Results', news.queued === true);
    assert('Matches cannot overlap Results', matches.queued === true && matches.reason === 'results_running');
    assert('Results finished without another heavy job overlapping', overlap === false && results.ok === true);
    assert('Results released only its own lock', pipeline.resultsRunning === false);
  }

  console.log('\n=== News keeps running when Matches queues behind it ===');
  {
    const newsAgent = require('../src/news/newsAgent');
    const originalTick = newsAgent.runNewsTick;
    const pipeline = new Pipeline({
      PIPELINE_MAX_RUN_MS: '300000',
      NEWS_ENABLED: 'true',
      NEWS_GITHUB_ENABLED: 'false',
      NEWS_TELEGRAM_ENABLED: 'false',
      NEWS_PUSH_ENABLED: 'false',
    });
    pipeline.expireStaleMatches = async () => ({ ok: true });
    pipeline.hasLiveExtractDemand = () => false;
    pipeline.monitoring = { domainMonitor: { running: false } };
    pipeline.browser.isConnected = () => false;
    pipeline.browser.openPages = 0;
    pipeline.browser._pageWaitQueue = [];
    let sawQueuedMatches = false;
    let healthIgnoredQueuedMatches = false;
    newsAgent.runNewsTick = async ({ getHealth }) => {
      const queued = await pipeline.run();
      sawQueuedMatches = queued.queued === true && pipeline._pendingMatches === true;
      const health = await getHealth();
      healthIgnoredQueuedMatches = health?.pending?.matches === false;
      return {
        ok: sawQueuedMatches && healthIgnoredQueuedMatches,
        paused: !healthIgnoredQueuedMatches,
        reason: healthIgnoredQueuedMatches ? null : 'pending_matches',
        processed: healthIgnoredQueuedMatches ? 1 : 0,
      };
    };
    const realRun = pipeline.run.bind(pipeline);
    pipeline.run = async (...args) => {
      if (pipeline.newsRunning) return realRun(...args);
      pipeline._pendingMatches = false;
      return { ok: true, reason: 'stubbed_drain' };
    };
    try {
      const news = await pipeline.runNews();
      assert('Matches queues while News owns the slot', sawQueuedMatches);
      assert('News health ignores Matches queued behind the current news tick', healthIgnoredQueuedMatches);
      assert('News tick completes instead of pausing for its own queued Matches job', news.ok === true && news.paused !== true);
    } finally {
      newsAgent.runNewsTick = originalTick;
    }
  }

  console.log('\n=== Asia/Yangon cron schedules unchanged ===');
  assert('Matches cron every 5 min', DEFAULT_CRONS.PIPELINE_CRON === '*/5 * * * *');
  assert('Highlights 05:00 and 08:00', DEFAULT_CRONS.HIGHLIGHT_CRON === '0 5,8 * * *');
  assert('Results 06:00 and 10:00', DEFAULT_CRONS.RESULTS_CRON === '0 6,10 * * *');
  assert(
    'playback cron keeps 07:40, 13:10, and 16:00',
    DEFAULT_CRONS.HIGHLIGHT_PLAYBACK_CRON === '40 7 * * *;10 13 * * *;0 16 * * *'
  );
  assert('News cron unchanged', DEFAULT_CRONS.NEWS_CRON === '40 6,9,12,15 * * *');
  assert('Timezone Asia/Yangon', ZONE === 'Asia/Yangon');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
