'use strict';

const { DeliveryStore } = require('./deliveryStore');
const { publishNewsFeed } = require('./githubNewsPublisher');
const { sendNewsArticle } = require('./telegramChannel');
const { sendBreakingPush, isPushEligible, notificationTitle, notificationBody } = require('./fcmNewsPublisher');
const { isWithinRetention } = require('./retention');
const { recordNewsNotification } = require('./notificationHistory');

function githubReadyForPush(github, deliveryStore, articleId) {
  if (!github || github.reason === 'github_disabled' || github.reason === 'missing_github_config') {
    return false;
  }
  if (!(github.ok || github.reason === 'unchanged')) return false;
  return deliveryStore.githubPublished(articleId);
}

async function gateDelivery(beforeOperation, stage) {
  if (typeof beforeOperation !== 'function') return null;
  const result = await beforeOperation(stage);
  if (result && result.allowed === false) return result;
  return null;
}

function pausedDelivery(reason) {
  return {
    ok: true,
    skipped: true,
    paused: true,
    reason: reason || 'live_priority_pause',
    github: { ok: false, skipped: true, reason: reason || 'live_priority_pause' },
    telegram: { ok: true, skipped: true, reason: reason || 'live_priority_pause', sent: 0, failed: 0 },
    push: { ok: true, skipped: true, reason: reason || 'live_priority_pause', sent: 0, failed: 0 },
  };
}

async function deliverPush({
  config,
  feed,
  github,
  deliveryStore,
  newlyStoredIds = [],
  messaging,
  log,
  beforeOperation,
}) {
  const push = {
    ok: true,
    skipped: !config.pushEnabled,
    reason: config.pushEnabled ? null : 'push_disabled',
    sent: 0,
    failed: 0,
    skippedDuplicates: 0,
    skippedStartup: 0,
    results: [],
  };

  if (!config.pushEnabled) return push;

  const pushGate = await gateDelivery(beforeOperation, 'delivery_push');
  if (pushGate) {
    push.ok = true;
    push.skipped = true;
    push.paused = true;
    push.reason = pushGate.reason || 'live_priority_pause';
    return push;
  }

  const articles = Array.isArray(feed?.articles) ? feed.articles : [];
  const newIds = new Set(newlyStoredIds);

  if (!deliveryStore.state.push.baselineComplete) {
    const baselineIds = articles.map((article) => article.id).filter((id) => id && !newIds.has(id));
    deliveryStore.markPushBaseline(baselineIds);
    push.skippedStartup = baselineIds.length;
  }

  for (const article of articles) {
    if (!isPushEligible(article)) continue;
    if (!articles.some((item) => item.id === article.id)) continue;
    if (!githubReadyForPush(github, deliveryStore, article.id)) {
      push.results.push({ id: article.id, ok: false, skipped: true, reason: 'not_in_published_feed' });
      continue;
    }

    const record = deliveryStore.pushRecord(article.id);
    if (record?.status === 'skipped_startup') {
      push.skippedStartup += 1;
      continue;
    }
    if (deliveryStore.pushSent(article.id)) {
      push.skippedDuplicates += 1;
      continue;
    }
    if (record && Number(record.attempts) >= config.deliveryMaxAttempts) {
      push.failed += 1;
      push.results.push({ id: article.id, ok: false, reason: 'push_retry_exhausted' });
      continue;
    }

    const articleGate = await gateDelivery(beforeOperation, 'delivery_push_article');
    if (articleGate) {
      push.paused = true;
      push.reason = articleGate.reason || 'live_priority_pause';
      break;
    }

    const result = await sendBreakingPush({
      article,
      config,
      messaging,
      log,
    });

    if (result.ok) {
      deliveryStore.markPushSent(article.id, { messageId: result.messageId });
      push.sent += 1;
    } else if (result.skipped) {
      push.results.push({ id: article.id, ...result });
      if (result.reason === 'missing_firebase_credentials' || result.reason === 'push_disabled') {
        push.ok = false;
        push.reason = result.reason;
        break;
      }
      continue;
    } else {
      deliveryStore.markPushAttempt(article.id, { error: result.error || result.reason });
      push.failed += 1;
      push.ok = false;
    }
    if (config.notificationHistoryPath && (result.ok || (!result.skipped && result.reason === 'push_send_failed'))) {
      try {
        recordNewsNotification(config.notificationHistoryPath, {
          newsId: article.id,
          notificationType: 'automatic',
          title: result.payload?.notification?.title || notificationTitle(article),
          message: result.payload?.notification?.body || notificationBody(article),
          sentBy: 'system',
          status: result.ok ? 'success' : 'failed',
          errorMessage: result.ok ? null : result.error || result.reason || null,
          messageId: result.messageId || null,
        });
      } catch (err) {
        log?.error?.('Automatic news notification history write failed', {
          articleId: article.id,
          error: err.message,
        });
      }
    }
    push.results.push({
      id: article.id,
      ok: result.ok,
      reason: result.reason || null,
      topic: result.topic || null,
      payload: result.payload
        ? {
            type: result.payload.data.type,
            articleId: result.payload.data.articleId,
            url: result.payload.data.url,
          }
        : null,
    });
  }

  return push;
}

async function deliverNews({
  config,
  feed,
  log,
  githubHttp,
  telegramHttpPost,
  sleepFn,
  newlyStoredIds = [],
  messaging,
  telegramArticles,
  now,
  beforeOperation,
} = {}) {
  const deliveryStore = new DeliveryStore(config.deliveryPath);
  if (deliveryStore.corrupt) {
    log?.error?.('News delivery.json is corrupt; refusing to overwrite', {
      error: deliveryStore.corruptError,
    });
    return {
      ok: false,
      error: 'delivery_json_corrupt',
      preservedDelivery: true,
      github: { ok: false, skipped: true, reason: 'delivery_json_corrupt' },
      telegram: { ok: false, skipped: true, reason: 'delivery_json_corrupt', sent: 0, failed: 0 },
      push: { ok: false, skipped: true, reason: 'delivery_json_corrupt', sent: 0, failed: 0 },
    };
  }

  const githubGate = await gateDelivery(beforeOperation, 'delivery_github');
  if (githubGate) {
    return pausedDelivery(githubGate.reason);
  }

  const github = await publishNewsFeed({
    feed,
    config,
    deliveryStore,
    http: githubHttp,
    log,
    sleepFn,
  });

  const telegram = {
    ok: true,
    skipped: !config.telegramEnabled,
    reason: config.telegramEnabled ? null : 'telegram_disabled',
    sent: 0,
    failed: 0,
    skippedDuplicates: 0,
    results: [],
  };

  if (config.telegramEnabled) {
    const telegramGate = await gateDelivery(beforeOperation, 'delivery_telegram');
    if (telegramGate) {
      telegram.skipped = true;
      telegram.paused = true;
      telegram.reason = telegramGate.reason || 'live_priority_pause';
      deliveryStore.pruneRecords({ maxRecords: config.maxDeliveryRecords });
      return {
        ok: true,
        paused: true,
        reason: telegram.reason,
        github,
        telegram,
        push: { ok: true, skipped: true, reason: telegram.reason, sent: 0, failed: 0 },
      };
    }

    const articles = Array.isArray(telegramArticles)
      ? telegramArticles
      : Array.isArray(feed?.articles)
        ? feed.articles
        : [];
    const newIds = new Set(newlyStoredIds);
    telegram.skippedStartup = 0;
    telegram.skippedExpired = 0;

    if (!deliveryStore.state.telegram.baselineComplete) {
      const baselineIds = articles
        .map((article) => article.id)
        .filter((id) => id && !newIds.has(id));
      deliveryStore.markTelegramBaseline(baselineIds);
    }

    for (const article of articles) {
      const record = deliveryStore.telegramRecord(article.id);
      if (record?.status === 'skipped_startup') {
        telegram.skippedStartup += 1;
        continue;
      }
      if (!isWithinRetention(article.publishedAt, {
        now,
        timezone: config.timezone,
        days: config.retentionDays,
      })) {
        telegram.skippedExpired += 1;
        continue;
      }
      if (deliveryStore.telegramSent(article.id)) {
        telegram.skippedDuplicates += 1;
        continue;
      }

      if (record && Number(record.attempts) >= config.deliveryMaxAttempts) {
        telegram.failed += 1;
        telegram.results.push({
          id: article.id,
          ok: false,
          reason: 'telegram_retry_exhausted',
        });
        continue;
      }

      const articleGate = await gateDelivery(beforeOperation, 'delivery_telegram_article');
      if (articleGate) {
        telegram.paused = true;
        telegram.reason = articleGate.reason || 'live_priority_pause';
        break;
      }

      const result = await sendNewsArticle(article, config, {
        httpPost: telegramHttpPost,
        sleepFn,
        log,
      });

      if (result.ok) {
        deliveryStore.markTelegramSent(article.id, { messageId: result.messageId });
        telegram.sent += 1;
      } else if (result.skipped) {
        telegram.ok = false;
        telegram.reason = result.reason;
        telegram.results.push({ id: article.id, ...result });
        break;
      } else {
        deliveryStore.markTelegramAttempt(article.id, { error: result.error || result.reason });
        telegram.failed += 1;
        telegram.ok = false;
      }
      telegram.results.push({ id: article.id, ok: result.ok, reason: result.reason || null });
    }
  }

  const push = await deliverPush({
    config,
    feed,
    github,
    deliveryStore,
    newlyStoredIds,
    messaging,
    log,
    beforeOperation,
  });

  deliveryStore.pruneRecords({ maxRecords: config.maxDeliveryRecords });

  return {
    ok: (github.ok || github.skipped) && telegram.failed === 0 && push.failed === 0,
    paused: Boolean(telegram.paused || push.paused),
    reason: telegram.reason || push.reason || null,
    github,
    telegram,
    push,
  };
}

module.exports = { deliverNews, deliverPush, githubReadyForPush };
