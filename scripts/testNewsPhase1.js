/**
 * Phase 1 news translation accuracy and publishing safety tests.
 * Run: node scripts/testNewsPhase1.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DateTime } = require('luxon');

const { loadNewsConfig, SOURCE_POLICIES } = require('../src/news/config');
const { parseRssXml } = require('../src/news/articleExtract');
const { buildTranslationPrompt, summarizeArticle, callOpenAiRewrite } = require('../src/news/summarizer');
const { glossaryEntries, findGlossaryMistranslations } = require('../src/news/footballGlossary');
const {
  articleBodyMatchesHeadline,
  enrichArticleSummary,
  sourceTextForTranslation,
} = require('../src/news/articleBody');
const { qualityCheck } = require('../src/news/qualityCheck');
const { isPubliclyPublishable, buildPublicArticles, toPublicArticle } = require('../src/news/retention');
const { isFeedPublishable } = require('../src/news/githubNewsPublisher');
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

const NOW = DateTime.now().setZone('Asia/Yangon').set({ hour: 9, minute: 0, second: 0, millisecond: 0 });
const PUB_DATE = NOW.minus({ days: 1 }).toFormat("ccc, dd LLL yyyy HH:mm:ss 'GMT'");
const ESPN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<item>
  <title><![CDATA[Ronaldo scores 992nd career goal as Al Nassr win Saudi Super Cup]]></title>
  <description><![CDATA[Cristiano Ronaldo scored a second-half penalty as Al Nassr beat Al Ahli 3-1.]]></description>
  <link><![CDATA[https://www.espn.com/soccer/story/_/id/50867848/cristiano-ronaldo-992nd-goal-al-nassr-saudi-super-cup]]></link>
  <pubDate>${PUB_DATE}</pubDate>
</item>
</channel></rss>`;

const GOOD_MYANMAR = {
  myanmarTitle: 'ရော်နယ်ဒို ဂိုး ၉၉၂',
  myanmarSummary: 'ရော်နယ်ဒိုက အယ်လ် နာဆာကို ၃-၁ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့သည်။',
};

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'news-phase1-'));
}

function envFor(dir, extra = {}) {
  return {
    NEWS_DATA_DIR: dir,
    NEWS_AI_REWRITE_ENABLED: 'true',
    NEWS_GITHUB_ENABLED: 'false',
    NEWS_TELEGRAM_ENABLED: 'false',
    NEWS_FCM_ENABLED: 'false',
    NEWS_PUSH_ENABLED: 'false',
    OPENAI_API_KEY: 'test-key',
    NEWS_AI_RETRY_BASE_MS: '50',
    TZ: 'Asia/Yangon',
    ...extra,
  };
}

function espnArticle() {
  return parseRssXml(ESPN_XML, SOURCE_POLICIES.espn)[0];
}

function translatedArticle(extra = {}) {
  const article = espnArticle();
  return {
    ...article,
    attribution: 'ESPN',
    sourceName: 'ESPN',
    myanmarTitle: GOOD_MYANMAR.myanmarTitle,
    myanmarSummary: GOOD_MYANMAR.myanmarSummary,
    translationStatus: 'ok',
    ...extra,
  };
}

async function run() {
  console.log('Prompt and glossary');
  const prompt = buildTranslationPrompt(espnArticle());
  assert('prompt preserves facts and forbids invention', prompt.system.includes('Preserve the original facts') && prompt.system.includes('Never add facts'));
  assert('prompt removes future speculation', !prompt.system.includes('what may happen next'));
  assert('prompt removes line quotas', !/\d+\s+to\s+\d+\s+lines/.test(prompt.system));
  const glossary = glossaryEntries();
  assert('glossary includes manager as နည်းပြ', glossary.some((entry) => entry.myanmar === 'နည်းပြ'));
  assert('glossary includes equaliser as ချေပဂိုး', glossary.some((entry) => entry.myanmar === 'ချေပဂိုး'));
  assert('glossary includes left-back, midfielder, and striker', ['ဘယ်နောက်ခံကစားသမား', 'အလယ်တန်းကစားသမား', 'တိုက်စစ်မှူး'].every((term) => glossary.some((entry) => entry.myanmar === term)));
  assert(
    'known equaliser mistranslation is detected',
    findGlossaryMistranslations('Al Ahli equaliser', 'အထွေထွေပြန်လည်ရရှိမှု').length === 1
  );

  console.log('Source text matching');
  const relatedBody =
    'Cristiano Ronaldo scored a second-half penalty as Al Nassr beat Al Ahli 3-1 to win the Saudi Super Cup.';
  const unrelatedBody =
    'Women ranking list: Spain stay top after the latest FIFA update. Japan and the United States follow in the power rankings.';
  assert('related article body matches the RSS headline', articleBodyMatchesHeadline(espnArticle(), relatedBody) === true);
  assert('unrelated ranking body does not match the RSS headline', articleBodyMatchesHeadline(espnArticle(), unrelatedBody) === false);
  assert(
    'unrelated stored body falls back to the RSS summary',
    sourceTextForTranslation({ ...espnArticle(), sourceBody: unrelatedBody }).includes('second-half penalty')
  );

  const unrelatedHtml = `<!doctype html><html><body><article><div class="article-body">
    <p>Women ranking list: Spain stay top after the latest FIFA update and Japan remain in second place this week.</p>
    <p>The United States, England, and France complete the leading group in these power rankings after the window.</p>
  </div></article></body></html>`;
  const enrichedUnrelated = await enrichArticleSummary(espnArticle(), {
    config: loadNewsConfig(envFor(tempDir())),
    httpGet: async () => ({ status: 200, data: unrelatedHtml }),
  });
  assert('unrelated fetched body is not attached', !enrichedUnrelated.sourceBody);
  assert('original article URL is preserved after a rejected body', enrichedUnrelated.url === espnArticle().url);

  console.log('Quality gate');
  const good = translatedArticle();
  const goodQuality = qualityCheck(good, good);
  assert('faithful Myanmar translation passes quality', goodQuality.ok, (goodQuality.errors || []).concat(goodQuality.review || []).join(','));
  assert(
    'missing Myanmar translation fails quality',
    qualityCheck(translatedArticle({ myanmarTitle: '', myanmarSummary: '' }), {
      ...translatedArticle(),
      myanmarTitle: '',
      myanmarSummary: '',
    }).ok === false
  );
  assert(
    'duplicated sentences fail quality',
    qualityCheck(
      translatedArticle({
        myanmarSummary: 'ရော်နယ်ဒိုက အယ်လ် နာဆာကို ၃-၁ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့သည်။ ရော်နယ်ဒိုက အယ်လ် နာဆာကို ၃-၁ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့သည်။',
      }),
      translatedArticle({
        myanmarSummary: 'ရော်နယ်ဒိုက အယ်လ် နာဆာကို ၃-၁ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့သည်။ ရော်နယ်ဒိုက အယ်လ် နာဆာကို ၃-၁ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့သည်။',
      })
    ).errors.includes('repeated_sentences')
  );
  assert(
    'incorrect score fails quality',
    qualityCheck(
      translatedArticle({ myanmarSummary: 'ရော်နယ်ဒိုက အယ်လ် နာဆာကို ၃-၀ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့သည်။' }),
      translatedArticle({ myanmarSummary: 'ရော်နယ်ဒိုက အယ်လ် နာဆာကို ၃-၀ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့သည်။' })
    ).errors.includes('suspicious_numeric_fact')
  );
  const mismatch = translatedArticle({
    myanmarTitle: 'ရော်နယ်ဒို ဂိုး ၉၉၂',
    myanmarSummary: 'စပိန်အသင်းသည် အမျိုးသမီး အဆင့်သတ်မှတ်ချက်တွင် ထိပ်ဆုံး၌ ရှိနေသည်။ ၉၉၂ နှင့် ၃-၁ ကို ထည့်ထားသည်။',
  });
  const mismatchQuality = qualityCheck(mismatch, mismatch);
  assert('title and summary topic mismatch is held for review', mismatchQuality.needsReview === true && mismatchQuality.ok === false);
  assert(
    'player and team names can stay in established Myanmar spelling',
    good.myanmarTitle.includes('ရော်နယ်ဒို') && good.myanmarSummary.includes('အယ်လ် နာဆာ')
  );

  console.log('Source policy');
  let blockedCalls = 0;
  const blocked = await summarizeArticle(espnArticle(), {
    config: { ...loadNewsConfig(envFor(tempDir())), aiRewriteEnabled: true, openaiApiKey: 'test-key' },
    policy: { ...SOURCE_POLICIES.espn, translationOverlayAllowed: false, rewriteAllowed: false },
    httpPost: async () => {
      blockedCalls += 1;
      throw new Error('OpenAI should not be called');
    },
  });
  assert('rewrite flag cannot bypass a blocked source policy', blockedCalls === 0 && blocked.translationStatus === 'skipped_source_terms');
  assert('blocked source keeps rewriteAllowed false', SOURCE_POLICIES.espn.rewriteAllowed === false && SOURCE_POLICIES.bbc.rewriteAllowed === false);

  console.log('OpenAI retries');
  const retryConfig = loadNewsConfig(envFor(tempDir()));
  let rateLimitCalls = 0;
  const recovered = await callOpenAiRewrite({
    article: espnArticle(),
    config: retryConfig,
    sleepFn: async () => {},
    httpPost: async () => {
      rateLimitCalls += 1;
      if (rateLimitCalls === 1) {
        const err = new Error('rate limited');
        err.response = { status: 429, headers: {} };
        throw err;
      }
      return { data: { choices: [{ message: { content: JSON.stringify(GOOD_MYANMAR) } }] } };
    },
  });
  assert('HTTP 429 is retried and then succeeds', rateLimitCalls === 2 && recovered.myanmarTitle === GOOD_MYANMAR.myanmarTitle);

  let timeoutCalls = 0;
  const timedOut = await callOpenAiRewrite({
    article: espnArticle(),
    config: retryConfig,
    sleepFn: async () => {},
    httpPost: async () => {
      timeoutCalls += 1;
      if (timeoutCalls === 1) {
        const err = new Error('timeout of 60000ms exceeded');
        err.code = 'ECONNABORTED';
        throw err;
      }
      return { data: { choices: [{ message: { content: JSON.stringify(GOOD_MYANMAR) } }] } };
    },
  });
  assert('timeout is retried and then succeeds', timeoutCalls === 2 && timedOut.myanmarSummary === GOOD_MYANMAR.myanmarSummary);

  let authCalls = 0;
  let authFailed = false;
  try {
    await callOpenAiRewrite({
      article: espnArticle(),
      config: retryConfig,
      sleepFn: async () => {},
      httpPost: async () => {
        authCalls += 1;
        const err = new Error('invalid api key');
        err.response = { status: 401, headers: {} };
        throw err;
      },
    });
  } catch (_err) {
    authFailed = true;
  }
  assert('authentication errors are not retried', authFailed && authCalls === 1);

  console.log('Publishing protection');
  const failDir = tempDir();
  const failConfig = loadNewsConfig(envFor(failDir));
  const failTick = await runNewsTick({
    config: failConfig,
    skipGuard: true,
    now: NOW,
    sleepFn: async () => {},
    httpGet: async (url) => {
      if (String(url).includes('espn.com/espn/rss')) return { status: 200, data: ESPN_XML };
      throw new Error(`unexpected url ${url}`);
    },
    httpPost: async () => {
      const err = new Error('invalid api key');
      err.response = { status: 401, headers: {} };
      throw err;
    },
  });
  const failFeed = fs.existsSync(failConfig.newsPath)
    ? JSON.parse(fs.readFileSync(failConfig.newsPath, 'utf8'))
    : { articles: [] };
  const failStore = new ArticleStore(failConfig.articlesPath);
  assert(
    'failed translation is kept locally',
    failStore.articles.length === 1 && failStore.articles[0].translationStatus === 'ai_failed_kept_original',
    JSON.stringify({ count: failStore.articles.length, status: failStore.articles[0]?.translationStatus || null })
  );
  assert('failed translation is not marked successful', failStore.articles[0]?.translationStatus !== 'ok');
  assert('failed translation is not published', !failFeed.articles || failFeed.articles.length === 0);
  assert('failed translation tick does not treat the article as a public success', failTick.ok === true);

  const okDir = tempDir();
  const okConfig = loadNewsConfig(envFor(okDir));
  await runNewsTick({
    config: okConfig,
    skipGuard: true,
    now: NOW,
    httpGet: async (url) => {
      if (String(url).includes('espn.com/espn/rss')) return { status: 200, data: ESPN_XML };
      throw new Error(`unexpected url ${url}`);
    },
    httpPost: async () => ({
      data: { choices: [{ message: { content: JSON.stringify(GOOD_MYANMAR) } }] },
    }),
  });
  const okFeed = JSON.parse(fs.readFileSync(okConfig.newsPath, 'utf8'));
  assert('successful translation still publishes', okFeed.articles[0].myanmarTitle === GOOD_MYANMAR.myanmarTitle);
  assert('public JSON keeps original English fields', okFeed.articles[0].title.includes('Ronaldo scores 992nd') && okFeed.articles[0].originalTitle.includes('Ronaldo scores 992nd'));
  assert('public JSON keeps the existing article schema', Boolean(okFeed.articles[0].id && okFeed.articles[0].url && okFeed.articles[0].attribution && okFeed.articles[0].summary));

  console.log('Manual translation compatibility');
  const manualDir = tempDir();
  const manualOff = loadNewsConfig(envFor(manualDir, { NEWS_AI_REWRITE_ENABLED: 'false', OPENAI_API_KEY: '' }));
  await runNewsTick({
    config: manualOff,
    skipGuard: true,
    now: NOW,
    httpGet: async (url) => {
      if (String(url).includes('espn.com/espn/rss')) return { status: 200, data: ESPN_XML };
      throw new Error(`unexpected url ${url}`);
    },
  });
  const seeded = JSON.parse(fs.readFileSync(manualOff.newsPath, 'utf8'));
  saveTranslationStore(path.join(manualDir, 'manual-translations.json'), {
    [seeded.articles[0].id]: {
      myanmarTitle: 'လက်စွဲ ဘာသာပြန်',
      myanmarSummary: 'အက်ဒမင်က ထည့်သော စာသား။',
    },
  });
  const manualOn = loadNewsConfig(envFor(manualDir));
  await runNewsTick({
    config: manualOn,
    skipGuard: true,
    now: NOW,
    httpGet: async (url) => {
      if (String(url).includes('espn.com/espn/rss')) return { status: 200, data: ESPN_XML };
      throw new Error(`unexpected url ${url}`);
    },
    httpPost: async () => {
      throw new Error('manual overlay should skip OpenAI');
    },
  });
  const manualFeed = JSON.parse(fs.readFileSync(manualOn.newsPath, 'utf8'));
  assert('manual translation still publishes', manualFeed.articles[0].myanmarTitle === 'လက်စွဲ ဘာသာပြန်');
  assert('manual translation keeps original English title', String(manualFeed.articles[0].title).includes('Ronaldo scores 992nd'));

  const heldPublic = buildPublicArticles(
    [translatedArticle({ translationStatus: 'needs_review' })],
    { now: NOW, timezone: 'Asia/Yangon', days: 3 }
  );
  assert('review translations stay out of the public feed', heldPublic.length === 0);
  assert('failed translations are not publicly publishable', isPubliclyPublishable(translatedArticle({ translationStatus: 'ai_failed_kept_original' })) === false);
  assert(
    'GitHub publisher rejects a feed that still contains a failed translation',
    isFeedPublishable({
      articles: [toPublicArticle(translatedArticle({ translationStatus: 'ai_failed_kept_original' }))],
    }).ok === false
  );

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
