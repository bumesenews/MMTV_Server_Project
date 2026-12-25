/**
 * Live RSS smoke test for the isolated News Agent.
 * Run: node scripts/testNewsRssLive.js
 */
const { SOURCE_POLICIES, loadNewsConfig } = require('../src/news/config');
const { fetchFeedXml, collectFromSources } = require('../src/news/rssClient');
const { parseRssXml } = require('../src/news/articleExtract');

async function probe(source, config) {
  const started = Date.now();
  try {
    const xml = await fetchFeedXml(source.feedUrl, {
      timeoutMs: config.httpTimeoutMs,
      userAgent: config.userAgent,
    });
    const articles = parseRssXml(xml, source);
    return {
      source: source.id,
      ok: true,
      ms: Date.now() - started,
      bytes: xml.length,
      articles: articles.length,
      sampleTitle: articles[0]?.title || null,
      sampleUrl: articles[0]?.url || null,
    };
  } catch (err) {
    return {
      source: source.id,
      ok: false,
      ms: Date.now() - started,
      error: err.message,
    };
  }
}

async function main() {
  const config = loadNewsConfig({
    ...process.env,
    NEWS_HTTP_TIMEOUT_MS: process.env.NEWS_HTTP_TIMEOUT_MS || '15000',
  });

  const espn = await probe(SOURCE_POLICIES.espn, config);
  const bbc = await probe(SOURCE_POLICIES.bbc, config);
  const collected = await collectFromSources({
    sources: config.sources,
    timeoutMs: config.httpTimeoutMs,
    userAgent: config.userAgent,
  });

  console.log(JSON.stringify({ espn, bbc, fallbackWinner: collected.source?.id || null, attempts: collected.attempts }, null, 2));

  if (!espn.ok && !bbc.ok) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
