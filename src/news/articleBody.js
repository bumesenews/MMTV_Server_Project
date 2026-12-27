'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const { stripHtml } = require('./articleExtract');

const DEFAULT_BODY_MAX_BYTES = 800000;
const SKIP_TEXT = /^(play|close|follow on x|share|copyright)/i;

function clipText(value, maxLength) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  const limit = Number(maxLength);
  if (!Number.isFinite(limit) || limit <= 0 || text.length <= limit) return text;
  return text.slice(0, limit).trim();
}

function collectParagraphs($, root) {
  const paragraphs = [];
  root.find('p').each((_, node) => {
    const text = stripHtml($(node).text());
    if (!text || text.length < 40 || SKIP_TEXT.test(text)) return;
    paragraphs.push(text);
  });
  return paragraphs;
}

function extractArticleImage(html) {
  const $ = cheerio.load(String(html || ''));
  const candidates = [
    $('meta[property="og:image"]').attr('content'),
    $('meta[name="og:image"]').attr('content'),
    $('meta[name="twitter:image"]').attr('content'),
    $('meta[property="twitter:image"]').attr('content'),
    $('link[rel="image_src"]').attr('href'),
  ];
  for (const candidate of candidates) {
    const url = String(candidate || '').trim();
    if (/^https?:\/\//i.test(url)) return url;
  }
  return '';
}

function extractArticleBody(html, sourceId, { maxLength = 1800 } = {}) {
  const $ = cheerio.load(String(html || ''));
  $('script, style, noscript, iframe, figure, aside, nav, footer').remove();

  const roots = [];
  if (sourceId === 'espn') {
    roots.push($('.article-body').first());
  } else if (sourceId === 'bbc') {
    roots.push($('[data-component="text-block"]').first().parent());
    roots.push($('article').first());
  }
  roots.push($('article').first());
  roots.push($('main').first());

  let paragraphs = [];
  for (const root of roots) {
    if (!root || !root.length) continue;
    paragraphs = collectParagraphs($, root);
    if (paragraphs.length >= 2) break;
  }

  if (paragraphs.length === 0) {
    const bbcBlocks = [];
    $('[data-component="text-block"]').each((_, node) => {
      const text = stripHtml($(node).text());
      if (text && text.length >= 40) bbcBlocks.push(text);
    });
    paragraphs = bbcBlocks;
  }

  return clipText(paragraphs.join(' '), maxLength);
}

async function fetchArticleHtml(url, { timeoutMs, userAgent, httpGet, maxBytes = DEFAULT_BODY_MAX_BYTES } = {}) {
  const getter = httpGet || axios.get;
  const limit = Math.max(16 * 1024, Number(maxBytes) || DEFAULT_BODY_MAX_BYTES);
  const response = await getter(url, {
    timeout: timeoutMs,
    responseType: 'text',
    maxRedirects: 5,
    maxContentLength: limit,
    maxBodyLength: limit,
    headers: {
      'User-Agent': userAgent,
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
    },
    validateStatus: (status) => status >= 200 && status < 300,
    transitional: { clarifyTimeoutError: true },
  });
  const html = typeof response.data === 'string' ? response.data : String(response.data || '');
  if (!html.trim()) throw new Error(`Empty article response from ${url}`);
  if (Buffer.byteLength(html, 'utf8') > limit) {
    throw new Error(`Article response exceeded ${limit} bytes from ${url}`);
  }
  return html;
}

const HEADLINE_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'after', 'before', 'into',
  'over', 'as', 'win', 'wins', 'won', 'beat', 'beats', 'have', 'has', 'had',
  'will', 'says', 'said', 'news', 'football', 'soccer', 'live',
]);

function significantTokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]/g, ' ')
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 4 && !HEADLINE_STOPWORDS.has(token));
}

function headlineNames(title) {
  return String(title || '').match(/\b[A-Z][a-zA-Z'-]{2,}\b/g) || [];
}

function articleBodyMatchesHeadline(article, body) {
  const title = String(article?.originalTitle || article?.title || '').trim();
  const summary = String(article?.originalSummary || article?.summary || '').trim();
  const bodyText = String(body || '').trim();
  if (!title || !bodyText) return false;

  const lowerBody = bodyText.toLowerCase();
  const lowerTitle = title.toLowerCase();
  const liveBlog = /\b(live blog|as it happened|minute[- ]by[- ]minute)\b/i.test(bodyText);
  const ranking = /\b(power rankings?|rankings?:|women'?s ranking|ranked list)\b/i.test(bodyText);
  if (liveBlog && !/\blive\b/i.test(title)) return false;
  if (ranking && !/\brank/i.test(title)) return false;

  const titleTokens = significantTokens(title);
  const titleHits = titleTokens.filter((token) => lowerBody.includes(token));
  const summaryTokens = significantTokens(summary).slice(0, 10);
  const summaryHits = summaryTokens.filter((token) => lowerBody.includes(token));
  const names = headlineNames(title);
  const nameHits = names.filter((name) => bodyText.includes(name));

  if (titleTokens.length > 0 && titleHits.length >= Math.min(2, titleTokens.length)) return true;
  if (nameHits.length >= 1 && (titleHits.length >= 1 || summaryHits.length >= 1)) return true;
  if (summaryTokens.length >= 2 && summaryHits.length >= 2 && titleHits.length >= 1) return true;
  if (titleTokens.length === 1 && titleHits.length === 1 && summaryHits.length >= 1) return true;
  if (!titleTokens.length && lowerBody.includes(lowerTitle.slice(0, 24))) return true;
  return false;
}

function sourceTextForTranslation(article) {
  const body = String(article?.sourceBody || '').trim();
  if (body && articleBodyMatchesHeadline(article, body)) return body;
  return String(article?.originalSummary || article?.summary || '').trim();
}

function myanmarLineCount(text) {
  const myanmar = String(text || '').trim();
  if (!myanmar) return 0;
  if (myanmar.includes('\n')) {
    return myanmar.split(/\n+/).map((line) => line.trim()).filter(Boolean).length;
  }
  const sentences = myanmar.split(/။/).map((part) => part.trim()).filter(Boolean);
  return Math.max(1, sentences.length);
}

function myanmarLooksShort(article, minLength = 400) {
  const myanmar = String(article?.myanmarSummary || '').trim();
  if (!myanmar) return true;
  const source = sourceTextForTranslation(article);
  const min = Math.max(80, Number(minLength) || 400);
  if (source.length >= 1400) return myanmar.length < Math.min(600, Math.floor(source.length * 0.12));
  return myanmar.length < Math.min(280, Math.floor(min * 0.7));
}

function needsLongerSummary(article, minLength = 400) {
  if (article?.summaryExpanded) return false;
  const min = Math.max(80, Number(minLength) || 400);
  const body = String(article?.sourceBody || '').trim();
  if (body) return myanmarLooksShort(article, min);
  const summary = String(article?.originalSummary || article?.summary || '').trim();
  return summary.length < min;
}

function needsFullerMyanmar(article, minLength = 400) {
  if (article?.summaryExpanded) return false;
  const myanmar = String(article?.myanmarSummary || '').trim();
  if (!myanmar) return false;
  return needsLongerSummary(article, minLength) && myanmarLooksShort(article, minLength);
}

async function enrichArticleSummary(article, { config, httpGet, log } = {}) {
  const minLength = config?.minFullSummaryLength;
  if (!article?.url || article.summaryExpanded) {
    return article;
  }
  const existingBody = String(article.sourceBody || '').trim();
  if (existingBody.length >= Math.max(80, Number(minLength) || 400)) {
    return article;
  }
  if (!needsLongerSummary(article, minLength) && !needsFullerMyanmar(article, minLength)) {
    return article;
  }
  try {
    const html = await fetchArticleHtml(article.url, {
      timeoutMs: config?.httpTimeoutMs,
      userAgent: config?.userAgent,
      httpGet,
      maxBytes: config?.articleMaxBytes,
    });
    const imageUrl = String(article.imageUrl || '').trim() || extractArticleImage(html) || null;
    const body = extractArticleBody(html, article.source, {
      maxLength: config?.articleBodyMaxLength || 14000,
    });
    const current = String(article.originalSummary || article.summary || '').trim();
    if (!body || body.length < current.length + 80) {
      return { ...article, imageUrl, bodyExtracted: true, imageExtracted: true };
    }
    if (!articleBodyMatchesHeadline(article, body)) {
      log?.warn?.('News article body did not match the RSS headline; keeping RSS summary', {
        articleId: article.id,
        url: article.url,
      });
      return {
        ...article,
        imageUrl,
        bodyExtracted: true,
        imageExtracted: true,
        bodyRelevant: false,
      };
    }
    return {
      ...article,
      imageUrl,
      sourceBody: body,
      bodyExtracted: true,
      imageExtracted: true,
      bodyRelevant: true,
    };
  } catch (err) {
    log?.warn?.('News article body fetch failed; keeping RSS summary', {
      articleId: article.id,
      error: err.message,
    });
    return article;
  }
}

async function enrichArticleImage(article, { config, httpGet, log } = {}) {
  if (String(article?.imageUrl || '').trim()) return article;
  if (!article?.url || article.imageExtracted) return article;
  try {
    const html = await fetchArticleHtml(article.url, {
      timeoutMs: config?.httpTimeoutMs,
      userAgent: config?.userAgent,
      httpGet,
      maxBytes: config?.articleMaxBytes,
    });
    const imageUrl = extractArticleImage(html) || null;
    return {
      ...article,
      imageUrl,
      imageExtracted: true,
    };
  } catch (err) {
    log?.warn?.('News article image fetch failed; leaving image empty', {
      articleId: article.id,
      error: err.message,
    });
    return article;
  }
}

module.exports = {
  extractArticleBody,
  extractArticleImage,
  fetchArticleHtml,
  enrichArticleSummary,
  enrichArticleImage,
  needsLongerSummary,
  needsFullerMyanmar,
  sourceTextForTranslation,
  articleBodyMatchesHeadline,
  myanmarLineCount,
  DEFAULT_BODY_MAX_BYTES,
};
