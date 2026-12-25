/**
 * PHASE 12 News-only Live priority pause and recheck tests.
 * Uses mocks and temporary directories only. Does not send delivery requests.
 * Run: node scripts/testNewsPhase12.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DateTime } = require('luxon');

const { loadNewsConfig, SOURCE_POLICIES } = require('../src/news/config');
const { parseRssXml } = require('../src/news/articleExtract');
const { evaluateResourceGuard, idleLiveHealth, liveJobsBusy } = require('../src/news/resourceGuard');
const { runNewsTick } = require('../src/news/newsAgent');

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

const NOW = DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 9 }, { zone: 'Asia/Yangon' });

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'news-phase12-'));
}

function healthyOs() {
  return { totalmem: () => 1024 * 1024 * 1024, freemem: () => 400 * 1024 * 1024 };
}

function phase12Config(dir, extra = {}) {
  return loadNewsConfig({
    NEWS_DATA_DIR: dir,
    NEWS_HTTP_TIMEOUT_MS: '15000',
    NEWS_MAX_ARTICLES_PER_RUN: '3',
    NEWS_AI_REWRITE_ENABLED: 'false',
    NEWS_TELEGRAM_ENABLED: 'false',
    NEWS_GITHUB_ENABLED: 'false',
    NEWS_FCM_ENABLED: 'false',
    NEWS_PUSH_ENABLED: 'false',
    OPENAI_API_KEY: '',
    TZ: 'Asia/Yangon',
    ...extra,
  });
}

function isHealthUrl(url) {
  return String(url).includes('/api/health') || String(url).includes('health');
}

function freshIdle(overrides = {}) {
  return idleLiveHealth({ generatedAt: NOW.toISO(), ...overrides });
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function storedSeenCount(config) {
  if (!fs.existsSync(config.statePath)) return 0;
  const state = readJson(config.statePath);
  return Object.values(state.seen || {}).filter((item) => item.status === 'stored').length;
}

function storedArticleCount(config) {
  if (!fs.existsSync(config.articlesPath)) return 0;
  const data = readJson(config.articlesPath);
  return Array.isArray(data.articles) ? data.articles.length : 0;
}

function routedGet({ config, healthForCall, xml = ESPN_XML, counters }) {
  return async (url) => {
    if (isHealthUrl(url)) {
      counters.health += 1;
      const snapshot = healthForCall({
        call: counters.health,
        storedSeen: storedSeenCount(config),
        storedArticles: storedArticleCount(config),
        newsExists: fs.existsSync(config.newsPath),
      });
      if (snapshot instanceof Error) throw snapshot;
      return { status: 200, data: snapshot };
    }
    counters.rss += 1;
    counters.rssUrls.push(String(url));
    if (String(url).includes('espn.com')) return { status: 200, data: xml };
    throw new Error(`unexpected url ${url}`);
  };
}

function createGithubMock() {
  const remote = { puts: 0, gets: 0 };
  return {
    remote,
    http: {
      get: async () => {
        remote.gets += 1;
        const err = new Error('Not Found');
        err.response = { status: 404 };
        throw err;
      },
      put: async () => {
        remote.puts += 1;
        return { data: { content: { sha: 'sha-1' } } };
      },
    },
  };
}

async function run() {
  const defaults = loadNewsConfig({});
  assert(
    'delivery flags remain disabled by default',
    defaults.githubEnabled === false &&
      defaults.telegramEnabled === false &&
      defaults.fcmEnabled === false &&
      defaults.pushEnabled === false &&
      defaults.aiRewriteEnabled === false
  );

  console.log('Guard fail-closed Live detection');
  const guardConfig = phase12Config(tempDir());
  const idle = await evaluateResourceGuard({
    config: guardConfig,
    now: NOW,
    osModule: healthyOs(),
    httpGet: async () => ({ data: freshIdle() }),
  });
  assert('complete idle health allows News', idle.allowed === true);

  const busyBefore = await evaluateResourceGuard({
    config: guardConfig,
    now: NOW,
    osModule: healthyOs(),
    httpGet: async () => ({ data: freshIdle({ running: true }) }),
  });
  assert('Live busy health pauses News', busyBefore.allowed === false && busyBefore.reason === 'matches_running');

  const unavailable = await evaluateResourceGuard({
    config: guardConfig,
    now: NOW,
    osModule: healthyOs(),
    httpGet: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert('unavailable health endpoint pauses News', unavailable.allowed === false && unavailable.reason === 'health_unavailable');

  const invalid = await evaluateResourceGuard({
    config: guardConfig,
    now: NOW,
    osModule: healthyOs(),
    httpGet: async () => ({ data: 'not-json-health' }),
  });
  assert('invalid health response pauses News', invalid.allowed === false && invalid.reason === 'health_invalid');

  const missingResults = await evaluateResourceGuard({
    config: guardConfig,
    now: NOW,
    osModule: healthyOs(),
    httpGet: async () => {
      const health = freshIdle();
      delete health.resultsRunning;
      return { data: health };
    },
  });
  assert(
    'missing Results status pauses News',
    missingResults.allowed === false && missingResults.reason === 'results_status_missing'
  );

  const pendingMatches = await evaluateResourceGuard({
    config: guardConfig,
    now: NOW,
    osModule: healthyOs(),
    httpGet: async () => ({ data: freshIdle({ pending: { matches: true } }) }),
  });
  assert(
    'pending Live jobs pause News',
    pendingMatches.allowed === false && pendingMatches.reason === 'pending_matches'
  );

  const pendingHighlights = liveJobsBusy(freshIdle({ pending: { highlights: true } }));
  const pendingTips = liveJobsBusy(freshIdle({ pending: { tips: true } }));
  assert('pending highlights pause News', pendingHighlights.busy === true && pendingHighlights.reason === 'pending_highlights');
  assert('pending tips pause News', pendingTips.busy === true && pendingTips.reason === 'pending_tips');

  const lowRam = await evaluateResourceGuard({
    config: guardConfig,
    now: NOW,
    osModule: { totalmem: () => 1024 * 1024 * 1024, freemem: () => 80 * 1024 * 1024 },
    httpGet: async () => ({ data: freshIdle() }),
  });
  assert('low RAM pauses News', lowRam.allowed === false && lowRam.reason === 'low_free_ram');

  const stale = await evaluateResourceGuard({
    config: guardConfig,
    now: NOW,
    osModule: healthyOs(),
    httpGet: async () => ({
      data: freshIdle({ generatedAt: '2026-12-24T01:00:00.000Z' }),
    }),
  });
  assert('stale health pauses News when freshness is present', stale.allowed === false && stale.reason === 'health_stale');

  console.log('Tick recheck and mid-tick pause');

  const busyTickDir = tempDir();
  const busyTickConfig = phase12Config(busyTickDir);
  const busyTickCounters = { health: 0, rss: 0, rssUrls: [] };
  const busyTick = await runNewsTick({
    config: busyTickConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: routedGet({
      config: busyTickConfig,
      counters: busyTickCounters,
      healthForCall: () => freshIdle({ highlightRunning: true }),
    }),
  });
  assert('Live busy before tick pauses News', busyTick.paused === true && busyTick.reason === 'highlights_running');
  assert('Live busy before tick starts no RSS request', busyTickCounters.rss === 0);
  assert('Live busy before tick writes no public feed', !fs.existsSync(busyTickConfig.newsPath));

  const rssDir = tempDir();
  const rssConfig = phase12Config(rssDir);
  const rssCounters = { health: 0, rss: 0, rssUrls: [] };
  const rssPause = await runNewsTick({
    config: rssConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: routedGet({
      config: rssConfig,
      counters: rssCounters,
      healthForCall: ({ call }) => (call === 1 ? freshIdle() : freshIdle({ tipsRunning: true })),
    }),
  });
  assert('Live becoming busy before RSS pauses News', rssPause.paused === true && rssPause.reason === 'tips_running');
  assert('Live becoming busy before RSS starts no RSS request', rssCounters.rss === 0);
  assert('pause before RSS records a stage', String(rssPause.stage || '').startsWith('rss'));

  const betweenDir = tempDir();
  const betweenConfig = phase12Config(betweenDir);
  const betweenCounters = { health: 0, rss: 0, rssUrls: [] };
  const betweenPause = await runNewsTick({
    config: betweenConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: routedGet({
      config: betweenConfig,
      counters: betweenCounters,
      healthForCall: ({ storedSeen }) =>
        storedSeen >= 1 ? freshIdle({ running: true }) : freshIdle(),
    }),
  });
  const betweenState = readJson(betweenConfig.statePath);
  const betweenArticles = fs.existsSync(betweenConfig.articlesPath) ? readJson(betweenConfig.articlesPath) : { articles: [] };
  assert('Live becoming busy between articles pauses News', betweenPause.paused === true && betweenPause.reason === 'matches_running');
  assert('first completed article is preserved locally', betweenPause.stored === 1 && betweenArticles.articles.length === 1);
  assert('second article is not processed after the pause', betweenPause.processed === 1);
  assert('pause between articles does not publish news.json', !fs.existsSync(betweenConfig.newsPath));
  assert('completed duplicate state remains valid JSON', Boolean(betweenState.seen) && storedSeenCount(betweenConfig) === 1);

  const publishDir = tempDir();
  const publishConfig = phase12Config(publishDir);
  const publishCounters = { health: 0, rss: 0, rssUrls: [] };
  const publishPause = await runNewsTick({
    config: publishConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: routedGet({
      config: publishConfig,
      counters: publishCounters,
      healthForCall: ({ storedArticles }) =>
        storedArticles >= 1 ? freshIdle({ playbackRunning: true }) : freshIdle(),
    }),
  });
  const publishArticles = readJson(publishConfig.articlesPath);
  assert(
    'Live becoming busy before local publication pauses News',
    publishPause.paused === true && publishPause.reason === 'playback_running'
  );
  assert('completed local articles are preserved before publication', publishArticles.articles.length >= 1);
  assert('paused publication leaves news.json unpublished', !fs.existsSync(publishConfig.newsPath));

  const unavailableDir = tempDir();
  const unavailableConfig = phase12Config(unavailableDir);
  const unavailableTick = await runNewsTick({
    config: unavailableConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: async (url) => {
      if (isHealthUrl(url)) throw new Error('connect failed');
      throw new Error(`RSS should not run: ${url}`);
    },
  });
  assert(
    'tick pauses when health endpoint is unavailable',
    unavailableTick.paused === true && unavailableTick.reason === 'health_unavailable'
  );

  const invalidDir = tempDir();
  const invalidConfig = phase12Config(invalidDir);
  const invalidTick = await runNewsTick({
    config: invalidConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: async (url) => {
      if (isHealthUrl(url)) return { status: 200, data: ['invalid'] };
      throw new Error(`RSS should not run: ${url}`);
    },
  });
  assert('tick pauses on invalid health response', invalidTick.paused === true && invalidTick.reason === 'health_invalid');

  const missingDir = tempDir();
  const missingConfig = phase12Config(missingDir);
  const missingTick = await runNewsTick({
    config: missingConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: async (url) => {
      if (isHealthUrl(url)) {
        const health = freshIdle();
        delete health.resultsRunning;
        return { status: 200, data: health };
      }
      throw new Error(`RSS should not run: ${url}`);
    },
  });
  assert(
    'tick pauses when Results status is missing',
    missingTick.paused === true && missingTick.reason === 'results_status_missing'
  );

  const pendingDir = tempDir();
  const pendingConfig = phase12Config(pendingDir);
  const pendingTick = await runNewsTick({
    config: pendingConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: async (url) => {
      if (isHealthUrl(url)) return { status: 200, data: freshIdle({ pending: { matches: true } }) };
      throw new Error(`RSS should not run: ${url}`);
    },
  });
  assert('tick pauses on pending Live jobs', pendingTick.paused === true && pendingTick.reason === 'pending_matches');

  const ramDir = tempDir();
  const ramConfig = phase12Config(ramDir);
  const ramTick = await runNewsTick({
    config: ramConfig,
    skipGuard: false,
    now: NOW,
    osModule: { totalmem: () => 1024 * 1024 * 1024, freemem: () => 80 * 1024 * 1024 },
    httpGet: async (url) => {
      throw new Error(`health and RSS should not run: ${url}`);
    },
  });
  assert('tick pauses on low RAM', ramTick.paused === true && ramTick.reason === 'low_free_ram');

  console.log('Safe pause, delivery isolation, and resume');
  const preserveDir = tempDir();
  const preserveConfig = phase12Config(preserveDir);
  const firstIdle = { health: 0, rss: 0, rssUrls: [] };
  const firstTick = await runNewsTick({
    config: preserveConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: routedGet({
      config: preserveConfig,
      counters: firstIdle,
      healthForCall: () => freshIdle(),
    }),
  });
  const beforePauseNews = fs.readFileSync(preserveConfig.newsPath, 'utf8');
  const beforePauseArticles = fs.readFileSync(preserveConfig.articlesPath, 'utf8');
  JSON.parse(beforePauseNews);
  JSON.parse(beforePauseArticles);
  assert('idle tick publishes a valid local feed', firstTick.ok === true && firstTick.paused === false && firstTick.stored === 2);

  const pauseCounters = { health: 0, rss: 0, rssUrls: [] };
  const pausedAgain = await runNewsTick({
    config: preserveConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: routedGet({
      config: preserveConfig,
      counters: pauseCounters,
      healthForCall: () => freshIdle({ running: true }),
    }),
  });
  const afterPauseNews = fs.readFileSync(preserveConfig.newsPath, 'utf8');
  const afterPauseArticles = fs.readFileSync(preserveConfig.articlesPath, 'utf8');
  assert('later busy tick pauses without starting RSS', pausedAgain.paused === true && pauseCounters.rss === 0);
  assert('safe pause leaves completed news.json unchanged and valid', afterPauseNews === beforePauseNews && Boolean(JSON.parse(afterPauseNews).articles));
  assert('safe pause leaves completed articles.json valid', Boolean(JSON.parse(afterPauseArticles).articles));

  const deliveryDir = tempDir();
  const deliveryConfig = phase12Config(deliveryDir, {
    NEWS_GITHUB_ENABLED: 'true',
    NEWS_TELEGRAM_ENABLED: 'true',
    NEWS_PUSH_ENABLED: 'true',
    NEWS_GITHUB_TOKEN: 'news-github-token',
    NEWS_GITHUB_OWNER: 'news-owner',
    NEWS_GITHUB_REPO: 'news-repo',
    NEWS_TELEGRAM_BOT_TOKEN: 'news-bot-token',
    TELEGRAM_NEWS_CHANNEL_ID: 'news-channel',
    NEWS_FCM_TOPIC: 'news',
  });
  const github = createGithubMock();
  const telegramPosts = [];
  const pushSends = [];
  const deliveryCounters = { health: 0, rss: 0, rssUrls: [] };
  const deliveryPause = await runNewsTick({
    config: deliveryConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: routedGet({
      config: deliveryConfig,
      counters: deliveryCounters,
      healthForCall: ({ newsExists }) =>
        newsExists ? freshIdle({ running: true }) : freshIdle(),
    }),
    githubHttp: github.http,
    telegramHttpPost: async (_url, body) => {
      telegramPosts.push(body);
      return { data: { ok: true, result: { message_id: telegramPosts.length } } };
    },
    messaging: {
      send: async (payload) => {
        pushSends.push(payload);
        return 'msg-1';
      },
    },
  });
  assert('News pauses before delivery when Live becomes busy', deliveryPause.paused === true);
  assert('no GitHub delivery after a pause', github.remote.puts === 0 && github.remote.gets === 0);
  assert('no Telegram delivery after a pause', telegramPosts.length === 0);
  assert('no push delivery after a pause', pushSends.length === 0);

  const resumeDir = tempDir();
  const resumeConfig = phase12Config(resumeDir);
  const resumePause = await runNewsTick({
    config: resumeConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: async (url) => {
      if (isHealthUrl(url)) throw new Error('health down');
      throw new Error(`RSS should not run: ${url}`);
    },
  });
  assert('News pauses while health is unsafe', resumePause.paused === true && resumePause.reason === 'health_unavailable');
  const resumeCounters = { health: 0, rss: 0, rssUrls: [] };
  const resumed = await runNewsTick({
    config: resumeConfig,
    skipGuard: false,
    now: NOW,
    osModule: healthyOs(),
    httpGet: routedGet({
      config: resumeConfig,
      counters: resumeCounters,
      healthForCall: () => freshIdle(),
    }),
  });
  assert('News resumes on a later tick after health becomes safe', resumed.paused === false && resumed.stored === 2);
  assert('resumed tick writes a valid public feed', fs.existsSync(resumeConfig.newsPath) && readJson(resumeConfig.newsPath).count === 2);

  const parsedEspn = parseRssXml(ESPN_XML, SOURCE_POLICIES.espn);
  assert('phase 12 fixture still parses two ESPN articles', parsedEspn.length === 2);

  const newsDir = path.join(__dirname, '..', 'src', 'news');
  const forbidden = ['pipeline', 'streamEngine', 'mainLiveService', 'githubService', 'telegram.service'];
  let isolated = true;
  for (const file of fs.readdirSync(newsDir).filter((name) => name.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(newsDir, file), 'utf8');
    const requireLines = text.split('\n').filter((line) => line.includes('require('));
    if (forbidden.some((token) => requireLines.some((line) => line.includes(token)))) {
      isolated = false;
    }
  }
  assert('News modules stay isolated from Live services', isolated);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
