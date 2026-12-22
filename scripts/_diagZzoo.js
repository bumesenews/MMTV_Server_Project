const { axiosGetPage } = require('../src/sources/httpStreamExtractor');
const { HighlightSource } = require('../src/sources/highlight');

(async () => {
  const url = 'https://socolivezzoo.cc/video-highlight/';
  const page = await axiosGetPage(url, { referer: url, timeout: 20000, retries: 1 });
  console.log('final', page.finalUrl, 'len', (page.html || '').length);
  const src = new HighlightSource({
    config: {
      name: 'highlight2',
      parser: 'socolive',
      domains: ['https://socolivezzoo.cc/'],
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
  const items = src.parseHighlights(page.html || '');
  console.log('parsed', items.length);
  for (const item of items.slice(0, 15)) {
    console.log(item.matchDate, item.title);
  }
})().catch((err) => {
  console.error('FAIL', err.message);
  process.exit(1);
});
