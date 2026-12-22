const { axiosGetHtml } = require('../src/sources/httpStreamExtractor');
const { extractOkCdnUrl } = require('../src/sources/highlightMedia');
const { HighlightSource } = require('../src/sources/highlight');

(async () => {
  const src = new HighlightSource({
    config: { name: 'highlight1', parser: 'timesoccer', domains: ['https://timesoccertv.com/'] },
  });
  const item = {
    id: 'highlight1:manchester-united-highlights',
    title: 'Manchester United vs RB Leipzig',
    url: 'https://timesoccertv.com/manchester-united-highlights/',
    matchDate: '2026-12-09',
    img: '',
  };
  const started = Date.now();
  const enriched = await src.enrichHighlight(item);
  console.log('ms', Date.now() - started);
  console.log(JSON.stringify({ embedUrl: enriched.embedUrl, m3u8: enriched.m3u8, error: enriched.error }, null, 2));

  if (enriched.embedUrl) {
    try {
      const html = await axiosGetHtml(enriched.embedUrl, { referer: item.url, timeout: 20000, retries: 1 });
      console.log('ok html len', html.length);
      console.log('cdn', extractOkCdnUrl(html));
      const hints = [...html.matchAll(/hlsManifestUrl|okcdn|\.m3u8|videoembed/gi)].slice(0, 8).map((m) => m[0]);
      console.log('hints', hints);
      console.log(html.slice(0, 400).replace(/\s+/g, ' '));
    } catch (err) {
      console.log('ok fetch fail', err.message);
    }
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
