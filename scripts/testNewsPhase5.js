/**
 * PHASE 5 Breaking News push tests.
 * Uses mocks only. Does not send real FCM notifications.
 * Run: node scripts/testNewsPhase5.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseRssXml } = require('../src/news/articleExtract');
const { loadNewsConfig, SOURCE_POLICIES } = require('../src/news/config');
const { DeliveryStore } = require('../src/news/deliveryStore');
const { deliverNews } = require('../src/news/deliveryService');
const {
  sendBreakingPush,
  notificationTitle,
  buildPushPayload,
} = require('../src/news/fcmNewsPublisher');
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

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'news-phase5-'));
}

function phase5Config(dir, extra = {}) {
  return loadNewsConfig({
    NEWS_DATA_DIR: dir,
    NEWS_GITHUB_ENABLED: 'true',
    NEWS_TELEGRAM_ENABLED: 'false',
    NEWS_PUSH_ENABLED: 'true',
    NEWS_FCM_TOPIC: 'news',
    NEWS_GITHUB_TOKEN: 'news-github-token',
    NEWS_GITHUB_OWNER: 'news-owner',
    NEWS_GITHUB_REPO: 'news-repo',
    NEWS_GITHUB_BRANCH: 'main',
    NEWS_GITHUB_PATH: 'news.json',
    NEWS_DELIVERY_MAX_ATTEMPTS: '3',
    NEWS_AI_REWRITE_ENABLED: 'false',
    TZ: 'Asia/Yangon',
    ...extra,
  });
}

function sampleArticles() {
  return parseRssXml(ESPN_XML, SOURCE_POLICIES.espn).map((article) => ({
    ...article,
    category: article.title.startsWith('Breaking') ? 'breaking' : 'standard',
    notifyPush: article.title.startsWith('Breaking'),
    attribution: 'ESPN',
  }));
}

function sampleFeed(articles = sampleArticles()) {
  return {
    feed: 'news',
    generatedAt: '2026-12-24T00:00:00.000Z',
    timezone: 'Asia/Yangon',
    sourceUsed: 'espn',
    attributionRequired: true,
    count: articles.length,
    articles,
  };
}

function createGithubMock() {
  const remote = { sha: null, content: null, puts: 0 };
  return {
    remote,
    http: {
      get: async () => {
        if (!remote.sha) {
          const err = new Error('Not Found');
          err.response = { status: 404 };
          throw err;
        }
        return {
          data: {
            sha: remote.sha,
            content: Buffer.from(remote.content, 'utf8').toString('base64'),
          },
        };
      },
      put: async (_url, payload) => {
        remote.puts += 1;
        remote.content = Buffer.from(payload.content, 'base64').toString('utf8');
        remote.sha = `sha-${remote.puts}`;
        return { data: { content: { sha: remote.sha } } };
      },
    },
  };
}

function createMessagingMock({ failTimes = 0 } = {}) {
  const sent = [];
  let failuresLeft = failTimes;
  return {
    sent,
    send: async (payload) => {
      if (payload.topic !== 'news') {
        throw new Error(`unexpected topic ${payload.topic}`);
      }
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error('fcm unavailable');
      }
      sent.push(payload);
      return `msg-${sent.length}`;
    },
  };
}

async function run() {
  const articles = sampleArticles();
  const breaking = articles.find((item) => item.category === 'breaking');
  const standard = articles.find((item) => item.category === 'standard');

  console.log('Payload and title fallback');
  assert('missing Myanmar title uses original headline', notificationTitle(breaking) === breaking.originalTitle);
  const payload = buildPushPayload(breaking, 'news');
  assert('payload uses news topic and article id', payload.topic === 'news' && payload.data.articleId === breaking.id);
  assert('payload includes original URL', payload.data.url === breaking.url);
  assert('payload type is breaking_news', payload.data.type === 'breaking_news');

  console.log('Disabled push and missing credentials');
  const disabled = await sendBreakingPush({
    article: breaking,
    config: phase5Config(tempDir(), { NEWS_PUSH_ENABLED: 'false' }),
    messaging: createMessagingMock(),
  });
  assert('disabled push configuration skips send', disabled.skipped && disabled.reason === 'push_disabled');

  const missingCreds = await sendBreakingPush({
    article: breaking,
    config: {
      ...phase5Config(tempDir()),
      firebaseServiceAccountPath: path.join(tempDir(), 'missing.json'),
      firebaseServiceAccountJson: '',
    },
  });
  assert('missing Firebase credentials skip send', missingCreds.skipped && missingCreds.reason === 'missing_firebase_credentials');

  const standardPush = await sendBreakingPush({
    article: standard,
    config: phase5Config(tempDir()),
    messaging: createMessagingMock(),
  });
  assert('Standard News never triggers push', standardPush.skipped && standardPush.reason === 'standard_news_no_push');

  console.log('Delivery, retry, restart, published feed');
  const dir = tempDir();
  const config = phase5Config(dir);
  const github = createGithubMock();
  const messaging = createMessagingMock();
  const first = await deliverNews({
    config,
    feed: sampleFeed(),
    githubHttp: github.http,
    messaging,
    newlyStoredIds: articles.map((item) => item.id),
  });
  assert('Breaking News sends one push after GitHub publish', first.push.sent === 1 && messaging.sent.length === 1);
  assert('Standard News is not included in push sends', messaging.sent.every((item) => item.data.articleId === breaking.id));
  assert('push payload keeps article id and URL', messaging.sent[0].data.articleId === breaking.id && messaging.sent[0].data.url === breaking.url);

  const second = await deliverNews({
    config,
    feed: sampleFeed(),
    githubHttp: github.http,
    messaging,
    newlyStoredIds: [],
  });
  assert('successful delivery is not repeated', second.push.sent === 0 && second.push.skippedDuplicates === 1);

  const restartedMessaging = createMessagingMock();
  const restarted = await deliverNews({
    config,
    feed: sampleFeed(),
    githubHttp: github.http,
    messaging: restartedMessaging,
    newlyStoredIds: [],
  });
  assert('restart does not send duplicate push', restarted.push.sent === 0 && restartedMessaging.sent.length === 0);

  const retryDir = tempDir();
  const retryConfig = phase5Config(retryDir);
  const retryGithub = createGithubMock();
  const failing = createMessagingMock({ failTimes: 1 });
  const failedDelivery = await deliverNews({
    config: retryConfig,
    feed: sampleFeed(),
    githubHttp: retryGithub.http,
    messaging: failing,
    newlyStoredIds: articles.map((item) => item.id),
  });
  assert('failed push is recorded for retry', failedDelivery.push.failed === 1);
  const retryMessaging = createMessagingMock();
  const retried = await deliverNews({
    config: retryConfig,
    feed: sampleFeed(),
    githubHttp: retryGithub.http,
    messaging: retryMessaging,
    newlyStoredIds: [],
  });
  assert('retry after failed delivery sends once', retried.push.sent === 1 && retryMessaging.sent.length === 1);

  const unpublishedDir = tempDir();
  const unpublished = await deliverNews({
    config: phase5Config(unpublishedDir, { NEWS_GITHUB_ENABLED: 'false' }),
    feed: sampleFeed(),
    githubHttp: createGithubMock().http,
    messaging: createMessagingMock(),
    newlyStoredIds: articles.map((item) => item.id),
  });
  assert('push waits until article is in the published feed', unpublished.push.sent === 0);

  const startupDir = tempDir();
  const startupConfig = phase5Config(startupDir);
  const startupGithub = createGithubMock();
  await deliverNews({
    config: { ...startupConfig, pushEnabled: false },
    feed: sampleFeed(),
    githubHttp: startupGithub.http,
    messaging: createMessagingMock(),
    newlyStoredIds: articles.map((item) => item.id),
  });
  const startupMessaging = createMessagingMock();
  const startup = await deliverNews({
    config: startupConfig,
    feed: sampleFeed(),
    githubHttp: startupGithub.http,
    messaging: startupMessaging,
    newlyStoredIds: [],
  });
  assert('startup/restart does not notify old articles', startup.push.sent === 0 && startupMessaging.sent.length === 0);

  console.log('Opt-out and isolation');
  const fcmSource = fs.readFileSync('D:/Flutter_Projects/B_Strem_copyui/lib/services/fcm_service.dart', 'utf8');
  assert('Flutter still subscribes to dedicated news topic from notifyNews', fcmSource.includes("topicNews = 'news'") && fcmSource.includes('_settings.notifyNews'));
  assert('Flutter still preserves football_all and highlights topics', fcmSource.includes("topicAll = 'football_all'") && fcmSource.includes("topicHighlights = 'highlights'"));
  assert('News pushes are not sent to football_all', payload.topic !== 'football_all');

  const newsDir = path.join(__dirname, '..', 'src', 'news');
  const forbidden = ['githubService', 'telegram.service', 'pipeline', 'notificationService'];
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
  if (isolated) assert('News push stays isolated from live services', true);

  const tickDir = tempDir();
  const tickConfig = phase5Config(tickDir);
  const tickGithub = createGithubMock();
  const tickMessaging = createMessagingMock();
  const tick = await runNewsTick({
    config: tickConfig,
    skipGuard: true,
    now: require('luxon').DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 9 }, { zone: 'Asia/Yangon' }),
    httpGet: async (url) => {
      if (String(url).includes('espn.com')) return { status: 200, data: ESPN_XML };
      throw new Error(`unexpected url ${url}`);
    },
    githubHttp: tickGithub.http,
    messaging: tickMessaging,
  });
  assert('agent tick sends Breaking News push only', tick.push?.sent === 1 && tickMessaging.sent.length === 1);

  const paused = await runNewsTick({
    config: tickConfig,
    skipGuard: false,
    now: require('luxon').DateTime.fromObject({ year: 2026, month: 12, day: 23, hour: 23, minute: 30 }, { zone: 'Asia/Yangon' }),
    osModule: { totalmem: () => 1024 * 1024 * 1024, freemem: () => 400 * 1024 * 1024 },
    httpGet: async () => ({ data: { ok: true, running: false, memoryMb: 80 } }),
    githubHttp: tickGithub.http,
    messaging: createMessagingMock(),
  });
  assert('resource guard pause does not send push', paused.paused === true);

  const store = new DeliveryStore(tickConfig.deliveryPath);
  assert('push delivery status is stored independently', Boolean(store.state.push.articles[tickMessaging.sent[0].data.articleId]?.sentAt));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
