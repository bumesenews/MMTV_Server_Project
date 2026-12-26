/**
 * PHASE 4 isolated News delivery tests.
 * Uses mocks only. Does not publish to GitHub or send Telegram messages.
 * Run: node scripts/testNewsPhase4.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseRssXml } = require('../src/news/articleExtract');
const { loadNewsConfig, SOURCE_POLICIES } = require('../src/news/config');
const { publishLocalNews } = require('../src/news/newsPublisher');
const { DeliveryStore } = require('../src/news/deliveryStore');
const { publishNewsFeed, contentHash } = require('../src/news/githubNewsPublisher');
const { sendNewsArticle, formatNewsMessage, assertNewsChannel } = require('../src/news/telegramChannel');
const { deliverNews } = require('../src/news/deliveryService');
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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'news-phase4-'));
}

function deliveryConfig(dir, extra = {}) {
  return loadNewsConfig({
    NEWS_DATA_DIR: dir,
    NEWS_GITHUB_ENABLED: 'true',
    NEWS_TELEGRAM_ENABLED: 'true',
    NEWS_GITHUB_TOKEN: 'news-github-token',
    NEWS_GITHUB_OWNER: 'news-owner',
    NEWS_GITHUB_REPO: 'news-repo',
    NEWS_GITHUB_BRANCH: 'main',
    NEWS_GITHUB_PATH: 'news.json',
    NEWS_GITHUB_MAX_RETRIES: '3',
    TELEGRAM_BOT_TOKEN: 'monitor-bot-token',
    NEWS_TELEGRAM_BOT_TOKEN: 'news-bot-token',
    TELEGRAM_NEWS_CHANNEL_ID: 'news-channel',
    TELEGRAM_CHAT_ID: 'monitor-chat',
    NEWS_TELEGRAM_MAX_RETRIES: '2',
    NEWS_DELIVERY_MAX_ATTEMPTS: '3',
    NEWS_FCM_ENABLED: 'false',
    NEWS_AI_REWRITE_ENABLED: 'false',
    TZ: 'Asia/Yangon',
    ...extra,
  });
}

function sampleFeed() {
  const articles = parseRssXml(ESPN_XML, SOURCE_POLICIES.espn).map((article) => ({
    ...article,
    category: article.title.startsWith('Breaking') ? 'breaking' : 'standard',
    notifyPush: article.title.startsWith('Breaking'),
    attribution: 'ESPN',
  }));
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
  const remote = { sha: null, content: null, puts: 0, gets: 0 };
  return {
    remote,
    http: {
      get: async () => {
        remote.gets += 1;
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
        if (remote.sha && payload.sha !== remote.sha) {
          const err = new Error('SHA conflict');
          err.response = { status: 409 };
          throw err;
        }
        remote.content = Buffer.from(payload.content, 'base64').toString('utf8');
        remote.sha = `sha-${remote.puts}`;
        remote.lastPayload = payload;
        return { data: { content: { sha: remote.sha } } };
      },
    },
  };
}

function createTelegramMock({ failTimes = 0 } = {}) {
  const calls = [];
  let failuresLeft = failTimes;
  return {
    calls,
    post: async (url, body) => {
      calls.push({ url, chatId: body.chat_id, text: body.text || body.caption || '' });
      if (String(url).includes('monitor-chat') || body.chat_id === 'monitor-chat') {
        throw new Error('monitoring chat must never be used');
      }
      if (String(url).includes('monitor-bot-token') || !String(url).includes('news-bot-token')) {
        throw new Error('news sender must use NEWS_TELEGRAM_BOT_TOKEN');
      }
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        const err = new Error('telegram timeout');
        err.code = 'ETIMEDOUT';
        throw err;
      }
      return { data: { ok: true, result: { message_id: calls.length } } };
    },
  };
}

async function run() {
  const sleepFn = async () => {};

  console.log('GitHub publication');
  const githubDir = tempDir();
  const githubConfig = deliveryConfig(githubDir);
  const githubStore = new DeliveryStore(githubConfig.deliveryPath);
  const githubMock = createGithubMock();
  const feed = sampleFeed();

  const first = await publishNewsFeed({
    feed,
    config: githubConfig,
    deliveryStore: githubStore,
    http: githubMock.http,
    sleepFn,
  });
  assert('GitHub first publication creates news.json', first.ok && first.reason === 'published' && githubMock.remote.puts === 1);
  assert('GitHub first publication stores SHA', Boolean(githubStore.state.github.lastSha));
  assert('GitHub payload keeps original article URL', githubMock.remote.content.includes(feed.articles[0].url));

  const unchanged = await publishNewsFeed({
    feed: { ...feed, generatedAt: '2026-12-24T01:00:00.000Z' },
    config: githubConfig,
    deliveryStore: githubStore,
    http: githubMock.http,
    sleepFn,
  });
  assert('GitHub skips commit when article content is unchanged', unchanged.reason === 'unchanged' && githubMock.remote.puts === 1);

  const updatedFeed = {
    ...feed,
    articles: [
      ...feed.articles,
      {
        ...feed.articles[0],
        id: 'extra-article',
        title: 'Another original headline',
        originalTitle: 'Another original headline',
        url: 'https://www.espn.com/soccer/story/_/id/2/another',
      },
    ],
  };
  updatedFeed.count = updatedFeed.articles.length;
  const updated = await publishNewsFeed({
    feed: updatedFeed,
    config: githubConfig,
    deliveryStore: githubStore,
    http: githubMock.http,
    sleepFn,
  });
  assert('GitHub update uses existing SHA', updated.reason === 'published' && githubMock.remote.lastPayload.sha === 'sha-1');

  const empty = await publishNewsFeed({
    feed: { ...feed, count: 0, articles: [] },
    config: githubConfig,
    deliveryStore: githubStore,
    http: githubMock.http,
    sleepFn,
  });
  assert('GitHub refuses to publish an empty feed', empty.ok === false && empty.reason === 'empty_feed' && githubMock.remote.puts === 2);

  console.log('Telegram delivery');
  const telegramDir = tempDir();
  const telegramConfig = deliveryConfig(telegramDir);
  const telegramStore = new DeliveryStore(telegramConfig.deliveryPath);
  const telegramMock = createTelegramMock();
  const standard = feed.articles.find((item) => item.category === 'standard');
  const breaking = feed.articles.find((item) => item.category === 'breaking');

  const sentStandard = await sendNewsArticle(standard, telegramConfig, {
    httpPost: telegramMock.post,
    sleepFn,
  });
  const sentBreaking = await sendNewsArticle(breaking, telegramConfig, {
    httpPost: telegramMock.post,
    sleepFn,
  });
  assert('Telegram sends Standard News', sentStandard.ok && sentStandard.chatId === 'news-channel');
  assert('Telegram sends Breaking News', sentBreaking.ok && sentBreaking.chatId === 'news-channel');
  assert(
    'Telegram message keeps original title, attribution and URL',
    formatNewsMessage(standard).includes(standard.originalTitle) &&
      formatNewsMessage(standard).includes('Source: ESPN') &&
      formatNewsMessage(standard).includes(standard.url)
  );
  assert(
    'Telegram message prefers Myanmar title and summary when present',
    formatNewsMessage({
      ...standard,
      myanmarTitle: 'မြန်မာခေါင်းစဉ်',
      myanmarSummary: 'မြန်မာအကျဉ်း',
    }).includes('မြန်မာခေါင်းစဉ်') &&
      formatNewsMessage({
        ...standard,
        myanmarTitle: 'မြန်မာခေါင်းစဉ်',
        myanmarSummary: 'မြန်မာအကျဉ်း',
      }).includes('မြန်မာအကျဉ်း')
  );
  assert(
    'Telegram never uses monitoring chat',
    telegramMock.calls.every((call) => call.chatId === 'news-channel' && call.chatId !== 'monitor-chat')
  );
  assert(
    'Telegram uses the dedicated news bot token',
    telegramConfig.telegramBotToken === 'news-bot-token' &&
      telegramMock.calls.every((call) => call.url.includes('news-bot-token') && !call.url.includes('monitor-bot-token'))
  );
  const monitorOnly = loadNewsConfig({
    NEWS_TELEGRAM_ENABLED: 'true',
    TELEGRAM_BOT_TOKEN: 'monitor-bot-token',
    TELEGRAM_NEWS_CHANNEL_ID: 'news-channel',
    TELEGRAM_CHAT_ID: 'monitor-chat',
  });
  assert('monitor TELEGRAM_BOT_TOKEN is not reused for news', monitorOnly.telegramBotToken === '');

  console.log('Failure, retry, and independent GitHub/Telegram state');
  const mixedDir = tempDir();
  const mixedConfig = deliveryConfig(mixedDir);
  publishLocalNews({
    newsPath: mixedConfig.newsPath,
    articles: feed.articles,
    sourceUsed: 'espn',
    timezone: 'Asia/Yangon',
    now: require('luxon').DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 9 }, { zone: 'Asia/Yangon' }),
  });
  const mixedGithub = createGithubMock();
  const failingTelegram = createTelegramMock({ failTimes: 4 });
  const mixedFirst = await deliverNews({
    config: mixedConfig,
    feed,
    githubHttp: mixedGithub.http,
    telegramHttpPost: failingTelegram.post,
    sleepFn,
    newlyStoredIds: feed.articles.map((article) => article.id),
    now: require('luxon').DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 9 }, { zone: 'Asia/Yangon' }),
  });
  const mixedState = JSON.parse(fs.readFileSync(mixedConfig.deliveryPath, 'utf8'));
  assert('GitHub can succeed while Telegram fails', mixedFirst.github.ok === true && mixedFirst.telegram.failed > 0);
  assert(
    'successful GitHub status is preserved after Telegram failure',
    Boolean(mixedState.github.lastSha) && Object.keys(mixedState.github.articles).length === 2
  );
  assert(
    'failed Telegram articles are not marked sent',
    Object.values(mixedState.telegram.articles).every((item) => !item.sentAt)
  );

  const retryTelegram = createTelegramMock();
  const mixedRetry = await deliverNews({
    config: mixedConfig,
    feed,
    githubHttp: mixedGithub.http,
    telegramHttpPost: retryTelegram.post,
    sleepFn,
    newlyStoredIds: [],
    now: require('luxon').DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 9 }, { zone: 'Asia/Yangon' }),
  });
  assert('Telegram retry sends previously failed articles', mixedRetry.telegram.sent === 2);
  assert('GitHub is not republished on Telegram retry', mixedGithub.remote.puts === 1);

  const restarted = await deliverNews({
    config: mixedConfig,
    feed,
    githubHttp: mixedGithub.http,
    telegramHttpPost: retryTelegram.post,
    sleepFn,
    now: require('luxon').DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 9 }, { zone: 'Asia/Yangon' }),
  });
  assert('restart does not send duplicate Telegram messages', restarted.telegram.sent === 0 && restarted.telegram.skippedDuplicates === 2);

  console.log('Corrupt delivery state and missing env');
  const corruptDir = tempDir();
  const corruptConfig = deliveryConfig(corruptDir);
  fs.writeFileSync(corruptConfig.deliveryPath, '{bad-delivery', 'utf8');
  const corruptGithub = createGithubMock();
  const corruptTelegram = createTelegramMock();
  const corruptResult = await deliverNews({
    config: corruptConfig,
    feed,
    githubHttp: corruptGithub.http,
    telegramHttpPost: corruptTelegram.post,
    sleepFn,
  });
  assert('corrupt delivery.json is not overwritten', corruptResult.error === 'delivery_json_corrupt');
  assert('corrupt delivery.json stays on disk', fs.readFileSync(corruptConfig.deliveryPath, 'utf8') === '{bad-delivery');
  assert('corrupt delivery state sends nothing', corruptGithub.remote.puts === 0 && corruptTelegram.calls.length === 0);

  const missingGithub = await publishNewsFeed({
    feed,
    config: deliveryConfig(tempDir(), { NEWS_GITHUB_TOKEN: '' }),
    deliveryStore: new DeliveryStore(path.join(tempDir(), 'delivery.json')),
    http: createGithubMock().http,
    sleepFn,
  });
  assert('missing GitHub token skips publication', missingGithub.reason === 'missing_github_config');

  const missingTelegram = await sendNewsArticle(standard, deliveryConfig(tempDir(), { TELEGRAM_NEWS_CHANNEL_ID: '' }), {
    httpPost: async () => {
      throw new Error('should not send');
    },
    sleepFn,
  });
  assert('missing Telegram channel skips send', missingTelegram.skipped === true);

  const missingNewsBot = await sendNewsArticle(
    standard,
    deliveryConfig(tempDir(), { NEWS_TELEGRAM_BOT_TOKEN: '', TELEGRAM_BOT_TOKEN: 'monitor-bot-token' }),
    {
      httpPost: async () => {
        throw new Error('should not send');
      },
      sleepFn,
    }
  );
  assert(
    'missing NEWS_TELEGRAM_BOT_TOKEN skips send even if monitor token is set',
    missingNewsBot.skipped === true && missingNewsBot.missing?.includes('NEWS_TELEGRAM_BOT_TOKEN')
  );

  assert(
    'news channel cannot equal TELEGRAM_CHAT_ID',
    assertNewsChannel({ telegramNewsChannelId: 'monitor-chat', telegramMonitorChatId: 'monitor-chat' }).ok === false
  );
  const blocked = await sendNewsArticle(standard, deliveryConfig(tempDir(), { TELEGRAM_NEWS_CHANNEL_ID: 'monitor-chat' }), {
    httpPost: async () => {
      throw new Error('should not send');
    },
    sleepFn,
  });
  assert('sender refuses monitoring chat id', blocked.skipped === true);

  console.log('Agent integration and isolation');
  const tickDir = tempDir();
  const tickConfig = deliveryConfig(tickDir);
  const tickGithub = createGithubMock();
  const tickTelegram = createTelegramMock();
  const tick = await runNewsTick({
    config: tickConfig,
    skipGuard: true,
    now: require('luxon').DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 9 }, { zone: 'Asia/Yangon' }),
    httpGet: async (url) => {
      if (String(url).includes('espn.com')) return { status: 200, data: ESPN_XML };
      throw new Error(`unexpected url ${url}`);
    },
    githubHttp: tickGithub.http,
    telegramHttpPost: tickTelegram.post,
    sleepFn,
  });
  assert('agent tick publishes GitHub and Telegram together', tick.github?.reason === 'published' && tick.telegram?.sent === 2);
  const tickState = JSON.parse(fs.readFileSync(tickConfig.deliveryPath, 'utf8'));
  assert('agent tracks GitHub and Telegram independently', Object.keys(tickState.github.articles).length === 2 && Object.keys(tickState.telegram.articles).length === 2);

  const newsDir = path.join(__dirname, '..', 'src', 'news');
  const forbidden = [
    'services/pipeline',
    'services/streamEngine',
    'admin/services/mainLiveService',
    'browser/puppeteerManager',
    'githubService',
    'telegram.service',
    'cacheService',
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
    if (text.includes('TELEGRAM_CHAT_ID') && file !== 'config.js') {
      isolated = false;
      assert(`TELEGRAM_CHAT_ID is not used in ${file}`, false);
    }
  }
  if (isolated) assert('delivery modules import no live services and do not use TELEGRAM_CHAT_ID', true);

  const telegramSource = fs.readFileSync(path.join(newsDir, 'telegramChannel.js'), 'utf8');
  assert('telegram sender posts only to TELEGRAM_NEWS_CHANNEL_ID', telegramSource.includes('telegramNewsChannelId') && !telegramSource.includes('TELEGRAM_CHAT_ID'));
  const newsConfigSource = fs.readFileSync(path.join(newsDir, 'config.js'), 'utf8');
  assert(
    'news config reads NEWS_TELEGRAM_BOT_TOKEN and not TELEGRAM_BOT_TOKEN',
    newsConfigSource.includes('NEWS_TELEGRAM_BOT_TOKEN') && !newsConfigSource.includes('env.TELEGRAM_BOT_TOKEN')
  );
  assert('content hash ignores generatedAt-only changes', contentHash(feed) === contentHash({ ...feed, generatedAt: 'later' }));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
