/**
 * PHASE 3 News Agent persistence, recovery, and isolation tests.
 * Run: node scripts/testNewsPhase3.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DateTime } = require('luxon');

const { parseRssXml } = require('../src/news/articleExtract');
const { DuplicateStore, readJsonResult } = require('../src/news/duplicateStore');
const { RetryQueue } = require('../src/news/retryQueue');
const { classifyArticle } = require('../src/news/classifier');
const { evaluateResourceGuard, idleLiveHealth } = require('../src/news/resourceGuard');
const { planNotification, queueBreakingNotification } = require('../src/news/notificationQueue');
const { processOneArticle, runNewsTick, loadExistingFeed } = require('../src/news/newsAgent');
const { loadNewsConfig, SOURCE_POLICIES } = require('../src/news/config');
const { summarizeArticle } = require('../src/news/summarizer');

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

const ESPN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<item>
  <title><![CDATA[Ronaldo scores 992nd career goal as Al Nassr win Saudi Super Cup]]></title>
  <description><![CDATA[Cristiano Ronaldo scored a second-half penalty as Al Nassr beat Al Ahli 3-1.]]></description>
  <link><![CDATA[https://www.espn.com/soccer/story/_/id/50867848/cristiano-ronaldo-992nd-goal-al-nassr-saudi-super-cup]]></link>
  <pubDate>Wed, 23 Dec 2026 20:57:41 EST</pubDate>
</item>
<item>
  <title><![CDATA[Breaking: Club confirms emergency coaching change]]></title>
  <description><![CDATA[The club confirmed the change on Wednesday.]]></description>
  <link><![CDATA[https://www.espn.com/soccer/story/_/id/1/breaking-coaching-change]]></link>
  <pubDate>Wed, 23 Dec 2026 21:00:00 EST</pubDate>
</item>
</channel></rss>`;

const ESPN_XML_REPEAT_TITLE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<item>
  <title><![CDATA[Ronaldo scores 992nd career goal as Al Nassr win Saudi Super Cup]]></title>
  <description><![CDATA[Same headline, different URL.]]></description>
  <link><![CDATA[https://www.espn.com/soccer/story/_/id/999/duplicate-title]]></link>
  <pubDate>Wed, 23 Dec 2026 20:57:41 EST</pubDate>
</item>
</channel></rss>`;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'news-phase3-'));
}

function testConfig(dir) {
  return loadNewsConfig({
    NEWS_DATA_DIR: dir,
    NEWS_HTTP_TIMEOUT_MS: '15000',
    NEWS_MAX_ARTICLES_PER_RUN: '2',
    NEWS_MAX_RETRY_ATTEMPTS: '3',
    NEWS_AI_REWRITE_ENABLED: 'false',
    NEWS_TELEGRAM_ENABLED: 'false',
    NEWS_GITHUB_ENABLED: 'false',
    NEWS_FCM_ENABLED: 'false',
    OPENAI_API_KEY: '',
    TZ: 'Asia/Yangon',
  });
}

function espnGet(xml = ESPN_XML) {
  return async (url) => {
    if (String(url).includes('espn.com')) return { status: 200, data: xml };
    throw new Error(`unexpected url ${url}`);
  };
}

function healthyOs() {
  return { totalmem: () => 1024 * 1024 * 1024, freemem: () => 400 * 1024 * 1024 };
}

async function run() {
  const morning = DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 9 }, { zone: 'Asia/Yangon' });
  const peak = DateTime.fromObject({ year: 2026, month: 12, day: 23, hour: 23, minute: 30 }, { zone: 'Asia/Yangon' });
  const afterPeak = DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 6 }, { zone: 'Asia/Yangon' });
  const beforeNewsWindow = DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 3 }, { zone: 'Asia/Yangon' });

  console.log('Persistence and recovery');
  const persistDir = tempDir();
  const persistConfig = testConfig(persistDir);
  const firstTick = await runNewsTick({
    config: persistConfig,
    skipGuard: true,
    now: morning,
    httpGet: espnGet(),
  });
  const savedNews = JSON.parse(fs.readFileSync(persistConfig.newsPath, 'utf8'));
  const savedState = JSON.parse(fs.readFileSync(persistConfig.statePath, 'utf8'));
  assert('first tick writes news.json articles', firstTick.stored === 2 && savedNews.count === 2);
  assert('state.json remembers both article ids', Object.keys(savedState.seen).length === 2);
  assert('retry.json exists after run', fs.existsSync(persistConfig.retryPath));

  const recoveredNews = loadExistingFeed(persistConfig.newsPath);
  const recoveredStore = new DuplicateStore(persistConfig.statePath);
  assert('news.json reloads after restart', recoveredNews.ok && recoveredNews.articles.length === 2);
  assert(
    'duplicate store recovers seen URLs after restart',
    recoveredStore.findDuplicate(parseRssXml(ESPN_XML, SOURCE_POLICIES.espn)[0]).duplicate === true
  );

  console.log('Duplicate detection across restarts and repeated RSS');
  const secondTick = await runNewsTick({
    config: persistConfig,
    skipGuard: true,
    now: morning,
    httpGet: espnGet(),
  });
  const thirdTick = await runNewsTick({
    config: persistConfig,
    skipGuard: true,
    now: morning,
    httpGet: espnGet(),
  });
  const afterRepeat = JSON.parse(fs.readFileSync(persistConfig.newsPath, 'utf8'));
  assert('restart tick stores no duplicates', secondTick.stored === 0 && thirdTick.stored === 0);
  assert('repeated RSS fetch does not grow news.json', afterRepeat.count === 2);
  assert('duplicate tick does not rewrite news.json', secondTick.rewritten === false && thirdTick.rewritten === false);

  const titleDup = await runNewsTick({
    config: persistConfig,
    skipGuard: true,
    now: morning,
    httpGet: espnGet(ESPN_XML_REPEAT_TITLE),
  });
  assert('same title hash and timestamp is treated as duplicate', titleDup.stored === 0);

  console.log('Breaking vs Standard classification');
  assert('Groundbreaking headline stays standard', classifyArticle({ title: 'Groundbreaking academy plan unveiled' }).category === 'standard');
  assert('Sources headline stays standard', classifyArticle({ title: 'Sources: Club in talks over striker' }).notifyPush === false);
  assert('Breaking news headline is breaking', classifyArticle({ title: 'Breaking news: Manager sacked' }).category === 'breaking');
  assert(
    'breaking word only in description stays standard',
    classifyArticle({
      title: 'Club statement issued on Wednesday',
      summary: 'Breaking news from the training ground',
    }).category === 'standard'
  );

  const notifyDir = tempDir();
  const notifyStore = new DuplicateStore(path.join(notifyDir, 'state.json'));
  const standardArticle = {
    ...parseRssXml(ESPN_XML, SOURCE_POLICIES.espn)[0],
    category: 'standard',
    notifyPush: true,
  };
  const standardPlan = planNotification(standardArticle, notifyStore);
  const standardQueued = queueBreakingNotification(standardArticle, notifyStore);
  assert('standard news never queues even if notifyPush is wrongly true', standardPlan.action === 'none' && standardQueued.action === 'none');
  assert('standard news writes no notification record', notifyStore.hasNotificationRecord(standardArticle.id) === false);

  const classDir = tempDir();
  const classConfig = testConfig(classDir);
  await runNewsTick({ config: classConfig, skipGuard: true, now: morning, httpGet: espnGet() });
  const classState = JSON.parse(fs.readFileSync(classConfig.statePath, 'utf8'));
  const classNews = JSON.parse(fs.readFileSync(classConfig.newsPath, 'utf8'));
  const standardStored = classNews.articles.find((item) => item.category === 'standard');
  const breakingStored = classNews.articles.find((item) => item.category === 'breaking');
  assert('stored standard article has notifyPush false', standardStored && standardStored.notifyPush === false);
  assert('stored breaking article has notifyPush true', breakingStored && breakingStored.notifyPush === true);
  assert('only breaking article is queued for push', Object.keys(classState.notifications).length === 1 && classState.notifications[breakingStored.id]);
  assert('standard article has no notification record', !classState.notifications[standardStored.id]);

  console.log('Resource guard');
  const guardConfig = testConfig(tempDir());
  const highRam = await evaluateResourceGuard({
    config: guardConfig,
    now: morning,
    osModule: { totalmem: () => 1024 * 1024 * 1024, freemem: () => 150 * 1024 * 1024 },
    httpGet: async () => ({ data: { ok: true, running: false, memoryMb: 80 } }),
  });
  assert('high RAM usage pauses news', highRam.allowed === false && highRam.reason === 'high_ram_usage');

  const lowFree = await evaluateResourceGuard({
    config: guardConfig,
    now: morning,
    osModule: { totalmem: () => 1024 * 1024 * 1024, freemem: () => 80 * 1024 * 1024 },
    httpGet: async () => ({ data: { ok: true, running: false } }),
  });
  assert('low free memory pauses news', lowFree.allowed === false && lowFree.reason === 'low_free_ram');

  const noHealth = await evaluateResourceGuard({
    config: guardConfig,
    now: morning,
    osModule: healthyOs(),
    httpGet: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert('unavailable health endpoint pauses news', noHealth.allowed === false && noHealth.reason === 'health_unavailable');

  const liveJobs = await evaluateResourceGuard({
    config: guardConfig,
    now: morning,
    osModule: healthyOs(),
    httpGet: async () => ({ data: { ok: true, running: true, memoryMb: 90 } }),
  });
  assert('live matches job pauses news', liveJobs.allowed === false && liveJobs.reason === 'matches_running');

  const resultsJob = await evaluateResourceGuard({
    config: guardConfig,
    now: morning,
    osModule: healthyOs(),
    httpGet: async () => ({ data: { ok: true, running: false, resultsRunning: true, memoryMb: 90 } }),
  });
  assert('results job pauses news', resultsJob.allowed === false && resultsJob.reason === 'results_running');

  const playbackJob = await evaluateResourceGuard({
    config: guardConfig,
    now: morning,
    osModule: healthyOs(),
    httpGet: async () => ({
      data: { ok: true, running: false, memoryMb: 90, locks: { highlightPlayback: { active: true } } },
    }),
  });
  assert('highlight playback pauses news', playbackJob.allowed === false && playbackJob.reason === 'highlight_playback_running');

  const peakGuard = await evaluateResourceGuard({
    config: guardConfig,
    now: peak,
    osModule: healthyOs(),
    httpGet: async () => {
      throw new Error('health should not be called during peak hours');
    },
  });
  assert('peak hours pause news', peakGuard.allowed === false && peakGuard.reason === 'peak_hours');

  const openGuard = await evaluateResourceGuard({
    config: guardConfig,
    now: afterPeak,
    osModule: healthyOs(),
    httpGet: async () => ({ data: idleLiveHealth({ generatedAt: afterPeak.toISO() }) }),
  });
  assert('06:00 Yangon is inside the News work window and can run', openGuard.allowed === true);

  const earlyGuard = await evaluateResourceGuard({
    config: guardConfig,
    now: beforeNewsWindow,
    osModule: healthyOs(),
    httpGet: async () => {
      throw new Error('health should not be called before 06:00 Yangon');
    },
  });
  assert('03:00 Yangon is outside the News work window', earlyGuard.allowed === false && earlyGuard.reason === 'peak_hours');

  const pauseDir = tempDir();
  const pauseConfig = testConfig(pauseDir);
  await runNewsTick({ config: pauseConfig, skipGuard: true, now: morning, httpGet: espnGet() });
  const beforePause = fs.readFileSync(pauseConfig.newsPath, 'utf8');
  const pausedTick = await runNewsTick({
    config: pauseConfig,
    skipGuard: false,
    now: peak,
    osModule: healthyOs(),
    httpGet: espnGet(),
  });
  const afterPause = fs.readFileSync(pauseConfig.newsPath, 'utf8');
  assert('peak-hour tick pauses', pausedTick.paused === true && pausedTick.reason === 'peak_hours');
  assert('paused tick leaves news.json unchanged', beforePause === afterPause);

  console.log('Failed RSS and malformed articles');
  const failDir = tempDir();
  const failConfig = testConfig(failDir);
  await runNewsTick({ config: failConfig, skipGuard: true, now: morning, httpGet: espnGet() });
  const beforeFail = fs.readFileSync(failConfig.newsPath, 'utf8');
  const failedTick = await runNewsTick({
    config: failConfig,
    skipGuard: true,
    now: morning,
    httpGet: async () => {
      throw new Error('rss timeout');
    },
  });
  const afterFail = fs.readFileSync(failConfig.newsPath, 'utf8');
  assert('failed RSS returns collection error', failedTick.ok === false);
  assert('failed RSS preserves existing news.json', beforeFail === afterFail && failedTick.preservedNews === true);

  const malformedXml = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item><title>No URL headline</title><description>Missing link</description></item>
    <item><link>https://www.espn.com/soccer/story/_/id/2/no-title</link></item>
  </channel></rss>`;
  const malformedParsed = parseRssXml(malformedXml, SOURCE_POLICIES.espn);
  assert('malformed RSS items are dropped before storage', malformedParsed.length === 0);

  const corruptDir = tempDir();
  const corruptConfig = testConfig(corruptDir);
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(corruptConfig.newsPath, '{not-valid-json', 'utf8');
  const corruptTick = await runNewsTick({
    config: corruptConfig,
    skipGuard: true,
    now: morning,
    httpGet: espnGet(),
  });
  assert('corrupt news.json is not overwritten', corruptTick.error === 'news_json_corrupt' && fs.readFileSync(corruptConfig.newsPath, 'utf8') === '{not-valid-json');

  const corruptStateDir = tempDir();
  const corruptStateConfig = testConfig(corruptStateDir);
  fs.writeFileSync(corruptStateConfig.statePath, '{bad-state', 'utf8');
  fs.writeFileSync(
    corruptStateConfig.newsPath,
    JSON.stringify({ feed: 'news', count: 1, articles: [{ id: 'keep-me', title: 'Keep' }] }, null, 2),
    'utf8'
  );
  const beforeCorruptStateNews = fs.readFileSync(corruptStateConfig.newsPath, 'utf8');
  const corruptStateTick = await runNewsTick({
    config: corruptStateConfig,
    skipGuard: true,
    now: morning,
    httpGet: espnGet(),
  });
  assert('corrupt state.json aborts the tick', corruptStateTick.error === 'state_json_corrupt');
  assert('corrupt state.json leaves news.json unchanged', fs.readFileSync(corruptStateConfig.newsPath, 'utf8') === beforeCorruptStateNews);

  console.log('Retry queue persistence and limits');
  const retryDir = tempDir();
  const retryPath = path.join(retryDir, 'retry.json');
  const retryArticle = parseRssXml(ESPN_XML, SOURCE_POLICIES.espn)[0];
  const retry = new RetryQueue(retryPath, { maxAttempts: 3 });
  retry.enqueue(retryArticle, 'timeout');
  retry.enqueue(retryArticle, 'timeout');
  const reloadedRetry = new RetryQueue(retryPath, { maxAttempts: 3 });
  assert('retry queue survives restart', reloadedRetry.peek(1)[0]?.id === retryArticle.id);
  const third = reloadedRetry.enqueue(retryArticle, 'timeout');
  const afterLimit = new RetryQueue(retryPath, { maxAttempts: 3 });
  assert('third failure exhausts retries', third.exhausted === true);
  assert('exhausted article leaves the retry queue', afterLimit.peek(5).length === 0);
  assert('exhausted article is recorded as a dead letter', afterLimit.isDead(retryArticle.id) === true);

  const rejectDir = tempDir();
  const rejectConfig = testConfig(rejectDir);
  const rejectStore = new DuplicateStore(rejectConfig.statePath);
  const rejectQueue = new RetryQueue(rejectConfig.retryPath, { maxAttempts: 3 });
  const malformedArticle = {
    id: 'malformed-1',
    source: 'espn',
    sourceName: 'ESPN',
    attribution: '',
    title: 'Malformed article',
    originalTitle: 'Malformed article',
    summary: 'No attribution',
    originalSummary: 'No attribution',
    url: 'https://www.espn.com/soccer/story/_/id/3/malformed',
    publishedAt: 'Wed, 23 Dec 2026 21:00:00 EST',
  };
  for (let i = 0; i < 3; i += 1) {
    await processOneArticle(malformedArticle, {
      config: rejectConfig,
      store: rejectStore,
      retryQueue: rejectQueue,
      log: { warn() {}, error() {} },
    });
  }
  const rejectReload = new DuplicateStore(rejectConfig.statePath);
  const queueReload = new RetryQueue(rejectConfig.retryPath, { maxAttempts: 3 });
  assert('malformed article is remembered after retry limit', rejectReload.findDuplicate(malformedArticle).duplicate === true);
  assert('malformed article does not remain queued forever', queueReload.peek(5).length === 0 && queueReload.isDead(malformedArticle.id));

  const corruptRetryDir = tempDir();
  const corruptRetryConfig = testConfig(corruptRetryDir);
  fs.writeFileSync(corruptRetryConfig.retryPath, '{bad-retry', 'utf8');
  fs.writeFileSync(
    corruptRetryConfig.newsPath,
    JSON.stringify({ feed: 'news', count: 1, articles: [{ id: 'keep-retry', title: 'Keep' }] }, null, 2),
    'utf8'
  );
  const beforeCorruptRetryNews = fs.readFileSync(corruptRetryConfig.newsPath, 'utf8');
  const corruptRetryTick = await runNewsTick({
    config: corruptRetryConfig,
    skipGuard: true,
    now: morning,
    httpGet: espnGet(),
  });
  assert('corrupt retry.json aborts the tick', corruptRetryTick.error === 'retry_json_corrupt');
  assert('corrupt retry.json leaves news.json unchanged', fs.readFileSync(corruptRetryConfig.newsPath, 'utf8') === beforeCorruptRetryNews);

  console.log('Rewrite remains disabled');
  const skipped = await summarizeArticle(parseRssXml(ESPN_XML, SOURCE_POLICIES.espn)[0], {
    config: testConfig(tempDir()),
    policy: SOURCE_POLICIES.espn,
  });
  assert('translation stays skipped when rewrite is disabled', skipped.translationStatus === 'skipped_source_terms' && skipped.aiCalled === false);

  console.log('Isolation');
  const newsDir = path.join(__dirname, '..', 'src', 'news');
  const forbidden = [
    'services/pipeline',
    'services/streamEngine',
    'admin/services/mainLiveService',
    'browser/puppeteerManager',
    'puppeteer',
    'githubService',
    'telegram.service',
    'cacheService',
    'streamValidator',
    'fixtureService',
  ];
  let isolated = true;
  for (const file of fs.readdirSync(newsDir).filter((name) => name.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(newsDir, file), 'utf8');
    const requireLines = text.split('\n').filter((line) => line.includes('require('));
    for (const token of forbidden) {
      if (requireLines.some((line) => line.includes(token))) {
        isolated = false;
        assert(`no ${token} import in ${file}`, false);
      }
    }
  }
  if (isolated) assert('news modules import no live streaming services', true);

  const { assertIsolation } = require('../src/news/index');
  let isolationOk = true;
  try {
    assertIsolation();
  } catch (err) {
    isolationOk = false;
    assert('runtime isolation check', false, err.message);
  }
  if (isolationOk) assert('runtime isolation check passes', true);

  const loadedLive = Object.keys(require.cache)
    .map((entry) => entry.replace(/\\/g, '/'))
    .filter((entry) =>
      [
        '/src/services/pipeline.js',
        '/src/services/streamEngine.js',
        '/src/browser/puppeteerManager.js',
        '/src/services/githubService.js',
        '/src/services/telegram.service.js',
      ].some((fragment) => entry.endsWith(fragment))
    );
  assert('requiring News Agent did not load live services', loadedLive.length === 0, loadedLive.join(', '));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
