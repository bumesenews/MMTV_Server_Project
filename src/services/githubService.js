const http = require('http');
const https = require('https');
const axios = require('axios');
const { logger, logEvent, events } = require('../utils/logger');
const { githubHeaders } = require('./configLoader');
const { getGithubMonitor } = require('../monitor/github.monitor');
const { hasDataChanged, hashPayload } = require('../utils/compare');
const { publicPayloadHasPlaintextStream } = require('../utils/streamUrlCrypto');

const GITHUB_TIMEOUT_MS = Number(process.env.GITHUB_HTTP_TIMEOUT_MS || 30000);
const GITHUB_RETRIES = Math.max(1, Number(process.env.GITHUB_HTTP_RETRIES || 4));

// Dead keep-alive + broken IPv6 on EC2 drops api.github.com with "socket hang up".
function createGithubAgents() {
  const opts = {
    keepAlive: false,
    maxSockets: 4,
    timeout: GITHUB_TIMEOUT_MS,
    family: 4,
  };
  return {
    httpAgent: new http.Agent(opts),
    httpsAgent: new https.Agent(opts),
  };
}

const { httpAgent: githubHttpAgent, httpsAgent: githubHttpsAgent } = createGithubAgents();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientGithubError(err) {
  const status = Number(err?.response?.status || err?.status || 0);
  if (status === 408 || status === 502 || status === 503 || status === 504) return true;
  if (status >= 400 && status < 500) return false;
  const code = String(err?.code || err?.cause?.code || err?.cause?.cause?.code || '');
  const msg = String(err?.message || err?.cause?.message || '');
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EPIPE|ECONNABORTED|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|socket hang up|socket closed|network socket disconnected|aborted|timeout/i.test(
    `${code} ${msg}`
  );
}

/**
 * Retry a GitHub call after a dropped socket or a GitHub 502/503/504.
 * `fn` must throw (or reject) for a retryable failure.
 */
async function withTransientRetries(fn, { retries = GITHUB_RETRIES, sleepFn = sleep, label = 'GitHub API' } = {}) {
  const maxTries = Math.max(1, Number(retries) || 1);
  let lastErr;
  for (let attempt = 1; attempt <= maxTries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientGithubError(err) || attempt >= maxTries) throw err;
      logger.warn('GitHub API retry after transient error', {
        label,
        attempt,
        error: err.message,
        code: err.code || err.cause?.code || null,
        status: err.response?.status || err.status || null,
      });
      await sleepFn(700 * attempt);
    }
  }
  throw lastErr;
}

async function githubRequest(config, opts = {}) {
  return withTransientRetries(async () => {
    const res = await axios({
      timeout: GITHUB_TIMEOUT_MS,
      family: 4,
      httpAgent: githubHttpAgent,
      httpsAgent: githubHttpsAgent,
      ...config,
      headers: {
        Connection: 'close',
        ...(config.headers || {}),
      },
    });
    if (res && [408, 502, 503, 504].includes(Number(res.status))) {
      const err = new Error(res.data?.message || `GitHub HTTP ${res.status}`);
      err.status = res.status;
      err.response = res;
      throw err;
    }
    return res;
  }, { ...opts, label: config.url || opts.label });
}

/**
 * Upload Flutter JSON to GitHub ONLY when data changes.
 * Never upload empty JSON when scraper fails.
 * GitHub is delivery/backup — not a database.
 *
 * Feeds (default paths match Flutter raw URLs at repo root):
 * - mainlive.json (admin-managed)
 * - matches.json
 * - highlight.json
 * - results.json
 */
class GitHubService {
  constructor(env = process.env) {
    this.env = env;
    this.owner = env.GITHUB_OWNER;
    this.repo = env.GITHUB_REPO;
    this.branch = env.GITHUB_BRANCH || 'main';
    this.token = env.GITHUB_TOKEN;

    this.paths = {
      mainlive: env.GITHUB_MAINLIVE_PATH || 'mainlive.json',
      matches: env.GITHUB_MATCHES_PATH || env.GITHUB_DATA_PATH || 'matches.json',
      highlight: env.GITHUB_HIGHLIGHTS_PATH || 'highlight.json',
      highlight1: env.GITHUB_HIGHLIGHT1_PATH || 'highlight1.json',
      highlight2: env.GITHUB_HIGHLIGHT2_PATH || 'highlight2.json',
      results: env.GITHUB_RESULTS_PATH || 'results.json',
    };
    // Backward-compatible alias used by older call sites
    this.dataPath = this.paths.matches;
  }

  get enabled() {
    return Boolean(this.token && this.owner && this.repo);
  }

  request(config, opts) {
    return githubRequest(
      {
        ...config,
        headers: {
          ...githubHeaders(this.token),
          ...(config.headers || {}),
        },
      },
      opts
    );
  }

  apiUrl(path) {
    return `https://api.github.com/repos/${this.owner}/${this.repo}/contents/${path}`;
  }

  gitUrl(suffix) {
    return `https://api.github.com/repos/${this.owner}/${this.repo}/${suffix}`;
  }

  parseGithubJson(raw, encoding = 'base64') {
    if (raw == null || raw === '') return null;
    try {
      const text =
        encoding === 'utf-8' || encoding === 'utf8'
          ? String(raw)
          : Buffer.from(String(raw).replace(/\n/g, ''), 'base64').toString('utf8');
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  isTooLargeGithubError(errOrBody) {
    const msg = String(
      errOrBody?.response?.data?.message || errOrBody?.message || errOrBody || ''
    );
    return /too large|larger than 1\s*mb|blob is too large|too_large/i.test(msg);
  }

  async getHeadSha() {
    const { data } = await this.request({
      method: 'get',
      url: this.gitUrl(`git/ref/heads/${this.branch}`),
      timeout: 20000,
    });
    return data.object.sha;
  }

  async getFileViaGitTree(path) {
    const head = await this.getHeadSha();
    const { data: commit } = await this.request({
      method: 'get',
      url: this.gitUrl(`git/commits/${head}`),
      timeout: 20000,
    });
    const { data: tree } = await this.request({
      method: 'get',
      url: this.gitUrl(`git/trees/${commit.tree.sha}`),
      params: { recursive: '1' },
      timeout: 30000,
    });
    const entry = (tree.tree || []).find((item) => item.path === path && item.type === 'blob');
    if (!entry?.sha) return { sha: null, content: null, size: 0 };
    const { data: blob } = await this.request({
      method: 'get',
      url: this.gitUrl(`git/blobs/${entry.sha}`),
      timeout: 30000,
    });
    return {
      sha: entry.sha,
      content: this.parseGithubJson(blob.content, blob.encoding),
      size: blob.size || entry.size || 0,
    };
  }

  async getFileSha(path = this.dataPath) {
    try {
      const { data } = await this.request({
        method: 'get',
        url: this.apiUrl(path),
        params: { ref: this.branch },
        timeout: 20000,
      });
      if (!data.content) {
        if (data.sha) {
          try {
            return await this.getFileViaGitTree(path);
          } catch (blobErr) {
            logger.warn('GitHub blob fetch failed for large file', {
              path,
              error: blobErr.message,
            });
            return { sha: data.sha, content: null, size: data.size || 0 };
          }
        }
        return { sha: data.sha || null, content: null, size: data.size || 0 };
      }
      return {
        sha: data.sha,
        content: this.parseGithubJson(data.content, data.encoding || 'base64'),
        size: data.size || 0,
      };
    } catch (err) {
      if (err.response?.status === 404) return { sha: null, content: null, size: 0 };
      if (err.response?.status === 403 && this.isTooLargeGithubError(err)) {
        return this.getFileViaGitTree(path);
      }
      throw err;
    }
  }

  needsGitDataUpload(json, remoteSize = 0) {
    const bytes = Buffer.byteLength(json, 'utf8');
    return bytes > 700 * 1024 || remoteSize > 700 * 1024;
  }

  async putViaGitData(filePath, json, message) {
    const head = await this.getHeadSha();
    const { data: commit } = await this.request({
      method: 'get',
      url: this.gitUrl(`git/commits/${head}`),
      timeout: 20000,
    });
    const { data: blob } = await this.request({
      method: 'post',
      url: this.gitUrl('git/blobs'),
      data: {
        content: Buffer.from(json, 'utf8').toString('base64'),
        encoding: 'base64',
      },
      timeout: 60000,
    });
    const { data: tree } = await this.request({
      method: 'post',
      url: this.gitUrl('git/trees'),
      data: {
        base_tree: commit.tree.sha,
        tree: [{ path: filePath, mode: '100644', type: 'blob', sha: blob.sha }],
      },
      timeout: 30000,
    });
    const { data: nextCommit } = await this.request({
      method: 'post',
      url: this.gitUrl('git/commits'),
      data: {
        message,
        tree: tree.sha,
        parents: [head],
      },
      timeout: 30000,
    });
    await this.request({
      method: 'patch',
      url: this.gitUrl(`git/refs/heads/${this.branch}`),
      data: { sha: nextCommit.sha, force: false },
      timeout: 20000,
    });
    return nextCommit.sha;
  }

  stripVolatile(payload) {
    if (!payload || typeof payload !== 'object') return payload;
    const clone = JSON.parse(JSON.stringify(payload));
    delete clone.generatedAt;
    delete clone.scraped_at;
    if (clone.meta && typeof clone.meta === 'object') {
      delete clone.meta.checksum;
      delete clone.meta.cachedAt;
      delete clone.meta.generatedAt;
    }
    if (Array.isArray(clone.matches)) {
      for (const match of clone.matches) {
        if (!match || typeof match !== 'object') continue;
        delete match.updatedAt;
        if (Array.isArray(match.streams)) {
          for (const stream of match.streams) {
            if (stream && typeof stream === 'object') delete stream.checkedAt;
          }
        }
      }
    }
    return clone;
  }

  payloadChanged(previous, next) {
    if (!previous) return true;
    // Prefer matches-aware compare when both look like match payloads
    if (previous.matches && next?.matches) {
      return hasDataChanged(previous, next);
    }
    return (
      hashPayload(this.stripVolatile(previous)) !== hashPayload(this.stripVolatile(next))
    );
  }

  isEmptyFeed(feedKey, payload) {
    if (payload == null) return true;
    if (feedKey === 'matches' || feedKey === 'mainlive') {
      return !Array.isArray(payload.matches) || payload.matches.length === 0;
    }
    if (feedKey === 'highlight' || feedKey === 'highlight1' || feedKey === 'highlight2') {
      return !Array.isArray(payload.highlights) || payload.highlights.length === 0;
    }
    if (feedKey === 'results') {
      return !Array.isArray(payload?.results) || payload.results.length === 0;
    }
    return false;
  }

  async uploadJsonIfChanged(filePath, payload, { previousLocal = null, feedKey = 'file', allowEmpty = false } = {}) {
    if (!this.enabled) {
      logEvent(events.GITHUB_SKIPPED, 'GitHub upload skipped — not configured');
      return { uploaded: false, reason: 'not_configured', path: filePath };
    }

    if (payload == null) {
      return { uploaded: false, reason: 'invalid_payload', path: filePath };
    }

    if (
      (feedKey === 'matches' || feedKey === 'mainlive') &&
      publicPayloadHasPlaintextStream(payload)
    ) {
      logEvent(events.GITHUB_SKIPPED, 'GitHub upload skipped — refuse plaintext stream URLs', {
        path: filePath,
        feed: feedKey,
      });
      return { uploaded: false, reason: 'refuse_plaintext', path: filePath };
    }

    // Never wipe a previously populated feed with empty on scrape failure.
    // Admin-owned mainlive may intentionally clear all rows (allowEmpty).
    const remoteEarly = this.enabled ? await this.getFileSha(filePath) : { sha: null, content: null };
    const previousPopulated =
      (previousLocal && !this.isEmptyFeed(feedKey, previousLocal)) ||
      (remoteEarly.content && !this.isEmptyFeed(feedKey, remoteEarly.content));

    if (this.isEmptyFeed(feedKey, payload) && previousPopulated && !allowEmpty) {
      logEvent(events.GITHUB_SKIPPED, 'GitHub upload skipped — refuse empty overwrite', {
        path: filePath,
        feed: feedKey,
      });
      return { uploaded: false, reason: 'refuse_empty', path: filePath };
    }

    const remote = remoteEarly;

    // Missing GitHub file must be created even if local cache already matches payload.
    if (remote.sha && remote.content != null && !this.payloadChanged(remote.content, payload)) {
      logEvent(events.GITHUB_SKIPPED, 'GitHub upload skipped — unchanged', {
        path: filePath,
        feed: feedKey,
      });
      return { uploaded: false, reason: 'unchanged', path: filePath };
    }

    const json = JSON.stringify(payload, null, 2);
    const message = `chore: sync ${feedKey}.json ${new Date().toISOString()}`;
    const useGitData = this.needsGitDataUpload(json, remote.size || 0);

    if (useGitData) {
      const commit = await this.putViaGitData(filePath, json, message);
      logEvent(events.GITHUB_UPLOAD, 'GitHub JSON uploaded via git data API', {
        path: filePath,
        feed: feedKey,
        commit,
        bytes: Buffer.byteLength(json, 'utf8'),
      });
      return {
        uploaded: true,
        reason: 'changed',
        path: filePath,
        feed: feedKey,
        commit: commit || null,
        htmlUrl: null,
      };
    }

    const body = {
      message,
      content: Buffer.from(json, 'utf8').toString('base64'),
      branch: this.branch,
      ...(remote.sha ? { sha: remote.sha } : {}),
    };

    const { data, status: httpStatus } = await this.request({
      method: 'put',
      url: this.apiUrl(filePath),
      data: body,
      timeout: 30000,
      validateStatus: () => true,
    });

    if (httpStatus === 409) {
      const again = await this.getFileSha(filePath);
      if (again.content != null && !this.payloadChanged(again.content, payload)) {
        logEvent(events.GITHUB_UPLOAD, 'GitHub JSON already on remote after lost response', {
          path: filePath,
          feed: feedKey,
        });
        return {
          uploaded: true,
          reason: 'changed',
          path: filePath,
          feed: feedKey,
          commit: null,
          htmlUrl: null,
        };
      }
      if (again.sha && again.sha !== remote.sha) {
        const retry = await this.request({
          method: 'put',
          url: this.apiUrl(filePath),
          data: { ...body, sha: again.sha },
          timeout: 30000,
          validateStatus: () => true,
        });
        if (retry.status < 400 && retry.data?.commit) {
          logEvent(events.GITHUB_UPLOAD, 'GitHub JSON uploaded', {
            path: filePath,
            feed: feedKey,
            commit: retry.data.commit.sha,
          });
          return {
            uploaded: true,
            reason: 'changed',
            path: filePath,
            feed: feedKey,
            commit: retry.data.commit.sha || null,
            htmlUrl: retry.data.content?.html_url || null,
          };
        }
      }
    }

    if (this.isTooLargeGithubError(data) || httpStatus === 413) {
      const commit = await this.putViaGitData(filePath, json, message);
      logEvent(events.GITHUB_UPLOAD, 'GitHub JSON uploaded via git data API (contents too large)', {
        path: filePath,
        feed: feedKey,
        commit,
      });
      return {
        uploaded: true,
        reason: 'changed',
        path: filePath,
        feed: feedKey,
        commit: commit || null,
        htmlUrl: null,
      };
    }

    if (data?.message || (data?.status && Number(data.status) >= 400) || httpStatus >= 400) {
      const status = httpStatus || Number(data.status) || 403;
      const msg = data.message || 'GitHub upload failed';
      const err = new Error(msg);
      err.status = status;
      err.github = data;
      if (/personal access token|Resource not accessible/i.test(msg)) {
        err.hint =
          'Fine-grained token needs Contents: Read and write on this repository. Create a new token and update GITHUB_TOKEN in .env';
      }
      throw err;
    }

    logEvent(events.GITHUB_UPLOAD, 'GitHub JSON uploaded', {
      path: filePath,
      feed: feedKey,
      commit: data.commit?.sha,
    });

    return {
      uploaded: true,
      reason: 'changed',
      path: filePath,
      feed: feedKey,
      commit: data.commit?.sha || null,
      htmlUrl: data.content?.html_url || null,
    };
  }

  /**
   * Upload Flutter feeds independently (change-only per file).
   * Null keys are skipped — scraper publish omits mainlive so it stays admin-owned.
   * @param {object} bundle - { mainlive?, matches, highlight, results }
   * @param {object} previousBundle - previous local delivery files
   * @param {object} options - { allowEmptyFeeds?: string[] }
   */
  async uploadDeliveryBundle(bundle, previousBundle = {}, options = {}) {
    if (!this.enabled) {
      logEvent(events.GITHUB_SKIPPED, 'GitHub delivery upload skipped — not configured');
      return { uploaded: false, reason: 'not_configured', feeds: {} };
    }

    const allowEmptyFeeds = new Set(options.allowEmptyFeeds || []);
    const feeds = {};
    let anyUploaded = false;

    for (const key of [
      'mainlive',
      'matches',
      'highlight',
      'highlight1',
      'highlight2',
      'results',
    ]) {
      if (bundle[key] == null) {
        feeds[key] = { uploaded: false, reason: 'missing' };
        continue;
      }
      try {
        const result = await this.uploadJsonIfChanged(this.paths[key], bundle[key], {
          previousLocal: previousBundle[key] || null,
          feedKey: key,
          allowEmpty: allowEmptyFeeds.has(key),
        });
        feeds[key] = result;
        if (result.uploaded) anyUploaded = true;
      } catch (err) {
        feeds[key] = {
          uploaded: false,
          reason: 'github_error',
          error: err.message,
          hint: err.hint || null,
          status: err.status || null,
          path: this.paths[key],
        };
        logger.error('GitHub feed upload failed', { feed: key, error: err.message });
        await getGithubMonitor()
          .notifyUploadFailed(err, { feed: key })
          .catch(() => {});
      }
    }

    const failed = Object.values(feeds).filter(
      (row) => row && (row.reason === 'github_error' || row.error)
    );
    if (failed.length) {
      return {
        uploaded: anyUploaded,
        reason: 'github_error',
        error: failed.map((row) => row.error).filter(Boolean).join('; ') || 'GitHub upload failed',
        hint: failed.find((row) => row.hint)?.hint || null,
        status: failed.find((row) => row.status)?.status || null,
        feeds,
        paths: { ...this.paths },
      };
    }

    return {
      uploaded: anyUploaded,
      reason: anyUploaded ? 'changed' : 'unchanged',
      feeds,
      paths: { ...this.paths },
    };
  }

  /** Backward-compatible: upload matches feed only */
  async uploadIfChanged(payload, { previousLocal = null } = {}) {
    return this.uploadJsonIfChanged(this.paths.matches, payload, {
      previousLocal,
      feedKey: 'matches',
    });
  }
}

module.exports = {
  GitHubService,
  isTransientGithubError,
  withTransientRetries,
};
