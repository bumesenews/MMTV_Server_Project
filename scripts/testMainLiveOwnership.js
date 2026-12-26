/**
 * MainLive heavy-job ownership and Chrome hold checks.
 * Mocked browser and extraction only. No Chrome, scrapers, or runtime writes.
 * Run: node scripts/testMainLiveOwnership.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

const { Pipeline } = require('../src/services/pipeline');
const { MainLiveService } = require('../src/admin/services/mainLiveService');
const { extractAndPublishMainLive } = require('../src/admin/services/mainLiveExtract');
const { nowYangon } = require('../src/utils/time');
const {
  guardTestPipeline,
  installTestDouble,
  clearDiagnosticQueueFlags,
  assertJobBlocked,
  assertRealJobsBlocked,
} = require('./testPipelineGuard');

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
    'logs/combined.log',
    'logs/error.log',
    '.env',
    'config/sources.json',
  ];
  const out = {};
  for (const file of files) out[file] = hashFile(path.resolve(process.cwd(), file));
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function attachFakeBrowser(pipeline) {
  const state = { closed: 0 };
  pipeline.browser.browser = {
    isConnected: () => true,
    pages: async () => [],
    close: async () => {
      state.closed += 1;
    },
  };
  pipeline.browser.browserPid = null;
  return state;
}

const PAGE_URL = 'https://player.example/match/live';
const STREAM_HEADERS = {
  Referer: 'https://player.example/',
  Origin: 'https://player.example',
  'User-Agent': 'Mozilla/5.0 Test',
};

function makePipeline({ onExtract } = {}) {
  const pipeline = new Pipeline({
    PIPELINE_MAX_RUN_MS: '300000',
    NEWS_ENABLED: 'true',
  });
  pipeline.hasLiveExtractDemand = () => false;
  pipeline.expireStaleMatches = async () => ({ ok: true });
  pipeline.configLoader.load = async () => ({
    leagues: { allowedLeagues: [] },
    teams: { teams: [] },
    sources: { sources: [] },
  });
  pipeline.buildStreamingSources = () => [
    {
      name: 'cakhia',
      config: { name: 'cakhia', domains: ['https://player.example/'] },
      extractStreams: async () => {
        if (typeof onExtract === 'function') await onExtract(pipeline);
        return [
          {
            url: 'https://cdn.example/live/index.m3u8',
            type: 'm3u8',
            quality: 'HD',
            name: 'HD',
            source: 'cakhia',
            headers: STREAM_HEADERS,
            streamHeaders: STREAM_HEADERS,
            validation: { ok: true, state: 'OK', reason: 'OK' },
          },
        ];
      },
    },
  ];
  attachFakeBrowser(pipeline);
  guardTestPipeline(pipeline);
  installTestDouble(pipeline, 'retryPendingMainLiveExtracts', async ({ force = false } = {}) => {
    if (!pipeline.admin?.mainLive || !pipeline.admin?.publish) {
      return { attempted: 0, found: 0 };
    }
    const owned = await pipeline._withMainLiveOwnership(
      async () => {
        const sources = pipeline.buildStreamingSources();
        if (typeof sources[0]?.extractStreams === 'function') {
          await sources[0].extractStreams();
        }
        const rows = pipeline.admin.mainLive.list();
        return { attempted: rows.length, found: rows.length };
      },
      { allowMatchesOwner: Boolean(pipeline.running) }
    );
    if (owned?.queued) {
      pipeline._pendingMainLiveExtract = true;
      if (force) pipeline._pendingMainLiveForce = true;
      return { attempted: 0, found: 0, queued: true, reason: owned.reason };
    }
    return owned;
  });
  clearDiagnosticQueueFlags(pipeline);
  return pipeline;
}

function makeMatch(service, suffix) {
  const kickoff = nowYangon();
  return service.create({
    homeTeam: `Home ${suffix}`,
    awayTeam: `Away ${suffix}`,
    league: 'Ownership League',
    date: kickoff.toFormat('yyyy-MM-dd'),
    time: kickoff.toFormat('HH:mm'),
    matchUrl: PAGE_URL,
  });
}

function makeCtx(pipeline, service, publish) {
  pipeline.admin = {
    mainLive: service,
    publish: { publishMainLive: publish },
  };
  return {
    pipeline,
    mainLive: service,
    publish: { publishMainLive: publish },
  };
}

function holdJob(pipeline, job) {
  const flag = {
    matches: 'running',
    highlights: 'highlightRunning',
    results: 'resultsRunning',
    news: 'newsRunning',
    playback: 'playbackRunning',
  }[job];
  const since = {
    matches: '_runningSince',
    highlights: '_highlightSince',
    results: '_resultsSince',
    news: '_newsSince',
    playback: '_playbackSince',
  }[job];
  pipeline[flag] = true;
  pipeline[since] = Date.now();
  pipeline.browser.holdBrowser(job === 'matches' ? 'matches' : job);
}

function releaseJob(pipeline, job) {
  pipeline._releaseHeavyJob(job);
}

async function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mainlive-own-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const before = runtimeSnapshot();

  console.log('\n=== MainLive waits for other heavy jobs ===');
  for (const job of ['highlights', 'results', 'news', 'playback']) {
    await withTemp(async (dir) => {
      let extracted = false;
      const pipeline = makePipeline({
        onExtract: async () => {
          extracted = true;
        },
      });
      const service = new MainLiveService(dir);
      const match = makeMatch(service, job);
      const ctx = makeCtx(pipeline, service, async () => ({ ok: true }));
      holdJob(pipeline, job);
      const result = await extractAndPublishMainLive(ctx, match.matchId, { force: true });
      assert(
        `MainLive cannot start while ${job} owns the heavy-job lock`,
        result.extraction?.queued === true && extracted === false && pipeline.mainLiveRunning === false,
        JSON.stringify(result.extraction)
      );
      assert(`${job} lock stayed held`, pipeline._heavyJobHeld(job) === true);
      releaseJob(pipeline, job);
    });
  }

  console.log('\n=== MainLive browser hold ===');
  await withTemp(async (dir) => {
    let holdBeforeExtract = false;
    let pipeline;
    pipeline = makePipeline({
      onExtract: async () => {
        holdBeforeExtract =
          pipeline.mainLiveRunning === true && pipeline.browser._holds.has('mainLive');
      },
    });
    const service = new MainLiveService(dir);
    const match = makeMatch(service, 'hold');
    const ctx = makeCtx(pipeline, service, async () => ({ ok: true }));
    const result = await extractAndPublishMainLive(ctx, match.matchId, { force: true });
    assert('MainLive acquires its own browser hold before extraction', holdBeforeExtract === true);
    assert('MainLive extraction completed', result.extraction?.queued !== true && result.extraction?.ok === true);
    assert('MainLive releases its hold after successful extraction', pipeline.mainLiveRunning === false && !pipeline.browser._holds.has('mainLive'));
    assert('successful MainLive leaves no stale heavy-job lock', pipeline.running === false && pipeline.highlightRunning === false);
  });

  await withTemp(async (dir) => {
    const pipeline = makePipeline();
    const browserState = attachFakeBrowser(pipeline);
    const service = new MainLiveService(dir);
    const match = makeMatch(service, 'close');
    let releasePublish = null;
    const publishing = new Promise((resolve) => {
      releasePublish = resolve;
    });
    const ctx = makeCtx(pipeline, service, async () => {
      await publishing;
      return { ok: true };
    });
    const pending = extractAndPublishMainLive(ctx, match.matchId, { force: true });
    const started = Date.now();
    while (!pipeline.browser._holds.has('mainLive') && Date.now() - started < 1000) {
      await sleep(10);
    }
    assert('MainLive hold is active during extraction', pipeline.browser._holds.has('mainLive'));
    pipeline.highlightRunning = true;
    pipeline._highlightSince = Date.now();
    pipeline.browser.holdBrowser('highlights');
    const closed = await pipeline._closeBrowserForJob('highlights');
    const idleClosed = await pipeline.browser.closeIfIdle();
    assert(
      'Highlights cannot close Chrome while MainLive owns it',
      closed === false && idleClosed === false && browserState.closed === 0 && pipeline.browser._holds.has('mainLive')
    );
    pipeline._releaseHeavyJob('highlights');
    const stillHeld = await pipeline._closeBrowserForJob('highlights');
    assert('releasing Highlights does not close Chrome while MainLive still holds it', stillHeld === false && browserState.closed === 0);
    releasePublish();
    await pending;
    assert('MainLive released its hold after the blocked extraction finished', !pipeline.browser._holds.has('mainLive'));
    const closedAfter = await pipeline.browser.close({ owner: 'mainLive' });
    assert('Chrome closes only after the final owner releases it', closedAfter === true && browserState.closed === 1);
  });

  console.log('\n=== MainLive failure and retry ===');
  await withTemp(async (dir) => {
    const pipeline = makePipeline();
    const service = new MainLiveService(dir);
    const match = makeMatch(service, 'fail');
    pipeline.configLoader.load = async () => {
      throw new Error('extract failed');
    };
    const ctx = makeCtx(pipeline, service, async () => ({ ok: true }));
    let threw = false;
    try {
      await extractAndPublishMainLive(ctx, match.matchId, { force: true });
    } catch (err) {
      threw = err.message === 'extract failed';
    }
    assert('extraction failure surfaces to the caller', threw === true);
    assert(
      'MainLive releases its hold after extraction failure',
      pipeline.mainLiveRunning === false && !pipeline.browser._holds.has('mainLive') && pipeline._mainLiveExtractActive === 0
    );
  });

  await withTemp(async (dir) => {
    let sawHold = false;
    let pipeline;
    pipeline = makePipeline({
      onExtract: async () => {
        sawHold = pipeline.mainLiveRunning === true && pipeline.browser._holds.has('mainLive');
      },
    });
    const service = new MainLiveService(dir);
    makeMatch(service, 'retry');
    pipeline.admin = {
      mainLive: service,
      publish: { publishMainLive: async () => ({ ok: true }) },
    };
    holdJob(pipeline, 'highlights');
    const blocked = await pipeline.retryPendingMainLiveExtracts({ actor: 'admin', force: true });
    assert(
      'MainLive retry uses the same ownership rules',
      blocked.queued === true && pipeline.mainLiveRunning === false && pipeline.highlightRunning === true
    );
    releaseJob(pipeline, 'highlights');
    const retried = await pipeline.retryPendingMainLiveExtracts({ actor: 'admin', force: true });
    assert('MainLive retry extracts after the other owner releases', retried.queued !== true && sawHold === true);
    assert('MainLive retry releases its hold', pipeline.mainLiveRunning === false && !pipeline.browser._holds.has('mainLive'));
  });

  console.log('\n=== Matches completion and queue drain ===');
  await withTemp(async (dir) => {
    const pipeline = makePipeline();
    const service = new MainLiveService(dir);
    makeMatch(service, 'nested');
    pipeline.admin = {
      mainLive: service,
      publish: { publishMainLive: async () => ({ ok: true }) },
    };
    const acquired = pipeline._acquireHeavyJob('matches');
    assert('Matches owns the slot before nested MainLive', acquired.ok === true);
    const nested = await Promise.race([
      pipeline.retryPendingMainLiveExtracts({ actor: 'scraper', force: false }),
      sleep(1000).then(() => ({ timedOut: true })),
    ]);
    assert(
      'Matches completion can schedule MainLive without deadlock',
      nested?.timedOut !== true && nested?.queued !== true && pipeline.running === true,
      JSON.stringify(nested)
    );
    assert('nested MainLive released only its own hold', pipeline.mainLiveRunning === false && pipeline.browser._holds.has('matches'));
    pipeline._releaseHeavyJob('matches');
    assert('Matches hold is released after nested MainLive', !pipeline.browser._holds.has('matches'));
  });

  await withTemp(async (dir) => {
    const pipeline = makePipeline();
    const service = new MainLiveService(dir);
    const match = makeMatch(service, 'queue');
    let releasePublish = null;
    const publishing = new Promise((resolve) => {
      releasePublish = resolve;
    });
    let resultsStartedWhileMainLive = false;
    let resultsStarted = false;
    const ctx = makeCtx(pipeline, service, async () => {
      pipeline._pendingResults = true;
      await publishing;
      return { ok: true };
    });
    const pending = extractAndPublishMainLive(ctx, match.matchId, { force: true });
    const started = Date.now();
    while (!pipeline.mainLiveRunning && Date.now() - started < 1000) {
      await sleep(10);
    }
    const blockedResults = pipeline._acquireHeavyJob('results');
    assert(
      'Results cannot start while MainLive owns the lock',
      blockedResults.ok === false && blockedResults.conflict === 'mainLive' && resultsStarted === false
    );
    await assertJobBlocked(pipeline, 'run');
    await assertJobBlocked(pipeline, 'runHighlights');
    await assertJobBlocked(pipeline, 'runNews');
    await assertJobBlocked(pipeline, 'monitorHighlightPlayback');
    await assertRealJobsBlocked(pipeline, ['run', 'runResults', 'runHighlights', 'runNews', 'monitorHighlightPlayback']);
    installTestDouble(pipeline, 'runResults', async () => {
      resultsStarted = true;
      if (pipeline.mainLiveRunning || pipeline.browser._holds.has('mainLive')) {
        resultsStartedWhileMainLive = true;
      }
      pipeline._pendingResults = false;
      return { ok: true };
    });
    releasePublish();
    await pending;
    assert(
      'the next queued job starts after MainLive releases ownership',
      resultsStarted === true && resultsStartedWhileMainLive === false && pipeline.mainLiveRunning === false
    );
  });

  console.log('\n=== Failure release does not clear a later owner ===');
  await withTemp(async (dir) => {
    const pipeline = makePipeline();
    const service = new MainLiveService(dir);
    const match = makeMatch(service, 'later');
    const ctx = makeCtx(pipeline, service, async () => {
      throw new Error('publish failed');
    });
    let threw = false;
    try {
      await extractAndPublishMainLive(ctx, match.matchId, { force: true });
    } catch (err) {
      threw = err.message === 'publish failed';
    }
    assert('publish failure releases MainLive ownership', threw && pipeline.mainLiveRunning === false && !pipeline.browser._holds.has('mainLive'));
    const highlights = pipeline._acquireHeavyJob('highlights');
    pipeline._releaseHeavyJob('mainLive');
    assert(
      'no double release or stale lock remains after failures',
      highlights.ok === true && pipeline.highlightRunning === true && pipeline.mainLiveRunning === false && pipeline.browser._holds.has('highlights')
    );
    pipeline._releaseHeavyJob('highlights');
  });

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
