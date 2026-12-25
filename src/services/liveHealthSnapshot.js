'use strict';

const { getGlobalPuppeteerQueue } = require('../browser/puppeteerManager');

function isBoolean(value) {
  return typeof value === 'boolean';
}

function readBooleanFlag(value) {
  return isBoolean(value) ? value : null;
}

function readBrowserStatus(browser) {
  if (!browser || typeof browser.isConnected !== 'function') {
    return { valid: false, reason: 'browser_status_unavailable' };
  }

  let connected;
  try {
    connected = browser.isConnected();
  } catch (err) {
    return { valid: false, reason: 'browser_status_unavailable', error: err.message };
  }
  if (!isBoolean(connected)) {
    return { valid: false, reason: 'browser_connected_invalid' };
  }

  const openPages = Number(browser.openPages);
  if (!Number.isFinite(openPages) || openPages < 0) {
    return { valid: false, reason: 'browser_pages_invalid' };
  }
  if (!Array.isArray(browser._pageWaitQueue)) {
    return { valid: false, reason: 'browser_queue_unavailable' };
  }

  let queueActive = 0;
  let queuePending = 0;
  try {
    const queue = getGlobalPuppeteerQueue();
    queueActive = Number(queue?.active);
    queuePending = Array.isArray(queue?.pending) ? queue.pending.length : NaN;
  } catch (err) {
    return { valid: false, reason: 'browser_task_queue_unavailable', error: err.message };
  }
  if (!Number.isFinite(queueActive) || !Number.isFinite(queuePending)) {
    return { valid: false, reason: 'browser_task_queue_invalid' };
  }

  const browserBusy = Boolean(
    openPages > 0 ||
      browser.launching ||
      browser.closing ||
      browser._pageWaitQueue.length > 0 ||
      queueActive > 0 ||
      queuePending > 0
  );

  return {
    valid: true,
    browserConnected: connected,
    browserBusy,
  };
}

function readDomainMonitorRunning(pipeline) {
  const monitor = pipeline?.monitoring?.domainMonitor;
  if (!monitor || !isBoolean(monitor.running)) {
    return { valid: false, reason: 'domain_monitor_status_unavailable' };
  }
  return { valid: true, domainMonitorRunning: monitor.running };
}

function readMainLiveStatus(pipeline) {
  if (!isBoolean(pipeline._pendingMainLiveExtract)) {
    return { valid: false, reason: 'main_live_pending_unavailable' };
  }
  const active = Number(pipeline._mainLiveExtractActive);
  if (!Number.isFinite(active) || active < 0) {
    return { valid: false, reason: 'main_live_running_unavailable' };
  }
  return {
    valid: true,
    mainLivePending: pipeline._pendingMainLiveExtract,
    mainLiveRunning: active > 0,
  };
}

function buildLiveHealthSnapshot(pipeline, { now = new Date() } = {}) {
  const generatedAt = now instanceof Date ? now.toISOString() : new Date().toISOString();
  const base = {
    ok: true,
    service: 'football-live-streaming-backend',
    timezone: 'Asia/Yangon',
    generatedAt,
    lastRun: pipeline?.lastRun ?? null,
    lastHighlightRun: pipeline?.lastHighlightRun ?? null,
    lastTipsRun: pipeline?.lastTipsRun ?? null,
    running: pipeline?.running,
    highlightRunning: pipeline?.highlightRunning,
    tipsRunning: pipeline?.tipsRunning,
  };

  if (!pipeline || typeof pipeline !== 'object') {
    return {
      ...base,
      ok: true,
      liveStatusValid: false,
      liveStatusReason: 'pipeline_unavailable',
    };
  }

  const diag =
    typeof pipeline.getRuntimeDiagnostics === 'function' ? pipeline.getRuntimeDiagnostics() : null;

  const requiredFlags = {
    running: readBooleanFlag(pipeline.running),
    highlightRunning: readBooleanFlag(pipeline.highlightRunning),
    playbackRunning: readBooleanFlag(pipeline.playbackRunning),
    tipsRunning: readBooleanFlag(pipeline.tipsRunning),
    resultsRunning: readBooleanFlag(pipeline.resultsRunning),
    expiring: readBooleanFlag(pipeline._expiring),
    drainingQueued: readBooleanFlag(pipeline._drainingQueued),
  };

  const missingFlag = Object.entries(requiredFlags).find(([, value]) => value == null);
  const mainLive = readMainLiveStatus(pipeline);
  const domain = readDomainMonitorRunning(pipeline);
  const browser = readBrowserStatus(pipeline.browser);

  const pending = {
    matches: readBooleanFlag(pipeline._pendingMatches),
    forceStreamCheck: readBooleanFlag(pipeline._pendingForceStreamCheck),
    highlights: readBooleanFlag(pipeline._pendingHighlights),
    tips: readBooleanFlag(pipeline._pendingTips),
    mainLive: mainLive.valid ? mainLive.mainLivePending : null,
  };
  const missingPending = Object.entries(pending).find(([, value]) => value == null);

  const locks = diag?.locks && typeof diag.locks === 'object' ? diag.locks : null;
  const locksValid = Boolean(
    locks &&
      isBoolean(locks.pipeline?.active) &&
      isBoolean(locks.highlight?.active) &&
      isBoolean(locks.highlightPlayback?.active) &&
      isBoolean(locks.tips?.active)
  );

  const liveStatusValid = Boolean(
    !missingFlag &&
      mainLive.valid &&
      domain.valid &&
      browser.valid &&
      !missingPending &&
      locksValid &&
      diag
  );

  const snapshot = {
    ...base,
    running: requiredFlags.running,
    highlightRunning: requiredFlags.highlightRunning,
    playbackRunning: requiredFlags.playbackRunning,
    tipsRunning: requiredFlags.tipsRunning,
    resultsRunning: requiredFlags.resultsRunning,
    mainLiveRunning: mainLive.valid ? mainLive.mainLiveRunning : null,
    mainLivePending: mainLive.valid ? mainLive.mainLivePending : null,
    domainMonitorRunning: domain.valid ? domain.domainMonitorRunning : null,
    browserConnected: browser.valid ? browser.browserConnected : null,
    browserBusy: browser.valid ? browser.browserBusy : null,
    expiring: requiredFlags.expiring,
    drainingQueued: requiredFlags.drainingQueued,
    liveStatusValid,
    liveStatusReason: liveStatusValid
      ? null
      : missingFlag?.[0]
        ? `${missingFlag[0]}_unavailable`
        : !mainLive.valid
          ? mainLive.reason
          : !domain.valid
            ? domain.reason
            : !browser.valid
              ? browser.reason
              : missingPending?.[0]
                ? `pending_${missingPending[0]}_unavailable`
                : !locksValid
                  ? 'locks_status_unavailable'
                  : 'diagnostics_unavailable',
  };

  if (diag) {
    snapshot.locks = diag.locks;
    snapshot.pending = {
      ...diag.pending,
      mainLive: pending.mainLive,
    };
    snapshot.lastDiscoveryAt = diag.lastDiscoveryAt;
    snapshot.lastDiscoverySummary = diag.lastDiscoverySummary;
    snapshot.lastExtractAt = diag.lastExtractAt;
    snapshot.lastExtractSummary = diag.lastExtractSummary;
    snapshot.memoryMb = diag.memoryMb;
    snapshot.uptimeSec = diag.uptimeSec;
  }

  return snapshot;
}

module.exports = {
  buildLiveHealthSnapshot,
  readBrowserStatus,
  readDomainMonitorRunning,
  readMainLiveStatus,
};
