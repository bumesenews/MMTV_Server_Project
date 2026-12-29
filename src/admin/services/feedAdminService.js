const { formatHighlightsDelivery } = require('../../services/deliveryFormats');

const FEED_KEYS = new Set(['highlight1', 'highlight2', 'news', 'results']);

const FEED_META = {
  highlight1: {
    label: 'Highlight 1 (Hoofoot)',
    githubFile: 'highlight1.json',
    defaultSource: 'https://hoofoot.com/',
  },
  highlight2: {
    label: 'Highlight 2 (Socolive)',
    githubFile: 'highlight2.json',
    defaultSource: 'https://socolivepp.tv/',
  },
  news: {
    label: 'Football News',
    githubFile: 'news.json',
    defaultSource: null,
  },
  results: {
    label: 'Football Results',
    githubFile: 'results.json',
    defaultSource: 'https://socolivezcq.tv/kqbd/',
  },
};

function assertFeedKey(key) {
  const normalized = String(key || '').trim().toLowerCase();
  if (!FEED_KEYS.has(normalized)) {
    throw new Error(
      `Unknown feed "${key}". Allowed: highlight1, highlight2, news, results`
    );
  }
  return normalized;
}

/**
 * Normalize admin-uploaded JSON into the canonical delivery shape for each feed.
 */
function normalizeFeed(feedKey, raw) {
  const key = assertFeedKey(feedKey);
  if (raw == null || typeof raw !== 'object') {
    throw new Error('Payload must be a JSON object or array');
  }

  const now = new Date().toISOString();

  if (key === 'highlight1' || key === 'highlight2') {
    const highlights = Array.isArray(raw) ? raw : raw.highlights;
    if (!Array.isArray(highlights)) {
      throw new Error('Expected { highlights: [...] } or a highlights array');
    }
    const meta = FEED_META[key];
    return formatHighlightsDelivery(
      highlights.map((h) => ({ ...h, source: h.source || key })),
      {
        source: raw.source || meta.defaultSource,
        scraped_at: raw.scraped_at || now,
      }
    );
  }

  if (key === 'results') {
    const results = Array.isArray(raw) ? raw : raw.results;
    if (!Array.isArray(results)) {
      throw new Error('Expected { results: [...] }');
    }
    return {
      source: raw.source || FEED_META.results.defaultSource,
      timezone: raw.timezone || 'Asia/Yangon',
      generatedAt: raw.generatedAt || now,
      count: results.length,
      results,
    };
  }

  if (key === 'news') {
    const articles = Array.isArray(raw) ? raw : raw.articles;
    if (!Array.isArray(articles)) {
      throw new Error('Expected { articles: [...] } or an articles array');
    }
    return {
      feed: 'news',
      generatedAt: raw.generatedAt || now,
      timezone: raw.timezone || 'Asia/Yangon',
      sourceUsed: raw.sourceUsed || null,
      attributionRequired: raw.attributionRequired !== false,
      retentionDays: raw.retentionDays || 3,
      count: articles.length,
      articles,
    };
  }

  throw new Error(`Unsupported feed: ${key}`);
}

function feedStamp(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 0;
  const t = Date.parse(data.scraped_at || data.generatedAt || '');
  return Number.isFinite(t) ? t : 0;
}

/**
 * Published GitHub copy should replace the local admin cache when it is newer,
 * or when a feed without a timestamp simply differs.
 */
function isPublishedNewer(local, published) {
  if (published == null) return false;
  if (local == null) return true;
  const localAt = feedStamp(local);
  const publishedAt = feedStamp(published);
  if (publishedAt && localAt) return publishedAt > localAt;
  if (publishedAt && !localAt) return true;
  if (localAt && !publishedAt) return false;
  try {
    return JSON.stringify(local) !== JSON.stringify(published);
  } catch {
    return false;
  }
}

function feedSummary(feedKey, data) {
  const key = assertFeedKey(feedKey);
  if (!data) return { feedKey: key, empty: true, count: 0 };

  if (key === 'highlight1' || key === 'highlight2') {
    return {
      feedKey: key,
      label: FEED_META[key].label,
      count: Number(data.count) || (data.highlights || []).length,
      scraped_at: data.scraped_at || null,
      empty: !(data.highlights || []).length,
    };
  }
  if (key === 'results') {
    const count = Number(data.count) || (data.results || []).length;
    return {
      feedKey: key,
      label: FEED_META.results.label,
      count,
      scraped_at: data.generatedAt || null,
      empty: count === 0,
    };
  }
  if (key === 'news') {
    const count = Number(data.count) || (data.articles || []).length;
    return {
      feedKey: key,
      label: FEED_META.news.label,
      count,
      scraped_at: data.generatedAt || null,
      empty: count === 0,
    };
  }
  return { feedKey: key, count: 0, empty: true };
}

module.exports = {
  FEED_KEYS,
  FEED_META,
  assertFeedKey,
  normalizeFeed,
  feedSummary,
  feedStamp,
  isPublishedNewer,
};
