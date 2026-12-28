'use strict';

const crypto = require('crypto');
const { readJsonResult, writeJsonAtomic } = require('./duplicateStore');

const EMPTY_HISTORY = {
  history: [],
  idempotency: {},
};

const MAX_HISTORY = 500;
const MAX_IDEMPOTENCY = 300;

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

class NotificationHistoryStore {
  constructor(historyPath) {
    this.historyPath = historyPath;
    this.corrupt = false;
    this.corruptError = null;
    this.state = this.load();
  }

  load() {
    const result = readJsonResult(this.historyPath);
    if (result.status === 'missing') return cloneJson(EMPTY_HISTORY);
    if (result.status === 'corrupt') {
      this.corrupt = true;
      this.corruptError = result.error;
      return cloneJson(EMPTY_HISTORY);
    }
    const loaded = result.data && typeof result.data === 'object' ? result.data : null;
    if (!loaded || !Array.isArray(loaded.history)) {
      this.corrupt = true;
      this.corruptError = 'invalid notification-history.json shape';
      return cloneJson(EMPTY_HISTORY);
    }
    return {
      history: loaded.history.filter((item) => item && typeof item === 'object'),
      idempotency:
        loaded.idempotency && typeof loaded.idempotency === 'object' ? { ...loaded.idempotency } : {},
    };
  }

  save() {
    if (this.corrupt) {
      throw new Error(`notification-history.json is corrupt: ${this.corruptError}`);
    }
    writeJsonAtomic(this.historyPath, this.state);
  }

  list(limit = 100) {
    return this.state.history.slice(0, Math.max(1, Number(limit) || 100));
  }

  findIdempotency(key) {
    const id = String(key || '').trim();
    if (!id) return null;
    return this.state.idempotency[id] || null;
  }

  statusesFor(newsId) {
    const id = String(newsId || '');
    const autoSent = this.state.history.some(
      (item) => item.newsId === id && item.notificationType === 'automatic' && item.status === 'success'
    );
    const manualSent = this.state.history.some(
      (item) => item.newsId === id && item.notificationType === 'manual' && item.status === 'success'
    );
    return {
      auto: autoSent ? 'Sent' : 'Not Sent',
      manual: manualSent ? 'Sent' : 'Not Sent',
      autoSent,
      manualSent,
    };
  }

  append(entry, { idempotencyKey = null } = {}) {
    if (this.corrupt) {
      throw new Error(`notification-history.json is corrupt: ${this.corruptError}`);
    }
    const record = {
      notificationId: entry.notificationId || crypto.randomUUID(),
      newsId: String(entry.newsId || ''),
      notificationType: entry.notificationType === 'manual' ? 'manual' : 'automatic',
      title: String(entry.title || ''),
      message: String(entry.message || ''),
      sentAt: entry.sentAt || new Date().toISOString(),
      sentBy: entry.sentBy || (entry.notificationType === 'manual' ? null : 'system'),
      status: entry.status === 'success' ? 'success' : 'failed',
      errorMessage: entry.errorMessage || null,
      idempotencyKey: idempotencyKey ? String(idempotencyKey) : null,
      messageId: entry.messageId || null,
    };
    this.state.history = [record, ...this.state.history].slice(0, MAX_HISTORY);
    if (record.idempotencyKey && record.status === 'success') {
      this.state.idempotency[record.idempotencyKey] = {
        notificationId: record.notificationId,
        newsId: record.newsId,
        status: record.status,
        savedAt: record.sentAt,
      };
      const keys = Object.keys(this.state.idempotency);
      if (keys.length > MAX_IDEMPOTENCY) {
        keys
          .sort((a, b) => String(this.state.idempotency[a].savedAt).localeCompare(String(this.state.idempotency[b].savedAt)))
          .slice(0, keys.length - MAX_IDEMPOTENCY)
          .forEach((key) => {
            delete this.state.idempotency[key];
          });
      }
    }
    this.save();
    return record;
  }
}

function recordNewsNotification(historyPath, entry, options) {
  const store = new NotificationHistoryStore(historyPath);
  return store.append(entry, options);
}

module.exports = {
  NotificationHistoryStore,
  recordNewsNotification,
};
