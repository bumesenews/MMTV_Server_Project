'use strict';

const fs = require('fs');
const path = require('path');
const { canonicalUrl, titleHash } = require('./articleExtract');

const EMPTY_STATE = {
  seen: {},
  notifications: {},
  lastRun: null,
  lastCleanupDate: null,
};

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function readJsonResult(filePath) {
  if (!fs.existsSync(filePath)) {
    return { status: 'missing' };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!String(raw).trim()) {
      return { status: 'corrupt', error: 'empty file' };
    }
    return { status: 'ok', data: JSON.parse(raw) };
  } catch (err) {
    return { status: 'corrupt', error: err.message };
  }
}

function readJson(filePath, fallback) {
  const result = readJsonResult(filePath);
  if (result.status === 'ok') return result.data;
  return cloneJson(fallback);
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    fs.copyFileSync(tmp, filePath);
    fs.unlinkSync(tmp);
    if (!fs.existsSync(filePath)) {
      throw err;
    }
  }
}

class DuplicateStore {
  constructor(statePath) {
    this.statePath = statePath;
    this.corrupt = false;
    this.corruptError = null;
    this.state = this.load();
  }

  load() {
    const result = readJsonResult(this.statePath);
    if (result.status === 'missing') {
      return cloneJson(EMPTY_STATE);
    }
    if (result.status === 'corrupt') {
      this.corrupt = true;
      this.corruptError = result.error;
      return cloneJson(EMPTY_STATE);
    }

    const loaded = result.data && typeof result.data === 'object' ? result.data : {};
    return {
      seen: loaded.seen && typeof loaded.seen === 'object' ? { ...loaded.seen } : {},
      notifications:
        loaded.notifications && typeof loaded.notifications === 'object'
          ? { ...loaded.notifications }
          : {},
      lastRun: loaded.lastRun || null,
      lastCleanupDate: loaded.lastCleanupDate || null,
    };
  }

  save() {
    if (this.corrupt) {
      throw new Error(`Refusing to overwrite corrupt state.json: ${this.corruptError}`);
    }
    writeJsonAtomic(this.statePath, this.state);
  }

  findDuplicate(article) {
    const urlKey = canonicalUrl(article.canonicalUrl || article.url);
    const hash = article.titleHash || titleHash(article.title);
    const publishedAt = article.publishedAt || '';

    for (const [id, seen] of Object.entries(this.state.seen)) {
      if (urlKey && seen.canonicalUrl === urlKey) {
        return { duplicate: true, reason: 'canonical_url', id };
      }
      if (hash && seen.titleHash === hash && seen.publishedAt && publishedAt && seen.publishedAt === publishedAt) {
        return { duplicate: true, reason: 'title_hash_and_published_at', id };
      }
    }
    return { duplicate: false };
  }

  remember(article, status = 'stored') {
    this.state.seen[article.id] = {
      canonicalUrl: canonicalUrl(article.canonicalUrl || article.url),
      titleHash: article.titleHash || titleHash(article.title),
      publishedAt: article.publishedAt || '',
      source: article.source,
      status,
      firstSeenAt: this.state.seen[article.id]?.firstSeenAt || new Date().toISOString(),
    };
    this.save();
  }

  hasNotificationRecord(articleId) {
    return Boolean(this.state.notifications[articleId]);
  }

  recordNotificationIntent(article, { queued = true, sent = false } = {}) {
    if (article.category !== 'breaking' || !article.notifyPush) {
      return null;
    }
    if (this.state.notifications[article.id]?.sentAt) {
      return this.state.notifications[article.id];
    }
    this.state.notifications[article.id] = {
      category: article.category,
      notifyPush: true,
      queuedAt: queued ? new Date().toISOString() : null,
      sentAt: sent ? new Date().toISOString() : null,
    };
    this.save();
    return this.state.notifications[article.id];
  }

  markRun(summary) {
    this.state.lastRun = {
      at: new Date().toISOString(),
      ...summary,
    };
    this.save();
  }

  markCleanup(date) {
    this.state.lastCleanupDate = date || null;
    this.save();
  }

  pruneSeen({ maxSeen = 400, keepIds = [] } = {}) {
    const keep = new Set((keepIds || []).filter(Boolean));
    const entries = Object.entries(this.state.seen);
    if (entries.length <= maxSeen) return 0;

    const ranked = entries.sort((a, b) => {
      const aKeep = keep.has(a[0]) ? 1 : 0;
      const bKeep = keep.has(b[0]) ? 1 : 0;
      if (aKeep !== bKeep) return bKeep - aKeep;
      return String(b[1]?.firstSeenAt || '').localeCompare(String(a[1]?.firstSeenAt || ''));
    });
    const next = {};
    for (const [id, record] of ranked.slice(0, maxSeen)) {
      next[id] = record;
    }
    for (const id of keep) {
      if (this.state.seen[id] && !next[id]) next[id] = this.state.seen[id];
    }
    const removed = entries.length - Object.keys(next).length;
    this.state.seen = next;
    this.save();
    return Math.max(0, removed);
  }
}

module.exports = {
  DuplicateStore,
  readJson,
  readJsonResult,
  writeJsonAtomic,
  EMPTY_STATE,
};
