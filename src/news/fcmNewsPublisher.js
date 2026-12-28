'use strict';

const fs = require('fs');
const path = require('path');
const { PROJECT_ROOT } = require('./config');

const DEFAULT_SERVICE_ACCOUNT_PATH = path.join(PROJECT_ROOT, 'secrets', 'firebase-service-account.json');

let sharedMessaging = null;
let sharedInitError = null;
let initAttempted = false;

function resolveServiceAccountPath(envPath) {
  if (!envPath || !String(envPath).trim()) return DEFAULT_SERVICE_ACCOUNT_PATH;
  const trimmed = String(envPath).trim();
  return path.isAbsolute(trimmed) ? trimmed : path.join(PROJECT_ROOT, trimmed);
}

function initNewsMessaging(config = {}) {
  if (config.messaging) {
    return { messaging: config.messaging, error: null };
  }
  if (initAttempted) {
    return { messaging: sharedMessaging, error: sharedInitError };
  }
  initAttempted = true;

  try {
    // Isolated from football-streaming admin notification service.
    // eslint-disable-next-line global-require
    const admin = require('firebase-admin');
    if (admin.apps.length) {
      sharedMessaging = admin.messaging();
      sharedInitError = null;
      return { messaging: sharedMessaging, error: null };
    }

    const inline = config.firebaseServiceAccountJson;
    if (inline && String(inline).trim()) {
      const cred = JSON.parse(inline);
      admin.initializeApp({ credential: admin.credential.cert(cred) });
      sharedMessaging = admin.messaging();
      sharedInitError = null;
      return { messaging: sharedMessaging, error: null };
    }

    const saPath = resolveServiceAccountPath(config.firebaseServiceAccountPath);
    if (!fs.existsSync(saPath)) {
      sharedInitError = 'Firebase service account is not configured for News push';
      return { messaging: null, error: sharedInitError };
    }

    const cred = JSON.parse(fs.readFileSync(saPath, 'utf8'));
    if (!cred.project_id || !cred.private_key || !cred.client_email) {
      sharedInitError = 'Firebase service account for News push is incomplete';
      return { messaging: null, error: sharedInitError };
    }

    admin.initializeApp({ credential: admin.credential.cert(cred) });
    sharedMessaging = admin.messaging();
    sharedInitError = null;
    return { messaging: sharedMessaging, error: null };
  } catch (err) {
    sharedInitError = 'Firebase Admin initialization failed for News push';
    sharedMessaging = null;
    return { messaging: null, error: sharedInitError };
  }
}

function notificationTitle(article) {
  const myanmar = String(article?.myanmarTitle || '').trim();
  if (
    myanmar &&
    (article?.translationStatus === 'ok' || article?.translationStatus === 'manual')
  ) {
    return myanmar;
  }
  return String(article?.originalTitle || article?.title || '').trim();
}

function notificationBody(article) {
  const myanmar = String(article?.myanmarSummary || '').trim();
  const source = String(article?.attribution || article?.sourceName || '').trim();
  const summary =
    myanmar &&
    (article?.translationStatus === 'ok' || article?.translationStatus === 'manual')
      ? myanmar
      : String(article?.originalSummary || article?.summary || '').trim();
  const text = summary || (source ? `Source: ${source}` : 'Football News');
  return text.length > 140 ? `${text.slice(0, 137)}...` : text;
}

function buildPushPayload(article, topic) {
  const title = notificationTitle(article);
  const body = notificationBody(article);
  return {
    topic,
    notification: { title, body },
    data: {
      type: 'breaking_news',
      articleId: String(article.id || ''),
      url: String(article.url || ''),
      source: String(article.attribution || article.sourceName || ''),
      title,
      body,
    },
    android: {
      priority: 'high',
      notification: {
        channelId: 'burmese_stream_player_alerts',
      },
    },
  };
}

function isPushEligible(article) {
  return article?.category === 'breaking' && article?.notifyPush === true && Boolean(article?.id);
}

function buildManualPushPayload(article, topic, { title, body } = {}) {
  const safeTitle = String(title || '').trim();
  const safeBody = String(body || '').trim();
  return {
    topic,
    notification: { title: safeTitle, body: safeBody },
    data: {
      type: 'news',
      articleId: String(article?.id || ''),
      newsId: String(article?.id || ''),
      url: String(article?.url || ''),
      source: String(article?.attribution || article?.sourceName || ''),
      title: safeTitle,
      body: safeBody,
    },
    android: {
      priority: 'high',
      notification: {
        channelId: 'burmese_stream_player_alerts',
      },
    },
  };
}

async function sendManualPush({ article, config, messaging, title, message, log } = {}) {
  const topic = String(config?.fcmTopic || 'news').trim() || 'news';
  if (topic === 'football_all' || topic === 'highlights') {
    return { ok: false, skipped: true, reason: 'refusing_non_news_topic' };
  }

  const safeTitle = String(title || '').trim();
  const safeBody = String(message || '').trim();
  if (!safeTitle) {
    return { ok: false, skipped: true, reason: 'missing_title' };
  }
  if (!article?.id) {
    return { ok: false, skipped: true, reason: 'missing_news_id' };
  }

  const client = messaging || initNewsMessaging(config).messaging;
  if (!client) {
    return {
      ok: false,
      skipped: true,
      reason: 'missing_firebase_credentials',
      error: initNewsMessaging(config).error,
    };
  }

  try {
    const payload = buildManualPushPayload(article, topic, { title: safeTitle, body: safeBody });
    const messageId = await client.send(payload);
    return {
      ok: true,
      skipped: false,
      topic,
      messageId,
      payload,
    };
  } catch (err) {
    log?.error?.('Manual news push send failed', {
      articleId: article.id,
      error: err.message,
    });
    return {
      ok: false,
      skipped: false,
      reason: 'push_send_failed',
      error: err.message,
    };
  }
}

async function sendBreakingPush({ article, config, messaging, log } = {}) {
  if (!config.pushEnabled) {
    return { ok: false, skipped: true, reason: 'push_disabled' };
  }
  if (!isPushEligible(article)) {
    return { ok: false, skipped: true, reason: 'standard_news_no_push' };
  }

  const topic = String(config.fcmTopic || 'news').trim() || 'news';
  if (topic === 'football_all' || topic === 'highlights') {
    return { ok: false, skipped: true, reason: 'refusing_non_news_topic' };
  }

  const title = notificationTitle(article);
  if (!title) {
    return { ok: false, skipped: true, reason: 'missing_title' };
  }

  const client = messaging || initNewsMessaging(config).messaging;
  if (!client) {
    return {
      ok: false,
      skipped: true,
      reason: 'missing_firebase_credentials',
      error: initNewsMessaging(config).error,
    };
  }

  try {
    const payload = buildPushPayload(article, topic);
    const messageId = await client.send(payload);
    return {
      ok: true,
      skipped: false,
      topic,
      messageId,
      payload,
    };
  } catch (err) {
    log?.error?.('News push send failed', {
      articleId: article.id,
      error: err.message,
    });
    return {
      ok: false,
      skipped: false,
      reason: 'push_send_failed',
      error: err.message,
    };
  }
}

module.exports = {
  initNewsMessaging,
  notificationTitle,
  notificationBody,
  buildPushPayload,
  buildManualPushPayload,
  isPushEligible,
  sendBreakingPush,
  sendManualPush,
};
