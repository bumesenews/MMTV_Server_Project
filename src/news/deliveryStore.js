'use strict';

const { readJsonResult, writeJsonAtomic } = require('./duplicateStore');

const EMPTY_DELIVERY = {
  github: {
    lastSha: null,
    lastContentHash: null,
    lastPublishedAt: null,
    articles: {},
  },
  telegram: {
    baselineComplete: false,
    articles: {},
  },
  push: {
    baselineComplete: false,
    articles: {},
  },
};

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

class DeliveryStore {
  constructor(deliveryPath) {
    this.deliveryPath = deliveryPath;
    this.corrupt = false;
    this.corruptError = null;
    this.state = this.load();
    if (!this.corrupt && readJsonResult(deliveryPath).status === 'missing') {
      this.save();
    }
  }

  load() {
    const result = readJsonResult(this.deliveryPath);
    if (result.status === 'missing') {
      return cloneJson(EMPTY_DELIVERY);
    }
    if (result.status === 'corrupt') {
      this.corrupt = true;
      this.corruptError = result.error;
      return cloneJson(EMPTY_DELIVERY);
    }

    const loaded = result.data && typeof result.data === 'object' ? result.data : null;
    if (!loaded || typeof loaded !== 'object') {
      this.corrupt = true;
      this.corruptError = 'invalid delivery.json shape';
      return cloneJson(EMPTY_DELIVERY);
    }

    return {
      github: {
        lastSha: loaded.github?.lastSha || null,
        lastContentHash: loaded.github?.lastContentHash || null,
        lastPublishedAt: loaded.github?.lastPublishedAt || null,
        articles:
          loaded.github?.articles && typeof loaded.github.articles === 'object'
            ? { ...loaded.github.articles }
            : {},
      },
      telegram: {
        baselineComplete: Boolean(loaded.telegram?.baselineComplete),
        articles:
          loaded.telegram?.articles && typeof loaded.telegram.articles === 'object'
            ? { ...loaded.telegram.articles }
            : {},
      },
      push: {
        baselineComplete: Boolean(loaded.push?.baselineComplete),
        articles:
          loaded.push?.articles && typeof loaded.push.articles === 'object'
            ? { ...loaded.push.articles }
            : {},
      },
    };
  }

  save() {
    if (this.corrupt) {
      throw new Error(`Refusing to overwrite corrupt delivery.json: ${this.corruptError}`);
    }
    writeJsonAtomic(this.deliveryPath, this.state);
  }

  githubPublished(articleId) {
    return Boolean(this.state.github.articles[articleId]?.publishedAt);
  }

  markGithubPublished(articleIds, { sha, contentHash }) {
    const publishedAt = new Date().toISOString();
    for (const id of articleIds) {
      this.state.github.articles[id] = {
        publishedAt,
        sha: sha || this.state.github.articles[id]?.sha || null,
      };
    }
    this.state.github.lastSha = sha || this.state.github.lastSha;
    this.state.github.lastContentHash = contentHash || this.state.github.lastContentHash;
    this.state.github.lastPublishedAt = publishedAt;
    this.save();
  }

  markGithubUnchanged({ sha, contentHash }) {
    this.state.github.lastSha = sha || this.state.github.lastSha;
    this.state.github.lastContentHash = contentHash || this.state.github.lastContentHash;
    this.save();
  }

  telegramRecord(articleId) {
    return this.state.telegram.articles[articleId] || null;
  }

  telegramSent(articleId) {
    return Boolean(this.state.telegram.articles[articleId]?.sentAt);
  }

  markTelegramBaseline(articleIds) {
    for (const id of articleIds) {
      if (!id || this.state.telegram.articles[id]) continue;
      this.state.telegram.articles[id] = {
        status: 'skipped_startup',
        attempts: 0,
        sentAt: null,
        messageId: null,
        lastError: null,
        updatedAt: new Date().toISOString(),
      };
    }
    this.state.telegram.baselineComplete = true;
    this.save();
  }

  pruneRecords({ maxRecords = 400 } = {}) {
    const isProtected = (record) =>
      Boolean(record?.sentAt) ||
      Boolean(record?.publishedAt) ||
      record?.status === 'skipped_startup';
    const trimMap = (records) => {
      const entries = Object.entries(records || {});
      if (entries.length <= maxRecords) return records;
      const protectedEntries = entries.filter(([, record]) => isProtected(record));
      const other = entries
        .filter(([, record]) => !isProtected(record))
        .sort((a, b) =>
          String(b[1]?.updatedAt || '').localeCompare(String(a[1]?.updatedAt || ''))
        );
      const remaining = Math.max(0, maxRecords - protectedEntries.length);
      return Object.fromEntries([...protectedEntries, ...other.slice(0, remaining)]);
    };
    this.state.github.articles = trimMap(this.state.github.articles);
    this.state.telegram.articles = trimMap(this.state.telegram.articles);
    this.state.push.articles = trimMap(this.state.push.articles);
    this.save();
  }

  markTelegramAttempt(articleId, { error = null } = {}) {
    const current = this.state.telegram.articles[articleId] || {
      attempts: 0,
      sentAt: null,
      messageId: null,
      lastError: null,
    };
    this.state.telegram.articles[articleId] = {
      ...current,
      attempts: Number(current.attempts || 0) + 1,
      lastError: error,
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.state.telegram.articles[articleId];
  }

  pushRecord(articleId) {
    return this.state.push.articles[articleId] || null;
  }

  pushSent(articleId) {
    return Boolean(this.state.push.articles[articleId]?.sentAt);
  }

  markPushBaseline(articleIds) {
    for (const id of articleIds) {
      if (this.state.push.articles[id]) continue;
      this.state.push.articles[id] = {
        status: 'skipped_startup',
        attempts: 0,
        sentAt: null,
        messageId: null,
        lastError: null,
        updatedAt: new Date().toISOString(),
      };
    }
    this.state.push.baselineComplete = true;
    this.save();
  }

  markPushAttempt(articleId, { error = null } = {}) {
    const current = this.state.push.articles[articleId] || {
      status: 'pending',
      attempts: 0,
      sentAt: null,
      messageId: null,
    };
    this.state.push.articles[articleId] = {
      ...current,
      status: 'failed',
      attempts: Number(current.attempts || 0) + 1,
      lastError: error,
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.state.push.articles[articleId];
  }

  markPushSent(articleId, { messageId = null } = {}) {
    const current = this.state.push.articles[articleId] || { attempts: 0 };
    this.state.push.articles[articleId] = {
      status: 'sent',
      attempts: Number(current.attempts || 0) + 1,
      sentAt: new Date().toISOString(),
      messageId,
      lastError: null,
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.state.push.articles[articleId];
  }

  markTelegramSent(articleId, { messageId = null } = {}) {
    const current = this.state.telegram.articles[articleId] || { attempts: 0 };
    this.state.telegram.articles[articleId] = {
      attempts: Number(current.attempts || 0) + 1,
      sentAt: new Date().toISOString(),
      messageId,
      lastError: null,
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.state.telegram.articles[articleId];
  }
}

module.exports = {
  DeliveryStore,
  EMPTY_DELIVERY,
};
