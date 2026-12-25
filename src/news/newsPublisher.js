'use strict';

const { readJsonResult, writeJsonAtomic } = require('./duplicateStore');
const { buildPublicArticles } = require('./retention');

function buildNewsFeed({ articles, sourceUsed, timezone, now, retentionDays, maxFeedArticles }) {
  const list = buildPublicArticles(articles, {
    now,
    timezone: timezone || 'Asia/Yangon',
    days: retentionDays || 3,
    maxFeedArticles: maxFeedArticles || 40,
  });
  return {
    feed: 'news',
    generatedAt: new Date().toISOString(),
    timezone: timezone || 'Asia/Yangon',
    sourceUsed: sourceUsed || null,
    attributionRequired: true,
    retentionDays: retentionDays || 3,
    count: list.length,
    articles: list,
  };
}

function loadExistingPublicFeed(newsPath) {
  const result = readJsonResult(newsPath);
  if (result.status !== 'ok' || !result.data || !Array.isArray(result.data.articles)) {
    return null;
  }
  return result.data;
}

function publishLocalNews({
  newsPath,
  articles,
  sourceUsed,
  timezone,
  now,
  retentionDays,
  maxFeedArticles,
  allowEmpty = false,
}) {
  const feed = buildNewsFeed({
    articles,
    sourceUsed,
    timezone,
    now,
    retentionDays,
    maxFeedArticles,
  });
  if (!allowEmpty && (!Array.isArray(feed.articles) || feed.articles.length === 0)) {
    const existing = loadExistingPublicFeed(newsPath);
    if (existing && Array.isArray(existing.articles) && existing.articles.length > 0) {
      return existing;
    }
    return feed;
  }
  writeJsonAtomic(newsPath, feed);
  return feed;
}

async function publishGithubNews(args) {
  const { publishNewsFeed } = require('./githubNewsPublisher');
  return publishNewsFeed(args);
}

module.exports = {
  buildNewsFeed,
  publishLocalNews,
  publishGithubNews,
};
