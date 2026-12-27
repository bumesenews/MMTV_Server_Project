/**
 * Hard isolation for tests that construct a real Pipeline.
 * Real heavy-job methods, scrapers, schedule writers, and GitHub uploads throw.
 * Only an explicit test double may stand in for the method under test.
 */
const JOB_METHODS = [
  'run',
  'runResults',
  'runHighlights',
  'runNews',
  'monitorHighlightPlayback',
  'retryPendingMainLiveExtracts',
];

const PENDING_JOBS = [
  ['_pendingMatches', 'run'],
  ['_pendingHighlights', 'runHighlights'],
  ['_pendingResults', 'runResults'],
  ['_pendingPlayback', 'monitorHighlightPlayback'],
  ['_pendingNews', 'runNews'],
  ['_pendingMainLiveExtract', 'retryPendingMainLiveExtracts'],
];

function isolationStub(name) {
  const stub = async () => {
    throw new Error(`TEST_ISOLATION: unexpected real job ${name}`);
  };
  stub.__testIsolation = true;
  return stub;
}

function isTestDouble(fn) {
  return typeof fn === 'function' && fn.__testDouble === true;
}

function installTestDouble(pipeline, name, fn) {
  if (!pipeline || typeof fn !== 'function') {
    throw new Error('TEST_ISOLATION: test double requires a pipeline and function');
  }
  const double = async (...args) => fn(...args);
  double.__testDouble = true;
  pipeline[name] = double;
  if (pipeline.__testAllowedJobs) pipeline.__testAllowedJobs.add(name);
  return double;
}

function blockedJobError(name) {
  return new Error(`TEST_ISOLATION: unexpected real job ${name}`);
}

function matchesConflictReason(conflict) {
  if (conflict === 'matches') return 'already_running';
  if (conflict === 'highlights') return 'highlight_running';
  if (conflict === 'news') return 'news_running';
  if (conflict === 'playback') return 'playback_running';
  if (conflict === 'mainLive') return 'main_live_running';
  return 'results_running';
}

function highlightsConflictReason(conflict) {
  if (conflict === 'matches') return 'pipeline_running';
  if (conflict === 'playback') return 'playback_running';
  if (conflict === 'news') return 'news_running';
  if (conflict === 'mainLive') return 'main_live_running';
  return 'results_running';
}

/**
 * Lock-gate doubles. They preserve queue/defer returns and throw before any
 * scraper, schedule write, GitHub upload, or Chrome launch.
 */
function installMatchesGateDouble(pipeline) {
  return installTestDouble(pipeline, 'run', async ({ forceStreamCheck = false } = {}) => {
    try {
      await pipeline.expireStaleMatches();
    } catch {
      // Gate tests do not scrape.
    }
    pipeline._clearStuckJobLocks();
    const gate = pipeline._acquireHeavyJob('matches');
    if (!gate.ok) {
      pipeline._pendingMatches = true;
      if (forceStreamCheck) pipeline._pendingForceStreamCheck = true;
      return { ok: false, reason: matchesConflictReason(gate.conflict), queued: true };
    }
    pipeline._releaseHeavyJob('matches');
    throw blockedJobError('run');
  });
}

function installHighlightsGateDouble(pipeline) {
  const { mayRunLowPriorityHeavyJob } = require('../src/utils/jobSchedule');
  return installTestDouble(pipeline, 'runHighlights', async ({ force = false } = {}) => {
    pipeline._clearStuckJobLocks();
    if (!mayRunLowPriorityHeavyJob(null, { force })) {
      pipeline._pendingHighlights = false;
      pipeline._highlightRunOpts = null;
      return { ok: false, reason: 'peak_window' };
    }
    if (!force && pipeline.hasLiveExtractDemand()) {
      pipeline._queueHighlights({ force });
      return { ok: false, reason: 'live_extract', queued: true };
    }
    if (pipeline.highlightRunning) return { ok: false, reason: 'already_running' };
    const conflict =
      (pipeline.playbackRunning && 'playback') ||
      (pipeline.running && 'matches') ||
      (pipeline.newsRunning && 'news') ||
      (pipeline.resultsRunning && 'results') ||
      (pipeline.mainLiveRunning && 'mainLive') ||
      null;
    if (conflict) {
      pipeline._queueHighlights({ force });
      return { ok: false, reason: highlightsConflictReason(conflict), queued: true };
    }
    throw blockedJobError('runHighlights');
  });
}

function installPlaybackGateDouble(pipeline) {
  const { mayRunLowPriorityHeavyJob } = require('../src/utils/jobSchedule');
  return installTestDouble(pipeline, 'monitorHighlightPlayback', async ({ force = false } = {}) => {
    pipeline._clearStuckJobLocks();
    if (!mayRunLowPriorityHeavyJob(null, { force })) {
      return { ok: false, reason: 'peak_window' };
    }
    if (!force && pipeline.hasLiveExtractDemand()) {
      pipeline._pendingPlayback = true;
      return { ok: false, reason: 'live_extract', deferred: true, queued: true };
    }
    if (pipeline.playbackRunning) return { ok: false, reason: 'already_running' };
    if (pipeline.running || pipeline.resultsRunning || pipeline.highlightRunning || pipeline.mainLiveRunning) {
      pipeline._pendingPlayback = true;
      return { ok: false, reason: 'heavy_job_running', deferred: true, queued: true };
    }
    if (pipeline.newsRunning) {
      const idle = await pipeline._waitForHighlightChromeSlot(180000);
      if (!idle || pipeline.newsRunning || pipeline._heavyJobConflict('playback')) {
        pipeline._pendingPlayback = true;
        return { ok: false, reason: 'news_running', deferred: true, queued: true };
      }
    }
    throw blockedJobError('monitorHighlightPlayback');
  });
}

function installResultsGateDouble(pipeline) {
  return installTestDouble(pipeline, 'runResults', async () => {
    if (pipeline.resultsRunning) return { ok: false, reason: 'already_running' };
    pipeline._clearStuckJobLocks();
    const deferResults = (reason) => {
      pipeline._pendingResults = true;
      return { ok: false, reason, deferred: true, queued: true };
    };
    if (pipeline.hasLiveExtractDemand()) return deferResults('live_extract');
    if (pipeline.running || pipeline.highlightRunning || pipeline.playbackRunning || pipeline.mainLiveRunning) {
      return deferResults('heavy_job_running');
    }
    if (pipeline.newsRunning) {
      const newsIdle = await pipeline._waitWhileNewsRunning(180000);
      if (!newsIdle || pipeline.newsRunning) return deferResults('deferred');
    }
    if (pipeline.hasLiveExtractDemand()) return deferResults('live_extract');
    if (
      pipeline.running ||
      pipeline.highlightRunning ||
      pipeline.playbackRunning ||
      pipeline.newsRunning ||
      pipeline.mainLiveRunning
    ) {
      return deferResults('heavy_job_running');
    }
    if (pipeline._resultsPipeline?.__testDouble !== true || typeof pipeline._resultsPipeline.run !== 'function') {
      throw blockedJobError('runResults');
    }
    const gate = pipeline._acquireHeavyJob('results');
    if (!gate.ok) return deferResults(gate.reason === 'already_running' ? 'already_running' : 'heavy_job_running');
    try {
      return await pipeline._resultsPipeline.run({
        isHigherPriorityBusy: () =>
          Boolean(
            pipeline.running ||
              pipeline.highlightRunning ||
              pipeline.playbackRunning ||
              pipeline.newsRunning ||
              pipeline.mainLiveRunning
          ),
      });
    } catch (err) {
      return { ok: false, reason: err.message };
    } finally {
      pipeline._releaseHeavyJob('results');
      await pipeline._drainQueuedJobs().catch(() => {});
    }
  });
}

function installNewsGateDouble(pipeline) {
  return installTestDouble(pipeline, 'runNews', async ({ fromDrain = false } = {}) => {
    pipeline._clearStuckJobLocks();
    if (String(pipeline.env?.NEWS_ENABLED || 'true').trim().toLowerCase() === 'false') {
      pipeline._pendingNews = false;
      return { ok: false, reason: 'disabled' };
    }
    if (pipeline.newsRunning) return { ok: false, reason: 'already_running' };
    if (
      pipeline.running ||
      pipeline._pendingMatches ||
      pipeline.hasLiveExtractDemand() ||
      pipeline.highlightRunning ||
      pipeline.resultsRunning ||
      pipeline.playbackRunning ||
      pipeline.mainLiveRunning ||
      (!fromDrain && pipeline._drainingQueued)
    ) {
      pipeline._queueNews();
      return { ok: false, reason: 'live_busy', queued: true };
    }
    throw blockedJobError('runNews');
  });
}

function installMainLiveRetryDouble(pipeline, impl) {
  if (typeof impl === 'function') return installTestDouble(pipeline, 'retryPendingMainLiveExtracts', impl);
  return installTestDouble(pipeline, 'retryPendingMainLiveExtracts', async () => {
    throw blockedJobError('retryPendingMainLiveExtracts');
  });
}

function guardTestPipeline(pipeline, { stubDemand = true } = {}) {
  if (!pipeline) throw new Error('TEST_ISOLATION: pipeline is required');
  const allowed = pipeline.__testAllowedJobs || new Set();
  pipeline.__testAllowedJobs = allowed;
  if (!pipeline.__testOriginalDrain && typeof pipeline._drainQueuedJobs === 'function') {
    pipeline.__testOriginalDrain = pipeline._drainQueuedJobs.bind(pipeline);
  }
  if (stubDemand) pipeline.hasLiveExtractDemand = () => false;
  pipeline.expireStaleMatches = async () => ({ ok: true, changed: false });
  if (pipeline.browser) {
    pipeline.browser.launch = async () => {
      throw new Error('TEST_ISOLATION: real Chrome launch blocked');
    };
    pipeline.browser.launch.__testIsolation = true;
    pipeline.browser.launchBrowserProcess = async () => {
      throw new Error('TEST_ISOLATION: real Chrome launch blocked');
    };
    pipeline.browser.launchBrowserProcess.__testIsolation = true;
  }
  if (pipeline.github) {
    pipeline.github.uploadJsonIfChanged = async () => {
      throw new Error('TEST_ISOLATION: GitHub upload blocked');
    };
    pipeline.github.uploadDeliveryBundle = async () => {
      throw new Error('TEST_ISOLATION: GitHub upload blocked');
    };
  }
  if (pipeline.cache) {
    pipeline.cache.saveGenerated = () => {
      throw new Error('TEST_ISOLATION: runtime write blocked');
    };
    pipeline.cache.saveDeliveryBundle = () => {
      throw new Error('TEST_ISOLATION: runtime write blocked');
    };
  }
  for (const name of JOB_METHODS) {
    if (isTestDouble(pipeline[name])) {
      allowed.add(name);
      continue;
    }
    pipeline[name] = isolationStub(name);
    allowed.delete(name);
  }
  pipeline._drainQueuedJobs = async () => {
    for (const [flag, method] of PENDING_JOBS) {
      if (!pipeline[flag]) continue;
      if (!isTestDouble(pipeline[method])) {
        throw new Error(`TEST_ISOLATION: queue drain would start a real job (${method})`);
      }
    }
    const pendingDouble = PENDING_JOBS.some(([flag, method]) => pipeline[flag] && isTestDouble(pipeline[method]));
    if (!pendingDouble) return undefined;
    if (typeof pipeline.__testOriginalDrain === 'function') return pipeline.__testOriginalDrain();
    return undefined;
  };
  return pipeline;
}

/**
 * Run the real Highlights method only after Chrome, GitHub, cache writes,
 * config loading, and scraping have been replaced with isolated doubles.
 */
function restoreIsolatedProductionJob(pipeline, name) {
  if (name !== 'runHighlights') {
    throw new Error('TEST_ISOLATION: only isolated Highlights may use the production method');
  }
  const { Pipeline } = require('../src/services/pipeline');
  const { HighlightSource } = require('../src/sources/highlight');
  if (pipeline.browser?.launchBrowserProcess?.__testIsolation !== true) {
    throw new Error('TEST_ISOLATION: Chrome launch is not blocked');
  }
  if (pipeline.github?.uploadJsonIfChanged?.__testDouble !== true) {
    throw new Error('TEST_ISOLATION: GitHub upload is not stubbed');
  }
  if (pipeline.cache?.saveDeliveryBundle?.__testDouble !== true || pipeline.cache?.saveGenerated?.__testDouble !== true) {
    throw new Error('TEST_ISOLATION: runtime writes are not stubbed');
  }
  if (pipeline.configLoader?.load?.__testDouble !== true) {
    throw new Error('TEST_ISOLATION: config load is not stubbed');
  }
  if (HighlightSource.prototype.collect?.__testDouble !== true) {
    throw new Error('TEST_ISOLATION: Highlight scraping is not stubbed');
  }
  const production = Pipeline.prototype.runHighlights.bind(pipeline);
  production.__isolatedProduction = true;
  pipeline.runHighlights = production;
  return pipeline;
}

function allowTestPipelineJob(pipeline, name) {
  if (!isTestDouble(pipeline?.[name])) {
    throw new Error(`TEST_ISOLATION: ${name} must be an explicit test double`);
  }
  if (!pipeline.__testAllowedJobs) pipeline.__testAllowedJobs = new Set();
  pipeline.__testAllowedJobs.add(name);
  return pipeline;
}

function clearDiagnosticQueueFlags(pipeline) {
  pipeline._pendingMatches = false;
  pipeline._pendingForceStreamCheck = false;
  pipeline._pendingHighlights = false;
  pipeline._pendingResults = false;
  pipeline._pendingPlayback = false;
  pipeline._pendingNews = false;
  pipeline._pendingMainLiveExtract = false;
  pipeline._pendingMainLiveForce = false;
}

async function assertJobBlocked(pipeline, name) {
  if (typeof pipeline[name] !== 'function') {
    throw new Error(`TEST_ISOLATION: missing job method ${name}`);
  }
  if (isTestDouble(pipeline[name])) {
    throw new Error(`TEST_ISOLATION: ${name} is a test double, not a blocked real job`);
  }
  try {
    await pipeline[name]();
  } catch (err) {
    if (String(err?.message || '').includes('TEST_ISOLATION')) return true;
    throw err;
  }
  throw new Error(`TEST_ISOLATION: ${name} ran without the isolation guard`);
}

async function assertRealJobsBlocked(pipeline, names = JOB_METHODS) {
  for (const name of names) {
    if (isTestDouble(pipeline[name])) continue;
    await assertJobBlocked(pipeline, name);
  }
  return true;
}

module.exports = {
  guardTestPipeline,
  installTestDouble,
  installMatchesGateDouble,
  installHighlightsGateDouble,
  installPlaybackGateDouble,
  installResultsGateDouble,
  installNewsGateDouble,
  installMainLiveRetryDouble,
  restoreIsolatedProductionJob,
  allowTestPipelineJob,
  clearDiagnosticQueueFlags,
  assertJobBlocked,
  assertRealJobsBlocked,
  JOB_METHODS,
};
