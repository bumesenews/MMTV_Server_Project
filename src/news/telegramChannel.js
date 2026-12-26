'use strict';

const axios = require('axios');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertNewsChannel(config) {
  const channelId = String(config.telegramNewsChannelId || '').trim();
  const monitorId = String(config.telegramMonitorChatId || '').trim();
  if (!channelId) {
    return { ok: false, reason: 'TELEGRAM_NEWS_CHANNEL_ID is not set' };
  }
  if (monitorId && channelId === monitorId) {
    return { ok: false, reason: 'News channel must not be the monitoring chat' };
  }
  return { ok: true, channelId };
}

function formatNewsMessage(article) {
  const myanmarTitle = String(article?.myanmarTitle || '').trim();
  const myanmarSummary = String(article?.myanmarSummary || '').trim();
  const title = myanmarTitle || article.originalTitle || article.title;
  const summary = myanmarSummary || article.originalSummary || article.summary || '';
  const lines = [
    '⚽ Football News',
    '',
    title,
    '',
    ...String(summary).split('\n'),
    '',
    `📰 Source: ${article.attribution || article.sourceName}`,
    `🔗 Read More: ${article.url}`,
  ].filter((line, index, arr) => !(line === '' && arr[index - 1] === ''));
  while (lines.join('\n').length > 4096) {
    const sourceIndex = lines.findIndex((line) => String(line).startsWith('📰 Source:'));
    let removeAt = sourceIndex - 1;
    if (lines[removeAt] === '') removeAt -= 1;
    if (removeAt <= 3) break;
    lines.splice(removeAt, 1);
  }
  return lines.join('\n').slice(0, 4096);
}

function telegramConfigStatus(config) {
  const missing = [];
  if (!config.telegramBotToken) missing.push('NEWS_TELEGRAM_BOT_TOKEN');
  const channel = assertNewsChannel(config);
  if (!channel.ok && channel.reason === 'TELEGRAM_NEWS_CHANNEL_ID is not set') {
    missing.push('TELEGRAM_NEWS_CHANNEL_ID');
  }
  return {
    ok: missing.length === 0 && channel.ok,
    missing,
    channel,
  };
}

function statusOf(err) {
  return Number(err?.response?.status || err?.status || 0);
}

function isRetryable(err) {
  const status = statusOf(err);
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  const code = String(err?.code || '');
  const message = String(err?.message || '');
  return /ECONNRESET|ETIMEDOUT|ECONNABORTED|ENOTFOUND|EAI_AGAIN|timeout|socket hang up/i.test(`${code} ${message}`);
}

async function telegramPost(httpPost, url, data, timeoutMs) {
  const poster = httpPost || axios.post;
  return poster(url, data, {
    timeout: timeoutMs,
    validateStatus: (status) => status >= 200 && status < 300,
  });
}

async function sendNewsArticle(article, config, { httpPost, sleepFn = sleep, log } = {}) {
  if (!config.telegramEnabled) {
    return { ok: false, skipped: true, reason: 'telegram_disabled' };
  }

  const ready = telegramConfigStatus(config);
  if (!ready.channel.ok) {
    return { ok: false, skipped: true, reason: ready.channel.reason };
  }
  if (!ready.ok) {
    return { ok: false, skipped: true, reason: 'missing_telegram_config', missing: ready.missing };
  }

  const chatId = ready.channel.channelId;
  if (config.telegramMonitorChatId && String(chatId) === String(config.telegramMonitorChatId)) {
    return { ok: false, skipped: true, reason: 'News channel must not be the monitoring chat' };
  }

  const text = formatNewsMessage(article);
  const base = `https://api.telegram.org/bot${config.telegramBotToken}`;
  const maxTries = Math.max(1, Number(config.telegramMaxRetries) || 1);
  let lastError = null;

  for (let attempt = 1; attempt <= maxTries; attempt += 1) {
    try {
      let response;
      if (article.imageUrl && text.length <= 1024) {
        try {
          response = await telegramPost(
            httpPost,
            `${base}/sendPhoto`,
            {
              chat_id: chatId,
              photo: article.imageUrl,
              caption: text.slice(0, 1024),
            },
            config.telegramTimeoutMs
          );
        } catch (photoErr) {
          log?.warn?.('News Telegram sendPhoto failed; falling back to sendMessage', {
            articleId: article.id,
            error: photoErr.message,
          });
          response = await telegramPost(
            httpPost,
            `${base}/sendMessage`,
            {
              chat_id: chatId,
              text,
              disable_web_page_preview: false,
            },
            config.telegramTimeoutMs
          );
        }
      } else {
        response = await telegramPost(
          httpPost,
          `${base}/sendMessage`,
          {
            chat_id: chatId,
            text,
            disable_web_page_preview: false,
          },
          config.telegramTimeoutMs
        );
      }

      return {
        ok: true,
        skipped: false,
        chatId,
        messageId: response?.data?.result?.message_id || null,
        method: article.imageUrl ? 'sendPhoto_or_sendMessage' : 'sendMessage',
      };
    } catch (err) {
      lastError = err;
      if (!isRetryable(err) || attempt >= maxTries) break;
      const retryAfter = Number(err?.response?.data?.parameters?.retry_after || err?.response?.headers?.['retry-after']);
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 400 * attempt;
      log?.warn?.('News Telegram retry', {
        articleId: article.id,
        attempt,
        status: statusOf(err) || null,
        error: err.message,
      });
      await sleepFn(waitMs);
    }
  }

  return {
    ok: false,
    skipped: false,
    reason: 'telegram_send_failed',
    error: lastError?.message || 'telegram_send_failed',
    status: statusOf(lastError) || null,
    chatId,
  };
}

module.exports = {
  assertNewsChannel,
  formatNewsMessage,
  telegramConfigStatus,
  sendNewsArticle,
};
