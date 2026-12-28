/**
 * Phase 3 entity, meaning, ordinal, and filler validation tests.
 * Run: node scripts/testNewsEntityMeaning.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DateTime } = require('luxon');

const { loadNewsConfig, SOURCE_POLICIES } = require('../src/news/config');
const { parseRssXml } = require('../src/news/articleExtract');
const { qualityCheck, extractFactNumbers, hasDuplicatedPhrase } = require('../src/news/qualityCheck');
const { entityCatalog } = require('../src/news/entityAliases');
const { runNewsTick } = require('../src/news/newsAgent');
const { ArticleStore } = require('../src/news/articleStore');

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

function articleFrom(title, summary, id = '1') {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<item>
  <title><![CDATA[${title}]]></title>
  <description><![CDATA[${summary}]]></description>
  <link><![CDATA[https://www.espn.com/soccer/story/_/id/${id}/phase3]]></link>
  <pubDate>${PUB_DATE}</pubDate>
</item>
</channel></rss>`;
  return parseRssXml(xml, SOURCE_POLICIES.espn)[0];
}

function translated(article, myanmarTitle, myanmarSummary) {
  return {
    ...article,
    attribution: 'ESPN',
    sourceName: 'ESPN',
    translationStatus: 'ok',
    myanmarTitle,
    myanmarSummary,
  };
}

function check(article, myanmarTitle, myanmarSummary) {
  const item = translated(article, myanmarTitle, myanmarSummary);
  return qualityCheck(item, item);
}

const RONALDO = articleFrom(
  'Ronaldo scores 992nd career goal as Al Nassr win Saudi Super Cup',
  'Cristiano Ronaldo scored a second-half penalty as Al Nassr beat Al Ahli 3-1.',
  '50867848'
);
const GOOD_TITLE = 'ရော်နယ်ဒို ဂိုး ၉၉၂';
const GOOD_SUMMARY = 'ရော်နယ်ဒိုက အယ်လ် နာဆာကို ၃-၁ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့ပြီး ဆော်ဒီ ဆူပါဖလားကို ရရှိခဲ့သည်။';

async function run() {
  console.log('Alias catalog');
  const catalog = entityCatalog();
  assert('player aliases include Ronaldo and Messi', catalog.players.some((entry) => entry.id === 'ronaldo') && catalog.players.some((entry) => entry.id === 'messi'));
  assert('team aliases include Al Nassr and Al Hilal', catalog.teams.some((entry) => entry.id === 'al-nassr') && catalog.teams.some((entry) => entry.id === 'al-hilal'));

  console.log('Valid translations');
  const good = check(RONALDO, GOOD_TITLE, GOOD_SUMMARY);
  assert('correct Myanmar transliteration passes', good.ok, [...good.errors, ...good.review].join(','));
  const latin = check(
    RONALDO,
    'Ronaldo scores 992',
    'Ronaldo က အယ်လ် နာဆာကို ၃-၁ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့သည်။ Saudi Super Cup ရရှိခဲ့သည်။'
  );
  assert('legitimate English player and competition names pass', latin.ok, [...latin.errors, ...latin.review].join(','));

  console.log('Adversarial entity and meaning checks');
  const messi = check(
    RONALDO,
    'မက်ဆီ ဂိုး ၉၉၂',
    'မက်ဆီက အယ်လ် နာဆာကို ၃-၁ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့သည်။'
  );
  assert('Ronaldo to Messi is held for review', messi.ok === false && messi.needsReview === true, [...messi.errors, ...messi.review].join(','));

  const hilal = check(
    RONALDO,
    'ရော်နယ်ဒို ဂိုး ၉၉၂',
    'ရော်နယ်ဒိုက အယ်လ် ဟီလာကို ၃-၁ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့သည်။'
  );
  assert('Al Nassr to Al Hilal is held for review', hilal.ok === false && hilal.needsReview === true, [...hilal.errors, ...hilal.review].join(','));

  const reversed = check(
    RONALDO,
    'အယ်လ် အာလီက အနိုင်ရ',
    'အယ်လ် အာလီက အယ်လ် နာဆာကို ၃-၁ ဖြင့် အနိုင်ရခဲ့ပြီး ရော်နယ်ဒို ဂိုး ၉၉၂ သွင်းခဲ့သည်။'
  );
  assert('reversed 3-1 result is held for review', reversed.ok === false && reversed.review.includes('reversed_match_result'), [...reversed.errors, ...reversed.review].join(','));

  const question = articleFrom('Will Arsenal beat Chelsea?', 'Arsenal face Chelsea on Sunday.', '77');
  const questionOk = check(
    question,
    'အာဆင်နယ်က ချယ်လ်ဆီးကို အနိုင်ရမလား။',
    'အာဆင်နယ်နှင့် ချယ်လ်ဆီး တနင်္ဂနွေနေ့တွင် ကစားမည်လား။'
  );
  assert('faithful headline question passes', questionOk.ok, [...questionOk.errors, ...questionOk.review].join(','));
  const questionReversed = check(
    question,
    'ချယ်လ်ဆီးက အာဆင်နယ်ကို အနိုင်ရမလား။',
    'ချယ်လ်ဆီးက အာဆင်နယ်ကို အနိုင်ရနိုင်မလား။'
  );
  assert('reversed headline question is held for review', questionReversed.ok === false && questionReversed.needsReview === true, [...questionReversed.errors, ...questionReversed.review].join(','));

  console.log('Ordinal numbers');
  assert('992nd extracts underlying value 992', extractFactNumbers('Ronaldo scores 992nd career goal').includes('992'));
  assert('1st 2nd 3rd 21st 100th extract underlying values', ['1', '2', '3', '21', '100'].every((value, index) => {
    const labels = ['1st', '2nd', '3rd', '21st', '100th'];
    return extractFactNumbers(labels[index]).includes(value);
  }));
  assert('Myanmar numerals extract the same values', extractFactNumbers('ဂိုး ၉၉၂ နှင့် ၂၁').includes('992') && extractFactNumbers('ဂိုး ၉၉၂ နှင့် ၂၁').includes('21'));
  const wrong992 = check(
    RONALDO,
    'ရော်နယ်ဒို ဂိုး ၉၉၁',
    'ရော်နယ်ဒိုက အယ်လ် နာဆာကို ၃-၁ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၁ သွင်းခဲ့သည်။'
  );
  assert('992nd changed to 991 fails numeric validation', wrong992.ok === false && wrong992.errors.includes('suspicious_numeric_fact'));

  const salah = articleFrom('Salah scores on his 21st appearance', 'Mohamed Salah scored on his 21st appearance.', '21');
  const salahOk = check(salah, 'ဆာလာ ၂၁ ကြိမ်မြောက် ပွဲတွင် ဂိုးသွင်း', 'မိုဟာမက် ဆာလာသည် ၂၁ ကြိမ်မြောက် ပွဲတွင် ဂိုးသွင်းခဲ့သည်။');
  assert('correct 21st translation passes', salahOk.ok, [...salahOk.errors, ...salahOk.review].join(','));
  const salahWrong = check(salah, 'ဆာလာ ၂၂ ကြိမ်မြောက် ပွဲတွင် ဂိုးသွင်း', 'မိုဟာမက် ဆာလာသည် ၂၂ ကြိမ်မြောက် ပွဲတွင် ဂိုးသွင်းခဲ့သည်။');
  assert('21st changed to 22nd fails numeric validation', salahWrong.ok === false && salahWrong.errors.includes('suspicious_numeric_fact'));

  console.log('Filler and foreign scripts');
  assert('This is no longer treated as a duplicated phrase', hasDuplicatedPhrase('This is a developing story') === false);
  assert('repeated Myanmar phrase is still detected', hasDuplicatedPhrase('ချန်ပီယံ ချန်ပီယံ') === true);
  const filler = check(
    RONALDO,
    GOOD_TITLE,
    `${GOOD_SUMMARY} This is a developing story and more details will follow later tonight.`
  );
  assert('English filler sentence is held for review', filler.ok === false && filler.review.includes('english_filler'), [...filler.errors, ...filler.review].join(','));
  const japanese = check(RONALDO, GOOD_TITLE, `${GOOD_SUMMARY} 以来`);
  assert('Japanese fragments fail quality', japanese.ok === false && japanese.errors.includes('unexpected_foreign_fragment'));

  console.log('Today headline false positives');
  const onceHeadline = articleFrom(
    "Once the best in the world, Arsenal's stingy defence is starting to falter",
    'Arsenal lost 1-0 after a late goal.',
    'once-1'
  );
  onceHeadline.sourceBody =
    'Arsenal lost 1-0 after a 71st-minute goal. Crystal Palace scored later and Bukayo Saka could not find an equaliser.';
  const onceOk = check(
    onceHeadline,
    'ကမ္ဘာ့အကောင်းဆုံးအဖြစ်မှ Arsenal ၏ ကာကွယ်ရေး အားနည်းလာပြီ',
    'Arsenal သည် 1-0 ဖြင့် ရှုံးခဲ့သည်။ Crystal Palace က နောက်ပိုင်းတွင် ဂိုးသွင်းခဲ့ပြီး Bukayo Saka သည် ချေပဂိုး မရခဲ့ပါ။'
  );
  assert(
    'headline word Once does not hold a faithful Arsenal translation',
    onceOk.ok,
    [...onceOk.errors, ...onceOk.review].join(',')
  );

  const unitedHeadline = articleFrom(
    "Relegation fears remain, but Man United's big win bodes well for survival",
    'Manchester United beat Nottingham Forest and moved to 14 points.',
    'united-1'
  );
  unitedHeadline.sourceBody =
    'Manchester United beat Nottingham Forest 2-0. The win moved United to 14 points and out of the drop zone.';
  const unitedOk = check(
    unitedHeadline,
    'အဆင်းဇုန်အန္တရာယ် ရှိနေသော်လည်း မန်ချက်စတာယူနိုက်တက်၏ အနိုင်က အသင်းကို ကူညီသည်',
    'မန်ချက်စတာယူနိုက်တက်သည် Nottingham Forest ကို 2-0 ဖြင့် အနိုင်ရပြီး 14 မှတ် ရရှိခဲ့သည်။'
  );
  assert(
    'unspaced Myanmar Man United spelling still matches the club',
    unitedOk.ok,
    [...unitedOk.errors, ...unitedOk.review].join(',')
  );

  const pedro = articleFrom(
    'João Pedro nets sublime hat trick on return to sink Coventry',
    'João Pedro scored a hat-trick as Chelsea beat Coventry 3-1.',
    'pedro-1'
  );
  pedro.sourceBody =
    'João Pedro scored a hat-trick as Chelsea beat Coventry 3-1. The Brazilian is 25 and was substituted in the 56th minute.';
  const pedroOk = check(
    pedro,
    'João Pedro သည် Coventry ကို အနိုင်ရရန် ဟက်ထရစ် ရိုက်နှက်သည်',
    'João Pedro သည် Chelsea ၏ ၃-၁ အနိုင်ပွဲတွင် ဟက်ထရစ် ရိုက်နှက်ခဲ့သည်။'
  );
  assert(
    'omitting a body-only minute does not fail a translation that keeps the score',
    pedroOk.ok,
    [...pedroOk.errors, ...pedroOk.review].join(',')
  );
  const invented = check(
    RONALDO,
    GOOD_TITLE,
    `${GOOD_SUMMARY} Haaland ကလည်း ဂိုးသွင်းခဲ့သည်။`
  );
  assert(
    'invented Latin player name is still held for review',
    invented.ok === false && invented.review.includes('unverified_entity_identity'),
    [...invented.errors, ...invented.review].join(',')
  );

  const rangeHeadline = articleFrom(
    "Arteta tells Arsenal to 'look in the mirror' after draw with Palace",
    'Arsenal drew 1-1 with Crystal Palace at Selhurst Park.',
    'range-1'
  );
  rangeHeadline.sourceBody =
    'Arteta was disappointed with the first 15-20 minutes. City beat Newcastle 2-1. There was a chance to make it 2-0.';
  const rangeOk = check(
    rangeHeadline,
    'Arteta က Arsenal ကို ပြန်ကြည့်ဖို့ ပြောသည်',
    'Arsenal သည် Crystal Palace နှင့် 1-1 သရေကျခဲ့သည်။'
  );
  assert(
    'body minute ranges and secondary scores do not hold a translation that keeps the RSS score',
    rangeOk.ok,
    [...rangeOk.errors, ...rangeOk.review].join(',')
  );

  const frank = articleFrom(
    "Frank miffed after VAR allows Arsenal goal: 'No doubt' Havertz got advantage",
    "Havertz's controversial goal stood in Sunday's 1-1 draw at Selhurst Park.",
    'frank-1'
  );
  const frankMissing = check(
    frank,
    'Frank က Havertz ဂိုးအပေါ် စိတ်ညစ်နေသည်',
    'Crystal Palace နည်းပြ Thomas Frank က VAR အတွက် ကင်မရာ ပိုလိုသည်ဟု ပြောသည်။'
  );
  assert(
    'omitting the RSS 1-1 score is still held for review',
    frankMissing.ok === false && frankMissing.errors.includes('suspicious_numeric_fact'),
    [...frankMissing.errors, ...frankMissing.review].join(',')
  );

  const popovic = articleFrom(
    "Popovic steps down as Socceroos boss: 'Greatest honor of my coaching career'",
    'Football Australia confirmed that out-of-contract Tony Popovic will depart his role.',
    'popovic-1'
  );
  const popovicBad = check(
    popovic,
    'Tony Popovic သည် Socceroos နည်းပြအဖြစ် အလုပ်ထုတ်သည်',
    'Football Australia က Tony Popovic ထွက်ခွာမည်ဟု အတည်ပြုခဲ့သည်။'
  );
  assert(
    'steps down translated as sacked is held for review',
    popovicBad.ok === false && popovicBad.review.includes('changed_departure_meaning'),
    [...popovicBad.errors, ...popovicBad.review].join(',')
  );

  const fofana = articleFrom(
    "Xabi Alonso: Wesley Fofana 'needs to apologise' after boos at Coventry",
    'Wesley Fofana was booed after Chelsea beat Coventry 3-1.',
    'fofana-1'
  );
  const fofanaBad = check(
    fofana,
    'Xabi Alonso: Wesley Fofana သည် Coventry တွင် ဂုဏ်ပြုမှုများကြောင့် တောင်းပန်ရန်လိုသည်',
    'Wesley Fofana သည် Chelsea ၏ 3-1 အနိုင်ပွဲတွင် ဂုဏ်ပြုခံရသည်။'
  );
  assert(
    'boos translated as applause is held for review',
    fofanaBad.ok === false && fofanaBad.review.includes('changed_crowd_reaction'),
    [...fofanaBad.errors, ...fofanaBad.review].join(',')
  );

  console.log('Pipeline holds substituted names');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'news-entity-'));
  const config = loadNewsConfig({
    NEWS_DATA_DIR: dir,
    NEWS_AI_REWRITE_ENABLED: 'true',
    NEWS_GITHUB_ENABLED: 'false',
    NEWS_TELEGRAM_ENABLED: 'false',
    NEWS_FCM_ENABLED: 'false',
    NEWS_PUSH_ENABLED: 'false',
    OPENAI_API_KEY: 'test-key',
    TZ: 'Asia/Yangon',
  });
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<item>
  <title><![CDATA[Ronaldo scores 992nd career goal as Al Nassr win Saudi Super Cup]]></title>
  <description><![CDATA[Cristiano Ronaldo scored a second-half penalty as Al Nassr beat Al Ahli 3-1.]]></description>
  <link><![CDATA[https://www.espn.com/soccer/story/_/id/50867848/phase3]]></link>
  <pubDate>${PUB_DATE}</pubDate>
</item>
</channel></rss>`;
  await runNewsTick({
    config,
    skipGuard: true,
    now: NOW,
    httpGet: async (url) => {
      if (String(url).includes('/espn/rss/')) return { status: 200, data: xml };
      throw new Error(`unexpected url ${url}`);
    },
    httpPost: async () => ({
      data: {
        choices: [{
          message: {
            content: JSON.stringify({
              myanmarTitle: 'မက်ဆီ ဂိုး ၉၉၂',
              myanmarSummary: 'မက်ဆီက အယ်လ် နာဆာကို ၃-၁ ဖြင့် အနိုင်ရအောင် ဂိုး ၉၉၂ သွင်းခဲ့သည်။',
            }),
          },
        }],
      },
    }),
  });
  const stored = new ArticleStore(config.articlesPath).articles[0];
  const feed = fs.existsSync(config.newsPath) ? JSON.parse(fs.readFileSync(config.newsPath, 'utf8')) : { articles: [] };
  assert('pipeline stores substituted player name as needs_review', stored?.translationStatus === 'needs_review');
  assert('pipeline does not publish substituted player name', (feed.articles || []).length === 0);
  assert('pipeline keeps original English title', stored?.originalTitle.includes('Ronaldo scores 992nd'));

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
