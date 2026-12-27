/**
 * Automatic Myanmar translation tests.
 * Run: node scripts/testNewsTranslation.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DateTime } = require('luxon');

const { loadNewsConfig, SOURCE_POLICIES } = require('../src/news/config');
const { parseRssXml } = require('../src/news/articleExtract');
const { runNewsTick } = require('../src/news/newsAgent');
const { ArticleStore } = require('../src/news/articleStore');
const { saveTranslationStore } = require('../src/news/manualNews');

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
const ESPN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<item>
  <title><![CDATA[Ronaldo scores 992nd career goal as Al Nassr win Saudi Super Cup]]></title>
  <description><![CDATA[Cristiano Ronaldo scored a second-half penalty as Al Nassr beat Al Ahli 3-1.]]></description>
  <link><![CDATA[https://www.espn.com/soccer/story/_/id/50867848/cristiano-ronaldo-992nd-goal-al-nassr-saudi-super-cup]]></link>
  <pubDate>Wed, 23 Dec 2026 20:57:41 EST</pubDate>
</item>
</channel></rss>`;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'news-translate-'));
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
    ...extra,
  };
}

function espnGet() {
  return async (url) => {
    if (String(url).includes('espn.com')) return { status: 200, data: ESPN_XML };
    throw new Error(`unexpected url ${url}`);
  };
}

function myanmarPost() {
  return async () => ({
    data: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              myanmarTitle: 'ရော်နယ်ဒို ဂိုး ၉၉၂',
              myanmarSummary: 'ရော်နယ်ဒိုက အယ်လ် နာဆာကို ၃-၁ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့သည်။',
            }),
          },
        },
      ],
    },
  });
}

async function run() {
  console.log('Translation stays off by default');
  const offDir = tempDir();
  const offConfig = loadNewsConfig(envFor(offDir));
  const offTick = await runNewsTick({
    config: offConfig,
    skipGuard: true,
    now: NOW,
    httpGet: espnGet(),
    httpPost: async () => {
      throw new Error('OpenAI should not be called');
    },
  });
  const offFeed = JSON.parse(fs.readFileSync(offConfig.newsPath, 'utf8'));
  assert('disabled rewrite still stores the article', offTick.stored === 1);
  assert('disabled rewrite leaves Myanmar empty', !offFeed.articles[0].myanmarTitle);

  console.log('New articles translate when rewrite is on');
  const onDir = tempDir();
  const onConfig = loadNewsConfig(
    envFor(onDir, {
      NEWS_AI_REWRITE_ENABLED: 'true',
      OPENAI_API_KEY: 'test-key',
    })
  );
  const onTick = await runNewsTick({
    config: onConfig,
    skipGuard: true,
    now: NOW,
    httpGet: espnGet(),
    httpPost: myanmarPost(),
  });
  const onFeed = JSON.parse(fs.readFileSync(onConfig.newsPath, 'utf8'));
  const onArticle = onFeed.articles[0];
  assert('enabled rewrite stores the article', onTick.stored === 1);
  assert('enabled rewrite publishes Myanmar title', onArticle.myanmarTitle === 'ရော်နယ်ဒို ဂိုး ၉၉၂');
  assert('enabled rewrite keeps original English title', String(onArticle.title).includes('Ronaldo scores 992nd'));
  assert('enabled rewrite keeps ESPN attribution', onArticle.attribution === 'ESPN');

  console.log('Existing untranslated articles are backfilled');
  const backfillDir = tempDir();
  const backfillOff = loadNewsConfig(envFor(backfillDir));
  await runNewsTick({
    config: backfillOff,
    skipGuard: true,
    now: NOW,
    httpGet: espnGet(),
  });
  const before = JSON.parse(fs.readFileSync(backfillOff.newsPath, 'utf8'));
  assert('seed tick stored an untranslated article', before.articles[0] && !before.articles[0].myanmarTitle);

  const backfillOn = loadNewsConfig(
    envFor(backfillDir, {
      NEWS_AI_REWRITE_ENABLED: 'true',
      OPENAI_API_KEY: 'test-key',
    })
  );
  const backfillTick = await runNewsTick({
    config: backfillOn,
    skipGuard: true,
    now: NOW,
    httpGet: espnGet(),
    httpPost: myanmarPost(),
  });
  const after = JSON.parse(fs.readFileSync(backfillOn.newsPath, 'utf8'));
  const stored = new ArticleStore(backfillOn.articlesPath);
  assert('backfill does not store a duplicate RSS article', backfillTick.stored === 0);
  assert('backfill writes Myanmar onto the public feed', after.articles[0].myanmarTitle === 'ရော်နယ်ဒို ဂိုး ၉၉၂');
  assert('backfill keeps original English title', String(after.articles[0].title).includes('Ronaldo scores 992nd'));
  assert('backfill updates articles.json', stored.articles[0].myanmarTitle === 'ရော်နယ်ဒို ဂိုး ၉၉၂');

  console.log('Manual translation still wins');
  const manualDir = tempDir();
  const manualOff = loadNewsConfig(envFor(manualDir));
  await runNewsTick({
    config: manualOff,
    skipGuard: true,
    now: NOW,
    httpGet: espnGet(),
  });
  const seeded = JSON.parse(fs.readFileSync(manualOff.newsPath, 'utf8'));
  const articleId = seeded.articles[0].id;
  saveTranslationStore(path.join(manualDir, 'manual-translations.json'), {
    [articleId]: {
      myanmarTitle: 'လက်စွဲ ဘာသာပြန်',
      myanmarSummary: 'အက်ဒမင်က ထည့်သော စာသား။',
    },
  });
  const manualOn = loadNewsConfig(
    envFor(manualDir, {
      NEWS_AI_REWRITE_ENABLED: 'true',
      OPENAI_API_KEY: 'test-key',
    })
  );
  let aiCalls = 0;
  await runNewsTick({
    config: manualOn,
    skipGuard: true,
    now: NOW,
    httpGet: espnGet(),
    httpPost: async () => {
      aiCalls += 1;
      return myanmarPost()();
    },
  });
  const manualFeed = JSON.parse(fs.readFileSync(manualOn.newsPath, 'utf8'));
  assert('manual overlay skips the OpenAI backfill', aiCalls === 0);
  assert('manual overlay stays on the public feed', manualFeed.articles[0].myanmarTitle === 'လက်စွဲ ဘာသာပြန်');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
