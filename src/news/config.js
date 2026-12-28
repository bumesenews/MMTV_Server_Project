'use strict';

const path = require('path');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

const SOURCE_POLICIES = {
  espn: {
    id: 'espn',
    name: 'ESPN',
    attribution: 'ESPN',
    feedUrl: 'https://www.espn.com/espn/rss/soccer/news',
    rewriteAllowed: false,
    rewriteReason:
      'ESPN RSS terms require displaying feed content unmodified, with a link back and ESPN attribution.',
    // Overlay is allowed because English title/summary/URL/attribution stay unmodified.
    // rewriteAllowed stays false so NEWS_AI_REWRITE_ENABLED cannot rewrite RSS fields.
    translationOverlayAllowed: true,
    translationOverlayReason:
      'Myanmar title and summary are stored as a separate overlay. Original ESPN RSS fields remain unmodified.',
  },
  bbc: {
    id: 'bbc',
    name: 'BBC Sport',
    attribution: 'BBC Sport',
    feedUrl: 'https://feeds.bbci.co.uk/sport/football/rss.xml',
    rewriteAllowed: false,
    rewriteReason:
      'BBC RSS terms require the feed to remain unchanged, with BBC Sport attribution. Business use also needs a BBC licence.',
    translationOverlayAllowed: true,
    translationOverlayReason:
      'Myanmar title and summary are stored as a separate overlay. Original BBC RSS fields remain unmodified.',
  },
};

function envFlag(value, defaultValue = false) {
  if (value == null || value === '') return defaultValue;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function envNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function loadNewsConfig(env = process.env) {
  const dataDir = path.resolve(env.NEWS_DATA_DIR || path.join(PROJECT_ROOT, 'data', 'news'));
  return {
    projectRoot: PROJECT_ROOT,
    dataDir,
    statePath: path.join(dataDir, 'state.json'),
    newsPath: path.join(dataDir, 'news.json'),
    articlesPath: path.join(dataDir, 'articles.json'),
    manualPath: path.join(dataDir, 'manual.json'),
    translationsPath: path.join(dataDir, 'manual-translations.json'),
    retryPath: path.join(dataDir, 'retry.json'),
    deliveryPath: path.join(dataDir, 'delivery.json'),
    notificationHistoryPath: path.join(dataDir, 'notification-history.json'),
    usagePath: path.join(dataDir, 'usage.json'),
    timezone: env.TZ || 'Asia/Yangon',
    cron: env.NEWS_CRON || '40 6,12,18 * * *',
    httpTimeoutMs: envNumber(env.NEWS_HTTP_TIMEOUT_MS, 15000),
    aiTimeoutMs: envNumber(env.NEWS_AI_TIMEOUT_MS, 60000),
    aiMaxRetries: Math.max(1, envNumber(env.NEWS_AI_MAX_RETRIES, 3)),
    aiRetryBaseMs: Math.max(50, envNumber(env.NEWS_AI_RETRY_BASE_MS, 400)),
    maxArticlesPerRun: Math.max(1, envNumber(env.NEWS_MAX_ARTICLES_PER_RUN, 2)),
    maxTranslationsPerRun: Math.max(1, envNumber(env.NEWS_MAX_TRANSLATIONS_PER_RUN, 2)),
    maxImageFetchesPerRun: Math.max(1, envNumber(env.NEWS_MAX_IMAGE_FETCHES_PER_RUN, 20)),
    maxFeedArticles: Math.max(3, envNumber(env.NEWS_MAX_FEED_ARTICLES, 40)),
    retentionDays: Math.max(1, envNumber(env.NEWS_RETENTION_DAYS, 3)),
    maxRetryAttempts: Math.max(1, envNumber(env.NEWS_MAX_RETRY_ATTEMPTS, 3)),
    rssMaxBytes: Math.max(16 * 1024, envNumber(env.NEWS_RSS_MAX_BYTES, 512 * 1024)),
    rssMaxItems: Math.max(1, envNumber(env.NEWS_RSS_MAX_ITEMS, 40)),
    maxExtractedArticles: Math.max(1, envNumber(env.NEWS_MAX_EXTRACTED_ARTICLES, 20)),
    maxTitleLength: Math.max(40, envNumber(env.NEWS_MAX_TITLE_LENGTH, 300)),
    maxSummaryLength: Math.max(80, envNumber(env.NEWS_MAX_SUMMARY_LENGTH, 1800)),
    minFullSummaryLength: Math.max(80, envNumber(env.NEWS_MIN_FULL_SUMMARY_LENGTH, 400)),
    articleBodyMaxLength: Math.max(800, envNumber(env.NEWS_ARTICLE_BODY_MAX_LENGTH, 14000)),
    articleMaxBytes: Math.max(16 * 1024, envNumber(env.NEWS_ARTICLE_MAX_BYTES, 800000)),
    maxStoredArticles: Math.max(10, envNumber(env.NEWS_MAX_STORED_ARTICLES, 80)),
    maxSeenArticles: Math.max(20, envNumber(env.NEWS_MAX_SEEN_ARTICLES, 400)),
    maxDeliveryRecords: Math.max(20, envNumber(env.NEWS_MAX_DELIVERY_RECORDS, 400)),
    maxRetryQueue: Math.max(1, envNumber(env.NEWS_MAX_RETRY_QUEUE, 20)),
    maxDeadLetters: Math.max(10, envNumber(env.NEWS_MAX_DEAD_LETTERS, 100)),
    userAgent: env.NEWS_USER_AGENT || 'Mozilla/5.0 (compatible; FootballNewsAgent/1.0)',
    healthUrl: env.NEWS_HEALTH_URL || 'http://127.0.0.1:3000/api/health',
    healthApiKey: env.NEWS_HEALTH_API_KEY || env.API_KEY || '',
    healthMaxAgeMs: Math.max(1000, envNumber(env.NEWS_HEALTH_MAX_AGE_MS, 60000)),
    minFreeRamMb: envNumber(env.NEWS_MIN_FREE_RAM_MB, 120),
    maxRamUsedPct: envNumber(env.NEWS_MAX_RAM_USED_PCT, 80),
    streamingMemoryMbLimit: envNumber(env.NEWS_STREAMING_MEMORY_MB, 280),
    peakStartHour: envNumber(env.NEWS_PEAK_START_HOUR, 23),
    peakEndHour: envNumber(env.NEWS_PEAK_END_HOUR, 6),
    openaiApiKey: env.OPENAI_API_KEY || '',
    openaiModel: env.OPENAI_MODEL || env.NEWS_AI_MODEL || 'gpt-4o-mini',
    openaiBaseUrl: env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    aiRewriteEnabled: envFlag(env.NEWS_AI_REWRITE_ENABLED, false),
    telegramEnabled: envFlag(env.NEWS_TELEGRAM_ENABLED, false),
    // Dedicated news bot only. Never reuse the Live monitor TELEGRAM_BOT_TOKEN.
    telegramBotToken: env.NEWS_TELEGRAM_BOT_TOKEN || '',
    telegramNewsChannelId: env.TELEGRAM_NEWS_CHANNEL_ID || '',
    telegramMonitorChatId: env.TELEGRAM_CHAT_ID || '',
    telegramTimeoutMs: envNumber(env.NEWS_TELEGRAM_TIMEOUT_MS, 15000),
    telegramMaxRetries: Math.max(1, envNumber(env.NEWS_TELEGRAM_MAX_RETRIES, 3)),
    githubEnabled: envFlag(env.NEWS_GITHUB_ENABLED, false),
    githubToken: env.NEWS_GITHUB_TOKEN || '',
    githubOwner: env.NEWS_GITHUB_OWNER || '',
    githubRepo: env.NEWS_GITHUB_REPO || '',
    githubBranch: env.NEWS_GITHUB_BRANCH || 'main',
    githubPath: env.NEWS_GITHUB_PATH || 'news.json',
    githubTimeoutMs: envNumber(env.NEWS_GITHUB_TIMEOUT_MS, 15000),
    githubMaxRetries: Math.max(1, envNumber(env.NEWS_GITHUB_MAX_RETRIES, 3)),
    deliveryMaxAttempts: Math.max(1, envNumber(env.NEWS_DELIVERY_MAX_ATTEMPTS, 3)),
    fcmEnabled: envFlag(env.NEWS_FCM_ENABLED, false),
    pushEnabled: envFlag(env.NEWS_PUSH_ENABLED, envFlag(env.NEWS_FCM_ENABLED, false)),
    fcmTopic: env.NEWS_FCM_TOPIC || 'news',
    firebaseServiceAccountPath:
      env.NEWS_FIREBASE_SERVICE_ACCOUNT_PATH || env.FIREBASE_SERVICE_ACCOUNT_PATH || '',
    firebaseServiceAccountJson:
      env.NEWS_FIREBASE_SERVICE_ACCOUNT_JSON || env.FIREBASE_SERVICE_ACCOUNT_JSON || '',
    sources: [SOURCE_POLICIES.espn, SOURCE_POLICIES.bbc],
    sourcePolicies: SOURCE_POLICIES,
  };
}

module.exports = {
  PROJECT_ROOT,
  SOURCE_POLICIES,
  loadNewsConfig,
  envFlag,
  envNumber,
};
