const { axiosGetPage } = require('../src/sources/httpStreamExtractor');
const { HighlightSource } = require('../src/sources/highlight');

const urls = [
  'https://timesoccertv.com/manchester-united-highlights/',
  'https://timesoccertv.com/motd-champions-league-highlights-match-of-the-day/',
];

(async () => {
  const src = new HighlightSource({
    config: { name: 'highlight1', parser: 'timesoccer', domains: ['https://timesoccertv.com/'] },
  });
  for (const url of urls) {
    try {
      const page = await axiosGetPage(url, { referer: 'https://timesoccertv.com/video/', timeout: 20000, retries: 1 });
      const html = page.html || '';
      const embed = src.extractTimesoccerEmbed(html, url);
      const iframes = [...html.matchAll(/<iframe[^>]+>/gi)].slice(0, 8).map((m) => m[0].slice(0, 220));
      const videos = [...html.matchAll(/<(?:video|source)[^>]+>/gi)].slice(0, 6).map((m) => m[0].slice(0, 220));
      const files = [...html.matchAll(/https?:[^"'\\\s]+\.(?:mp4|m3u8)/gi)].slice(0, 6);
      const hosts = [...html.matchAll(/https?:\/\/(?:ok\.ru|www\.youtube\.com|youtube\.com|dailymotion\.com|streamable\.com|player\.vimeo\.com|vk\.com|cdn\.[a-z0-9.-]+)[^"'\\\s]*/gi)]
        .slice(0, 8)
        .map((m) => m[0].slice(0, 180));
      console.log('\nURL', url, 'len', html.length, 'final', page.finalUrl);
      console.log('embed', embed);
      console.log('iframes', iframes);
      console.log('videos', videos);
      console.log('files', files);
      console.log('hosts', hosts);
    } catch (err) {
      console.log('\nURL', url, 'FAIL', err.message);
    }
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
