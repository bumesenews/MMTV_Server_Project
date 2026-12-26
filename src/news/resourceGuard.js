'use strict';

const fs = require('fs');
const os = require('os');
const axios = require('axios');
const { DateTime } = require('luxon');

// News consumes the read-only /api/health Live snapshot. Missing, invalid,
// stale, or busy Live fields fail closed so News never treats unknown Live
// activity as idle.

function parseMemAvailableBytes(meminfoText) {
  const match = String(meminfoText || '').match(/^MemAvailable:\s+(\d+)\s+kB/m);
  if (!match) return null;
  const kb = Number(match[1]);
  return Number.isFinite(kb) ? kb * 1024 : null;
}

function readLinuxMemAvailableBytes({
  platform = process.platform,
  readFile = (filePath) => fs.readFileSync(filePath, 'utf8'),
} = {}) {
  if (platform !== 'linux') return null;
  try {
    return parseMemAvailableBytes(readFile('/proc/meminfo'));
  } catch {
    return null;
  }
}

function ramSnapshot(osModule = os, options = {}) {
  const total = osModule.totalmem();
  const memAvailable = readLinuxMemAvailableBytes(options);
  const free = memAvailable != null ? memAvailable : osModule.freemem();
  const usedPct = total > 0 ? ((total - free) / total) * 100 : 100;
  return {
    totalMb: Math.round(total / 1024 / 1024),
    freeMb: Math.round(free / 1024 / 1024),
    usedPct: Math.round(usedPct * 10) / 10,
    source: memAvailable != null ? 'memavailable' : 'freemem',
  };
}

function isPeakHour(now, { timezone, peakStartHour, peakEndHour }) {
  const hour = now.setZone(timezone).hour;
  if (peakStartHour === peakEndHour) return false;
  if (peakStartHour > peakEndHour) {
    return hour >= peakStartHour || hour < peakEndHour;
  }
  return hour >= peakStartHour && hour < peakEndHour;
}

function isResultsWindow(now, timezone) {
  const zoned = now.setZone(timezone);
  const minutes = zoned.hour * 60 + zoned.minute;
  const windows = [
    [6 * 60, 6 * 60 + 45],
    [10 * 60, 10 * 60 + 45],
  ];
  return windows.some(([start, end]) => minutes >= start && minutes < end);
}

function idleLiveHealth(overrides = {}) {
  const base = {
    ok: true,
    liveStatusValid: true,
    generatedAt: new Date().toISOString(),
    running: false,
    highlightRunning: false,
    playbackRunning: false,
    resultsRunning: false,
    newsRunning: false,
    mainLiveRunning: false,
    mainLivePending: false,
    domainMonitorRunning: false,
    browserConnected: false,
    browserBusy: false,
    expiring: false,
    drainingQueued: false,
    locks: {
      pipeline: { active: false },
      highlight: { active: false },
      highlightPlayback: { active: false },
      news: { active: false },
    },
    pending: {
      matches: false,
      forceStreamCheck: false,
      highlights: false,
      mainLive: false,
    },
    memoryMb: 90,
  };
  return {
    ...base,
    ...overrides,
    locks: {
      ...base.locks,
      ...(overrides.locks || {}),
      pipeline: { ...base.locks.pipeline, ...(overrides.locks?.pipeline || {}) },
      highlight: { ...base.locks.highlight, ...(overrides.locks?.highlight || {}) },
      highlightPlayback: {
        ...base.locks.highlightPlayback,
        ...(overrides.locks?.highlightPlayback || {}),
      },
      news: { ...base.locks.news, ...(overrides.locks?.news || {}) },
    },
    pending: {
      ...base.pending,
      ...(overrides.pending || {}),
    },
  };
}

function isBoolean(value) {
  return typeof value === 'boolean';
}

function isPendingValue(value) {
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

function isBusyFlag(value) {
  if (value === true) return true;
  if (typeof value === 'number' && value > 0) return true;
  if (value && typeof value === 'object' && value.active === true) return true;
  return false;
}

function parseHealthPayload(raw) {
  if (raw == null) return { ok: false, reason: 'health_invalid' };
  if (typeof raw === 'string') {
    try {
      return parseHealthPayload(JSON.parse(raw));
    } catch {
      return { ok: false, reason: 'health_invalid' };
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'health_invalid' };
  }
  return { ok: true, health: raw };
}

function healthTimestampMs(health) {
  const candidates = [health.generatedAt, health.checkedAt, health.timestamp, health.lastHealthAt];
  for (const value of candidates) {
    if (value == null || value === '') continue;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value < 1e12 ? value * 1000 : value;
    }
    const parsed = Date.parse(String(value));
    if (Number.isFinite(parsed)) return parsed;
    return NaN;
  }
  return null;
}

function inspectHealthFreshness(health, { now, maxAgeMs } = {}) {
  const stamp = healthTimestampMs(health);
  if (stamp == null) {
    return { verifiable: false, stale: false, reason: null };
  }
  if (!Number.isFinite(stamp)) {
    return { verifiable: true, stale: true, reason: 'health_invalid' };
  }
  const nowMs = now && typeof now.toMillis === 'function' ? now.toMillis() : Date.now();
  const ageMs = nowMs - stamp;
  const limit = Number.isFinite(Number(maxAgeMs)) ? Number(maxAgeMs) : 60000;
  if (ageMs > limit) {
    return { verifiable: true, stale: true, reason: 'health_stale', ageMs };
  }
  return { verifiable: true, stale: false, reason: null, ageMs };
}

function liveJobsBusy(health, { now, maxAgeMs, ignoreNewsRunning = false } = {}) {
  const parsed = parseHealthPayload(health);
  if (!parsed.ok) return { busy: true, reason: parsed.reason };
  const snapshot = parsed.health;

  if (snapshot.ok === false) return { busy: true, reason: 'health_invalid' };

  if (isBusyFlag(snapshot.running) || isBusyFlag(snapshot.locks?.pipeline)) {
    return { busy: true, reason: 'matches_running' };
  }
  if (isBusyFlag(snapshot.highlightRunning) || isBusyFlag(snapshot.locks?.highlight)) {
    return { busy: true, reason: 'highlights_running' };
  }
  if (isBusyFlag(snapshot.playbackRunning)) {
    return { busy: true, reason: 'playback_running' };
  }
  if (isBusyFlag(snapshot.locks?.highlightPlayback)) {
    return { busy: true, reason: 'highlight_playback_running' };
  }
  if (isBusyFlag(snapshot.resultsRunning)) {
    return { busy: true, reason: 'results_running' };
  }
  if (!ignoreNewsRunning && isBusyFlag(snapshot.newsRunning)) {
    return { busy: true, reason: 'news_running' };
  }
  if (isBusyFlag(snapshot.mainLiveRunning)) {
    return { busy: true, reason: 'main_live_running' };
  }
  if (isBusyFlag(snapshot.domainMonitorRunning)) {
    return { busy: true, reason: 'domain_monitor_running' };
  }
  if (isBusyFlag(snapshot.browserBusy)) {
    return { busy: true, reason: 'browser_busy' };
  }
  if (isBusyFlag(snapshot.browserConnected)) {
    return { busy: true, reason: 'browser_connected' };
  }
  if (isBusyFlag(snapshot.expiring)) {
    return { busy: true, reason: 'matches_expiring' };
  }
  if (isBusyFlag(snapshot.drainingQueued)) {
    return { busy: true, reason: 'queued_jobs_draining' };
  }
  if (isBusyFlag(snapshot.pending?.matches)) {
    return { busy: true, reason: 'pending_matches' };
  }
  if (isBusyFlag(snapshot.pending?.highlights)) {
    return { busy: true, reason: 'pending_highlights' };
  }
  if (isBusyFlag(snapshot.pending?.forceStreamCheck)) {
    return { busy: true, reason: 'pending_force_stream_check' };
  }
  if (isBusyFlag(snapshot.mainLivePending) || isBusyFlag(snapshot.pending?.mainLive)) {
    return { busy: true, reason: 'pending_main_live' };
  }

  const freshness = inspectHealthFreshness(snapshot, { now, maxAgeMs });
  if (!freshness.verifiable) {
    return { busy: true, reason: 'health_timestamp_missing' };
  }
  if (freshness.stale) {
    return { busy: true, reason: freshness.reason };
  }

  if (snapshot.ok !== true) {
    return { busy: true, reason: 'health_invalid' };
  }
  if (snapshot.liveStatusValid !== true) {
    return { busy: true, reason: 'live_status_invalid' };
  }
  if (
    !isBoolean(snapshot.mainLiveRunning) ||
    !isBoolean(snapshot.mainLivePending) ||
    !isBoolean(snapshot.domainMonitorRunning) ||
    !isBoolean(snapshot.browserConnected) ||
    !isBoolean(snapshot.browserBusy) ||
    !isBoolean(snapshot.playbackRunning) ||
    !isBoolean(snapshot.expiring) ||
    !isBoolean(snapshot.drainingQueued)
  ) {
    return { busy: true, reason: 'live_status_missing' };
  }
  if (!isBoolean(snapshot.running) && !isBoolean(snapshot.locks?.pipeline?.active)) {
    return { busy: true, reason: 'live_status_missing' };
  }
  if (!isBoolean(snapshot.highlightRunning) && !isBoolean(snapshot.locks?.highlight?.active)) {
    return { busy: true, reason: 'live_status_missing' };
  }
  if (!isBoolean(snapshot.playbackRunning) && !isBoolean(snapshot.locks?.highlightPlayback?.active)) {
    return { busy: true, reason: 'playback_status_missing' };
  }
  if (!isBoolean(snapshot.resultsRunning)) {
    return { busy: true, reason: 'results_status_missing' };
  }
  if (snapshot.newsRunning != null && !isBoolean(snapshot.newsRunning)) {
    return { busy: true, reason: 'news_status_invalid' };
  }
  if (
    !isBoolean(snapshot.locks?.pipeline?.active) ||
    !isBoolean(snapshot.locks?.highlight?.active) ||
    !isBoolean(snapshot.locks?.highlightPlayback?.active)
  ) {
    return { busy: true, reason: 'locks_status_missing' };
  }
  if (
    !snapshot.pending ||
    typeof snapshot.pending !== 'object' ||
    !isPendingValue(snapshot.pending.matches) ||
    !isPendingValue(snapshot.pending.highlights) ||
    !isPendingValue(snapshot.pending.forceStreamCheck) ||
    !isPendingValue(snapshot.pending.mainLive)
  ) {
    return { busy: true, reason: 'pending_status_missing' };
  }

  return { busy: false, reason: null };
}

async function fetchHealth({ healthUrl, healthApiKey, timeoutMs, httpGet }) {
  const getter = httpGet || axios.get;
  const headers = {};
  if (healthApiKey) headers['x-api-key'] = healthApiKey;
  const response = await getter(healthUrl, {
    timeout: timeoutMs,
    headers,
    validateStatus: (status) => status >= 200 && status < 300,
  });
  return response.data;
}

async function evaluateResourceGuard({
  config,
  now = DateTime.now(),
  osModule = os,
  httpGet,
  platform,
  readFile,
  healthSnapshot,
  getHealth,
  ignoreNewsRunning = false,
} = {}) {
  const ram = ramSnapshot(osModule, { platform, readFile });

  if (isPeakHour(now, config)) {
    return { allowed: false, reason: 'peak_hours', ram };
  }

  if (ram.freeMb < config.minFreeRamMb) {
    return { allowed: false, reason: 'low_free_ram', ram };
  }

  if (ram.usedPct >= config.maxRamUsedPct) {
    return { allowed: false, reason: 'high_ram_usage', ram };
  }

  let health;
  try {
    if (healthSnapshot) {
      health = healthSnapshot;
    } else if (typeof getHealth === 'function') {
      health = await getHealth();
    } else {
      health = await fetchHealth({
        healthUrl: config.healthUrl,
        healthApiKey: config.healthApiKey,
        timeoutMs: config.httpTimeoutMs,
        httpGet,
      });
    }
  } catch (err) {
    return {
      allowed: false,
      reason: 'health_unavailable',
      error: err.message,
      ram,
    };
  }

  const parsed = parseHealthPayload(health);
  if (!parsed.ok) {
    return { allowed: false, reason: parsed.reason, ram };
  }
  health = parsed.health;

  const jobs = liveJobsBusy(health, {
    now,
    timezone: config.timezone,
    maxAgeMs: config.healthMaxAgeMs,
    ignoreNewsRunning,
  });
  if (jobs.busy) {
    return { allowed: false, reason: jobs.reason, ram, healthMemoryMb: health.memoryMb || null };
  }

  const streamingMemoryMb = Number(health.memoryMb);
  if (Number.isFinite(streamingMemoryMb) && streamingMemoryMb >= config.streamingMemoryMbLimit) {
    return {
      allowed: false,
      reason: 'football_streaming_memory_pressure',
      ram,
      healthMemoryMb: streamingMemoryMb,
    };
  }

  return {
    allowed: true,
    reason: 'ok',
    ram,
    healthMemoryMb: Number.isFinite(streamingMemoryMb) ? streamingMemoryMb : null,
  };
}

module.exports = {
  ramSnapshot,
  isPeakHour,
  isResultsWindow,
  idleLiveHealth,
  liveJobsBusy,
  fetchHealth,
  evaluateResourceGuard,
  parseMemAvailableBytes,
  readLinuxMemAvailableBytes,
  parseHealthPayload,
  inspectHealthFreshness,
};
