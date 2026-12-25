'use strict';

const { readJsonResult, writeJsonAtomic } = require('./duplicateStore');

class RetryQueue {
  constructor(retryPath, { maxAttempts = 3, maxPending = 20, maxDeadLetters = 100 } = {}) {
    this.retryPath = retryPath;
    this.maxAttempts = maxAttempts;
    this.maxPending = Math.max(1, Number(maxPending) || 20);
    this.maxDeadLetters = Math.max(10, Number(maxDeadLetters) || 100);
    this.corrupt = false;
    this.corruptError = null;
    const loaded = this.load();
    this.items = loaded.items;
    this.deadLetters = loaded.deadLetters;
    if (loaded.missing) this.save();
  }

  load() {
    const result = readJsonResult(this.retryPath);
    if (result.status === 'missing') {
      return { items: [], deadLetters: [], missing: true };
    }
    if (result.status === 'corrupt') {
      this.corrupt = true;
      this.corruptError = result.error;
      return { items: [], deadLetters: [] };
    }
    const data = result.data && typeof result.data === 'object' ? result.data : {};
    if (!Array.isArray(data.items)) {
      this.corrupt = true;
      this.corruptError = 'invalid retry.json shape';
      return { items: [], deadLetters: [] };
    }
    return {
      items: data.items,
      deadLetters: Array.isArray(data.deadLetters) ? data.deadLetters : [],
    };
  }

  save() {
    if (this.corrupt) {
      throw new Error(`Refusing to overwrite corrupt retry.json: ${this.corruptError}`);
    }
    writeJsonAtomic(this.retryPath, {
      items: this.items,
      deadLetters: this.deadLetters,
    });
  }

  enqueue(article, error) {
    if (!article?.id) return { queued: false, exhausted: true };

    const existing = this.items.find((item) => item.id === article.id);
    if (!existing && this.items.length >= this.maxPending) {
      return {
        queued: false,
        exhausted: false,
        queueFull: true,
        attempts: 0,
      };
    }

    if (existing) {
      existing.attempts += 1;
      existing.lastError = String(error || 'unknown');
      existing.updatedAt = new Date().toISOString();
      existing.article = article;
    } else {
      this.items.push({
        id: article.id,
        article,
        attempts: 1,
        lastError: String(error || 'unknown'),
        updatedAt: new Date().toISOString(),
      });
    }

    const current = this.items.find((item) => item.id === article.id);
    const exhausted = Boolean(current && current.attempts >= this.maxAttempts);
    if (exhausted) {
      this.items = this.items.filter((item) => item.id !== article.id);
      this.deadLetters = [
        {
          id: article.id,
          attempts: current.attempts,
          lastError: current.lastError,
          updatedAt: current.updatedAt,
        },
        ...this.deadLetters.filter((item) => item.id !== article.id),
      ].slice(0, this.maxDeadLetters);
    }

    this.save();
    return {
      queued: !exhausted,
      exhausted,
      attempts: current ? current.attempts : this.maxAttempts,
    };
  }

  isDead(articleId) {
    return this.deadLetters.some((item) => item.id === articleId);
  }

  pendingIds() {
    return this.items.map((item) => item.id).filter(Boolean);
  }

  remove(articleId) {
    const before = this.items.length;
    this.items = this.items.filter((item) => item.id !== articleId);
    if (this.items.length !== before) this.save();
  }

  peek(limit = 3) {
    return this.items
      .filter((item) => item.attempts < this.maxAttempts)
      .slice(0, limit)
      .map((item) => item.article);
  }
}

module.exports = { RetryQueue };
