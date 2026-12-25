'use strict';

const { loadNewsConfig } = require('../../news/config');
const { ArticleStore } = require('../../news/articleStore');
const { publishLocalNews } = require('../../news/newsPublisher');
const { readJsonResult } = require('../../news/duplicateStore');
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
