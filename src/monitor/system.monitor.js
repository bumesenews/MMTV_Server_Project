const os = require('os');
const cron = require('node-cron');
const { logger } = require('../utils/logger');
const { getTelegramService } = require('../services/telegram.service');

/**
 * System RAM monitor.
 * A 1GB host sits around 85% while Chromium searches streams for a few matches.
 * That spike is expected. Alert when RAM stays high after the browser is closed,
 * or immediately when it reaches MEMORY_CRITICAL (default 95).
 */
function decideHighMemory({
  systemPct,
  limitPct = 85,
  criticalPct = 95,
  browserActive = false,
  idleStreak = 0,
  sustainedChecks = 3,
} = {}) {
  const pct = Number(systemPct);
  const limit = Number(limitPct);
  const critical = Number(criticalPct);
  if (!Number.isFinite(pct) || pct < limit) {
    return { alert: false, idleStreak: 0, reason: 'below_limit' };
  }
  if (Number.isFinite(critical) && pct >= critical) {
    return { alert: true, idleStreak: 0, reason: 'critical' };
  }
  if (browserActive) {
    return { alert: false, idleStreak: 0, reason: 'stream_search' };
  }
  const next = (Number(idleStreak) || 0) + 1;
  const need = Math.max(1, Number(sustainedChecks) || 3);
  if (next < need) {
    return { alert: false, idleStreak: next, reason: 'sustained_pending' };
  }
  return { alert: true, idleStreak: next, reason: 'sustained' };
}

class SystemMonitor {
  constructor({ telegram, env = process.env, isBrowserActive } = {}) {
    this.telegram = telegram || getTelegramService(env);
    this.env = env;
    this.limitPct = Number(env.MEMORY_LIMIT || 85);
    this.criticalPct = Number(env.MEMORY_CRITICAL || 95);
    this.sustainedChecks = Math.max(1, Number(env.MEMORY_SUSTAINED_CHECKS || 3));
    this.cronExpr = env.MEMORY_CHECK_CRON || '*/2 * * * *';
    this.task = null;
    this.processName = env.PM2_PROCESS_NAME || 'football-streaming';
    this.isBrowserActive = typeof isBrowserActive === 'function' ? isBrowserActive : () => false;
    this.idleStreak = 0;
  }

  start() {
    if (!cron.validate(this.cronExpr)) {
      logger.warn('Invalid MEMORY_CHECK_CRON', { expression: this.cronExpr });
      return;
    }
    this.task = cron.schedule(
      this.cronExpr,
      () => {
        this.check().catch((err) => {
          logger.debug('Memory check failed', { error: err.message });
        });
      },
      { timezone: 'Asia/Yangon' }
    );
    logger.info('System memory monitor started', {
      limitPct: this.limitPct,
      criticalPct: this.criticalPct,
      sustainedChecks: this.sustainedChecks,
      cron: this.cronExpr,
    });
  }

  stop() {
    if (this.task) {
      this.task.stop();
      this.task = null;
    }
  }

  getMemorySnapshot() {
    const total = os.totalmem();
    const free = os.freemem();
    const used = total - free;
    const systemPct = total > 0 ? (used / total) * 100 : 0;
    const node = process.memoryUsage();
    const nodeRssMb = node.rss / (1024 * 1024);
    const nodeHeapMb = node.heapUsed / (1024 * 1024);
    return {
      systemPct,
      totalMb: total / (1024 * 1024),
      usedMb: used / (1024 * 1024),
      freeMb: free / (1024 * 1024),
      nodeRssMb,
      nodeHeapMb,
    };
  }

  async check() {
    const snap = this.getMemorySnapshot();
    let browserActive = false;
    try {
      browserActive = Boolean(this.isBrowserActive());
    } catch {
      browserActive = false;
    }
    const decision = decideHighMemory({
      systemPct: snap.systemPct,
      limitPct: this.limitPct,
      criticalPct: this.criticalPct,
      browserActive,
      idleStreak: this.idleStreak,
      sustainedChecks: this.sustainedChecks,
    });
    this.idleStreak = decision.idleStreak;
    if (decision.reason === 'stream_search') {
      logger.info('Memory elevated while searching streams', {
        memoryPct: Math.round(snap.systemPct),
        freeMb: Math.round(snap.freeMb),
        nodeRssMb: Math.round(snap.nodeRssMb),
      });
    }
    if (decision.alert) {
      await this.telegram.highMemory({
        memoryPercent: snap.systemPct,
        processName: this.processName,
      });
    }
    return { ...snap, alert: decision.alert, reason: decision.reason };
  }
}

module.exports = { SystemMonitor, decideHighMemory };
