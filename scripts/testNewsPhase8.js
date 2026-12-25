/**
 * PHASE 8 News Agent safety and hardening tests.
 * Uses mocks and temporary directories only.
 * Run: node scripts/testNewsPhase8.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DateTime } = require('luxon');

const { loadNewsConfig, SOURCE_POLICIES } = require('../src/news/config');
const { parseRssXml } = require('../src/news/articleExtract');
const { fetchFeedXml, collectFromSources } = require('../src/news/rssClient');
const { ArticleStore } = require('../src/news/articleStore');
const { DuplicateStore } = require('../src/news/duplicateStore');
const { DeliveryStore } = require('../src/news/deliveryStore');
const { RetryQueue } = require('../src/news/retryQueue');
const { deliverNews } = require('../src/news/deliveryService');
const { publishNewsFeed } = require('../src/news/githubNewsPublisher');
const { publishLocalNews, buildNewsFeed } = require('../src/news/newsPublisher');
const { runNewsTick } = require('../src/news/newsAgent');
const { evaluateResourceGuard, ramSnapshot, idleLiveHealth } = require('../src/news/resourceGuard');
const {
  preserveExplicitFlags,
  restoreExplicitFlags,
  assertIsolation,
} = require('../src/news/index');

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

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'news-phase8-'));
}

function phase8Config(dir, extra = {}) {
  return loadNewsConfig({
    NEWS_DATA_DIR: dir,
    NEWS_GITHUB_ENABLED: 'true',
    NEWS_TELEGRAM_ENABLED: 'true',
    NEWS_GITHUB_TOKEN: 'news-github-token',
    NEWS_GITHUB_OWNER: 'news-owner',
    NEWS_GITHUB_REPO: 'news-repo',
    NEWS_GITHUB_BRANCH: 'main',
    NEWS_GITHUB_PATH: 'news.json',
    TELEGRAM_BOT_TOKEN: 'monitor-bot-token',
    NEWS_TELEGRAM_BOT_TOKEN: 'news-bot-token',
    TELEGRAM_NEWS_CHANNEL_ID: 'news-channel',
    TELEGRAM_CHAT_ID: 'monitor-chat',
    NEWS_FCM_ENABLED: 'false',
    NEWS_PUSH_ENABLED: 'false',
    NEWS_AI_REWRITE_ENABLED: 'false',
    NEWS_MAX_FEED_ARTICLES: '3',
    NEWS_MAX_STORED_ARTICLES: '10',
    NEWS_MAX_SEEN_ARTICLES: '20',
    NEWS_MAX_RETRY_QUEUE: '2',
    NEWS_RSS_MAX_BYTES: '2048',
    NEWS_RSS_MAX_ITEMS: '3',
    NEWS_MAX_EXTRACTED_ARTICLES: '2',
    TZ: 'Asia/Yangon',
    ...extra,
  });
}

function article(id, publishedAt, extra = {}) {
  return {
    id,
    title: `${id} headline`,
    originalTitle: `${id} headline`,
    summary: `${id} summary`,
    originalSummary: `${id} summary`,
    url: `https://www.espn.com/soccer/story/_/id/${id}`,
    source: 'espn',
    sourceName: 'ESPN',
    attribution: 'ESPN',
    publishedAt,
    category: 'standard',
    notifyPush: false,
    ...extra,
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

function createTelegramMock() {
  const calls = [];
  return {
    calls,
    post: async (_url, body) => {
      calls.push(body);
      return { data: { ok: true, result: { message_id: calls.length } } };
    },
  };
}

async function run() {
  console.log('Telegram first-enable baseline');
  const telegramDir = tempDir();
  const telegramConfig = phase8Config(telegramDir);
  const existing = [
    article('old-1', '2026-12-23T12:00:00.000+06:30'),
    article('expired-1', '2026-12-20T12:00:00.000+06:30'),
  ];
  const firstTelegram = createTelegramMock();
  const first = await deliverNews({
    config: telegramConfig,
    feed: { feed: 'news', articles: existing, count: existing.length },
    telegramArticles: existing,
    githubHttp: createGithubMock().http,
    telegramHttpPost: firstTelegram.post,
    newlyStoredIds: [],
    now: NOW,
    sleepFn: async () => {},
  });
  const afterFirst = new DeliveryStore(telegramConfig.deliveryPath);
  assert('first Telegram enable sends no historical articles', first.telegram.sent === 0 && firstTelegram.calls.length === 0);
  assert('first Telegram enable persists a baseline', afterFirst.state.telegram.baselineComplete === true);
  assert('existing articles are marked skipped_startup', afterFirst.telegramRecord('old-1')?.status === 'skipped_startup');

  const restartTelegram = createTelegramMock();
  const restarted = await deliverNews({
    config: telegramConfig,
    feed: { feed: 'news', articles: existing, count: existing.length },
    telegramArticles: existing,
    githubHttp: createGithubMock().http,
    telegramHttpPost: restartTelegram.post,
    newlyStoredIds: [],
    now: NOW,
    sleepFn: async () => {},
  });
  assert('restart does not recreate baseline sends', restarted.telegram.sent === 0 && restartTelegram.calls.length === 0);

  const fresh = article('new-1', '2026-12-24T08:00:00.000+06:30');
  const expiredNew = article('expired-new', '2026-12-20T08:00:00.000+06:30');
  const laterTelegram = createTelegramMock();
  const later = await deliverNews({
    config: telegramConfig,
    feed: { feed: 'news', articles: [...existing, fresh, expiredNew], count: 4 },
    telegramArticles: [...existing, fresh, expiredNew],
    githubHttp: createGithubMock().http,
    telegramHttpPost: laterTelegram.post,
    newlyStoredIds: ['new-1', 'expired-new'],
    now: NOW,
    sleepFn: async () => {},
  });
  assert('only articles discovered after baseline are eligible', later.telegram.sent === 1 && laterTelegram.calls.length === 1);
  assert('expired articles are not sent after baseline', later.telegram.skippedExpired >= 1);

  const corruptDir = tempDir();
  const corruptConfig = phase8Config(corruptDir);
  fs.writeFileSync(corruptConfig.deliveryPath, '{bad-delivery', 'utf8');
  const corruptTelegram = createTelegramMock();
  const corrupt = await deliverNews({
    config: corruptConfig,
    feed: { feed: 'news', articles: existing, count: existing.length },
    telegramArticles: existing,
    githubHttp: createGithubMock().http,
    telegramHttpPost: corruptTelegram.post,
    newlyStoredIds: ['old-1'],
    now: NOW,
  });
  assert('corrupt Telegram baseline state fails closed', corrupt.error === 'delivery_json_corrupt' && corruptTelegram.calls.length === 0);
  assert('corrupt delivery.json is not replaced', fs.readFileSync(corruptConfig.deliveryPath, 'utf8') === '{bad-delivery');

  console.log('RSS limits');
  let oversized = false;
  try {
    await fetchFeedXml('https://www.espn.com/espn/rss/soccer/news', {
      timeoutMs: 1000,
      userAgent: 'test',
      maxBytes: 256,
      httpGet: async () => ({ status: 200, data: `<rss>${'x'.repeat(400)}</rss>` }),
    });
  } catch (err) {
    oversized = /exceeded/.test(err.message);
  }
  assert('oversized RSS responses are rejected', oversized);

  const manyItems = `<?xml version="1.0"?><rss version="2.0"><channel>
    ${[1, 2, 3, 4, 5]
      .map(
        (n) => `<item>
      <title>${'T'.repeat(400)} ${n}</title>
      <description>${'S'.repeat(1500)}</description>
      <link>https://www.espn.com/soccer/story/_/id/${n}/item</link>
      <pubDate>Wed, 23 Dec 2026 20:57:41 EST</pubDate>
    </item>`
      )
      .join('')}
  </channel></rss>`;
  const parsed = parseRssXml(manyItems, SOURCE_POLICIES.espn, {
    maxItems: 3,
    maxTitleLength: 40,
    maxSummaryLength: 80,
  });
  assert('RSS parser caps item count', parsed.length === 3);
  assert('RSS parser caps title length', parsed.every((item) => item.title.length <= 40));
  assert('RSS parser caps summary length', parsed.every((item) => item.summary.length <= 80));

  const collected = await collectFromSources({
    sources: [SOURCE_POLICIES.espn, SOURCE_POLICIES.bbc],
    timeoutMs: 1000,
    userAgent: 'test',
    maxItems: 3,
    maxExtractedArticles: 2,
    httpGet: async (url) => {
      if (String(url).includes('espn.com')) return { status: 200, data: manyItems };
      throw new Error('bbc should not be needed');
    },
  });
  assert('extracted article count per tick is capped', collected.ok && collected.articles.length === 2);
  assert('ESPN remains primary when it returns articles', collected.source.id === 'espn');

  console.log('Storage limits and corruption');
  const storeDir = tempDir();
  const storeConfig = phase8Config(storeDir);
  const articles = new ArticleStore(storeConfig.articlesPath, {
    maxArticles: 10,
    retentionDays: 3,
    timezone: 'Asia/Yangon',
  });
  articles.upsertMany([
    article('keep', '2026-12-24T08:00:00.000+06:30'),
    article('drop', '2026-12-20T08:00:00.000+06:30'),
  ]);
  articles.prune({ now: NOW });
  articles.save();
  assert('article store drops expired records', articles.findById('keep') && !articles.findById('drop'));

  const seen = new DuplicateStore(storeConfig.statePath);
  for (let i = 0; i < 25; i += 1) {
    seen.remember(article(`seen-${i}`, '2026-12-24T08:00:00.000+06:30', { canonicalUrl: `https://www.espn.com/soccer/story/_/id/seen-${i}` }));
  }
  seen.remember(article('retry-keep', '2026-12-24T08:00:00.000+06:30'));
  seen.pruneSeen({ maxSeen: 20, keepIds: ['retry-keep'] });
  assert('duplicate store caps seen records', Object.keys(seen.state.seen).length <= 21);
  assert('duplicate store keeps pending retry ids', Boolean(seen.state.seen['retry-keep']));
  const seenReload = new DuplicateStore(storeConfig.statePath);
  assert('duplicate store recovers after restart', Boolean(seenReload.state.seen['retry-keep']));

  const retry = new RetryQueue(storeConfig.retryPath, { maxAttempts: 3, maxPending: 2, maxDeadLetters: 10 });
  retry.enqueue(article('r1', '2026-12-24T08:00:00.000+06:30'), 'timeout');
  retry.enqueue(article('r2', '2026-12-24T08:00:00.000+06:30'), 'timeout');
  const overflow = retry.enqueue(article('r3', '2026-12-24T08:00:00.000+06:30'), 'timeout');
  assert('retry queue refuses new items when full', overflow.queueFull === true && retry.items.length === 2);
  const retryReload = new RetryQueue(storeConfig.retryPath, { maxAttempts: 3, maxPending: 2 });
  assert('retry queue preserves pending records across restart', retryReload.items.length === 2);

  const delivery = new DeliveryStore(storeConfig.deliveryPath);
  delivery.markTelegramBaseline(['keep-sent', 'keep-skip']);
  delivery.markTelegramSent('keep-sent', { messageId: 1 });
  for (let i = 0; i < 25; i += 1) {
    delivery.markTelegramAttempt(`fail-${i}`, { error: 'timeout' });
  }
  delivery.pruneRecords({ maxRecords: 20 });
  assert('delivery prune keeps sent records', delivery.telegramSent('keep-sent') === true);
  assert('delivery prune keeps startup baseline records', delivery.telegramRecord('keep-skip')?.status === 'skipped_startup');
  const deliveryReload = new DeliveryStore(storeConfig.deliveryPath);
  assert('delivery store recovers baseline after restart', deliveryReload.state.telegram.baselineComplete === true && deliveryReload.telegramSent('keep-sent') === true);

  fs.writeFileSync(path.join(storeDir, 'corrupt-articles.json'), '{bad', 'utf8');
  const corruptArticles = new ArticleStore(path.join(storeDir, 'corrupt-articles.json'));
  assert('corrupt articles.json fails closed', corruptArticles.corrupt === true);
  try {
    corruptArticles.save();
    assert('corrupt articles.json is not overwritten', false);
  } catch {
    assert('corrupt articles.json is not overwritten', fs.readFileSync(path.join(storeDir, 'corrupt-articles.json'), 'utf8') === '{bad');
  }

  console.log('Public feed safety');
  const feed = buildNewsFeed({
    articles: [
      article('a1', '2026-12-24T10:00:00.000+06:30'),
      article('a2', '2026-12-24T09:00:00.000+06:30'),
      article('a3', '2026-12-24T08:00:00.000+06:30'),
      article('a4', '2026-12-23T08:00:00.000+06:30'),
    ],
    sourceUsed: 'espn',
    timezone: 'Asia/Yangon',
    now: NOW,
    retentionDays: 3,
    maxFeedArticles: 3,
  });
  assert('public feed applies NEWS_MAX_FEED_ARTICLES', feed.articles.length === 3);
  assert('public feed keeps newest eligible articles', feed.articles.map((item) => item.id).join(',') === 'a1,a2,a3');

  const newsPath = path.join(storeDir, 'news.json');
  publishLocalNews({
    newsPath,
    articles: [article('keep-public', '2026-12-24T08:00:00.000+06:30')],
    sourceUsed: 'espn',
    timezone: 'Asia/Yangon',
    now: NOW,
    retentionDays: 3,
    maxFeedArticles: 3,
  });
  const preserved = publishLocalNews({
    newsPath,
    articles: [article('expired-only', '2026-12-20T08:00:00.000+06:30')],
    sourceUsed: 'espn',
    timezone: 'Asia/Yangon',
    now: NOW,
    retentionDays: 3,
    maxFeedArticles: 3,
  });
  const savedPublic = JSON.parse(fs.readFileSync(newsPath, 'utf8'));
  assert('empty cleanup does not overwrite an existing public feed', savedPublic.articles[0].id === 'keep-public' && preserved.articles[0].id === 'keep-public');

  const emptyGithub = await publishNewsFeed({
    feed: { feed: 'news', articles: [] },
    config: phase8Config(tempDir()),
    deliveryStore: new DeliveryStore(path.join(tempDir(), 'delivery.json')),
    http: createGithubMock().http,
  });
  assert('GitHub skips empty feed publication', emptyGithub.reason === 'empty_feed');

  console.log('Tick lock, memory, and environment isolation');
  const lockDir = tempDir();
  const lockConfig = phase8Config(lockDir, {
    NEWS_GITHUB_ENABLED: 'false',
    NEWS_TELEGRAM_ENABLED: 'false',
  });
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const firstTick = runNewsTick({
    config: lockConfig,
    skipGuard: true,
    now: NOW,
    httpGet: async () => {
      await blocked;
      return { status: 200, data: manyItems };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const secondTick = await runNewsTick({
    config: lockConfig,
    skipGuard: true,
    now: NOW,
    httpGet: async () => ({ status: 200, data: manyItems }),
  });
  assert('concurrent tick is skipped', secondTick.reason === 'tick_in_progress');
  release();
  const finished = await firstTick;
  assert('first tick completes after lock wait', finished.ok === true || finished.paused === true || finished.processed >= 0);
  const thirdTick = await runNewsTick({
    config: lockConfig,
    skipGuard: true,
    now: NOW,
    httpGet: async () => ({ status: 200, data: manyItems }),
  });
  assert('lock is released after a tick', thirdTick.reason !== 'tick_in_progress');

  const linuxRam = ramSnapshot(
    { totalmem: () => 1024 * 1024 * 1024, freemem: () => 40 * 1024 * 1024 },
    {
      platform: 'linux',
      readFile: () => 'MemTotal:        1024000 kB\nMemFree:           40000 kB\nMemAvailable:     300000 kB\n',
    }
  );
  assert('Linux RAM snapshot uses MemAvailable', linuxRam.source === 'memavailable' && linuxRam.freeMb >= 120);

  const resultsUnknown = await evaluateResourceGuard({
    config: phase8Config(tempDir()),
    now: DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 10, minute: 10 }, { zone: 'Asia/Yangon' }),
    osModule: { totalmem: () => 1024 * 1024 * 1024, freemem: () => 400 * 1024 * 1024 },
    httpGet: async () => ({
      data: idleLiveHealth({
        generatedAt: DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 10, minute: 10 }, { zone: 'Asia/Yangon' }).toISO(),
        resultsRunning: undefined,
      }),
    }),
  });
  assert('missing Results status pauses News', resultsUnknown.allowed === false && resultsUnknown.reason === 'results_status_missing');

  const preservedFlags = preserveExplicitFlags({
    NEWS_GITHUB_ENABLED: 'false',
    NEWS_TELEGRAM_ENABLED: 'false',
    NEWS_PUSH_ENABLED: 'false',
  });
  const overwritten = restoreExplicitFlags(preservedFlags, {
    NEWS_GITHUB_ENABLED: 'true',
    NEWS_TELEGRAM_ENABLED: 'true',
    NEWS_PUSH_ENABLED: 'true',
  });
  assert('explicit PM2 delivery flags win over dotenv override', overwritten.NEWS_GITHUB_ENABLED === 'false' && overwritten.NEWS_TELEGRAM_ENABLED === 'false' && overwritten.NEWS_PUSH_ENABLED === 'false');
  let isolationOk = true;
  try {
    assertIsolation();
  } catch (err) {
    isolationOk = false;
    assert('expanded isolation check passes for News modules', false, err.message);
  }
  if (isolationOk) assert('expanded isolation check passes for News modules', true);

  const defaults = loadNewsConfig({});
  assert('delivery flags remain disabled by default', defaults.githubEnabled === false && defaults.telegramEnabled === false && defaults.pushEnabled === false && defaults.aiRewriteEnabled === false);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
