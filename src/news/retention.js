'use strict';

const { DateTime } = require('luxon');

const DEFAULT_TIMEZONE = 'Asia/Yangon';
const DEFAULT_RETENTION_DAYS = 3;

function asDateTime(now, timezone = DEFAULT_TIMEZONE) {
  if (!now) return DateTime.now().setZone(timezone);
  if (DateTime.isDateTime(now)) return now.setZone(timezone);
  if (now instanceof Date) return DateTime.fromJSDate(now).setZone(timezone);
  const parsed = DateTime.fromISO(String(now), { setZone: true });
  return parsed.isValid ? parsed.setZone(timezone) : DateTime.now().setZone(timezone);
}

function parsePublishedAt(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  const iso = DateTime.fromISO(raw, { setZone: true });
  if (iso.isValid) return iso;

  const rfc = DateTime.fromRFC2822(raw);
  if (rfc.isValid) return rfc;

  const http = DateTime.fromHTTP(raw);
  if (http.isValid) return http;

  const js = new Date(raw);
  if (!Number.isNaN(js.getTime())) return DateTime.fromJSDate(js);
  return null;
}

function yangonDate(value, timezone = DEFAULT_TIMEZONE) {
  const parsed = DateTime.isDateTime(value) ? value : parsePublishedAt(value);
  if (!parsed || !parsed.isValid) return null;
  return parsed.setZone(timezone).toISODate();
}

function retentionWindow({ now, timezone = DEFAULT_TIMEZONE, days = DEFAULT_RETENTION_DAYS } = {}) {
  const zoneNow = asDateTime(now, timezone);
  const today = zoneNow.startOf('day');
  const oldest = today.minus({ days: Math.max(1, days) - 1 });
  return {
    timezone,
    days,
    today: today.toISODate(),
    oldest: oldest.toISODate(),
    now: zoneNow,
  };
}

function isWithinRetention(publishedAt, options = {}) {
  const window = retentionWindow(options);
  const day = yangonDate(publishedAt, window.timezone);
  if (!day) return false;
  return day >= window.oldest && day <= window.today;
}

function compareNewestFirst(a, b) {
  const aDate = parsePublishedAt(a?.publishedAt);
  const bDate = parsePublishedAt(b?.publishedAt);
  if (aDate && bDate) return bDate.toMillis() - aDate.toMillis();
  if (aDate) return -1;
  if (bDate) return 1;
  return String(b?.publishedAt || '').localeCompare(String(a?.publishedAt || ''));
}

function isPubliclyPublishable(article) {
  if (!article?.id) return false;
  if (article.manual === true || article.source === 'manual') return true;
  const status = String(article.translationStatus || '').trim();
  if (status === 'ai_failed_kept_original' || status === 'needs_review' || status === 'incomplete') {
    return false;
  }
  if (status === 'ok' || status === 'manual') {
    return Boolean(String(article.myanmarTitle || '').trim() && String(article.myanmarSummary || '').trim());
  }
  return true;
}

function toPublicArticle(article) {
  const title = String(article?.originalTitle || article?.title || '').trim();
  const summary = String(article?.originalSummary || article?.summary || '').trim();
  return {
    id: article.id,
    title,
    originalTitle: title,
    summary,
    originalSummary: summary,
    url: article.url,
    source: article.source || null,
    sourceName: article.sourceName || article.attribution || '',
    attribution: article.attribution || article.sourceName || '',
    imageUrl: article.imageUrl || null,
    publishedAt: article.publishedAt || null,
    category: article.category === 'breaking' ? 'breaking' : 'standard',
    notifyPush: article.category === 'breaking' ? Boolean(article.notifyPush) : false,
    myanmarTitle: article.myanmarTitle || null,
    myanmarSummary: article.myanmarSummary || null,
    translationStatus: article.translationStatus || null,
    manual: article.manual === true || article.source === 'manual',
  };
}

function buildPublicArticles(articles, options = {}) {
  const list = Array.isArray(articles) ? articles : [];
  const maxFeedArticles = Math.max(1, Number(options.maxFeedArticles) || 40);
  return list
    .filter((article) => isPubliclyPublishable(article) && isWithinRetention(article.publishedAt, options))
    .map(toPublicArticle)
    .sort(compareNewestFirst)
    .slice(0, maxFeedArticles);
}

module.exports = {
  DEFAULT_TIMEZONE,
  DEFAULT_RETENTION_DAYS,
  asDateTime,
  parsePublishedAt,
  yangonDate,
  retentionWindow,
  isWithinRetention,
  compareNewestFirst,
  toPublicArticle,
  isPubliclyPublishable,
  buildPublicArticles,
};
