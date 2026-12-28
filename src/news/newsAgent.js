'use strict';

const { collectFromSources } = require('./rssClient');
const { DuplicateStore, readJsonResult } = require('./duplicateStore');
const { RetryQueue } = require('./retryQueue');
const { classifyArticle } = require('./classifier');
const { summarizeArticle, translationEnabled } = require('./summarizer');
const { enrichArticleSummary, enrichArticleImage, needsLongerSummary, needsFullerMyanmar } = require('./articleBody');
const { qualityCheck } = require('./qualityCheck');
const { isPubliclyPublishable } = require('./retention');
const { evaluateResourceGuard } = require('./resourceGuard');
const { publishLocalNews } = require('./newsPublisher');
const { queueBreakingNotification } = require('./notificationQueue');
const { deliverNews } = require('./deliveryService');
const { ArticleStore } = require('./articleStore');
const { UsageStore } = require('./usageStore');
const { retentionWindow } = require('./retention');
const { logger } = require('./logger');
const {
  isManualArticle,
  loadManualStore,
  loadTranslationStore,
  mergeNewsArticles,
  manualsMissingFromFeed,
  translationsMissingFromFeed,
  resolveSourceUsed,
} = require('./manualNews');

function loadExistingFeed(newsPath) {
  const result = readJsonResult(newsPath);
  if (result.status === 'missing') {
    return { ok: true, missing: true, articles: [], feed: null };
  }
  if (result.status === 'corrupt') {
    return { ok: false, error: result.error, articles: [], feed: null };
  }
  if (!result.data || typeof result.data !== 'object' || !Array.isArray(result.data.articles)) {
    return { ok: false, error: 'invalid news.json shape', articles: [], feed: null };
  }
  return { ok: true, missing: false, articles: result.data.articles, feed: result.data };
}

function mergeFeedArticles(existing, incoming, maxFeedArticles) {
  const byId = new Map();
  for (const article of [...incoming, ...existing]) {
    if (!article?.id || byId.has(article.id)) continue;
    byId.set(article.id, article);
  }
  return [...byId.values()]
    .sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')))
    .slice(0, maxFeedArticles);
}

function publishPublicFeed({ config, articles, sourceUsed, now, allowEmpty = false }) {
  return publishLocalNews({
    newsPath: config.newsPath,
    articles,
    sourceUsed,
    timezone: config.timezone,
    now,
    retentionDays: config.retentionDays,
    maxFeedArticles: config.maxFeedArticles,
    allowEmpty,
  });
}

function loadManualPublishState(config) {
  const manuals = loadManualStore(config.manualPath);
  const translations = loadTranslationStore(config.translationsPath);
  return { manuals, translations };
}

function rememberFailure(store, retryQueue, article, error) {
  const retry = retryQueue.enqueue(article, error);
  if (retry.queueFull) {
    return retry;
  }
  if (retry.exhausted || retryQueue.isDead(article.id)) {
    store.remember(article, 'rejected');
    retryQueue.remove(article.id);
  }
  return retry;
}

let tickInProgress = false;

function isTickInProgress() {
  return tickInProgress;
}

async function recheckLivePriority({
  skipGuard,
  config,
  now,
  osModule,
  httpGet,
  getHealth,
  ignoreNewsRunning,
  log,
  stage,
}) {
  if (skipGuard) return { allowed: true, reason: 'skipped_guard', stage };
  const guard = await evaluateResourceGuard({
    config,
    now,
    osModule,
    httpGet,
    getHealth,
    ignoreNewsRunning,
  });
  if (!guard.allowed) {
    log.info('News Agent paused', { reason: guard.reason, stage, ram: guard.ram });
    return { ...guard, allowed: false, stage };
  }
  return { ...guard, allowed: true, stage };
}

function persistCompletedArticles(articleStore, stored, now) {
  if (stored.length > 0) {
    articleStore.upsertMany(stored, { now });
  }
}

function pausedTickResult({
  store,
  articleStore,
  stored = [],
  processed = 0,
  reason,
  stage,
  collected,
  now,
} = {}) {
  persistCompletedArticles(articleStore, stored, now);
  store.markRun({
    paused: true,
    reason,
    stage,
    processed,
    stored: stored.length,
    sourceUsed: collected?.source?.id || null,
  });
  return {
    ok: true,
    paused: true,
    reason,
    stage,
    processed,
    stored: stored.length,
    preservedNews: true,
    sourceUsed: collected?.source?.id || null,
    attempts: collected?.attempts || [],
    github: null,
    telegram: null,
    push: null,
    delivery: null,
  };
}

function translationHoldStatus(summary, quality) {
  if (summary?.translationStatus === 'ai_failed_kept_original') return 'ai_failed_kept_original';
  if (quality?.needsReview) return 'needs_review';
  if (summary?.translationStatus === 'ok' && quality && quality.ok === false) return 'needs_review';
  return null;
}

async function processOneArticle(raw, { config, store, retryQueue, log, httpPost, httpGet, sleepFn }) {
  const duplicate = store.findDuplicate(raw);
  if (duplicate.duplicate) {
    return { status: 'duplicate', reason: duplicate.reason, id: raw.id };
  }
  if (retryQueue.isDead(raw.id)) {
    store.remember(raw, 'rejected');
    return { status: 'rejected', reason: 'retry_exhausted', id: raw.id };
  }

  const classification = classifyArticle(raw);
  const classified = {
    ...raw,
    category: classification.category,
    notifyPush: classification.category === 'breaking' ? classification.notifyPush : false,
    classificationReason: classification.reason,
  };
  const summarized = translationEnabled(config)
    ? await enrichArticleSummary(classified, { config, httpGet, log })
    : classified;
  const article = await enrichArticleImage(summarized, { config, httpGet, log });

  const summary = await summarizeArticle(article, {
    config,
    policy: config.sourcePolicies[article.source],
    httpPost,
    sleepFn,
    log,
  });

  const enriched = {
    ...article,
    title: summary.title,
    summary: summary.summary,
    myanmarTitle: summary.myanmarTitle,
    myanmarSummary: summary.myanmarSummary,
    language: summary.language,
    translationStatus: summary.translationStatus,
    rewriteAllowed: summary.rewriteAllowed,
    aiCalled: summary.aiCalled,
    summaryExpanded: summary.translationStatus === 'ok' && Boolean(article.sourceBody),
  };

  const quality = qualityCheck(enriched, summary);
  const structuralErrors = (quality.errors || []).filter(
    (error) =>
      ![
        'missing_myanmar_summary',
        'malformed_myanmar_title',
        'malformed_myanmar_summary',
        'repeated_sentences',
        'duplicated_phrases',
        'unclosed_quotation_marks',
        'unexpected_foreign_fragment',
        'suspicious_numeric_fact',
        'glossary_mistranslation',
      ].includes(error)
  );
  if (structuralErrors.length > 0) {
    rememberFailure(store, retryQueue, raw, structuralErrors.join(','));
    return { status: 'rejected', errors: structuralErrors, id: raw.id };
  }

  const holdStatus = translationHoldStatus(summary, quality);
  if (holdStatus) {
    const held = {
      ...enriched,
      myanmarTitle: holdStatus === 'needs_review' ? enriched.myanmarTitle : null,
      myanmarSummary: holdStatus === 'needs_review' ? enriched.myanmarSummary : null,
      translationStatus: holdStatus,
      language: holdStatus === 'needs_review' ? 'my' : 'en',
      qualityErrors: [...(quality.errors || []), ...(quality.review || [])],
    };
    store.remember(held, 'stored');
    retryQueue.remove(held.id);
    log?.warn?.('News translation held for retry or review', {
      articleId: held.id,
      translationStatus: holdStatus,
      errors: held.qualityErrors,
    });
    return {
      status: 'held',
      article: held,
      translationStatus: holdStatus,
    };
  }

  if (!quality.ok) {
    rememberFailure(store, retryQueue, raw, quality.errors.join(','));
    return { status: 'rejected', errors: quality.errors, id: raw.id };
  }

  store.remember(enriched, 'stored');
  retryQueue.remove(enriched.id);

  const notification = queueBreakingNotification(enriched, store);

  return {
    status: 'stored',
    article: enriched,
    notification,
  };
}

function revalidateHeldTranslations({ articleStore, now, log } = {}) {
  let promoted = 0;
  for (const article of articleStore?.articles || []) {
    if (String(article?.translationStatus || '') !== 'needs_review') continue;
    const myanmarTitle = String(article.myanmarTitle || '').trim();
    const myanmarSummary = String(article.myanmarSummary || '').trim();
    if (!myanmarTitle || !myanmarSummary) continue;
    const candidate = {
      ...article,
      translationStatus: 'ok',
      language: 'my',
    };
    const quality = qualityCheck(candidate, candidate);
    if (!quality.ok) continue;
    articleStore.upsertMany(
      [
        {
          ...candidate,
          qualityErrors: [],
        },
      ],
      { now }
    );
    promoted += 1;
    log?.info?.('News held translation passed recheck', { articleId: article.id });
  }
  return promoted;
}

function needsMyanmarTranslation(article, translations = {}) {
  if (!article?.id || isManualArticle(article)) return false;
  if (translations?.[article.id]?.myanmarTitle && translations?.[article.id]?.myanmarSummary) {
    return false;
  }
  const title = String(article.myanmarTitle || '').trim();
  const summary = String(article.myanmarSummary || '').trim();
  const status = String(article.translationStatus || '').trim();
  if (status === 'ai_failed_kept_original' || status === 'needs_review' || status === 'incomplete') {
    return true;
  }
  return !title || !summary;
}

async function translateMissingArticles({
  config,
  articleStore,
  log,
  httpGet,
  httpPost,
  sleepFn,
  now,
  beforeOperation,
} = {}) {
  if (!config?.aiRewriteEnabled || !config?.openaiApiKey) {
    return { translated: 0, attempted: 0, paused: false };
  }

  const translationState = loadTranslationStore(config.translationsPath);
  if (!translationState.ok) {
    log?.warn?.('News translation backfill skipped; manual translations unreadable', {
      error: translationState.error,
    });
    return { translated: 0, attempted: 0, paused: false };
  }

  revalidateHeldTranslations({ articleStore, now, log });

  const pending = (articleStore.articles || [])
    .filter((article) => {
      if (translationState.translations?.[article.id]?.myanmarTitle && translationState.translations?.[article.id]?.myanmarSummary) {
        return false;
      }
      return (
        needsMyanmarTranslation(article, translationState.translations) ||
        needsFullerMyanmar(article, config.minFullSummaryLength) ||
        (!article.summaryExpanded &&
          Boolean(String(article.myanmarTitle || '').trim()) &&
          needsLongerSummary(article, config.minFullSummaryLength))
      );
    })
    .slice(0, config.maxTranslationsPerRun);

  let translated = 0;
  for (const article of pending) {
    if (typeof beforeOperation === 'function') {
      const guard = await beforeOperation(`translate:${article.id}`);
      if (guard && guard.allowed === false) {
        return { translated, attempted: pending.length, paused: true, reason: guard.reason, stage: `translate:${article.id}` };
      }
    }

    const sourced = await enrichArticleSummary(article, { config, httpGet, log });
    const alreadyTranslated = !needsMyanmarTranslation(sourced, translationState.translations);
    const rssSummary = String(sourced.originalSummary || sourced.summary || '').trim();
    const sourceBody = String(sourced.sourceBody || '').trim();
    const bodyReady = sourceBody.length >= rssSummary.length + 80;
    if (alreadyTranslated && !bodyReady) {
      if (sourced.bodyExtracted) {
        articleStore.upsertMany([{ ...sourced, summaryExpanded: true }], { now });
      }
      continue;
    }
    const summary = await summarizeArticle(sourced, {
      config,
      policy: config.sourcePolicies[sourced.source],
      httpPost,
      sleepFn,
      log,
    });
    if (summary.translationStatus !== 'ok') {
      if (summary.translationStatus === 'skipped_source_terms') continue;
      articleStore.upsertMany([
        {
          ...sourced,
          translationStatus: summary.translationStatus || 'ai_failed_kept_original',
          myanmarTitle: null,
          myanmarSummary: null,
          language: 'en',
          rewriteAllowed: summary.rewriteAllowed === true,
          aiCalled: summary.aiCalled === true,
        },
      ], { now });
      continue;
    }

    const enriched = {
      ...sourced,
      title: sourced.originalTitle || sourced.title,
      summary: sourced.originalSummary || sourced.summary,
      myanmarTitle: summary.myanmarTitle,
      myanmarSummary: summary.myanmarSummary,
      language: 'my',
      translationStatus: 'ok',
      rewriteAllowed: summary.rewriteAllowed === true,
      aiCalled: true,
      summaryExpanded: Boolean(sourced.sourceBody) || Boolean(sourced.bodyExtracted),
    };
    const quality = qualityCheck(enriched, summary);
    if (!quality.ok) {
      const holdStatus = quality.needsReview ? 'needs_review' : 'needs_review';
      articleStore.upsertMany([
        {
          ...enriched,
          translationStatus: holdStatus,
          qualityErrors: [...(quality.errors || []), ...(quality.review || [])],
        },
      ], { now });
      log?.warn?.('Translated article failed quality check', {
        articleId: article.id,
        errors: [...(quality.errors || []), ...(quality.review || [])],
      });
      continue;
    }
    articleStore.upsertMany([enriched], { now });
    translated += 1;
  }

  return { translated, attempted: pending.length, paused: false };
}

async function fillMissingImages({
  config,
  articleStore,
  log,
  httpGet,
  now,
  beforeOperation,
} = {}) {
  const pending = (articleStore.articles || [])
    .filter((article) => !String(article?.imageUrl || '').trim() && !article?.imageExtracted)
    .slice(0, config.maxImageFetchesPerRun || 8);

  let updated = 0;
  for (const article of pending) {
    if (typeof beforeOperation === 'function') {
      const guard = await beforeOperation(`image:${article.id}`);
      if (guard && guard.allowed === false) {
        return { updated, attempted: pending.length, paused: true, reason: guard.reason, stage: `image:${article.id}` };
      }
    }
    const sourced = await enrichArticleImage(article, { config, httpGet, log });
    if (sourced.imageUrl || sourced.imageExtracted) {
      articleStore.upsertMany([sourced], { now });
      if (sourced.imageUrl) updated += 1;
    }
  }
  return { updated, attempted: pending.length, paused: false };
}

async function runNewsTick({
  config,
  log = logger,
  httpGet,
  httpPost,
  githubHttp,
  telegramHttpPost,
  messaging,
  sleepFn,
  now,
  osModule,
  skipGuard = false,
  getHealth,
  ignoreNewsRunning = false,
} = {}) {
  if (tickInProgress) {
    log.info('News tick skipped because another tick is already running');
    return {
      ok: true,
      skipped: true,
      paused: true,
      processed: 0,
      reason: 'tick_in_progress',
      preservedNews: true,
    };
  }

  tickInProgress = true;
  try {
    return await runNewsTickLocked({
      config,
      log,
      httpGet,
      httpPost,
      githubHttp,
      telegramHttpPost,
      messaging,
      sleepFn,
      now,
      osModule,
      skipGuard,
      getHealth,
      ignoreNewsRunning,
    });
  } finally {
    tickInProgress = false;
  }
}

async function runNewsTickLocked({
  config,
  log = logger,
  httpGet,
  httpPost,
  githubHttp,
  telegramHttpPost,
  messaging,
  sleepFn,
  now,
  osModule,
  skipGuard = false,
  getHealth,
  ignoreNewsRunning = false,
} = {}) {
  const store = new DuplicateStore(config.statePath);
  const retryQueue = new RetryQueue(config.retryPath, {
    maxAttempts: config.maxRetryAttempts,
    maxPending: config.maxRetryQueue,
    maxDeadLetters: config.maxDeadLetters,
  });
  const articleStore = new ArticleStore(config.articlesPath, {
    maxArticles: config.maxStoredArticles,
    retentionDays: config.retentionDays,
    timezone: config.timezone,
  });
  const usageStore = new UsageStore(config.usagePath);
  const existingFeed = loadExistingFeed(config.newsPath);

  if (store.corrupt) {
    log.error('News state.json is corrupt; refusing to process', { error: store.corruptError });
    return { ok: false, paused: false, processed: 0, error: 'state_json_corrupt', preservedNews: true };
  }
  if (retryQueue.corrupt) {
    log.error('News retry.json is corrupt; refusing to process', { error: retryQueue.corruptError });
    return { ok: false, paused: false, processed: 0, error: 'retry_json_corrupt', preservedNews: true };
  }
  if (articleStore.corrupt) {
    log.error('News articles.json is corrupt; refusing to process', { error: articleStore.corruptError });
    return { ok: false, paused: false, processed: 0, error: 'articles_json_corrupt', preservedNews: true };
  }
  if (!existingFeed.ok) {
    log.error('News news.json is corrupt; refusing to overwrite', { error: existingFeed.error });
    return { ok: false, paused: false, processed: 0, error: 'news_json_corrupt', preservedNews: true };
  }

  articleStore.seedFrom((existingFeed.articles || []).filter((article) => !isManualArticle(article)));
  articleStore.prune({ now });
  if (!articleStore.corrupt) articleStore.save();

  const guardArgs = {
    skipGuard,
    config,
    now,
    osModule,
    httpGet,
    getHealth,
    ignoreNewsRunning,
    log,
  };
  const startGuard = await recheckLivePriority({ ...guardArgs, stage: 'tick_start' });
  if (!startGuard.allowed) {
    return pausedTickResult({
      now,
      store,
      articleStore,
      reason: startGuard.reason,
      stage: 'tick_start',
    });
  }

  const retryArticles = retryQueue.peek(config.maxArticlesPerRun);
  const collected = await collectFromSources({
    sources: config.sources,
    timeoutMs: config.httpTimeoutMs,
    userAgent: config.userAgent,
    httpGet,
    log,
    maxBytes: config.rssMaxBytes,
    maxItems: config.rssMaxItems,
    maxExtractedArticles: config.maxExtractedArticles,
    maxTitleLength: config.maxTitleLength,
    maxSummaryLength: config.maxSummaryLength,
    beforeFetch: async (source) =>
      recheckLivePriority({
        ...guardArgs,
        stage: `rss:${source?.id || 'unknown'}`,
      }),
  });

  if (collected.paused) {
    return pausedTickResult({
      now,
      store,
      articleStore,
      reason: collected.reason,
      stage: collected.stage || 'rss',
      collected,
    });
  }

  if (!collected.ok && retryArticles.length === 0) {
    log.warn('News collection failed', { attempts: collected.attempts, error: collected.error });
    const revalidated = revalidateHeldTranslations({ articleStore, now, log });
    const translation = await translateMissingArticles({
      config,
      articleStore,
      log,
      httpGet,
      httpPost,
      sleepFn,
      now,
      beforeOperation: (stage) => recheckLivePriority({ ...guardArgs, stage }),
    });
    if (translation.paused) {
      return pausedTickResult({
        now,
        store,
        articleStore,
        reason: translation.reason,
        stage: translation.stage,
        collected,
      });
    }
    const images = await fillMissingImages({
      config,
      articleStore,
      log,
      httpGet,
      now,
      beforeOperation: (stage) => recheckLivePriority({ ...guardArgs, stage }),
    });
    if (images.paused) {
      return pausedTickResult({
        now,
        store,
        articleStore,
        reason: images.reason,
        stage: images.stage,
        collected,
      });
    }
    const publishGuard = await recheckLivePriority({ ...guardArgs, stage: 'local_publication' });
    if (!publishGuard.allowed) {
      return pausedTickResult({
        now,
        store,
        articleStore,
        reason: publishGuard.reason,
        stage: 'local_publication',
        collected,
      });
    }
    const rebuilt = rebuildPublicFeedIfNeeded({
      config,
      store,
      articleStore,
      existingFeed,
      sourceUsed: existingFeed.articles[0]?.source || null,
      now,
      storedCount: translation.translated + images.updated + revalidated,
    });
    const deliveryGuard = await recheckLivePriority({ ...guardArgs, stage: 'delivery' });
    if (!deliveryGuard.allowed) {
      return pausedTickResult({
        now,
        store,
        articleStore,
        reason: deliveryGuard.reason,
        stage: 'delivery',
        collected,
      });
    }
    const delivery = await maybeDeliver({
      config,
      feed: rebuilt.feed,
      log,
      githubHttp,
      telegramHttpPost,
      messaging,
      sleepFn,
      newlyStoredIds: [],
      telegramArticles: articleStore.articles,
      now,
      beforeOperation: (stage) => recheckLivePriority({ ...guardArgs, stage }),
    });
    if (delivery?.paused) {
      store.markRun({
        paused: true,
        reason: delivery.reason,
        stage: 'delivery',
        collected: false,
        preservedNews: true,
      });
      return {
        ok: true,
        paused: true,
        reason: delivery.reason,
        stage: 'delivery',
        processed: 0,
        preservedNews: true,
        feed: rebuilt.feed,
        github: delivery.github || null,
        telegram: delivery.telegram || null,
        push: delivery.push || null,
        delivery,
      };
    }
    store.pruneSeen({ maxSeen: config.maxSeenArticles, keepIds: retryQueue.pendingIds() });
    usageStore.recordTick({ stored: 0 });
    store.markRun({ paused: false, collected: false, error: collected.error, preservedNews: true });
    return {
      ok: false,
      paused: false,
      processed: 0,
      attempts: collected.attempts,
      error: collected.error,
      preservedNews: true,
      feed: rebuilt.feed,
      github: delivery?.github || null,
      telegram: delivery?.telegram || null,
      push: delivery?.push || null,
      delivery,
    };
  }

  const candidates = [];
  const seenIds = new Set();
  for (const article of [...retryArticles, ...(collected.articles || [])]) {
    if (!article?.id || seenIds.has(article.id)) continue;
    seenIds.add(article.id);
    candidates.push(article);
  }

  const stored = [];
  let processed = 0;
  for (const candidate of candidates) {
    if (processed >= config.maxArticlesPerRun) break;
    const duplicate = store.findDuplicate(candidate);
    if (duplicate.duplicate) continue;

    const articleGuard = await recheckLivePriority({
      ...guardArgs,
      stage: `article:${candidate.id}`,
    });
    if (!articleGuard.allowed) {
      return pausedTickResult({
        now,
        store,
        articleStore,
        stored,
        processed,
        reason: articleGuard.reason,
        stage: `article:${candidate.id}`,
        collected,
      });
    }

    const expensiveGuard = await recheckLivePriority({
      ...guardArgs,
      stage: `expensive:${candidate.id}`,
    });
    if (!expensiveGuard.allowed) {
      return pausedTickResult({
        now,
        store,
        articleStore,
        stored,
        processed,
        reason: expensiveGuard.reason,
        stage: `expensive:${candidate.id}`,
        collected,
      });
    }

    processed += 1;
    try {
      const result = await processOneArticle(candidate, {
        config,
        store,
        retryQueue,
        log,
        httpPost,
        httpGet,
        sleepFn,
      });
      if (result.status === 'stored' || result.status === 'held') stored.push(result.article);
    } catch (err) {
      rememberFailure(store, retryQueue, candidate, err.message);
      log.error('News article processing failed', { articleId: candidate.id, error: err.message });
    }
  }

  const writeGuard = await recheckLivePriority({ ...guardArgs, stage: 'local_write' });
  if (!writeGuard.allowed) {
    return pausedTickResult({
      now,
      store,
      articleStore,
      stored,
      processed,
      reason: writeGuard.reason,
      stage: 'local_write',
      collected,
    });
  }

  persistCompletedArticles(articleStore, stored, now);

  const revalidated = revalidateHeldTranslations({ articleStore, now, log });
  const translation = await translateMissingArticles({
    config,
    articleStore,
    log,
    httpGet,
    httpPost,
    sleepFn,
    now,
    beforeOperation: (stage) => recheckLivePriority({ ...guardArgs, stage }),
  });
  if (translation.paused) {
    return pausedTickResult({
      now,
      store,
      articleStore,
      stored,
      processed,
      reason: translation.reason,
      stage: translation.stage,
      collected,
    });
  }

  const images = await fillMissingImages({
    config,
    articleStore,
    log,
    httpGet,
    now,
    beforeOperation: (stage) => recheckLivePriority({ ...guardArgs, stage }),
  });
  if (images.paused) {
    return pausedTickResult({
      now,
      store,
      articleStore,
      stored,
      processed,
      reason: images.reason,
      stage: images.stage,
      collected,
    });
  }

  const publishGuard = await recheckLivePriority({ ...guardArgs, stage: 'local_publication' });
  if (!publishGuard.allowed) {
    return pausedTickResult({
      now,
      store,
      articleStore,
      stored,
      processed,
      reason: publishGuard.reason,
      stage: 'local_publication',
      collected,
    });
  }

  const rebuilt = rebuildPublicFeedIfNeeded({
    config,
    store,
    articleStore,
    existingFeed,
    sourceUsed: collected.source?.id || existingFeed.articles[0]?.source || null,
    now,
    storedCount: stored.length + translation.translated + images.updated + revalidated,
  });
  const feed = rebuilt.feed;
  const rewritten = rebuilt.rewritten;

  const deliveryGuard = await recheckLivePriority({ ...guardArgs, stage: 'delivery' });
  if (!deliveryGuard.allowed) {
    store.markRun({
      paused: true,
      reason: deliveryGuard.reason,
      stage: 'delivery',
      sourceUsed: collected.source?.id || null,
      processed,
      stored: stored.length,
      feedCount: Array.isArray(feed?.articles) ? feed.articles.length : existingFeed.articles.length,
      rewritten,
      cleaned: rebuilt.cleaned,
    });
    return {
      ok: true,
      paused: true,
      reason: deliveryGuard.reason,
      stage: 'delivery',
      sourceUsed: collected.source?.id || null,
      attempts: collected.attempts,
      processed,
      stored: stored.length,
      rewritten,
      feed,
      preservedNews: false,
      github: null,
      telegram: null,
      push: null,
      delivery: null,
    };
  }

  const delivery = await maybeDeliver({
    config,
    feed,
    log,
    githubHttp,
    telegramHttpPost,
    messaging,
    sleepFn,
    newlyStoredIds: stored.map((article) => article.id),
    telegramArticles: articleStore.articles,
    now,
    beforeOperation: (stage) => recheckLivePriority({ ...guardArgs, stage }),
  });

  if (delivery?.paused) {
    store.markRun({
      paused: true,
      reason: delivery.reason,
      stage: 'delivery',
      sourceUsed: collected.source?.id || null,
      processed,
      stored: stored.length,
      rewritten,
    });
    return {
      ok: true,
      paused: true,
      reason: delivery.reason,
      stage: 'delivery',
      sourceUsed: collected.source?.id || null,
      attempts: collected.attempts,
      processed,
      stored: stored.length,
      rewritten,
      feed,
      github: delivery.github || null,
      telegram: delivery.telegram || null,
      push: delivery.push || null,
      delivery,
    };
  }

  store.pruneSeen({ maxSeen: config.maxSeenArticles, keepIds: retryQueue.pendingIds() });
  usageStore.recordTick({
    stored: stored.length,
    openaiCalls: stored.filter((article) => article.aiCalled).length + translation.translated,
  });

  store.markRun({
    paused: false,
    sourceUsed: collected.source?.id || null,
    processed,
    stored: stored.length,
    feedCount: Array.isArray(feed?.articles) ? feed.articles.length : existingFeed.articles.length,
    rewritten,
    cleaned: rebuilt.cleaned,
  });

  log.info('News tick complete', {
    sourceUsed: collected.source?.id || null,
    processed,
    stored: stored.length,
    feedCount: feed?.count ?? existingFeed.articles.length,
    rewritten,
    translated: translation.translated,
    github: delivery?.github?.reason || null,
    telegramSent: delivery?.telegram?.sent || 0,
    pushSent: delivery?.push?.sent || 0,
  });

  return {
    ok: true,
    paused: false,
    sourceUsed: collected.source?.id || null,
    attempts: collected.attempts,
    processed,
    stored: stored.length,
    rewritten,
    feed,
    github: delivery?.github || null,
    telegram: delivery?.telegram || null,
    push: delivery?.push || null,
    delivery,
  };
}

function rebuildPublicFeedIfNeeded({
  config,
  store,
  articleStore,
  existingFeed,
  sourceUsed,
  now,
  storedCount,
}) {
  const window = retentionWindow({
    now,
    timezone: config.timezone,
    days: config.retentionDays,
  });
  const needsCleanup = store.state.lastCleanupDate !== window.today;
  const publicIds = new Set((existingFeed.articles || []).map((article) => article.id).filter(Boolean));
  const unpublishedLocal = (articleStore.articles || []).some(
    (article) =>
      article?.id &&
      !isManualArticle(article) &&
      isPubliclyPublishable(article) &&
      !publicIds.has(article.id)
  );
  const staleUnpublishable = (existingFeed.articles || []).some((article) => {
    const stored = (articleStore.articles || []).find((item) => item.id === article.id);
    return stored && !isPubliclyPublishable(stored);
  });
  const { manuals, translations } = loadManualPublishState(config);
  if (!manuals.ok || !translations.ok) {
    return {
      feed: existingFeed.feed,
      rewritten: false,
      cleaned: false,
      preservedNews: true,
      error: manuals.error || translations.error,
    };
  }
  const unpublishedManual = manualsMissingFromFeed(manuals.articles, existingFeed.articles);
  const unpublishedTranslation = translationsMissingFromFeed(
    translations.translations,
    existingFeed.articles
  );
  const unpublishedAiTranslation = (articleStore.articles || []).some((article) => {
    const published = (existingFeed.articles || []).find((item) => item.id === article.id);
    if (!published) return false;
    const storedTitle = String(article.myanmarTitle || '').trim();
    const storedSummary = String(article.myanmarSummary || '').trim();
    if (!storedTitle || !storedSummary) return false;
    return (
      storedTitle !== String(published.myanmarTitle || '').trim() ||
      storedSummary !== String(published.myanmarSummary || '').trim() ||
      String(article.originalSummary || article.summary || '').trim() !==
        String(published.originalSummary || published.summary || '').trim() ||
      String(article.imageUrl || '').trim() !== String(published.imageUrl || '').trim()
    );
  });
  const unpublishedImages = (articleStore.articles || []).some((article) => {
    const published = (existingFeed.articles || []).find((item) => item.id === article.id);
    if (!published) return false;
    return String(article.imageUrl || '').trim() !== String(published.imageUrl || '').trim();
  });
  const shouldRewrite =
    storedCount > 0 ||
    existingFeed.missing ||
    needsCleanup ||
    unpublishedLocal ||
    staleUnpublishable ||
    unpublishedManual ||
    unpublishedTranslation ||
    unpublishedAiTranslation ||
    unpublishedImages;
  if (!shouldRewrite) {
    return { feed: existingFeed.feed, rewritten: false, cleaned: false };
  }

  const merged = mergeNewsArticles({
    storedArticles: articleStore.articles,
    feedArticles: existingFeed.articles,
    manuals: manuals.articles,
    translations: translations.translations,
    now,
    timezone: config.timezone,
    retentionDays: config.retentionDays,
  });
  const feed = publishPublicFeed({
    config,
    articles: merged,
    sourceUsed: resolveSourceUsed({
      collected: articleStore.articles,
      manuals: manuals.articles,
      fallback: sourceUsed,
    }),
    now,
    allowEmpty: merged.length === 0,
  });
  if (needsCleanup) store.markCleanup(window.today);
  return { feed, rewritten: true, cleaned: needsCleanup };
}

async function maybeDeliver({
  config,
  feed,
  log,
  githubHttp,
  telegramHttpPost,
  messaging,
  sleepFn,
  newlyStoredIds = [],
  telegramArticles = [],
  now,
  beforeOperation,
}) {
  const publicArticles = Array.isArray(feed?.articles) ? feed.articles : [];
  const pendingTelegram = (Array.isArray(telegramArticles) ? telegramArticles : []).filter((article) =>
    isPubliclyPublishable(article)
  );
  if (publicArticles.length === 0 && pendingTelegram.length === 0) {
    return {
      ok: true,
      skipped: true,
      reason: 'empty_feed',
      github: { ok: false, skipped: true, reason: 'empty_feed' },
      telegram: { ok: true, skipped: true, reason: 'empty_feed', sent: 0, failed: 0 },
      push: { ok: true, skipped: true, reason: 'empty_feed', sent: 0, failed: 0 },
    };
  }
  return deliverNews({
    config,
    feed: feed || { feed: 'news', articles: [], count: 0 },
    log,
    githubHttp,
    telegramHttpPost,
    messaging,
    sleepFn,
    newlyStoredIds,
    telegramArticles: pendingTelegram,
    now,
    beforeOperation,
  });
}

module.exports = {
  runNewsTick,
  processOneArticle,
  mergeFeedArticles,
  loadExistingFeed,
  maybeDeliver,
  rebuildPublicFeedIfNeeded,
  isTickInProgress,
  recheckLivePriority,
  translateMissingArticles,
  needsMyanmarTranslation,
};
