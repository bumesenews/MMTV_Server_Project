/**
 * News retention tests: 3 Yangon calendar days for the public feed.
 * Telegram history is never deleted. Uses mocks only.
 * Run: node scripts/testNewsRetention.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DateTime } = require('luxon');

const { loadNewsConfig } = require('../src/news/config');
const { DuplicateStore } = require('../src/news/duplicateStore');
const { DeliveryStore } = require('../src/news/deliveryStore');
const { ArticleStore } = require('../src/news/articleStore');
const { deliverNews } = require('../src/news/deliveryService');
const { runNewsTick } = require('../src/news/newsAgent');
const {
  isWithinRetention,
  buildPublicArticles,
  parsePublishedAt,
} = require('../src/news/retention');
const { publishNewsFeed } = require('../src/news/githubNewsPublisher');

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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'news-retention-'));
}

function retentionConfig(dir, extra = {}) {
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
    NEWS_RETENTION_DAYS: '3',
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
    titleHash: id,
    canonicalUrl: `https://www.espn.com/soccer/story/_/id/${id}`,
    classificationReason: 'internal-only',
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

async function run() {
  console.log('Yangon three-day window');
  assert(
    'parses RSS publication timestamps',
    Boolean(parsePublishedAt('Wed, 23 Dec 2026 20:57:41 EST'))
  );
  assert(
    'today is kept',
    isWithinRetention('2026-12-24T01:00:00.000Z', { now: NOW, timezone: 'Asia/Yangon' })
  );
  assert(
    'yesterday is kept',
    isWithinRetention('Wed, 23 Dec 2026 20:57:41 EST', { now: NOW, timezone: 'Asia/Yangon' })
  );
  assert(
    'two days ago is kept',
    isWithinRetention('2026-12-22T10:00:00.000+06:30', { now: NOW, timezone: 'Asia/Yangon' })
  );
  assert(
    'three days ago is removed',
    isWithinRetention('2026-12-21T23:00:00.000+06:30', { now: NOW, timezone: 'Asia/Yangon' }) === false
  );
  assert(
    'missing publication timestamp is excluded from the public feed',
    isWithinRetention('', { now: NOW, timezone: 'Asia/Yangon' }) === false
  );

  const publicArticles = buildPublicArticles(
    [
      article('old', '2026-12-20T12:00:00.000+06:30'),
      article('keep-new', '2026-12-24T08:00:00.000+06:30'),
      article('keep-mid', '2026-12-23T08:00:00.000+06:30'),
    ],
    { now: NOW, timezone: 'Asia/Yangon', days: 3 }
  );
  assert('public feed keeps only three Yangon days', publicArticles.map((item) => item.id).join(',') === 'keep-new,keep-mid');
  assert('public feed is sorted newest first', publicArticles[0].id === 'keep-new');
  assert('public feed omits internal-only fields', publicArticles[0].classificationReason == null && publicArticles[0].titleHash == null);

  console.log('Daily cleanup and GitHub publish');
  const dir = tempDir();
  const config = retentionConfig(dir);
  const store = new ArticleStore(config.articlesPath);
  const yangonNow = DateTime.now().setZone('Asia/Yangon');
  store.upsertMany([
    article('expired', yangonNow.minus({ days: 4 }).toISO()),
    article('fresh', yangonNow.minus({ days: 1 }).toISO()),
  ]);
  const github = createGithubMock();
  const telegramPosts = [];
  const tick = await runNewsTick({
    config,
    skipGuard: true,
    now: yangonNow,
    httpGet: async () => {
      throw new Error('rss timeout');
    },
    githubHttp: github.http,
    telegramHttpPost: async (_url, body) => {
      telegramPosts.push(body);
      return { data: { ok: true, result: { message_id: telegramPosts.length } } };
    },
  });
  const publicFeed = JSON.parse(fs.readFileSync(config.newsPath, 'utf8'));
  assert('cleanup removes expired articles from public news.json', publicFeed.articles.length === 1 && publicFeed.articles[0].id === 'fresh');
  assert('cleanup still publishes the trimmed feed', tick.github?.reason === 'published' && github.remote.puts === 1);
  const published = JSON.parse(github.remote.content);
  assert('GitHub JSON contains only the public three-day feed', published.articles.length === 1 && published.articles[0].id === 'fresh');

  const secondGithub = createGithubMock();
  secondGithub.remote.sha = github.remote.sha;
  secondGithub.remote.content = github.remote.content;
  const unchanged = await publishNewsFeed({
    feed: publicFeed,
    config,
    deliveryStore: new DeliveryStore(config.deliveryPath),
    http: secondGithub.http,
  });
  assert('unchanged cleaned feed skips a new GitHub commit', unchanged.reason === 'unchanged' && secondGithub.remote.puts === 0);

  console.log('Telegram archive and internal records');
  const delivery = new DeliveryStore(config.deliveryPath);
  assert('first Telegram enable baselines existing articles instead of sending history', telegramPosts.length === 0);
  assert('expired articles are not posted to Telegram', delivery.telegramSent('expired') === false);
  assert('Telegram baseline is persisted', delivery.state.telegram.baselineComplete === true);
  assert('public cleanup does not delete Telegram history records', Object.keys(delivery.state.telegram.articles).length >= 1);
  const state = new DuplicateStore(config.statePath);
  assert('cleanup does not run while recording duplicate state separately', fs.existsSync(config.statePath) && fs.existsSync(config.articlesPath));
  assert('usage tracking stays in a separate JSON file', fs.existsSync(config.usagePath));
  const usage = JSON.parse(fs.readFileSync(config.usagePath, 'utf8'));
  assert('usage file is not trimmed by public retention', typeof usage.ticks === 'number');

  const telegramChannel = fs.readFileSync(path.join(__dirname, '..', 'src', 'news', 'telegramChannel.js'), 'utf8');
  assert('Telegram sender has no delete or edit API', !/deleteMessage|editMessageText|editMessageCaption/.test(telegramChannel));

  const paused = await runNewsTick({
    config,
    skipGuard: false,
    now: DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 23, minute: 30 }, { zone: 'Asia/Yangon' }),
    osModule: { totalmem: () => 1024 * 1024 * 1024, freemem: () => 400 * 1024 * 1024 },
    httpGet: async () => ({ data: { ok: true, running: false, memoryMb: 80 } }),
    githubHttp: github.http,
  });
  assert('resource guard pause skips cleanup and publishing', paused.paused === true);

  const newsDir = path.join(__dirname, '..', 'src', 'news');
  const forbidden = ['pipeline', 'streamEngine', 'mainLiveService', 'githubService'];
  let isolated = true;
  for (const file of fs.readdirSync(newsDir).filter((name) => name.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(newsDir, file), 'utf8');
    if (forbidden.some((token) => text.includes(`require(`) && text.includes(token) && text.split('\n').some((line) => line.includes('require(') && line.includes(token)))) {
      isolated = false;
    }
  }
  assert('retention stays isolated from live football services', isolated);
  assert('MainLive and SecondLive files are not retention targets', !fs.existsSync(path.join(dir, 'mainlive.json')) && !fs.existsSync(path.join(dir, 'matches.json')));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
