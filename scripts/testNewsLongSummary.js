/**
 * Longer news summary tests.
 * Run: node scripts/testNewsLongSummary.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DateTime } = require('luxon');

const { loadNewsConfig } = require('../src/news/config');
const { extractArticleBody, extractArticleImage, needsLongerSummary, needsFullerMyanmar, myanmarLineCount } = require('../src/news/articleBody');
const { runNewsTick } = require('../src/news/newsAgent');
const { formatNewsMessage } = require('../src/news/telegramChannel');
const { classifySummaryDepth, buildTranslationPrompt, formatMyanmarSummaryLines } = require('../src/news/summarizer');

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

const ESPN_HTML = `<!doctype html><html><head>
  <meta property="og:image" content="https://a2.espncdn.com/combiner/i?img=/photo/2026/1224/ronaldo.jpg">
</head><body>
<article>
  <div class="article-body">
    <p>Cristiano Ronaldo scored a second-half penalty as Al Nassr beat Al Ahli 3-1 to win the Saudi Super Cup on Wednesday night in Riyadh.</p>
    <p>The veteran forward converted from the spot after Al Ahli had equalised, and Al Nassr added a late third goal to secure the trophy in front of a sold-out crowd.</p>
    <p>The win keeps Al Nassr at the top of the domestic conversation heading into the second half of the Saudi Pro League season.</p>
  </div>
</article>
</body></html>`;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'news-long-'));
}

async function run() {
  console.log('Article body extraction');
  const body = extractArticleBody(ESPN_HTML, 'espn', { maxLength: 1800 });
  assert('ESPN article body keeps several paragraphs', body.includes('Saudi Super Cup') && body.includes('sold-out crowd'));
  assert('ESPN article page exposes an og:image', extractArticleImage(ESPN_HTML).includes('espncdn.com'));
  assert('short RSS blurb needs a longer summary', needsLongerSummary({ originalSummary: 'Cristiano Ronaldo scored a second-half penalty as Al Nassr beat Al Ahli 3-1.' }));
  assert(
    'short Myanmar summary still needs a fuller translation after the body is fetched',
    needsFullerMyanmar({
      originalSummary: 'Cristiano Ronaldo scored a second-half penalty as Al Nassr beat Al Ahli 3-1.',
      sourceBody: body,
      myanmarSummary: 'အယ်လ် နာဆာ အနိုင်ရသည်။',
    })
  );
  assert(
    'expanded articles are not fetched again',
    needsLongerSummary({ originalSummary: 'short', summaryExpanded: true }) === false
  );

  console.log('Summary depth and writing rules');
  assert(
    'short source text uses the 10-15 line band',
    classifySummaryDepth({ originalTitle: 'Al Nassr win Super Cup', originalSummary: 'Al Nassr beat Al Ahli 3-1.' }) === 'short'
  );
  assert(
    'regular source text uses the 15-20 line band',
    classifySummaryDepth({
      originalTitle: 'Al Nassr win Super Cup',
      sourceBody: `${'Al Nassr created several chances and kept pressing after the equaliser. '.repeat(40)}`,
    }) === 'regular'
  );
  assert(
    'detailed source text uses the 20-30 line band',
    classifySummaryDepth({
      originalTitle: 'Al Nassr win Super Cup',
      sourceBody: `${'Al Nassr match report includes tactics, substitutions, and the coach reaction after full time. '.repeat(60)}`,
    }) === 'detailed'
  );
  assert(
    'analysis titles can run up to 30 lines',
    classifySummaryDepth({
      originalTitle: 'Hiring Martínez as USMNT coach is a big risk for these three reasons',
      sourceBody: 'Martínez takes charge of the USMNT.',
    }) === 'analysis'
  );
  const regularPrompt = buildTranslationPrompt({
    originalTitle: 'Al Nassr win Super Cup',
    sourceBody: `${'Al Nassr created several chances and kept pressing after the equaliser. '.repeat(40)}`,
  });
  assert('prompt does not impose a 15 to 20 line quota', !regularPrompt.system.includes('15 to 20 lines'));
  assert('prompt forbids invented facts', regularPrompt.system.includes('Never add facts'));
  assert('prompt does not ask the model to predict what may happen next', !regularPrompt.system.includes('what may happen next'));
  assert('prompt includes the Myanmar football glossary', regularPrompt.system.includes('ချေပဂိုး') && regularPrompt.system.includes('နည်းပြ'));
  assert(
    'Myanmar sentences become separate lines',
    formatMyanmarSummaryLines('ပထမစာကြောင်း။ ဒုတိယစာကြောင်း။').split('\n').length === 2
  );
  assert('one-sentence Myanmar summary still counts as short', myanmarLineCount('အယ်လ် နာဆာ အနိုင်ရသည်။') === 1);

  console.log('Tick stores and translates the longer body');
  const dir = tempDir();
  const config = loadNewsConfig({
    NEWS_DATA_DIR: dir,
    NEWS_AI_REWRITE_ENABLED: 'true',
    NEWS_GITHUB_ENABLED: 'false',
    NEWS_TELEGRAM_ENABLED: 'false',
    OPENAI_API_KEY: 'test-key',
    TZ: 'Asia/Yangon',
  });
  let seenSummary = '';
  let seenPrompt = '';
  const tick = await runNewsTick({
    config,
    skipGuard: true,
    now: NOW,
    httpGet: async (url) => {
      if (String(url).includes('/espn/rss/')) return { status: 200, data: ESPN_XML };
      if (String(url).includes('/soccer/story/')) return { status: 200, data: ESPN_HTML };
      throw new Error(`unexpected url ${url}`);
    },
    httpPost: async (_url, payload) => {
      const user = JSON.parse(payload.messages[1].content);
      seenSummary = user.summary;
      seenPrompt = payload.messages[0].content;
      return {
        data: {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  myanmarTitle: 'ရော်နယ်ဒို ဂိုး ၉၉၂',
                  myanmarSummary:
                    'ရော်နယ်ဒိုသည် ဒုတိယပိုင်း ပင်နယ်တီဖြင့် ဂိုး ၉၉၂ သွင်းခဲ့ပြီး အယ်လ် နာဆာက အယ်လ် အာလီကို ၃-၁ ဖြင့် အနိုင်ရကာ ဆော်ဒီ ဆူပါဖလားကို ရရှိခဲ့သည်။ ပွဲသည် ရီယာ့ဒ်တွင် ကျင်းပခဲ့ပြီး ပရိသတ်အပြည့်ရှိခဲ့သည်။ အယ်လ် နာဆာသည် နောက်ပိုင်းတွင် တတိယဂိုးကို ထပ်မံသွင်းယူခဲ့သည်။ ဤအနိုင်ရမှုက အသင်းကို ရာသီ၏ ကျန်ရှိသောပွဲများအတွက် အရှိန်ရစေခဲ့သည်။',
                }),
              },
            },
          ],
        },
      };
    },
  });
  const feed = JSON.parse(fs.readFileSync(config.newsPath, 'utf8'));
  const article = feed.articles[0];
  assert('tick stores the article', tick.stored === 1);
  assert('OpenAI receives the longer article body', seenSummary.includes('sold-out crowd'));
  assert('OpenAI is told not to pad or invent missing facts', seenPrompt.includes('Never add facts') && seenPrompt.includes('keep the translation short'));
  assert('public English summary stays the RSS blurb', String(article.summary).includes('second-half penalty') && !String(article.summary).includes('sold-out crowd'));
  assert('public feed stores the article image from the story page', String(article.imageUrl || '').includes('espncdn.com'));
  assert('Telegram message uses the longer Myanmar summary', formatNewsMessage(article).includes('ဆော်ဒီ ဆူပါဖလား'));
  assert('stored Myanmar summary is longer than the old one-sentence post', String(article.myanmarSummary).length > 180);

  console.log('Existing short translations are lengthened');
  const backfillDir = tempDir();
  const seedConfig = loadNewsConfig({
    NEWS_DATA_DIR: backfillDir,
    NEWS_AI_REWRITE_ENABLED: 'true',
    NEWS_GITHUB_ENABLED: 'false',
    NEWS_TELEGRAM_ENABLED: 'false',
    OPENAI_API_KEY: 'test-key',
    TZ: 'Asia/Yangon',
  });
  await runNewsTick({
    config: seedConfig,
    skipGuard: true,
    now: NOW,
    httpGet: async (url) => {
      if (String(url).includes('/espn/rss/')) return { status: 200, data: ESPN_XML };
      throw new Error(`seed fetch blocked ${url}`);
    },
    httpPost: async () => ({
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
    }),
  });
  let backfillSummary = '';
  const lengthenTick = await runNewsTick({
    config: seedConfig,
    skipGuard: true,
    now: NOW,
    httpGet: async (url) => {
      if (String(url).includes('/espn/rss/')) return { status: 200, data: ESPN_XML };
      if (String(url).includes('/soccer/story/')) return { status: 200, data: ESPN_HTML };
      throw new Error(`unexpected url ${url}`);
    },
    httpPost: async (_url, payload) => {
      const user = JSON.parse(payload.messages[1].content);
      backfillSummary = user.summary;
      return {
        data: {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  myanmarTitle: 'ရော်နယ်ဒို ဂိုး ၉၉၂',
                  myanmarSummary:
                    'ရော်နယ်ဒိုသည် ဒုတိယပိုင်း ပင်နယ်တီဖြင့် ဂိုး ၉၉၂ သွင်းခဲ့ပြီး အယ်လ် နာဆာက အယ်လ် အာလီကို ၃-၁ ဖြင့် အနိုင်ရကာ ဆော်ဒီ ဆူပါဖလားကို ရရှိခဲ့သည်။ ပွဲသည် ရီယာ့ဒ်တွင် ကျင်းပခဲ့ပြီး ပရိသတ်အပြည့်ရှိခဲ့သည်။ အယ်လ် နာဆာသည် နောက်ပိုင်းတွင် တတိယဂိုးကို ထပ်မံသွင်းယူခဲ့သည်။ ဤအနိုင်ရမှုက အသင်းကို ရာသီ၏ ကျန်ရှိသောပွဲများအတွက် အရှိန်ရစေခဲ့သည်။',
                }),
              },
            },
          ],
        },
      };
    },
  });
  const lengthenedFeed = JSON.parse(fs.readFileSync(seedConfig.newsPath, 'utf8'));
  assert('lengthen tick does not store a duplicate', lengthenTick.stored === 0);
  assert('backfill sends the article body to OpenAI', backfillSummary.includes('sold-out crowd'));
  assert('backfill republishes the longer Myanmar summary', String(lengthenedFeed.articles[0].myanmarSummary).includes('ဆော်ဒီ ဆူပါဖလား'));

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
