'use strict';

const axios = require('axios');
const { parseRssXml } = require('./articleExtract');

const DEFAULT_RSS_MAX_BYTES = 512 * 1024;

function rssByteLength(body) {
  return Buffer.byteLength(String(body || ''), 'utf8');
}

async function fetchFeedXml(url, { timeoutMs, userAgent, httpGet, maxBytes = DEFAULT_RSS_MAX_BYTES } = {}) {
  const getter = httpGet || axios.get;
  const limit = Math.max(256, Number(maxBytes) || DEFAULT_RSS_MAX_BYTES);
  const response = await getter(url, {
    timeout: timeoutMs,
    responseType: 'text',
    maxRedirects: 5,
    maxContentLength: limit,
    maxBodyLength: limit,
    headers: {
      'User-Agent': userAgent,
      Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
    },
    validateStatus: (status) => status >= 200 && status < 300,
    transitional: { clarifyTimeoutError: true },
  });

  const body = typeof response.data === 'string' ? response.data : String(response.data || '');
  if (!body.trim()) {
    throw new Error(`Empty RSS response from ${url} (HTTP ${response.status})`);
  }
  if (rssByteLength(body) > limit) {
    throw new Error(`RSS response exceeded ${limit} bytes from ${url}`);
  }
  return body;
}

async function collectFromSources({
  sources,
  timeoutMs,
  userAgent,
  httpGet,
  log,
  maxBytes,
  maxItems,
  maxExtractedArticles,
  maxTitleLength,
  maxSummaryLength,
  beforeFetch,
}) {
  const attempts = [];
  const extractLimit = Math.max(1, Number(maxExtractedArticles) || Number(maxItems) || 20);

  for (const source of sources) {
    if (typeof beforeFetch === 'function') {
      const gate = await beforeFetch(source);
      if (gate && gate.allowed === false) {
        return {
          ok: false,
          paused: true,
          reason: gate.reason || 'live_priority_pause',
          stage: gate.stage || 'rss',
          source: null,
          articles: [],
          attempts,
        };
      }
    }
    try {
      const xml = await fetchFeedXml(source.feedUrl, { timeoutMs, userAgent, httpGet, maxBytes });
      const articles = parseRssXml(xml, source, {
        maxItems,
        maxTitleLength,
        maxSummaryLength,
      }).slice(0, extractLimit);
      attempts.push({
        source: source.id,
        ok: true,
        articleCount: articles.length,
      });

      if (articles.length === 0) {
        log?.warn?.('RSS source returned zero usable articles', { source: source.id });
        continue;
      }

      return {
        ok: true,
        source,
        articles,
        attempts,
      };
    } catch (err) {
      attempts.push({
        source: source.id,
        ok: false,
        error: err.message,
      });
      log?.warn?.('RSS source failed', { source: source.id, error: err.message });
    }
  }

  return {
    ok: false,
    source: null,
    articles: [],
    attempts,
    error: 'All RSS sources failed or returned zero usable articles',
  };
}

module.exports = {
  fetchFeedXml,
  collectFromSources,
  rssByteLength,
  DEFAULT_RSS_MAX_BYTES,
};
