'use strict';

const { loadNewsConfig } = require('../../news/config');
const { ArticleStore } = require('../../news/articleStore');
const { publishLocalNews, publishGithubNews } = require('../../news/newsPublisher');
const { readJsonResult, writeJsonAtomic } = require('../../news/duplicateStore');
const { normalizeFeed, feedSummary } = require('./feedAdminService');
const { NotificationHistoryStore } = require('../../news/notificationHistory');
const {
  notificationTitle,
  notificationBody,
  sendManualPush,
} = require('../../news/fcmNewsPublisher');

const {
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
  resolveSourceUsed,
} = require('../../news/manualNews');

const TITLE_MAX = 120;
const MESSAGE_MAX = 180;
const inFlightManualSends = new Map();

class NewsAdminService {
  constructor(env = process.env) {
    this.env = env;
  }

  config() {
    return loadNewsConfig(this.env);
  }

  readCollected(config) {
    const store = new ArticleStore(config.articlesPath, {
      maxArticles: config.maxStoredArticles,
      retentionDays: config.retentionDays,
      timezone: config.timezone,
    });
    if (store.corrupt) {
      throw new Error(`articles.json is corrupt: ${store.corruptError}`);
    }
    const feedResult = readJsonResult(config.newsPath);
    if (feedResult.status === 'corrupt') {
      throw new Error(`news.json is corrupt: ${feedResult.error}`);
    }
    const feedArticles =
      feedResult.status === 'ok' && Array.isArray(feedResult.data?.articles) ? feedResult.data.articles : [];
    return {
      store,
      feed: feedResult.status === 'ok' ? feedResult.data : null,
      collected: collectedArticlesForPublish({
        storedArticles: store.articles,
        feedArticles,
      }),
    };
  }

  readManuals(config) {
    const manuals = loadManualStore(config.manualPath);
    if (!manuals.ok) throw new Error(`manual.json is corrupt: ${manuals.error}`);
    const translations = loadTranslationStore(config.translationsPath);
    if (!translations.ok) throw new Error(`manual-translations.json is corrupt: ${translations.error}`);
    return { manuals, translations };
  }

  republish({ now } = {}) {
    const config = this.config();
    const { collected, feed } = this.readCollected(config);
    const { manuals, translations } = this.readManuals(config);
    const merged = mergeNewsArticles({
      storedArticles: collected,
      feedArticles: feed?.articles || [],
      manuals: manuals.articles,
      translations: translations.translations,
      now,
      timezone: config.timezone,
      retentionDays: config.retentionDays,
    });
    const published = publishLocalNews({
      newsPath: config.newsPath,
      articles: merged,
      sourceUsed: resolveSourceUsed({
        collected,
        manuals: manuals.articles,
        fallback: feed?.sourceUsed || null,
      }),
      timezone: config.timezone,
      now,
      retentionDays: config.retentionDays,
      maxFeedArticles: config.maxFeedArticles,
      allowEmpty: true,
    });
    return published;
  }

  getSnapshot() {
    const config = this.config();
    const { collected, feed } = this.readCollected(config);
    const { manuals, translations } = this.readManuals(config);
    const collectedWithTranslations = applyManualTranslations(collected, translations.translations);
    const openaiConfigured = Boolean(config.openaiApiKey);
    return {
      openai: {
        configured: openaiConfigured,
        rewriteEnabled: Boolean(config.aiRewriteEnabled),
        model: config.openaiModel,
        usable: openaiConfigured && Boolean(config.aiRewriteEnabled),
      },
      fallbackActive: !(openaiConfigured && config.aiRewriteEnabled),
      feed: {
        count: Array.isArray(feed?.articles) ? feed.articles.length : 0,
        sourceUsed: feed?.sourceUsed || null,
        generatedAt: feed?.generatedAt || null,
        articles: Array.isArray(feed?.articles) ? feed.articles : [],
      },
      published: this.publishedNotificationRows(config, feed),
      notificationHistory: this.readNotificationHistory(config, 50),
      collected: collectedWithTranslations.map((article) => ({
        id: article.id,
        title: article.originalTitle || article.title,
        summary: article.originalSummary || article.summary,
        url: article.url || '',
        source: article.source,
        sourceName: article.sourceName || article.attribution || '',
        publishedAt: article.publishedAt || null,
        category: article.category || 'standard',
        myanmarTitle: article.myanmarTitle || null,
        myanmarSummary: article.myanmarSummary || null,
        translationStatus: article.translationStatus || null,
        manualTranslation: Boolean(translations.translations[article.id]),
      })),
      manual: manuals.articles,
    };
  }

  createManual(input, { actor } = {}) {
    const config = this.config();
    const { manuals } = this.readManuals(config);
    const article = normalizeManualInput(input, { config, actor });
    if (manuals.articles.some((item) => item.id === article.id)) {
      throw new Error(`Manual news already exists: ${article.id}`);
    }
    saveManualStore(config.manualPath, [article, ...manuals.articles]);
    const feed = this.republish();
    return { article, feed };
  }

  updateManual(id, input, { actor } = {}) {
    const config = this.config();
    const { manuals } = this.readManuals(config);
    const existing = manuals.articles.find((item) => item.id === id);
    if (!existing) throw new Error('Manual news not found');
    const article = normalizeManualInput(
      {
        ...existing,
        ...input,
        id: existing.id,
        createdAt: existing.createdAt,
        createdBy: existing.createdBy || actor,
      },
      { config, actor }
    );
    saveManualStore(
      config.manualPath,
      manuals.articles.map((item) => (item.id === id ? article : item))
    );
    const feed = this.republish();
    return { article, feed };
  }

  deleteManual(id) {
    const config = this.config();
    const { manuals } = this.readManuals(config);
    const next = manuals.articles.filter((item) => item.id !== id);
    if (next.length === manuals.articles.length) throw new Error('Manual news not found');
    saveManualStore(config.manualPath, next);
    const feed = this.republish();
    return { deleted: id, feed };
  }

  setTranslation(id, input, { actor } = {}) {
    const config = this.config();
    const { collected } = this.readCollected(config);
    const article = collected.find((item) => item.id === id);
    if (!article) throw new Error('Collected news article not found');
    if (isManualArticle(article)) throw new Error('Edit the manual news item instead of translating it');
    const overlay = normalizeTranslationInput(input, { config });
    const { translations } = this.readManuals(config);
    saveTranslationStore(config.translationsPath, {
      ...translations.translations,
      [id]: {
        ...overlay,
        actor: actor || null,
        updatedAt: new Date().toISOString(),
      },
    });
    const feed = this.republish();
    return { id, translation: overlay, feed };
  }

  readNotificationHistory(config, limit = 50) {
    const store = new NotificationHistoryStore(config.notificationHistoryPath);
    if (store.corrupt) return [];
    return store.list(limit);
  }

  publishedNotificationRows(config, feed) {
    const articles = Array.isArray(feed?.articles) ? feed.articles : [];
    const deliveryResult = readJsonResult(config.deliveryPath);
    const deliveryArticles =
      deliveryResult.status === 'ok' && deliveryResult.data?.push?.articles
        ? deliveryResult.data.push.articles
        : {};
    const history = new NotificationHistoryStore(config.notificationHistoryPath);
    return articles.map((article) => {
      const historyStatus = history.corrupt
        ? { autoSent: false, manualSent: false, auto: 'Not Sent', manual: 'Not Sent' }
        : history.statusesFor(article.id);
      const autoSent = Boolean(deliveryArticles[article.id]?.sentAt) || historyStatus.autoSent;
      const manualSent = historyStatus.manualSent;
      return {
        id: article.id,
        title: article.myanmarTitle || article.title || article.originalTitle || '',
        summary: article.myanmarSummary || article.summary || article.originalSummary || '',
        category: article.category || 'standard',
        publishedAt: article.publishedAt || null,
        sourceName: article.sourceName || article.attribution || '',
        defaultTitle: notificationTitle(article),
        defaultMessage: notificationBody(article),
        autoStatus: autoSent ? 'Sent' : 'Not Sent',
        manualStatus: manualSent ? 'Sent' : 'Not Sent',
        autoSent,
        manualSent,
      };
    });
  }

  findPublishedArticle(config, newsId) {
    const feedResult = readJsonResult(config.newsPath);
    if (feedResult.status === 'corrupt') {
      throw new Error(`news.json is corrupt: ${feedResult.error}`);
    }
    const articles =
      feedResult.status === 'ok' && Array.isArray(feedResult.data?.articles) ? feedResult.data.articles : [];
    return articles.find((article) => article.id === newsId) || null;
  }

  validateManualNotificationInput({ newsId, title, message }) {
    const id = String(newsId || '').trim();
    if (!id) throw new Error('News ID is required');
    const safeTitle = String(title || '').trim();
    const safeMessage = String(message || '').trim();
    if (!safeTitle) throw new Error('Notification title is required');
    if (!safeMessage) throw new Error('Notification message is required');
    if (safeTitle.length > TITLE_MAX) throw new Error(`Notification title must be ${TITLE_MAX} characters or fewer`);
    if (safeMessage.length > MESSAGE_MAX) {
      throw new Error(`Notification message must be ${MESSAGE_MAX} characters or fewer`);
    }
    return { newsId: id, title: safeTitle, message: safeMessage };
  }

  async sendManualNotification(input = {}, { actor, messaging, log } = {}) {
    const config = this.config();
    const history = new NotificationHistoryStore(config.notificationHistoryPath);
    if (history.corrupt) {
      throw new Error(`notification-history.json is corrupt: ${history.corruptError}`);
    }

    const idempotencyKey = String(input.idempotencyKey || '').trim() || null;
    if (idempotencyKey) {
      const previous = history.findIdempotency(idempotencyKey);
      if (previous?.status === 'success') {
        const existing = history.list(500).find((item) => item.notificationId === previous.notificationId);
        return {
          ok: true,
          duplicate: true,
          idempotent: true,
          notification: existing || previous,
        };
      }
      if (inFlightManualSends.has(`key:${idempotencyKey}`)) {
        return inFlightManualSends.get(`key:${idempotencyKey}`);
      }
    }

    const newsId = String(input.newsId || '').trim();
    if (!newsId) throw new Error('News ID is required');
    const article = this.findPublishedArticle(config, newsId);
    if (!article) throw new Error('Published news article not found');

    const validated = this.validateManualNotificationInput({
      newsId,
      title: input.title == null || String(input.title).trim() === '' ? notificationTitle(article) : input.title,
      message:
        input.message == null || String(input.message).trim() === '' ? notificationBody(article) : input.message,
    });

    const deliveryResult = readJsonResult(config.deliveryPath);
    const autoSent =
      Boolean(deliveryResult.status === 'ok' && deliveryResult.data?.push?.articles?.[validated.newsId]?.sentAt) ||
      history.statusesFor(validated.newsId).autoSent;
    const manualSent = history.statusesFor(validated.newsId).manualSent;
    if ((autoSent || manualSent) && input.confirmDuplicate !== true) {
      const err = new Error(
        autoSent
          ? 'This article already received an automatic notification. Confirm to send a manual notification.'
          : 'This article already received a manual notification. Confirm to send again.'
      );
      err.status = 409;
      err.needsConfirmation = true;
      err.autoSent = autoSent;
      err.manualSent = manualSent;
      throw err;
    }

    const newsLockKey = `news:${validated.newsId}`;
    if (inFlightManualSends.has(newsLockKey)) {
      const err = new Error('A notification for this article is already being sent');
      err.status = 409;
      throw err;
    }

    const sendPromise = this.performManualSend({
      config,
      history,
      article,
      validated,
      actor,
      messaging,
      log,
      idempotencyKey,
    });
    inFlightManualSends.set(newsLockKey, sendPromise);
    if (idempotencyKey) inFlightManualSends.set(`key:${idempotencyKey}`, sendPromise);
    try {
      return await sendPromise;
    } finally {
      inFlightManualSends.delete(newsLockKey);
      if (idempotencyKey) inFlightManualSends.delete(`key:${idempotencyKey}`);
    }
  }

  async performManualSend({ config, history, article, validated, actor, messaging, log, idempotencyKey }) {
    const result = await sendManualPush({
      article,
      config,
      messaging,
      title: validated.title,
      message: validated.message,
      log,
    });
    const record = history.append(
      {
        newsId: validated.newsId,
        notificationType: 'manual',
        title: validated.title,
        message: validated.message,
        sentBy: actor || null,
        status: result.ok ? 'success' : 'failed',
        errorMessage: result.ok ? null : result.error || result.reason || 'push_send_failed',
        messageId: result.messageId || null,
      },
      { idempotencyKey: result.ok ? idempotencyKey : null }
    );
    if (!result.ok) {
      const err = new Error(result.error || result.reason || 'Manual news notification failed');
      err.status = result.skipped ? 400 : 502;
      err.notification = record;
      throw err;
    }
    return {
      ok: true,
      duplicate: false,
      idempotent: false,
      notification: record,
      payload: {
        type: result.payload.data.type,
        articleId: result.payload.data.articleId,
        newsId: result.payload.data.newsId,
      },
    };
  }

  readDeliveryFeed() {
    const config = this.config();
    const feedResult = readJsonResult(config.newsPath);
    if (feedResult.status === 'corrupt') {
      throw new Error(`news.json is corrupt: ${feedResult.error}`);
    }
    const data = feedResult.status === 'ok' ? feedResult.data : null;
    return {
      feedKey: 'news',
      data,
      summary: {
        ...feedSummary('news', data),
        origin: 'local',
        githubPath: config.githubPath || 'news.json',
        refreshedFromGithub: false,
      },
    };
  }

  async publishDeliveryFeed(rawPayload) {
    const config = this.config();
    const delivery = normalizeFeed('news', rawPayload);
    writeJsonAtomic(config.newsPath, delivery);
    const githubResult = await publishGithubNews({
      feed: delivery,
      config,
    });
    const github = {
      uploaded: Boolean(githubResult?.ok && !githubResult?.skipped),
      reason: githubResult?.reason || (githubResult?.ok ? 'published' : 'github_error'),
      error: githubResult?.error || null,
      skipped: Boolean(githubResult?.skipped),
    };
    return {
      ok: true,
      feedKey: 'news',
      label: 'Football News',
      delivery,
      summary: feedSummary('news', delivery),
      github,
      warning: github.uploaded ? null : github.error || github.reason,
    };
  }

  clearTranslation(id) {
    const config = this.config();
    const { translations } = this.readManuals(config);
    if (!translations.translations[id]) throw new Error('Manual translation not found');
    const next = { ...translations.translations };
    delete next[id];
    saveTranslationStore(config.translationsPath, next);
    const feed = this.republish();
    return { id, feed };
  }
}

module.exports = { NewsAdminService };
