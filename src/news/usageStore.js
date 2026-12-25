'use strict';

const { readJsonResult, writeJsonAtomic } = require('./duplicateStore');

const EMPTY_USAGE = {
  ticks: 0,
  stored: 0,
  openaiCalls: 0,
  lastTickAt: null,
};

class UsageStore {
  constructor(usagePath) {
    this.usagePath = usagePath;
    this.corrupt = false;
    this.corruptError = null;
    this.state = this.load();
  }

  load() {
    const result = readJsonResult(this.usagePath);
    if (result.status === 'missing') return { ...EMPTY_USAGE };
    if (result.status === 'corrupt') {
      this.corrupt = true;
      this.corruptError = result.error;
      return { ...EMPTY_USAGE };
    }
    const loaded = result.data && typeof result.data === 'object' ? result.data : {};
    return {
      ticks: Number(loaded.ticks) || 0,
      stored: Number(loaded.stored) || 0,
      openaiCalls: Number(loaded.openaiCalls) || 0,
      lastTickAt: loaded.lastTickAt || null,
    };
  }

  recordTick({ stored = 0, openaiCalls = 0 } = {}) {
    if (this.corrupt) return this.state;
    this.state = {
      ticks: this.state.ticks + 1,
      stored: this.state.stored + Number(stored || 0),
      openaiCalls: this.state.openaiCalls + Number(openaiCalls || 0),
      lastTickAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.usagePath, this.state);
    return this.state;
  }
}

module.exports = { UsageStore, EMPTY_USAGE };
