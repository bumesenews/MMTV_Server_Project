const { HighlightSource } = require('../src/sources/highlight');
const { axiosGetPage } = require('../src/sources/httpStreamExtractor');

async function tryUrl(url) {
  const started = Date.now();
  try {
    const page = await axiosGetPage(url, { referer: url, timeout: 20000, retries: 2 });
    return {
      url,
      ok: true,
      ms: Date.now() - started,
      finalUrl: page.finalUrl || '',
      len: (page.html || '').length,
      html: page.html || '',
    };
  } catch (err) {
    return { url, ok: false, ms: Date.now() - started, error: err.message };
  }
}

function summarize(label, items) {
  console.log(`\n${label}: ${items.length}`);
  for (const item of items.slice(0, 8)) {
    console.log(`  ${item.matchDate || 'no-date'} | ${item.title} | ${item.url}`);
  }
}

(async () => {
  const ts = new HighlightSource({
    config: {
      name: 'highlight1',
      parser: 'timesoccer',
      domains: ['https://timesoccertv.com/'],
      paths: { list: '/video/', page: '/video/page/{page}/' },
      recentDays: 7,
      maxPages: 2,
      maxItems: 8,
    },
  });
  const tsPage = await tryUrl('https://timesoccertv.com/video/');
  console.log('timesoccer', tsPage.ok, tsPage.error || '', 'len', tsPage.len, 'final', tsPage.finalUrl);
  if (tsPage.html) {
    const parsed = ts.parseTimesoccerHighlights(tsPage.html);
    summarize('timesoccer parsed', parsed);
    const sample = tsPage.html.match(/class="[^"]*td-[^"]*"/g) || [];
    console.log('td classes sample', [...new Set(sample)].slice(0, 25).join('\n'));
    const h3 = (tsPage.html.match(/<h3[\s\S]{0,180}/gi) || []).slice(0, 3);
    console.log('h3 sample', h3.join('\n---\n').slice(0, 800));
  }

  const hosts = [
    'https://socolivezq.tv/video-highlight/',
    'https://socoliveza.tv/video-highlight/',
    'https://socolivepp.tv/video-highlight/',
    'https://socolivezu.tv/video-highlight/',
    'https://socolivez.tv/video-highlight/',
    'https://socolive.com/video-highlight/',
  ];
  for (const url of hosts) {
    const page = await tryUrl(url);
    console.log('\nhost', url, page.ok ? `OK ${page.len} ${page.finalUrl}` : `FAIL ${page.error}`);
    if (!page.ok || !page.html) continue;
    const src = new HighlightSource({
      config: {
        name: 'highlight2',
        parser: 'socolive',
        domains: [new URL(page.finalUrl || url).origin + '/'],
        paths: { list: '/video-highlight/', page: '/video-highlight/page/{page}/' },
        selectors: {
          card: ['.highlight__item', '.splide__slide'],
          link: ["a[href*='video-highlight']", 'a'],
          title: ['p', '.highlight__item__content p', 'img[alt]'],
          image: ['[style*="background-image"]', 'img'],
        },
        recentDays: 5,
        maxItems: 40,
      },
    });
    const items = src.parseHighlights(page.html);
    summarize('socolive parsed', items);
    const classes = page.html.match(/class="[^"]*highlight[^"]*"/gi) || [];
    console.log('highlight classes', [...new Set(classes)].slice(0, 15).join(' | '));
    const links = (page.html.match(/href="[^"]*video-highlight[^"]*"/gi) || []).slice(0, 6);
    console.log('links', links.join('\n'));
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
