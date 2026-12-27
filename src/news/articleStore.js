'use strict';

const { readJsonResult, writeJsonAtomic } = require('./duplicateStore');
const { compareNewestFirst, isWithinRetention } = require('./retention');

class ArticleStore {
  constructor(articlesPath, options = {}) {
    this.articlesPath = articlesPath;
    this.maxArticles = Math.max(10, Number(options.maxArticles) || 80);
    this.retentionDays = Math.max(1, Number(options.retentionDays) || 3);
    this.timezone = options.timezone || 'Asia/Yangon';
    this.corrupt = false;
    this.corruptError = null;
    this.articles = this.load();
  }

  load() {
    const result = readJsonResult(this.articlesPath);
    if (result.status === 'missing') return [];
    if (result.status === 'corrupt') {
      this.corrupt = true;
      this.corruptError = result.error;
      return [];
    }
    const raw = result.data;
    if (Array.isArray(raw)) return raw.filter((item) => item?.id);
    if (raw && Array.isArray(raw.articles)) return raw.articles.filter((item) => item?.id);
    this.corrupt = true;
    this.corruptError = 'invalid articles.json shape';
    return [];
  }

  save() {
    if (this.corrupt) {
      throw new Error(`Refusing to overwrite corrupt articles.json: ${this.corruptError}`);
    }
    writeJsonAtomic(this.articlesPath, {
      updatedAt: new Date().toISOString(),
      count: this.articles.length,
      articles: this.articles,
    });
  }

  seedFrom(articles) {
    if (this.articles.length > 0) return false;
    const incoming = Array.isArray(articles) ? articles.filter((item) => item?.id) : [];
    if (incoming.length === 0) return false;
    this.articles = incoming;
    this.prune();
    this.save();
    return true;
  }

  upsertMany(articles, { now } = {}) {
    const byId = new Map(this.articles.map((article) => [article.id, article]));
    for (const article of Array.isArray(articles) ? articles : []) {
      if (!article?.id) continue;
      byId.set(article.id, { ...byId.get(article.id), ...article });
    }
    this.articles = [...byId.values()].sort(compareNewestFirst);
    this.prune({ now });
    this.save();
    return this.articles;
  }

  prune({ now } = {}) {
    const retained = this.articles
      .filter((article) =>
        isWithinRetention(article.publishedAt, {
          now,
          timezone: this.timezone,
          days: this.retentionDays,
        })
      )
      .sort(compareNewestFirst)
      .slice(0, this.maxArticles);
    this.articles = retained;
    return this.articles;
  }

  findById(id) {
    return this.articles.find((article) => article.id === id) || null;
  }
}

module.exports = { ArticleStore };
