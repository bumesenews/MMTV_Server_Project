'use strict';

const crypto = require('crypto');
const { DateTime } = require('luxon');
const { readJsonResult, writeJsonAtomic } = require('./duplicateStore');
const { compareNewestFirst, isWithinRetention } = require('./retention');

const MANUAL_SOURCE = 'manual';

function isManualArticle(article) {
  if (!article || typeof article !== 'object') return false;
  if (article.manual === true) return true;
  if (String(article.source || '').trim().toLowerCase() === MANUAL_SOURCE) return true;
  return String(article.id || '').startsWith('manual-');
}

function emptyManualStore() {
  return { updatedAt: null, count: 0, articles: [] };
}

function emptyTranslationStore() {
  return { updatedAt: null, translations: {} };
}

function loadManualStore(filePath) {
  const result = readJsonResult(filePath);
  if (result.status === 'missing') {
    return { ok: true, missing: true, corrupt: false, articles: [], store: emptyManualStore() };
  }
  if (result.status === 'corrupt') {
    return { ok: false, missing: false, corrupt: true, error: result.error, articles: [] };
  }
  const raw = result.data;
  const articles = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.articles)
      ? raw.articles
      : null;
  if (!articles) {
    return { ok: false, missing: false, corrupt: true, error: 'invalid manual.json shape', articles: [] };
  }
  const cleaned = articles.filter((article) => article?.id);
  return {
    ok: true,
    missing: false,
    corrupt: false,
    articles: cleaned,
    store: {
      updatedAt: raw?.updatedAt || null,
      count: cleaned.length,
      articles: cleaned,
    },
  };
}

function loadTranslationStore(filePath) {
  const result = readJsonResult(filePath);
  if (result.status === 'missing') {
    return { ok: true, missing: true, corrupt: false, translations: {}, store: emptyTranslationStore() };
  }
  if (result.status === 'corrupt') {
    return { ok: false, missing: false, corrupt: true, error: result.error, translations: {} };
  }
  const raw = result.data;
  const translations =
    raw && typeof raw === 'object' && raw.translations && typeof raw.translations === 'object'
      ? raw.translations
      : raw && typeof raw === 'object' && !Array.isArray(raw) && !raw.articles
        ? raw
        : null;
  if (!translations) {
    return {
      ok: false,
      missing: false,
      corrupt: true,
      error: 'invalid manual-translations.json shape',
      translations: {},
    };
  }
  return {
    ok: true,
    missing: false,
    corrupt: false,
    translations,
    store: {
      updatedAt: raw?.updatedAt || null,
      translations,
    },
  };
}

function saveManualStore(filePath, articles) {
  const list = Array.isArray(articles) ? articles.filter((article) => article?.id) : [];
  const store = {
    updatedAt: new Date().toISOString(),
    count: list.length,
    articles: list,
  };
  writeJsonAtomic(filePath, store);
  return store;
}

function saveTranslationStore(filePath, translations) {
  const map = translations && typeof translations === 'object' ? translations : {};
  const store = {
    updatedAt: new Date().toISOString(),
    translations: map,
  };
  writeJsonAtomic(filePath, store);
  return store;
}

function yangonNowIso(now, timezone = 'Asia/Yangon') {
  if (now && typeof now.toISO === 'function') return now.toISO();
  if (now instanceof Date) return DateTime.fromJSDate(now).setZone(timezone).toISO();
  return DateTime.now().setZone(timezone).toISO();
}

function normalizeUrl(value) {
  const url = String(value || '').trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('URL must start with http:// or https://');
  }
  return url;
}

function clip(value, max) {
  return String(value || '').trim().slice(0, max);
}

function normalizeManualInput(input = {}, { config, now, actor } = {}) {
  const maxTitle = config?.maxTitleLength || 300;
  const maxSummary = config?.maxSummaryLength || 1200;
  const timezone = config?.timezone || 'Asia/Yangon';
  const myanmarTitle = clip(input.myanmarTitle, maxTitle);
  const myanmarSummary = clip(input.myanmarSummary, maxSummary);
  const englishTitle = clip(input.title, maxTitle);
  const englishSummary = clip(input.summary, maxSummary);
  const title = englishTitle || myanmarTitle;
  const summary = englishSummary || myanmarSummary;
  if (!title) throw new Error('Title or Myanmar title is required');

  const publishedRaw = String(input.publishedAt || input.date || '').trim();
  let publishedAt = yangonNowIso(now, timezone);
  if (publishedRaw) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(publishedRaw)) {
      const dateOnly = DateTime.fromISO(publishedRaw, { zone: timezone });
      if (!dateOnly.isValid) throw new Error('publishedAt must be an ISO date or yyyy-MM-dd');
      publishedAt = dateOnly.startOf('day').toISO();
    } else {
      const parsed = DateTime.fromISO(publishedRaw, { setZone: true });
      if (!parsed.isValid) throw new Error('publishedAt must be an ISO date or yyyy-MM-dd');
      publishedAt = parsed.toISO();
    }
  }

  const sourceName = clip(input.sourceName || input.attribution || 'MMTV', 80) || 'MMTV';
  const category = String(input.category || 'standard').trim().toLowerCase() === 'breaking' ? 'breaking' : 'standard';
  const hasMyanmar = Boolean(myanmarTitle && myanmarSummary);

  return {
    id: String(input.id || `manual-${crypto.randomUUID()}`),
    title,
    originalTitle: title,
    summary,
    originalSummary: summary,
    url: normalizeUrl(input.url),
    source: MANUAL_SOURCE,
    sourceName,
    attribution: sourceName,
    imageUrl: normalizeUrl(input.imageUrl) || null,
    publishedAt,
    category,
    notifyPush: false,
    myanmarTitle: myanmarTitle || null,
    myanmarSummary: myanmarSummary || null,
    language: hasMyanmar ? 'my' : 'en',
    translationStatus: hasMyanmar ? 'manual' : 'manual_original',
    rewriteAllowed: true,
    aiCalled: false,
    manual: true,
    createdBy: actor || input.createdBy || null,
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function normalizeTranslationInput(input = {}, { config } = {}) {
  const maxTitle = config?.maxTitleLength || 300;
  const maxSummary = config?.maxSummaryLength || 1200;
  const myanmarTitle = clip(input.myanmarTitle, maxTitle);
  const myanmarSummary = clip(input.myanmarSummary, maxSummary);
  if (!myanmarTitle || !myanmarSummary) {
    throw new Error('Myanmar title and Myanmar summary are required');
  }
  return { myanmarTitle, myanmarSummary };
}

function applyManualTranslations(articles, translations = {}) {
  return (Array.isArray(articles) ? articles : []).map((article) => {
    if (!article?.id || isManualArticle(article)) return article;
    const overlay = translations[article.id];
    if (!overlay?.myanmarTitle || !overlay?.myanmarSummary) return article;
    return {
      ...article,
      myanmarTitle: String(overlay.myanmarTitle).trim(),
      myanmarSummary: String(overlay.myanmarSummary).trim(),
      language: 'my',
      translationStatus: 'manual',
    };
  });
}

function collectedArticlesForPublish({ storedArticles, feedArticles } = {}) {
  const stored = Array.isArray(storedArticles) ? storedArticles.filter((article) => article?.id && !isManualArticle(article)) : [];
  if (stored.length > 0) return stored;
  return (Array.isArray(feedArticles) ? feedArticles : []).filter((article) => article?.id && !isManualArticle(article));
}

function mergeNewsArticles({
  storedArticles,
  feedArticles,
  manuals,
  translations,
  now,
  timezone,
  retentionDays,
} = {}) {
  const collected = applyManualTranslations(
    collectedArticlesForPublish({ storedArticles, feedArticles }),
    translations
  );
  const manualList = (Array.isArray(manuals) ? manuals : [])
    .filter((article) => article?.id)
    .filter((article) =>
      isWithinRetention(article.publishedAt, {
        now,
        timezone: timezone || 'Asia/Yangon',
        days: retentionDays || 3,
      })
    );
  const byId = new Map();
  for (const article of [...manualList, ...collected]) {
    if (!article?.id || byId.has(article.id)) continue;
    byId.set(article.id, article);
  }
  return [...byId.values()].sort(compareNewestFirst);
}

function manualsMissingFromFeed(manuals, feedArticles) {
  const publicIds = new Set((Array.isArray(feedArticles) ? feedArticles : []).map((article) => article?.id).filter(Boolean));
  return (Array.isArray(manuals) ? manuals : []).some((article) => article?.id && !publicIds.has(article.id));
}

function translationsMissingFromFeed(translations, feedArticles) {
  const byId = new Map((Array.isArray(feedArticles) ? feedArticles : []).map((article) => [article?.id, article]));
  return Object.entries(translations || {}).some(([id, overlay]) => {
    const article = byId.get(id);
    if (!article) return false;
    return (
      String(article.myanmarTitle || '') !== String(overlay?.myanmarTitle || '') ||
      String(article.myanmarSummary || '') !== String(overlay?.myanmarSummary || '')
    );
  });
}

function resolveSourceUsed({ collected, manuals, fallback = null }) {
  const collectedSource = (Array.isArray(collected) ? collected : []).find((article) => article?.source && !isManualArticle(article));
  if (collectedSource?.source) return collectedSource.source;
  if ((Array.isArray(manuals) ? manuals : []).length > 0) return MANUAL_SOURCE;
  return fallback;
}

module.exports = {
  MANUAL_SOURCE,
  isManualArticle,
  loadManualStore,
  loadTranslationStore,
  saveManualStore,
  saveTranslationStore,
  normalizeManualInput,
  normalizeTranslationInput,
  applyManualTranslations,
  collectedArticlesForPublish,
  mergeNewsArticles,
  manualsMissingFromFeed,
  translationsMissingFromFeed,
  resolveSourceUsed,
};
