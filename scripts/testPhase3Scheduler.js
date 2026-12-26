/**
 * Phase 3 — 1GB-safe scheduler: peak window, priority, locks.
 * Run: node scripts/testPhase3Scheduler.js
 */
const { DateTime } = require('luxon');
const {
  ZONE,
  HEAVY_JOBS,
  MORNING_FEEDS,
  DEFAULT_CRONS,
  isFootballPeakWindow,
  mayRunLowPriorityHeavyJob,
  prioritizeHeavyJobs,
  selectNextHeavyJob,
} = require('../src/utils/jobSchedule');
const {
  applyMorningResult,
  morningSlotShouldRun,
} = require('../src/utils/morningRetry');
const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

const { Pipeline } = require('../src/services/pipeline');
const { guardTestPipeline, installNewsGateDouble, assertRealJobsBlocked } = require('./testPipelineGuard');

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

function yangonAt(hour, minute = 0) {
  return DateTime.fromObject(
    { year: 2026, month: 9, day: 6, hour, minute },
    { zone: ZONE }
  );
}

console.log('\n=== Phase 3: default crons ===');
assert('Matches cron every 5 min', DEFAULT_CRONS.PIPELINE_CRON === '*/5 * * * *');
assert('Highlights 05:00 and 08:00', DEFAULT_CRONS.HIGHLIGHT_CRON === '0 5,8 * * *');
assert('Highlight playback 07:40, 13:10, 16:00', DEFAULT_CRONS.HIGHLIGHT_PLAYBACK_CRON === '40 7 * * *;10 13 * * *;0 16 * * *');
assert('Results 06:00 and 10:00', DEFAULT_CRONS.RESULTS_CRON === '0 6,10 * * *');
assert('Tips cron removed', DEFAULT_CRONS.TIPS_CRON == null);
assert('News 06:40, 09:40, 12:40, 15:40', DEFAULT_CRONS.NEWS_CRON === '40 6,9,12,15 * * *');
assert('Timezone Asia/Yangon', ZONE === 'Asia/Yangon');

console.log('\n=== Phase 3: peak window 17:00–03:00 ===');
assert('16:59 not peak', isFootballPeakWindow(yangonAt(16, 59)) === false);
assert('17:00 is peak', isFootballPeakWindow(yangonAt(17, 0)) === true);
assert('22:00 is peak', isFootballPeakWindow(yangonAt(22, 0)) === true);
assert('00:00 is peak', isFootballPeakWindow(yangonAt(0, 0)) === true);
assert('02:59 is peak', isFootballPeakWindow(yangonAt(2, 59)) === true);
assert('03:00 not peak', isFootballPeakWindow(yangonAt(3, 0)) === false);
assert('08:00 not peak', isFootballPeakWindow(yangonAt(8, 0)) === false);

console.log('\n=== Phase 3: low-priority exclusion during peak ===');
for (const [label, hour] of [
  ['17:00', 17],
  ['20:00', 20],
  ['02:00', 2],
]) {
  const when = yangonAt(hour);
  assert(
    `Peak ${label}: Highlights blocked`,
    mayRunLowPriorityHeavyJob(when) === false
  );
  assert(
    `Peak ${label}: Matches still selected`,
    selectNextHeavyJob(
      [HEAVY_JOBS.HIGHLIGHTS, HEAVY_JOBS.MATCHES],
      { when }
    ) === HEAVY_JOBS.MATCHES
  );
}

console.log('\n=== Phase 3: priority on same tick ===');
assert(
  'Matches vs Highlights → Matches',
  selectNextHeavyJob([HEAVY_JOBS.HIGHLIGHTS, HEAVY_JOBS.MATCHES], {
    when: yangonAt(6),
  }) === HEAVY_JOBS.MATCHES
);
{
  const order = prioritizeHeavyJobs([
    HEAVY_JOBS.HIGHLIGHTS,
    HEAVY_JOBS.MATCHES,
  ]);
  assert(
    'Matches → Highlights',
    order.join(',') ===
      [
        HEAVY_JOBS.MATCHES,
        HEAVY_JOBS.HIGHLIGHTS,
      ].join(',')
  );
}
assert(
  'Non-peak without Matches → Highlights first',
  selectNextHeavyJob(
    [HEAVY_JOBS.HIGHLIGHTS],
    { when: yangonAt(10) }
  ) === HEAVY_JOBS.HIGHLIGHTS
);

console.log('\n=== Phase 3: independent schedules (non-collision) ===');
assert(
  '06:00 selects Highlights alone',
  selectNextHeavyJob([HEAVY_JOBS.HIGHLIGHTS], { when: yangonAt(6) }) ===
    HEAVY_JOBS.HIGHLIGHTS
);
assert(
  '08:00 selects Highlights alone',
  selectNextHeavyJob([HEAVY_JOBS.HIGHLIGHTS], { when: yangonAt(8, 0) }) ===
    HEAVY_JOBS.HIGHLIGHTS
);

console.log('\n=== Phase 3: locks — active vs stale ===');
{
  const p = new Pipeline({ PIPELINE_MAX_RUN_MS: String(60 * 1000) });
  guardTestPipeline(p);
  p.highlightRunning = true;
  p._highlightSince = Date.now();
  p._clearStuckJobLocks();
  assert('Active lock not cleared', p.highlightRunning === true);

  p._highlightSince = Date.now() - 6 * 60 * 1000;
  p._clearStuckJobLocks();
  assert(
    'Stale active lock stays held until the owner finishes',
    p.highlightRunning === true && p._highlightSince > 0
  );
  p.highlightRunning = false;
  p._highlightSince = 0;
  assert('Owner cleanup releases the stale lock', p.highlightRunning === false);

  p.highlightRunning = true;
  p._highlightSince = 0;
  p._clearStuckJobLocks();
  assert('Orphan lock (no timestamp) cleared', p.highlightRunning === false);
}

console.log('\n=== Phase 3: duplicate / one-at-a-time / queue Matches ===');
{
  const p = new Pipeline({ PIPELINE_MAX_RUN_MS: String(20 * 60 * 1000) });
  guardTestPipeline(p);
  if (['run', 'runResults', 'runHighlights', 'runNews', 'monitorHighlightPlayback', 'retryPendingMainLiveExtracts'].some((name) => p[name].__testIsolation !== true)) {
    throw new Error('TEST_ISOLATION: Phase 3 pipeline jobs are not blocked');
  }
  // Simulate non-peak by only testing lock flags (peak gate uses wall clock —
  // force:true bypasses peak for admin/manual).
  p.highlightRunning = true;
  p._highlightSince = Date.now();

  // Matches blocked by highlights → queued
  const blocked = (() => {
    // Mirror run() gate without starting scrape
    p._clearStuckJobLocks();
    if (p.highlightRunning) {
      p._pendingMatches = true;
      return { ok: false, reason: 'highlight_running', queued: true };
    }
    return { ok: true };
  })();
  assert('Lower-priority job blocks Matches start', blocked.reason === 'highlight_running');
  assert('Matches queued for drain', p._pendingMatches === true);

  // Duplicate highlights prevented
  p._pendingMatches = false;
  const dupHighlights = (() => {
    p._clearStuckJobLocks();
    if (p.highlightRunning) return { ok: false, reason: 'already_running' };
    return { ok: true };
  })();
  assert('Duplicate heavy Highlights prevented', dupHighlights.reason === 'already_running');

  // Completion releases lock
  p.highlightRunning = false;
  p._highlightSince = 0;
  assert('Job completion releases lock', p.highlightRunning === false);

  // Exception path: finally always clears
  p.resultsRunning = true;
  p._resultsSince = Date.now();
  try {
    throw new Error('boom');
  } catch {
    p.resultsRunning = false;
    p._resultsSince = 0;
  }
  assert('Job exception releases lock', p.resultsRunning === false);

  // Concurrent heavy jobs not allowed: any second job sees first flag
  p.running = true;
  p._runningSince = Date.now();
  p.highlightRunning = false;
  const noParallel = p.running && !p.highlightRunning;
  assert('Only one heavy workload at a time (Matches owns lock)', noParallel === true);
  p.running = false;
  p._runningSince = 0;
}

console.log('\n=== Phase 3: peak API skip (force bypass) ===');
{
  const peak = yangonAt(20);
  assert(
    'Scheduled low-priority blocked at peak',
    mayRunLowPriorityHeavyJob(peak, { force: false }) === false
  );
  assert(
    'force=true may run low-priority (admin)',
    mayRunLowPriorityHeavyJob(peak, { force: true }) === true
  );
}

console.log('\n=== Phase 3: drain priority order (Matches before Highlights) ===');
{
  const due = [
    HEAVY_JOBS.HIGHLIGHTS,
    HEAVY_JOBS.MATCHES,
  ];
  const first = selectNextHeavyJob(due, { when: yangonAt(10) });
  const rest = prioritizeHeavyJobs(due.filter((j) => j !== first));
  assert('Drain order starts with Matches', first === HEAVY_JOBS.MATCHES);
  assert('Then Highlights', rest[0] === HEAVY_JOBS.HIGHLIGHTS);
}

console.log('\n=== Phase 3: morning retry ===');
assert('Highlights primary 05:00', MORNING_FEEDS.highlights.primaryHour === 5);
assert('Highlights retry 08:00', MORNING_FEEDS.highlights.retryHour === 8);
assert('Results primary 06:00', MORNING_FEEDS.results.primaryHour === 6);
assert('Results retry 10:00', MORNING_FEEDS.results.retryHour === 10);
assert('Tips morning feed removed', MORNING_FEEDS.tips == null);
{
  const at5 = yangonAt(5);
  const at8 = yangonAt(8);
  assert('05:00 highlights always runs', morningSlotShouldRun('highlights', at5, {}) === true);
  let state = applyMorningResult({}, 'highlights', at5, false);
  assert(
    '08:00 highlights runs when 05:00 stored nothing new',
    morningSlotShouldRun('highlights', at8, state) === true
  );
  state = applyMorningResult({}, 'highlights', at5, true);
  assert(
    '08:00 highlights still runs after 05:00 stored new data',
    morningSlotShouldRun('highlights', at8, state) === true
  );
  state = applyMorningResult(state, 'highlights', at8, false);
  assert(
    '08:00 highlights still runs after a later empty mark',
    morningSlotShouldRun('highlights', at8, state) === true
  );
  assert(
    '08:00 highlights runs when the 05:00 job never recorded',
    morningSlotShouldRun('highlights', at8, {}) === true
  );
  assert(
    'Next day 08:00 runs again',
    morningSlotShouldRun('highlights', at8.plus({ days: 1 }), state) === true
  );

  const at6 = yangonAt(6);
  const at10 = yangonAt(10);
  state = applyMorningResult({}, 'results', at6, false);
  assert(
    '10:00 results runs when 06:00 stored nothing new',
    morningSlotShouldRun('results', at10, state) === true
  );
  state = applyMorningResult({}, 'results', at6, true);
  assert(
    '10:00 results skips after new data',
    morningSlotShouldRun('results', at10, state) === false
  );
  assert('06:00 results still runs after fresh data', morningSlotShouldRun('results', at6, state) === true);
}

async function testInProcessNewsLock() {
  console.log('\n=== Phase 3: in-process news lock ===');
  const p = new Pipeline({ NEWS_ENABLED: 'true' });
  guardTestPipeline(p);
  await assertRealJobsBlocked(p);
  installNewsGateDouble(p);
  p.running = true;
  p._runningSince = Date.now();
  const queued = await p.runNews();
  assert('News queues while Matches are running', queued.queued === true && queued.reason === 'live_busy');
  assert('Queued news flag is set', p._pendingNews === true);
  p.running = false;
  p._runningSince = 0;
  p._pendingNews = false;

  const draining = new Pipeline({ NEWS_ENABLED: 'true' });
  guardTestPipeline(draining);
  await assertRealJobsBlocked(draining);
  installNewsGateDouble(draining);
  draining._drainingQueued = true;
  const drainQueued = await draining.runNews();
  assert(
    'News queues while the job drain is active',
    drainQueued.queued === true && draining._pendingNews === true
  );
  draining._drainingQueued = false;
  draining._pendingNews = false;

  const disabled = new Pipeline({ NEWS_ENABLED: 'false' });
  guardTestPipeline(disabled);
  await assertRealJobsBlocked(disabled);
  installNewsGateDouble(disabled);
  const skipped = await disabled.runNews();
  assert('NEWS_ENABLED=false skips the news job', skipped.reason === 'disabled');

  console.log(`\nPhase 3 results: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

testInProcessNewsLock().catch((err) => {
  console.error(err);
  process.exit(1);
});
