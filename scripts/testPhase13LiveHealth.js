/**
 * PHASE 13 read-only Live health snapshot tests.
 * Local only. Does not start football-streaming or send external requests.
 * Run: node scripts/testPhase13LiveHealth.js
 */
const http = require('http');
const { DateTime } = require('luxon');

const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

const { Pipeline } = require('../src/services/pipeline');
const { createApp } = require('../src/app');
const { buildLiveHealthSnapshot } = require('../src/services/liveHealthSnapshot');
const { loadNewsConfig } = require('../src/news/config');
const { evaluateResourceGuard, liveJobsBusy } = require('../src/news/resourceGuard');
const { guardTestPipeline, installTestDouble, clearDiagnosticQueueFlags, assertRealJobsBlocked } = require('./testPipelineGuard');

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

const NOW = DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 9 }, { zone: 'Asia/Yangon' });

function healthyOs() {
  return { totalmem: () => 1024 * 1024 * 1024, freemem: () => 400 * 1024 * 1024 };
}

function attachIdleMonitor(pipeline, running = false) {
  pipeline.attachMonitoring({ domainMonitor: { running } });
}

function idlePipeline() {
  const pipeline = new Pipeline({});
  attachIdleMonitor(pipeline, false);
  guardTestPipeline(pipeline);
  installTestDouble(pipeline, 'retryPendingMainLiveExtracts', async () =>
    pipeline._withMainLiveOwnership(async () => ({ attempted: 0, found: 0 }))
  );
  clearDiagnosticQueueFlags(pipeline);
  return pipeline;
}

function newsConfig() {
  return loadNewsConfig({
    NEWS_MIN_FREE_RAM_MB: '120',
    NEWS_MAX_RAM_USED_PCT: '80',
    TZ: 'Asia/Yangon',
  });
}

async function guardFor(health) {
  return evaluateResourceGuard({
    config: newsConfig(),
    now: NOW,
    osModule: healthyOs(),
    httpGet: async () => ({ data: health }),
  });
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function getJson(port, pathName) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathName }, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(body) });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
  });
}

async function run() {
  console.log('Idle Live snapshot');
  const idle = idlePipeline();
  const idleSnap = buildLiveHealthSnapshot(idle, { now: NOW.toJSDate() });
  assert('idle snapshot is valid', idleSnap.liveStatusValid === true, idleSnap.liveStatusReason);
  assert('idle snapshot timestamp is ISO', Number.isFinite(Date.parse(idleSnap.generatedAt)));
  assert(
    'idle snapshot booleans are false',
    idleSnap.running === false &&
      idleSnap.highlightRunning === false &&
      idleSnap.playbackRunning === false &&
      idleSnap.resultsRunning === false &&
      idleSnap.newsRunning === false &&
      idleSnap.mainLiveRunning === false &&
      idleSnap.mainLivePending === false &&
      idleSnap.domainMonitorRunning === false &&
      idleSnap.browserConnected === false &&
      idleSnap.browserBusy === false
  );
  const idleGuard = await guardFor(idleSnap);
  assert('all Live operations idle allows News', idleGuard.allowed === true, idleGuard.reason);

  console.log('Busy Live operations pause News');
  const mainLive = idlePipeline();
  mainLive._mainLiveExtractActive = 1;
  const mainLiveSnap = buildLiveHealthSnapshot(mainLive, { now: NOW.toJSDate() });
  const mainLiveGuard = await guardFor(mainLiveSnap);
  assert('MainLive active is reported', mainLiveSnap.mainLiveRunning === true);
  assert('MainLive active pauses News', mainLiveGuard.allowed === false && mainLiveGuard.reason === 'main_live_running');

  const results = idlePipeline();
  results.resultsRunning = true;
  const resultsSnap = buildLiveHealthSnapshot(results, { now: NOW.toJSDate() });
  const resultsGuard = await guardFor(resultsSnap);
  assert('Results active is reported', resultsSnap.resultsRunning === true);
  assert('Results active pauses News', resultsGuard.allowed === false && resultsGuard.reason === 'results_running');

  const domain = idlePipeline();
  attachIdleMonitor(domain, true);
  const domainSnap = buildLiveHealthSnapshot(domain, { now: NOW.toJSDate() });
  const domainGuard = await guardFor(domainSnap);
  assert('DomainMonitor active is reported', domainSnap.domainMonitorRunning === true);
  assert('DomainMonitor active pauses News', domainGuard.allowed === false && domainGuard.reason === 'domain_monitor_running');

  const browser = idlePipeline();
  browser.browser.openPages = 1;
  const browserSnap = buildLiveHealthSnapshot(browser, { now: NOW.toJSDate() });
  const browserGuard = await guardFor(browserSnap);
  assert('browser busy is reported', browserSnap.browserBusy === true);
  assert('browser busy pauses News', browserGuard.allowed === false && browserGuard.reason === 'browser_busy');

  const pendingMain = idlePipeline();
  pendingMain._pendingMainLiveExtract = true;
  const pendingSnap = buildLiveHealthSnapshot(pendingMain, { now: NOW.toJSDate() });
  const pendingGuard = await guardFor(pendingSnap);
  assert('pending MainLive job is reported', pendingSnap.mainLivePending === true && pendingSnap.pending.mainLive === true);
  assert('pending MainLive job pauses News', pendingGuard.allowed === false && pendingGuard.reason === 'pending_main_live');

  console.log('Fail-closed News checks');
  const missingField = { ...idleSnap };
  delete missingField.resultsRunning;
  const missingGuard = await guardFor(missingField);
  assert('missing required field pauses News', missingGuard.allowed === false && missingGuard.reason === 'results_status_missing');

  const invalidBool = { ...idleSnap, resultsRunning: 'no' };
  const invalidBoolGuard = await guardFor(invalidBool);
  assert(
    'invalid Boolean pauses News',
    invalidBoolGuard.allowed === false && invalidBoolGuard.reason === 'results_status_missing'
  );

  const invalidTs = { ...idleSnap, generatedAt: 'not-a-timestamp' };
  const invalidTsGuard = await guardFor(invalidTs);
  assert('invalid timestamp pauses News', invalidTsGuard.allowed === false && invalidTsGuard.reason === 'health_invalid');

  const missingTs = { ...idleSnap };
  delete missingTs.generatedAt;
  const missingTsGuard = await guardFor(missingTs);
  assert(
    'missing timestamp pauses News',
    missingTsGuard.allowed === false && missingTsGuard.reason === 'health_timestamp_missing'
  );

  const stale = { ...idleSnap, generatedAt: '2026-12-24T01:00:00.000Z' };
  const staleGuard = await guardFor(stale);
  assert('stale timestamp pauses News', staleGuard.allowed === false && staleGuard.reason === 'health_stale');

  const unavailable = await evaluateResourceGuard({
    config: newsConfig(),
    now: NOW,
    osModule: healthyOs(),
    httpGet: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert(
    'unavailable health endpoint pauses News',
    unavailable.allowed === false && unavailable.reason === 'health_unavailable'
  );

  const noMonitor = new Pipeline({});
  guardTestPipeline(noMonitor);
  const invalidSnap = buildLiveHealthSnapshot(noMonitor, { now: NOW.toJSDate() });
  assert('missing DomainMonitor reports invalid snapshot', invalidSnap.liveStatusValid === false);
  const invalidSnapGuard = await guardFor({ ...invalidSnap, generatedAt: NOW.toISO() });
  assert(
    'invalid Live snapshot pauses News',
    invalidSnapGuard.allowed === false && invalidSnapGuard.reason === 'live_status_invalid'
  );

  console.log('HTTP health compatibility and Live behavior');
  const httpPipeline = idlePipeline();
  const app = createApp({
    pipeline: httpPipeline,
    cache: httpPipeline.cache,
    admin: null,
    env: { API_KEY: '', ENABLE_PUBLIC_JSON: 'false' },
  });
  const server = await listen(app);
  const port = server.address().port;
  try {
    const health = await getJson(port, '/api/health');
    const body = health.json;
    assert('health endpoint returns HTTP 200', health.status === 200);
    assert(
      'existing health fields remain backward-compatible',
      body.ok === true &&
        body.service === 'football-live-streaming-backend' &&
        body.timezone === 'Asia/Yangon' &&
        'lastRun' in body &&
        'lastHighlightRun' in body &&
        typeof body.running === 'boolean' &&
        typeof body.highlightRunning === 'boolean' &&
        body.locks &&
        body.pending &&
        typeof body.memoryMb === 'number' &&
        typeof body.uptimeSec === 'number'
    );
    assert(
      'expanded health fields are present',
      typeof body.generatedAt === 'string' &&
        typeof body.resultsRunning === 'boolean' &&
        typeof body.newsRunning === 'boolean' &&
        typeof body.mainLiveRunning === 'boolean' &&
        typeof body.mainLivePending === 'boolean' &&
        typeof body.domainMonitorRunning === 'boolean' &&
        typeof body.browserConnected === 'boolean' &&
        typeof body.browserBusy === 'boolean' &&
        body.liveStatusValid === true
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const diag = idle.getRuntimeDiagnostics();
  assert(
    'existing Live diagnostics remain available',
    typeof diag.running === 'boolean' &&
      typeof diag.highlightRunning === 'boolean' &&
      typeof diag.playbackRunning === 'boolean' &&
      diag.locks?.pipeline &&
      diag.pending &&
      typeof diag.pending.matches === 'boolean'
  );
  idle.running = true;
  assert('pipeline running flag still mutates independently of health reads', idle.running === true);
  idle.running = false;
  idle._pendingMatches = true;
  const queued = idle.getRuntimeDiagnostics();
  assert('pending Matches queue is unchanged by health reads', queued.pending.matches === true);
  // Diagnostics flags must not remain set when a later drain can run.
  clearDiagnosticQueueFlags(idle);

  idle.admin = {
    mainLive: {
      list: () => [],
      purgeExpired: () => [],
    },
    publish: {
      publishMainLive: async () => ({ ok: true }),
    },
  };
  const retry = await idle.retryPendingMainLiveExtracts({ actor: 'test' });
  assert('MainLive retry still returns the existing empty result', retry.attempted === 0);
  assert('MainLive activity counter clears after retry', idle._mainLiveExtractActive === 0);
  let blockedJobs = true;
  try {
    await assertRealJobsBlocked(idle, ['run', 'runResults', 'runHighlights', 'runNews', 'monitorHighlightPlayback']);
  } catch {
    blockedJobs = false;
  }
  assert('guarded pipeline cannot start a real heavy job', blockedJobs === true);
  clearDiagnosticQueueFlags(idle);

  const busyJobs = liveJobsBusy({ ...idleSnap, highlightRunning: true }, { now: NOW });
  assert('existing highlight busy detection still works', busyJobs.busy === true && busyJobs.reason === 'highlights_running');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
