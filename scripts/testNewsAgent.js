/**
 * Isolated Football News Agent tests.
 * Run: node scripts/testNewsAgent.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DateTime } = require('luxon');

const { parseRssXml, canonicalUrl, titleHash } = require('../src/news/articleExtract');
const { collectFromSources } = require('../src/news/rssClient');
const { DuplicateStore } = require('../src/news/duplicateStore');
const { RetryQueue } = require('../src/news/retryQueue');
const { classifyArticle } = require('../src/news/classifier');
const { summarizeArticle } = require('../src/news/summarizer');
const { qualityCheck } = require('../src/news/qualityCheck');
const { evaluateResourceGuard, liveJobsBusy, isPeakHour } = require('../src/news/resourceGuard');
const { publishLocalNews } = require('../src/news/newsPublisher');
const { assertNewsChannel, sendNewsArticle } = require('../src/news/telegramChannel');
const { queueBreakingNotification, planNotification } = require('../src/news/notificationQueue');
const { runNewsTick } = require('../src/news/newsAgent');
const { loadNewsConfig, SOURCE_POLICIES } = require('../src/news/config');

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

const ESPN_THREE_XML = `<?xml version="1.0" encoding="UTF-8"?>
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
<item>
  <title><![CDATA[Liverpool hold on for narrow league win]]></title>
  <description><![CDATA[Liverpool won 1-0 after a late defensive stand.]]></description>
  <link><![CDATA[https://www.espn.com/soccer/story/_/id/2/liverpool-narrow-league-win]]></link>
  <pubDate>Wed, 23 Dec 2026 21:10:00 EST</pubDate>
</item>
</channel></rss>`;

const BBC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel>
<item>
  <title><![CDATA[Arsenal must 'minimise risk' to Saka - Arteta]]></title>
  <description><![CDATA[Mikel Arteta says Arsenal have to minimise every risk.]]></description>
  <link>https://www.bbc.co.uk/sport/football/articles/cmvgglgjeln3o?at_medium=RSS&amp;at_campaign=rss</link>
  <pubDate>Wed, 23 Dec 2026 15:59:43 GMT</pubDate>
  <media:thumbnail width="240" height="134" url="https://ichef.bbci.co.uk/ace/standard/240/example.jpg"/>
</item>
<item>
  <title><![CDATA[Love Naturally]]></title>
  <description><![CDATA[iPlayer promo]]></description>
  <link>https://www.bbc.co.uk/iplayer/episode/m0033h1s</link>
  <pubDate>Fri, 27 Nov 2026 06:00:00 GMT</pubDate>
</item>
</channel></rss>`;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'news-agent-'));
}

function testConfig(dir) {
  return loadNewsConfig({
    NEWS_DATA_DIR: dir,
    NEWS_HTTP_TIMEOUT_MS: '15000',
    NEWS_MAX_ARTICLES_PER_RUN: '2',
    NEWS_AI_REWRITE_ENABLED: 'false',
    NEWS_TELEGRAM_ENABLED: 'false',
    NEWS_GITHUB_ENABLED: 'false',
    NEWS_FCM_ENABLED: 'false',
    OPENAI_API_KEY: '',
    TZ: 'Asia/Yangon',
  });
}

async function run() {
  console.log('RSS parsing');
  const espnArticles = parseRssXml(ESPN_XML, SOURCE_POLICIES.espn);
  const bbcArticles = parseRssXml(BBC_XML, SOURCE_POLICIES.bbc);
  assert('espn parses usable soccer items', espnArticles.length === 2, `got ${espnArticles.length}`);
  assert('espn keeps original title', espnArticles[0].title.includes('Ronaldo scores 992nd'));
  assert('bbc parses football item and image', bbcArticles.length === 1 && Boolean(bbcArticles[0].imageUrl));
  assert('bbc drops iPlayer promo', bbcArticles.every((item) => !item.url.includes('/iplayer/')));
  assert(
    'bbc canonical url strips tracking params',
    canonicalUrl(bbcArticles[0].url) === 'https://www.bbc.co.uk/sport/football/articles/cmvgglgjeln3o'
  );

  console.log('Source fallback');
  const fallback = await collectFromSources({
    sources: [SOURCE_POLICIES.espn, SOURCE_POLICIES.bbc],
    timeoutMs: 15000,
    userAgent: 'test',
    httpGet: async (url) => {
      if (url.includes('espn.com')) throw new Error('espn down');
      return { status: 200, data: BBC_XML };
    },
  });
  assert('falls back to BBC when ESPN fails', fallback.ok && fallback.source.id === 'bbc');

  const espnWins = await collectFromSources({
    sources: [SOURCE_POLICIES.espn, SOURCE_POLICIES.bbc],
    timeoutMs: 15000,
    userAgent: 'test',
    httpGet: async (url) => {
      if (url.includes('bbci.co.uk')) throw new Error('bbc should not be called');
      return { status: 200, data: ESPN_XML };
    },
  });
  assert('uses ESPN when ESPN succeeds', espnWins.ok && espnWins.source.id === 'espn');

  const emptyEspnThenBbc = await collectFromSources({
    sources: [SOURCE_POLICIES.espn, SOURCE_POLICIES.bbc],
    timeoutMs: 15000,
    userAgent: 'test',
    httpGet: async (url) => {
      if (url.includes('espn.com')) {
        return { status: 200, data: '<rss version="2.0"><channel></channel></rss>' };
      }
      return { status: 200, data: BBC_XML };
    },
  });
  assert('falls back when ESPN returns zero usable articles', emptyEspnThenBbc.source?.id === 'bbc');

  console.log('Duplicate detection');
  const dir = tempDir();
  const store = new DuplicateStore(path.join(dir, 'state.json'));
  const first = espnArticles[0];
  store.remember(first);
  const reloaded = new DuplicateStore(path.join(dir, 'state.json'));
  assert('duplicate survives reload by canonical URL', reloaded.findDuplicate(first).duplicate === true);
  const freshStore = new DuplicateStore(path.join(tempDir(), 'missing-state.json'));
  assert('missing state file does not inherit earlier in-memory duplicates', freshStore.findDuplicate(first).duplicate === false);
  assert(
    'title hash helper is stable',
    titleHash(first.title) === titleHash(`  ${first.title}  `)
  );

  console.log('Classification and notifications');
  const standard = classifyArticle(espnArticles[0]);
  const breaking = classifyArticle(espnArticles[1]);
  assert('ordinary headline stays standard', standard.category === 'standard' && standard.notifyPush === false);
  assert('explicit breaking headline is breaking', breaking.category === 'breaking' && breaking.notifyPush === true);
  const notifyStore = new DuplicateStore(path.join(dir, 'notify-state.json'));
  const standardPlan = planNotification({ ...espnArticles[0], ...standard }, notifyStore);
  assert('standard news never queues a push', standardPlan.action === 'none');
  const queued = queueBreakingNotification({ ...espnArticles[1], ...breaking, id: espnArticles[1].id }, notifyStore);
  const queuedAgain = queueBreakingNotification({ ...espnArticles[1], ...breaking, id: espnArticles[1].id }, notifyStore);
  assert('breaking news queues once', queued.action === 'queue' && queuedAgain.action === 'none');

  console.log('AI rewrite gate and quality check');
  const skipped = await summarizeArticle(espnArticles[0], {
    config: testConfig(dir),
    policy: SOURCE_POLICIES.espn,
  });
  assert('ESPN rewrite is skipped when translation is off', skipped.translationStatus === 'skipped_source_terms' && skipped.aiCalled === false);
  assert('original ESPN title is preserved', skipped.title === espnArticles[0].originalTitle);
  const quality = qualityCheck(
    { ...espnArticles[0], ...standard, attribution: 'ESPN', sourceName: 'ESPN' },
    skipped
  );
  assert('quality check accepts unmodified attributed article', quality.ok, quality.errors.join(','));
  const rewrittenQuality = qualityCheck(
    { ...espnArticles[0], ...standard },
    { ...skipped, title: 'Changed title' }
  );
  assert('quality check rejects rewritten title', rewrittenQuality.ok === false);

  let aiCalled = false;
  const translated = await summarizeArticle(espnArticles[0], {
    config: { ...testConfig(dir), aiRewriteEnabled: true, openaiApiKey: 'test-key' },
    policy: SOURCE_POLICIES.espn,
    httpPost: async () => {
      aiCalled = true;
      return {
        data: {
          choices: [{ message: { content: JSON.stringify({
            myanmarTitle: 'ရော်နယ်ဒို ဂိုး ၉၉၂',
            myanmarSummary: 'အယ်လ် နာဆာ အနိုင်ရသည်။',
          }) } }],
        },
      };
    },
  });
  assert('OpenAI translates ESPN when rewrite is enabled', aiCalled === true && translated.translationStatus === 'ok');
  assert('translated ESPN keeps the original English title', translated.title === espnArticles[0].originalTitle);
  assert('translated ESPN stores Myanmar title', translated.myanmarTitle === 'ရော်နယ်ဒို ဂိုး ၉၉၂');

  console.log('Local JSON publishing');
  const newsPath = path.join(dir, 'news.json');
  const feed = publishLocalNews({
    newsPath,
    articles: espnArticles,
    sourceUsed: 'espn',
    timezone: 'Asia/Yangon',
    now: DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 9 }, { zone: 'Asia/Yangon' }),
  });
  const saved = JSON.parse(fs.readFileSync(newsPath, 'utf8'));
  assert('local news.json written', saved.count === 2 && feed.sourceUsed === 'espn');

  console.log('Telegram safety');
  assert(
    'news channel cannot equal monitoring chat',
    assertNewsChannel({ telegramNewsChannelId: '-1001', telegramMonitorChatId: '-1001' }).ok === false
  );
  const telegram = await sendNewsArticle(espnArticles[0], testConfig(dir));
  assert('PHASE 2 does not send Telegram', telegram.skipped === true);

  console.log('Retry queue');
  const retry = new RetryQueue(path.join(dir, 'retry.json'), { maxAttempts: 3 });
  retry.enqueue(espnArticles[0], 'timeout');
  retry.enqueue(espnArticles[0], 'timeout');
  assert('retry queue persists attempts', retry.peek(1)[0].id === espnArticles[0].id);
  retry.remove(espnArticles[0].id);
  assert('retry queue can clear a recovered article', retry.peek(1).length === 0);

  console.log('Resource guard');
  const config = testConfig(dir);
  const peak = DateTime.fromObject({ year: 2026, month: 12, day: 23, hour: 23, minute: 30 }, { zone: 'Asia/Yangon' });
  const morning = DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 9 }, { zone: 'Asia/Yangon' });
  const evening = DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 18, minute: 40 }, { zone: 'Asia/Yangon' });
  const beforeWindow = DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 5 }, { zone: 'Asia/Yangon' });
  const windowStart = DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 6 }, { zone: 'Asia/Yangon' });
  const windowEnd = DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 23 }, { zone: 'Asia/Yangon' });
  assert('peak window includes 23:30 Yangon', isPeakHour(peak, config) === true);
  assert('morning window is outside peak', isPeakHour(morning, config) === false);
  assert('evening news slot is outside peak', isPeakHour(evening, config) === false);
  assert('05:00 Yangon is outside the News work window', isPeakHour(beforeWindow, config) === true);
  assert('06:00 Yangon starts the News work window', isPeakHour(windowStart, config) === false);
  assert('23:00 Yangon ends the News work window', isPeakHour(windowEnd, config) === true);
  assert('News cron runs once morning, midday, and evening', config.cron === '40 6,12,18 * * *');
  assert('News handles two articles per run', loadNewsConfig({}).maxArticlesPerRun === 2);
  assert('News translates two articles per run', loadNewsConfig({}).maxTranslationsPerRun === 2);
  assert('live matches pause news', liveJobsBusy({ running: true }).busy === true);
  assert('highlight playback pause news', liveJobsBusy({ locks: { highlightPlayback: { active: true } } }).busy === true);

  const pausedHealth = await evaluateResourceGuard({
    config,
    now: morning,
    osModule: { totalmem: () => 1024 * 1024 * 1024, freemem: () => 400 * 1024 * 1024 },
    httpGet: async () => {
      throw new Error('connect failed');
    },
  });
  assert('unavailable health defers news', pausedHealth.allowed === false && pausedHealth.reason === 'health_unavailable');

  const pausedRam = await evaluateResourceGuard({
    config,
    now: morning,
    osModule: { totalmem: () => 1024 * 1024 * 1024, freemem: () => 80 * 1024 * 1024 },
    httpGet: async () => ({ data: { ok: true, running: false } }),
  });
  assert('low free RAM pauses news', pausedRam.allowed === false && pausedRam.reason === 'low_free_ram');

  const pausedBusy = await evaluateResourceGuard({
    config,
    now: morning,
    osModule: { totalmem: () => 1024 * 1024 * 1024, freemem: () => 400 * 1024 * 1024 },
    httpGet: async () => ({ data: { ok: true, running: false, highlightRunning: true, memoryMb: 90 } }),
  });
  assert('running highlight job pauses news', pausedBusy.allowed === false && pausedBusy.reason === 'highlights_running');

  console.log('Agent tick isolation');
  const tickDir = tempDir();
  const tickConfig = testConfig(tickDir);
  const tickNow = DateTime.fromObject({ year: 2026, month: 12, day: 24, hour: 9 }, { zone: 'Asia/Yangon' });
  const tick = await runNewsTick({
    config: tickConfig,
    skipGuard: true,
    now: tickNow,
    httpGet: async (url) => {
      if (String(url).includes('espn.com')) return { status: 200, data: ESPN_XML };
      throw new Error(`unexpected url ${url}`);
    },
  });
  assert('tick stores local articles', tick.ok && tick.stored === 2, JSON.stringify({ stored: tick.stored, processed: tick.processed }));
  const second = await runNewsTick({
    config: tickConfig,
    skipGuard: true,
    now: tickNow,
    httpGet: async () => ({ status: 200, data: ESPN_XML }),
  });
  assert('second tick does not republish duplicates', second.stored === 0);

  const capDir = tempDir();
  const capConfig = testConfig(capDir);
  const capTick = await runNewsTick({
    config: capConfig,
    skipGuard: true,
    now: tickNow,
    httpGet: async (url) => {
      if (String(url).includes('espn.com')) return { status: 200, data: ESPN_THREE_XML };
      throw new Error(`unexpected url ${url}`);
    },
  });
  assert(
    'tick processes only two news items',
    capTick.ok && capTick.processed === 2 && capTick.stored === 2,
    JSON.stringify({ stored: capTick.stored, processed: capTick.processed })
  );

  console.log('Forbidden imports');
  const newsDir = path.join(__dirname, '..', 'src', 'news');
  const forbidden = [
    'pipeline',
    'streamEngine',
    'mainLiveService',
    'puppeteerManager',
    'puppeteer',
    'githubService',
    'telegram.service',
    'cacheService',
  ];
  const files = fs.readdirSync(newsDir).filter((name) => name.endsWith('.js'));
  let clean = true;
  for (const file of files) {
    const text = fs.readFileSync(path.join(newsDir, file), 'utf8');
    for (const token of forbidden) {
      if (text.includes(`require(`) && text.includes(token) && !text.includes(`News Agent isolation`)) {
        // allow comments that mention isolation, but not actual requires
        const requireLines = text.split('\n').filter((line) => line.includes('require(') && line.includes(token));
        if (requireLines.length) {
          clean = false;
          assert(`no ${token} import in ${file}`, false, requireLines.join(' | '));
        }
      }
    }
  }
  if (clean) assert('news modules avoid live-system imports', true);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
