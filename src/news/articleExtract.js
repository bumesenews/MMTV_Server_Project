'use strict';

const crypto = require('crypto');
const cheerio = require('cheerio');

const TRACKING_PARAMS = new Set([
  'at_medium',
  'at_campaign',
  'at_campaign_type',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
]);

function decodeXml(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function stripHtml(value) {
  return decodeXml(String(value || '').replace(/<[^>]+>/g, ' '));
}

function canonicalUrl(rawUrl) {
  const input = decodeXml(rawUrl);
  if (!input) return '';
  try {
    const url = new URL(input);
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) {
        url.searchParams.delete(key);
      }
    }
    url.hostname = url.hostname.toLowerCase();
    if (url.pathname.length > 1) {
      url.pathname = url.pathname.replace(/\/+$/, '');
    }
    return url.toString();
  } catch {
    return input;
  }
}

function normalizeTitle(title) {
  return decodeXml(title)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleHash(title) {
  return crypto.createHash('sha256').update(normalizeTitle(title)).digest('hex');
}

function articleIdFromUrl(url) {
  return crypto.createHash('sha256').update(canonicalUrl(url) || String(url || '')).digest('hex').slice(0, 24);
}

function firstText($item, selectors) {
  for (const selector of selectors) {
    const node = $item.find(selector).first();
    if (!node.length) continue;
    const text = decodeXml(node.text() || node.attr('url') || '');
    if (text) return text;
  }
  return '';
}

function extractImage($item) {
  const candidates = [
    $item.find('media\\:thumbnail').attr('url'),
    $item.find('media\\:content').attr('url'),
    $item.find('thumbnail').attr('url'),
    $item.find('enclosure').attr('url'),
    $item.find('image url').first().text(),
  ];
  for (const candidate of candidates) {
    const url = decodeXml(candidate);
    if (/^https?:\/\//i.test(url)) return url;
  }

  const html = $item.find('description').html() || $item.find('content\\:encoded').html() || '';
  const match = String(html).match(/<img[^>]+src=["']([^"']+)["']/i);
  return match ? decodeXml(match[1]) : '';
}

function isUsableArticleUrl(url, sourceId) {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const pathName = parsed.pathname.toLowerCase();
    if (sourceId === 'espn') {
      return host.endsWith('espn.com') && pathName.includes('/soccer/');
    }
    if (sourceId === 'bbc') {
      if (!host.endsWith('bbc.co.uk') && !host.endsWith('bbc.com')) return false;
      if (pathName.includes('/iplayer/') || pathName.includes('/bitesize/') || pathName.includes('/sounds/')) {
        return false;
      }
      return pathName.includes('/sport/football') || pathName.includes('/sport/') || pathName.includes('/news/');
    }
    return true;
  } catch {
    return false;
  }
}

function clipText(value, maxLength) {
  const text = String(value || '');
  const limit = Number(maxLength);
  if (!Number.isFinite(limit) || limit <= 0 || text.length <= limit) return text;
  return text.slice(0, limit).trim();
}

function parseRssXml(xml, source, options = {}) {
  const raw = String(xml || '');
  if (!raw.includes('<rss') && !raw.includes('<feed') && !raw.includes('<item') && !raw.includes('<entry')) {
    throw new Error('Response is not RSS or Atom XML');
  }

  const maxItems = Math.max(1, Number(options.maxItems) || 40);
  const maxTitleLength = Math.max(40, Number(options.maxTitleLength) || 300);
  const maxSummaryLength = Math.max(80, Number(options.maxSummaryLength) || 1200);

  const $ = cheerio.load(raw, { xmlMode: true, decodeEntities: true });
  const items = [];
  const nodes = $('item').length ? $('item') : $('entry');
  const scanLimit = Math.min(nodes.length, maxItems);

  for (let index = 0; index < scanLimit; index += 1) {
    const $item = $(nodes[index]);
    const title = clipText(firstText($item, ['title']), maxTitleLength);
    const url = firstText($item, ['link', 'guid', 'id']) || decodeXml($item.find('link').attr('href'));
    const description = clipText(
      stripHtml(firstText($item, ['description', 'summary', 'content\\:encoded', 'content'])),
      maxSummaryLength
    );
    const publishedAt = firstText($item, ['pubDate', 'published', 'updated', 'dc\\:date']);
    const imageUrl = extractImage($item);

    if (!title || !url) continue;
    if (!isUsableArticleUrl(url, source.id)) continue;

    items.push({
      id: articleIdFromUrl(url),
      source: source.id,
      sourceName: source.name,
      attribution: source.attribution,
      title,
      summary: description,
      originalTitle: title,
      originalSummary: description,
      url,
      canonicalUrl: canonicalUrl(url),
      imageUrl: imageUrl || null,
      publishedAt: publishedAt || null,
      titleHash: titleHash(title),
    });
  }

  return items;
}

module.exports = {
  decodeXml,
  stripHtml,
  canonicalUrl,
  normalizeTitle,
  titleHash,
  articleIdFromUrl,
  isUsableArticleUrl,
  parseRssXml,
};
