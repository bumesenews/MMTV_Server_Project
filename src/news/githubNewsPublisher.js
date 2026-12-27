'use strict';

const crypto = require('crypto');
const axios = require('axios');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function contentHash(feed) {
  const stable = {
    feed: feed.feed || 'news',
    timezone: feed.timezone || 'Asia/Yangon',
    sourceUsed: feed.sourceUsed || null,
    attributionRequired: true,
    count: Array.isArray(feed.articles) ? feed.articles.length : 0,
    articles: Array.isArray(feed.articles) ? feed.articles : [],
  };
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

function githubConfigStatus(config) {
  const missing = [];
  if (!config.githubToken) missing.push('NEWS_GITHUB_TOKEN');
  if (!config.githubOwner) missing.push('NEWS_GITHUB_OWNER');
  if (!config.githubRepo) missing.push('NEWS_GITHUB_REPO');
  if (!config.githubBranch) missing.push('NEWS_GITHUB_BRANCH');
  if (!config.githubPath) missing.push('NEWS_GITHUB_PATH');
  return {
    ok: missing.length === 0,
    missing,
  };
}

function isFeedPublishable(feed) {
  if (!feed || typeof feed !== 'object') return { ok: false, reason: 'missing_feed' };
  if (!Array.isArray(feed.articles)) return { ok: false, reason: 'invalid_feed_shape' };
  if (feed.articles.length === 0) return { ok: false, reason: 'empty_feed' };
  const invalid = feed.articles.some((article) => {
    if (!article?.id || !article?.title || !article?.url || !article?.attribution) return true;
    const status = String(article.translationStatus || '').trim();
    if (status === 'ai_failed_kept_original' || status === 'needs_review' || status === 'incomplete') {
      return true;
    }
    if ((status === 'ok' || status === 'manual') && (!article.myanmarTitle || !article.myanmarSummary)) {
      return true;
    }
    return false;
  });
  if (invalid) return { ok: false, reason: 'corrupt_feed' };
  return { ok: true };
}

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'FootballNewsAgent',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

function contentsUrl(config) {
  const pathName = String(config.githubPath).replace(/^\/+/, '');
  return `https://api.github.com/repos/${config.githubOwner}/${config.githubRepo}/contents/${pathName}`;
}

function statusOf(err) {
  return Number(err?.response?.status || err?.status || 0);
}

function isRateLimited(err) {
  const status = statusOf(err);
  if (status === 429) return true;
  if (status !== 403) return false;
  const remaining = err?.response?.headers?.['x-ratelimit-remaining'];
  const message = String(err?.response?.data?.message || err.message || '');
  return remaining === '0' || /rate limit/i.test(message);
}

function isRetryable(err) {
  const status = statusOf(err);
  if (status === 409 || status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  if (isRateLimited(err)) return true;
  const code = String(err?.code || '');
  const message = String(err?.message || '');
  return /ECONNRESET|ETIMEDOUT|ECONNABORTED|ENOTFOUND|EAI_AGAIN|timeout|socket hang up/i.test(`${code} ${message}`);
}

function decodeGithubContent(payload) {
  if (!payload?.content) return '';
  return Buffer.from(String(payload.content).replace(/\n/g, ''), 'base64').toString('utf8');
}

async function githubRequest(http, method, url, { config, data, timeoutMs }) {
  const client = http || axios;
  const fn = method === 'get' ? client.get : client.put;
  if (typeof fn !== 'function') {
    throw new Error(`GitHub HTTP client missing ${method}`);
  }
  const options = {
    timeout: timeoutMs,
    headers: githubHeaders(config.githubToken),
    validateStatus: (status) => status >= 200 && status < 300,
  };
  if (method === 'get') {
    return fn(url, { ...options, params: { ref: config.githubBranch } });
  }
  return fn(url, data, options);
}

async function withRetries(fn, { retries, sleepFn, log, label }) {
  const maxTries = Math.max(1, Number(retries) || 1);
  let lastErr;
  for (let attempt = 1; attempt <= maxTries; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err) || attempt >= maxTries) throw err;
      const retryAfter = Number(err?.response?.headers?.['retry-after']);
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 400 * attempt;
      log?.warn?.('News GitHub retry', {
        label,
        attempt,
        status: statusOf(err) || null,
        error: err.message,
      });
      await sleepFn(waitMs);
    }
  }
  throw lastErr;
}

async function publishNewsFeed({
  feed,
  config,
  deliveryStore,
  http,
  log,
  sleepFn = sleep,
} = {}) {
  if (!config.githubEnabled) {
    return { ok: false, skipped: true, reason: 'github_disabled' };
  }

  const ready = githubConfigStatus(config);
  if (!ready.ok) {
    return { ok: false, skipped: true, reason: 'missing_github_config', missing: ready.missing };
  }

  const publishable = isFeedPublishable(feed);
  if (!publishable.ok) {
    return { ok: false, skipped: true, reason: publishable.reason };
  }

  const hash = contentHash(feed);
  if (deliveryStore?.state?.github?.lastContentHash === hash) {
    return {
      ok: true,
      skipped: true,
      reason: 'unchanged',
      contentHash: hash,
      sha: deliveryStore.state.github.lastSha,
    };
  }

  const url = contentsUrl(config);
  const body = `${JSON.stringify(feed, null, 2)}\n`;

  try {
    const result = await withRetries(
      async () => {
        let sha = null;
        try {
          const current = await githubRequest(http, 'get', url, {
            config,
            timeoutMs: config.githubTimeoutMs,
          });
          sha = current.data?.sha || null;
          const remoteRaw = decodeGithubContent(current.data);
          if (remoteRaw) {
            try {
              const remoteFeed = JSON.parse(remoteRaw);
              if (contentHash(remoteFeed) === hash) {
                return { unchanged: true, sha };
              }
            } catch {
              // Remote file is not comparable JSON; continue with SHA update.
            }
          }
        } catch (err) {
          if (statusOf(err) !== 404) throw err;
        }

        const payload = {
          message: 'Update football news.json',
          content: Buffer.from(body, 'utf8').toString('base64'),
          branch: config.githubBranch,
        };
        if (sha) payload.sha = sha;

        const updated = await githubRequest(http, 'put', url, {
          config,
          data: payload,
          timeoutMs: config.githubTimeoutMs,
        });
        return {
          unchanged: false,
          sha: updated.data?.content?.sha || updated.data?.commit?.sha || sha,
        };
      },
      {
        retries: config.githubMaxRetries,
        sleepFn,
        log,
        label: 'publish news.json',
      }
    );

    const articleIds = feed.articles.map((article) => article.id);
    if (result.unchanged) {
      deliveryStore?.markGithubUnchanged({ sha: result.sha, contentHash: hash });
      for (const id of articleIds) {
        if (!deliveryStore.githubPublished(id)) {
          deliveryStore.markGithubPublished([id], { sha: result.sha, contentHash: hash });
        }
      }
      return { ok: true, skipped: true, reason: 'unchanged', sha: result.sha, contentHash: hash };
    }

    deliveryStore?.markGithubPublished(articleIds, { sha: result.sha, contentHash: hash });
    return { ok: true, skipped: false, reason: 'published', sha: result.sha, contentHash: hash };
  } catch (err) {
    log?.error?.('News GitHub publish failed', {
      status: statusOf(err) || null,
      error: err.message,
    });
    return {
      ok: false,
      skipped: false,
      reason: 'github_publish_failed',
      error: err.message,
      status: statusOf(err) || null,
    };
  }
}

module.exports = {
  publishNewsFeed,
  contentHash,
  githubConfigStatus,
  isFeedPublishable,
  contentsUrl,
};
