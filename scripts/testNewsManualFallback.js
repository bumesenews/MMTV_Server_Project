/**
 * Manual news fallback tests for admin-authored articles and translations.
 * Run: node scripts/testNewsManualFallback.js
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { DateTime } = require('luxon');

const { loadNewsConfig, SOURCE_POLICIES } = require('../src/news/config');
const { parseRssXml } = require('../src/news/articleExtract');
const newsAgent = require('../src/news/newsAgent');
const { ArticleStore } = require('../src/news/articleStore');
const { loadManualStore, loadTranslationStore, mergeNewsArticles, resolveSourceUsed } = require('../src/news/manualNews');
const { publishLocalNews } = require('../src/news/newsPublisher');
const { NewsAdminService } = require('../src/admin/services/newsAdminService');
const { signToken } = require('../src/admin/auth/jwt');
const { createApp } = require('../src/app');
const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

const { Pipeline } = require('../src/services/pipeline');
const { guardTestPipeline, assertRealJobsBlocked } = require('./testPipelineGuard');

newsAgent.runNewsTick = async () => {
  throw new Error('TEST_ISOLATION: real runNewsTick blocked');
};

function assertTempNewsPath(filePath) {
  const resolved = path.resolve(filePath);
  const tempRoot = path.resolve(os.tmpdir());
  if (!resolved.startsWith(tempRoot)) {
    throw new Error('TEST_ISOLATION: news test double refused a non-temp path');
  }
}

async function newsTickDouble({ config, httpGet, now } = {}) {
  if (typeof httpGet !== 'function') {
    throw new Error('TEST_ISOLATION: news tick double requires a mocked httpGet');
  }
  assertTempNewsPath(config.newsPath);
  assertTempNewsPath(config.articlesPath);
  assertTempNewsPath(config.manualPath);
  assertTempNewsPath(config.translationsPath);
  const response = await httpGet('https://www.espn.com/espn/rss/soccer/news');
  const incoming = parseRssXml(response.data, SOURCE_POLICIES.espn);
  const store = new ArticleStore(config.articlesPath);
  const known = new Set(store.articles.map((article) => article.id));
  const fresh = incoming.filter((article) => article?.id && !known.has(article.id));
  if (fresh.length) store.upsertMany(fresh);
  const manuals = loadManualStore(config.manualPath);
  const translations = loadTranslationStore(config.translationsPath);
  const existing = fs.existsSync(config.newsPath)
    ? JSON.parse(fs.readFileSync(config.newsPath, 'utf8'))
    : { articles: [] };
  const merged = mergeNewsArticles({
    storedArticles: store.articles,
    feedArticles: existing.articles || [],
    manuals: manuals.articles,
    translations: translations.translations,
    now,
    timezone: config.timezone,
    retentionDays: config.retentionDays,
  });
  const feed = publishLocalNews({
    newsPath: config.newsPath,
    articles: merged,
    sourceUsed: resolveSourceUsed({
      collected: store.articles,
      manuals: manuals.articles,
      fallback: 'espn',
    }),
    now,
    timezone: config.timezone,
    retentionDays: config.retentionDays,
    maxFeedArticles: config.maxFeedArticles,
  });
  return { ok: true, stored: fresh.length, feed };
}
newsTickDouble.__testDouble = true;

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

const NOW = DateTime.now().setZone('Asia/Yangon');
const PUBLISHED_DAY = NOW.toFormat('yyyy-MM-dd');
const ESPN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<item>
  <title><![CDATA[Ronaldo scores 992nd career goal as Al Nassr win Saudi Super Cup]]></title>
  <description><![CDATA[Cristiano Ronaldo scored a second-half penalty as Al Nassr beat Al Ahli 3-1.]]></description>
  <link><![CDATA[https://www.espn.com/soccer/story/_/id/50867848/cristiano-ronaldo-992nd-goal-al-nassr-saudi-super-cup]]></link>
  <pubDate>${NOW.toHTTP()}</pubDate>
</item>
</channel></rss>`;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'news-manual-'));
}

function envFor(dir, extra = {}) {
  return {
    NEWS_DATA_DIR: dir,
    NEWS_AI_REWRITE_ENABLED: 'false',
    NEWS_GITHUB_ENABLED: 'false',
    NEWS_TELEGRAM_ENABLED: 'false',
    NEWS_FCM_ENABLED: 'false',
    NEWS_PUSH_ENABLED: 'false',
    OPENAI_API_KEY: '',
    TZ: 'Asia/Yangon',
    ADMIN_JWT_SECRET: 'manual-news-test-secret',
    ...extra,
  };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(port, { method = 'GET', pathName, token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathName,
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let json = {};
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch {
            json = { raw };
          }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function run() {
  console.log('Manual article publish');
  const dir = tempDir();
  const env = envFor(dir, { OPENAI_API_KEY: 'sk-test-should-not-leak' });
  const news = new NewsAdminService(env);
  const created = news.createManual(
    {
      title: 'Local derby preview',
      summary: 'Two clubs meet tonight.',
      myanmarTitle: 'ဒေသခံပွဲ ကြိုတင်သုံးသပ်ချက်',
      myanmarSummary: 'အသင်းနှစ်သင်း ယနေ့ည ကစားမည်။',
      publishedAt: PUBLISHED_DAY,
    },
    { actor: 'editor1' }
  );
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'news.json'), 'utf8'));
  assert('manual article is written to news.json', saved.count === 1 && saved.sourceUsed === 'manual');
  assert('manual article keeps Myanmar title', saved.articles[0].myanmarTitle.includes('ဒေသခံပွဲ'));
  assert('manual article is marked manual', saved.articles[0].manual === true && saved.articles[0].source === 'manual');
  assert('create returns the stored id', created.article.id.startsWith('manual-'));

  const snapshot = news.getSnapshot();
  assert('snapshot reports OpenAI configured without leaking the key', snapshot.openai.configured === true && !JSON.stringify(snapshot).includes('sk-test-should-not-leak'));
  assert('fallback stays active while rewrite is off', snapshot.fallbackActive === true && snapshot.openai.rewriteEnabled === false);

  try {
    news.createManual({ title: 'Bad link', url: 'javascript:alert(1)' });
    assert('rejects unsafe manual URL', false);
  } catch (err) {
    assert('rejects unsafe manual URL', /http/.test(err.message));
  }

  try {
    news.createManual({ summary: 'no title' });
    assert('rejects manual news without a title', false);
  } catch (err) {
    assert('rejects manual news without a title', /title/i.test(err.message));
  }

  console.log('News tick keeps manual articles');
  const tickConfig = loadNewsConfig(envFor(dir));
  let realNewsBlocked = false;
  try {
    await newsAgent.runNewsTick({ config: tickConfig, skipGuard: true, now: NOW });
  } catch (err) {
    realNewsBlocked = String(err?.message || '').includes('TEST_ISOLATION');
  }
  assert('real News pipeline body cannot execute', realNewsBlocked === true);
  const tick = await newsTickDouble({
    config: tickConfig,
    now: NOW,
    httpGet: async (url) => {
      if (String(url).includes('espn.com')) return { status: 200, data: ESPN_XML };
      throw new Error(`unexpected url ${url}`);
    },
  });
  const afterTick = JSON.parse(fs.readFileSync(tickConfig.newsPath, 'utf8'));
  const stored = new ArticleStore(tickConfig.articlesPath);
  assert('tick stores the ESPN article', tick.stored === 1);
  assert('tick keeps the manual article in news.json', afterTick.articles.some((article) => article.source === 'manual'));
  assert('tick publishes ESPN and manual together', afterTick.count === 2);
  assert('manual articles are not copied into articles.json', stored.articles.every((article) => article.source !== 'manual'));

  console.log('Manual translation overlay');
  const espn = parseRssXml(ESPN_XML, SOURCE_POLICIES.espn)[0];
  const collectedId = afterTick.articles.find((article) => article.source === 'espn')?.id || espn.id;
  news.setTranslation(
    collectedId,
    {
      myanmarTitle: 'ရော်နယ်ဒို ဂိုး ၉၉၂',
      myanmarSummary: 'အယ်လ် နာဆာ အနိုင်ရသည်။',
    },
    { actor: 'editor1' }
  );
  const translated = JSON.parse(fs.readFileSync(tickConfig.newsPath, 'utf8'));
  const espnPublic = translated.articles.find((article) => article.id === collectedId);
  assert('manual translation is published on the collected article', espnPublic?.myanmarTitle === 'ရော်နယ်ဒို ဂိုး ၉၉၂');
  assert('original ESPN title stays unchanged', espnPublic?.title.includes('Ronaldo scores 992nd'));

  const secondTick = await newsTickDouble({
    config: tickConfig,
    now: NOW,
    httpGet: async (url) => {
      if (String(url).includes('espn.com')) return { status: 200, data: ESPN_XML };
      throw new Error(`unexpected url ${url}`);
    },
  });
  const afterSecond = JSON.parse(fs.readFileSync(tickConfig.newsPath, 'utf8'));
  const espnAfter = afterSecond.articles.find((article) => article.id === collectedId);
  assert('later ticks keep the manual translation', espnAfter?.myanmarTitle === 'ရော်နယ်ဒို ဂိုး ၉၉၂');
  assert('duplicate tick still stores no new RSS articles', secondTick.stored === 0);

  news.clearTranslation(collectedId);
  const cleared = JSON.parse(fs.readFileSync(tickConfig.newsPath, 'utf8'));
  assert(
    'clearing translation removes Myanmar text from collected article',
    !cleared.articles.find((article) => article.id === collectedId)?.myanmarTitle
  );

  console.log('Delete last remaining manual article');
  const onlyManualDir = tempDir();
  const onlyManual = new NewsAdminService(envFor(onlyManualDir));
  const only = onlyManual.createManual({
    myanmarTitle: 'လက်စွဲသတင်း',
    myanmarSummary: 'OpenAI မရသောအခါ ထည့်သော သတင်း။',
        publishedAt: PUBLISHED_DAY,
  });
  onlyManual.deleteManual(only.article.id);
  const emptyFeed = JSON.parse(fs.readFileSync(path.join(onlyManualDir, 'news.json'), 'utf8'));
  assert('deleting the last manual article empties news.json', emptyFeed.count === 0);

  console.log('Admin HTTP routes');
  const httpDir = tempDir();
  const httpEnv = envFor(httpDir);
  const pipeline = new Pipeline({});
  guardTestPipeline(pipeline);
  await assertRealJobsBlocked(pipeline);
  const admin = {
    env: httpEnv,
    news: new NewsAdminService(httpEnv),
    logService: { add() {} },
    users: {},
  };
  const app = createApp({
    pipeline,
    cache: pipeline.cache,
    admin,
    env: { API_KEY: '', ENABLE_PUBLIC_JSON: 'false' },
  });
  const server = await listen(app);
  const port = server.address().port;
  const token = signToken({ id: 'u1', username: 'editor1', role: 'editor' }, httpEnv);
  try {
    const unauth = await request(port, { pathName: '/api/admin/news' });
    assert('news admin route requires auth', unauth.status === 401);

    const listed = await request(port, { pathName: '/api/admin/news', token });
    assert('editor can read news fallback snapshot', listed.status === 200 && listed.json.ok === true);

    const posted = await request(port, {
      method: 'POST',
      pathName: '/api/admin/news/manual',
      token,
      body: {
        title: 'Admin posted news',
        myanmarTitle: 'အက်ဒမင် သတင်း',
        myanmarSummary: 'အက်ဒမင်မှ ထည့်သည်။',
        publishedAt: PUBLISHED_DAY,
      },
    });
    assert('editor can add manual news over HTTP', posted.status === 200 && posted.json.article?.source === 'manual');
    const httpFeed = JSON.parse(fs.readFileSync(path.join(httpDir, 'news.json'), 'utf8'));
    assert('HTTP create republishes local news.json', httpFeed.count === 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
