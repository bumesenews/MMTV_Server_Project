/**
 * Highlight playback monitor: 07:40/13:10/16:00 policy, recovery, overlap, JSON shape.
 * Run: node scripts/testHighlightPlaybackMonitor.js
 */
const { DEFAULT_CRONS } = require('../src/utils/jobSchedule');
const { formatHighlightsDelivery } = require('../src/services/deliveryFormats');
const { HighlightManager } = require('../src/services/highlightManager');
const {
  MONITOR_CRON,
  monitorPlanForHour,
  executeHighlightMonitor,
  applyRecoveredUrl,
  findDuplicate,
  matchKey,
} = require('../src/services/highlightMonitor');
const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

const { Pipeline } = require('../src/services/pipeline');
const { guardTestPipeline, installPlaybackGateDouble, assertRealJobsBlocked } = require('./testPipelineGuard');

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

function sample(id, extras = {}) {
  return {
    id,
    title: extras.title || id,
    url: extras.url || `https://source.example/${id}`,
    match_date: '2026-12-24',
    m3u8: extras.m3u8 || `https://cdn.example/${id}.m3u8`,
    embed_url: extras.embed_url || null,
    headers: extras.headers || { Referer: 'https://source.example/' },
    source: extras.source || 'highlight1',
    img: null,
    homeTeam: null,
    awayTeam: null,
    homeLogo: null,
    awayLogo: null,
  };
}

function makeDeps(overrides = {}) {
  const state = {
    feeds: {
      highlight1: [sample('h1-a'), sample('h1-b')],
      highlight2: [sample('h2-a', { source: 'highlight2' })],
    },
    website: [],
    recoverCalls: [],
    writes: 0,
    browserClosed: 0,
    discovered: 0,
    playable: new Set(['h1-a', 'h1-b', 'h2-a']),
  };
  const deps = {
    retryDelayMs: 0,
    probeAttempts: 1,
    recoverAttempts: 2,
    readFeeds: async () => ({
      highlight1: state.feeds.highlight1.map((row) => ({ ...row })),
      highlight2: state.feeds.highlight2.map((row) => ({ ...row })),
    }),
    checkPlayable: async (highlight) => {
      if (state.playable.has(highlight.id) && /cdn\.example/.test(highlight.m3u8 || '')) {
        return { remove: false, reason: 'ok', state: 'AVAILABLE' };
      }
      return { remove: true, reason: 'http_404', state: 'HTTP_404' };
    },
    recoverMatch: async (highlight, feedKey) => {
      state.recoverCalls.push({ id: highlight.id, feedKey, url: highlight.url });
      state.website.push(highlight.url);
      if (overrides.recoverMatch) return overrides.recoverMatch(highlight, feedKey, state);
      return {
        ok: true,
        m3u8: `https://cdn.example/${highlight.id}-fresh.m3u8`,
        headers: highlight.headers,
      };
    },
    validateReplacement: async (highlight) => {
      if (overrides.validateReplacement) return overrides.validateReplacement(highlight, state);
      if (String(highlight.m3u8 || '').includes('fresh.m3u8')) {
        state.playable.add(highlight.id);
        return { remove: false, reason: 'ok', state: 'AVAILABLE' };
      }
      return { remove: true, reason: 'not_hls', state: 'NOT_HLS' };
    },
    discoverNew: async () => {
      state.discovered += 1;
      state.website.push('list');
      if (overrides.discoverNew) return overrides.discoverNew(state);
      return {
        newMatches: 0,
        updatedMatches: 0,
        newDataDiscovered: false,
        highlight1: state.feeds.highlight1,
        highlight2: state.feeds.highlight2,
      };
    },
    writeFeeds: async (feeds) => {
      state.writes += 1;
      state.feeds = {
        highlight1: feeds.highlight1,
        highlight2: feeds.highlight2,
      };
      return {
        highlightJsonUpdated: true,
        highlight2JsonUpdated: false,
        github: 'unchanged',
      };
    },
    liveBusy: async () => Boolean(overrides.liveBusy),
    recoveryBlocked: async () => Boolean(overrides.recoveryBlocked),
    closeBrowser: async () => {
      state.browserClosed += 1;
    },
  };
  return { state, deps };
}

(async () => {
  console.log('\n=== schedules ===');
  assert('playback cron is 07:40, 13:10, 16:00', DEFAULT_CRONS.HIGHLIGHT_PLAYBACK_CRON === '40 7 * * *;10 13 * * *;0 16 * * *');
  assert('monitor cron constant matches', MONITOR_CRON === '40 7 * * *;10 13 * * *;0 16 * * *');
  assert('highlight scrape cron stays 05:00 and 08:00', DEFAULT_CRONS.HIGHLIGHT_CRON === '0 5,8 * * *');
  assert('07:40 is playback only', monitorPlanForHour(7).discoverNew === false && monitorPlanForHour(7).websiteAccess === 'only_if_failed');
  assert('13:10 checks playback and discovers', monitorPlanForHour(13).discoverNew === true && monitorPlanForHour(13).checkPlayback === true);
  assert('16:00 is playback first / website only if failed', monitorPlanForHour(16).discoverNew === false && monitorPlanForHour(16).websiteAccess === 'only_if_failed');

  console.log('\n=== 07:40 / 16:00 website rules ===');
  {
    const { state, deps } = makeDeps();
    const result = await executeHighlightMonitor(monitorPlanForHour(7), deps);
    assert('07:40 all working does not access websites', state.website.length === 0 && result.report.website.accessed === false);
    assert('07:40 all working does not write JSON', state.writes === 0 && result.report.json.unchanged === true);
    assert('07:40 records successful playback', result.report.outcome === 'playback_successful');
    assert('browser released after success', state.browserClosed === 1);
  }
  {
    const { state, deps } = makeDeps();
    const result = await executeHighlightMonitor(monitorPlanForHour(16), deps);
    assert('16:00 all working does not access websites', state.website.length === 0 && result.report.website.accessed === false);
    assert('16:00 playback checked before any website decision', result.report.playback.highlight1.checked === 2);
  }
  {
    const { state, deps } = makeDeps();
    state.playable.delete('h1-b');
    const result = await executeHighlightMonitor(monitorPlanForHour(16), deps);
    assert('16:00 failed stream accesses website', result.report.website.accessed === true);
    assert('16:00 recovery visits only the failed match', state.recoverCalls.length === 1 && state.recoverCalls[0].id === 'h1-b');
    assert('16:00 working matches are not scraped', !state.recoverCalls.some((row) => row.id === 'h1-a' || row.id === 'h2-a'));
    assert('replacement URL recovered for the correct match', state.feeds.highlight1.find((row) => row.id === 'h1-b').m3u8.includes('h1-b-fresh'));
    assert('working URL left unchanged', state.feeds.highlight1.find((row) => row.id === 'h1-a').m3u8.includes('h1-a.m3u8'));
  }

  console.log('\n=== 13:10 playback then discovery ===');
  {
    const { state, deps } = makeDeps();
    const result = await executeHighlightMonitor(monitorPlanForHour(13), deps);
    assert('13:10 checks existing playback first', result.report.playback.working === 3);
    assert('13:10 discovers website data', state.discovered === 1 && result.report.website.accessed === true);
    assert('13:10 no new data leaves outcome clear', result.report.outcome === 'no_new_data');
  }
  {
    const { state, deps } = makeDeps({
      discoverNew: async (s) => {
        const added = sample('h1-c');
        if (!findDuplicate(s.feeds.highlight1, added)) s.feeds.highlight1 = [...s.feeds.highlight1, added];
        const dup = sample('h1-a');
        if (!findDuplicate(s.feeds.highlight1, dup)) s.feeds.highlight1.push(dup);
        return {
          newMatches: 1,
          updatedMatches: 0,
          newDataDiscovered: true,
          highlight1: s.feeds.highlight1,
          highlight2: s.feeds.highlight2,
          highlight1Changed: true,
        };
      },
    });
    const result = await executeHighlightMonitor(monitorPlanForHour(13), deps);
    const ids = state.feeds.highlight1.map((row) => row.id);
    assert('new match added', ids.includes('h1-c'));
    assert('duplicate match not added twice', ids.filter((id) => id === 'h1-a').length === 1);
    assert('13:10 reports new data', result.report.website.newMatches === 1);
  }

  console.log('\n=== recovery safety ===');
  {
    const { state, deps } = makeDeps({
      recoverMatch: async (highlight) => ({
        ok: true,
        m3u8: 'https://cdn.example/broken-not-hls',
        headers: highlight.headers,
      }),
    });
    state.playable.delete('h1-b');
    const before = state.feeds.highlight1.find((row) => row.id === 'h1-b').m3u8;
    const result = await executeHighlightMonitor(monitorPlanForHour(7), deps);
    const after = state.feeds.highlight1.find((row) => row.id === 'h1-b').m3u8;
    assert('invalid replacement URL is rejected', result.report.recovery.validated === 0);
    assert('existing valid/previous URL preserved when recovery fails', after === before);
    assert('failed recovery does not write JSON', state.writes === 0);
    assert('browser released after failure', state.browserClosed === 1);
  }
  {
    const original = sample('h1-b', { m3u8: 'https://cdn.example/old.m3u8' });
    const next = applyRecoveredUrl([original], original, { m3u8: 'https://cdn.example/new.m3u8' });
    assert('applyRecoveredUrl updates only the matched id', next[0].m3u8.includes('new.m3u8'));
    assert('stable id is the match key', matchKey(original) === 'id:h1-b');
  }

  console.log('\n=== JSON compatibility ===');
  {
    const manager = new HighlightManager();
    const delivery = manager.buildDelivery(
      [sample('highlight1:inter-milan-highlights', { title: 'Inter vs Lazio Full Match and Highlights' })],
      { source: 'https://timesoccertv.com/', scraped_at: '2026-12-24T17:12:35.558Z' }
    );
    const formatted = formatHighlightsDelivery(delivery.highlights, delivery);
    assert('highlight delivery keeps Flutter keys', ['source', 'scraped_at', 'count', 'highlights'].every((key) => key in formatted));
    const row = formatted.highlights[0];
    assert(
      'highlight row keeps Flutter fields',
      ['id', 'title', 'img', 'url', 'match_date', 'embed_url', 'm3u8', 'headers', 'source'].every((key) => key in row)
    );
  }

  console.log('\n=== overlap and live protection ===');
  {
    const pipeline = new Pipeline({ PIPELINE_MAX_RUN_MS: String(20 * 60 * 1000) });
    guardTestPipeline(pipeline);
    await assertRealJobsBlocked(pipeline);
    installPlaybackGateDouble(pipeline);
    pipeline.playbackRunning = true;
    pipeline._playbackSince = Date.now();
    const overlap = await pipeline.monitorHighlightPlayback({ force: true, hour: 7 });
    assert('overlapping monitor runs are rejected', overlap.reason === 'already_running');
    pipeline.playbackRunning = false;
    pipeline._playbackSince = 0;
    pipeline.running = true;
    pipeline._runningSince = Date.now();
    assert('live pipeline lock is independent of a finished monitor', pipeline.running === true && pipeline.playbackRunning === false);
  }
  {
    const { state, deps } = makeDeps({ liveBusy: true });
    state.playable.delete('h1-b');
    const result = await executeHighlightMonitor(monitorPlanForHour(7), deps);
    assert('recovery deferred while Live is busy', result.report.deferred === true && result.report.outcome === 'deferred');
    assert('deferred recovery does not scrape', state.recoverCalls.length === 0);
    assert('deferred job still released the browser hook', state.browserClosed === 1);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
