const fs = require('fs');
const os = require('os');

const CDP_PROTOCOL_TIMEOUT_MS = 180000;
const CHROME_TIMEOUT_CAP_MS = 150000;

function envNumber(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function navigationTimeoutMs() {
  return envNumber('PUPPETEER_NAV_TIMEOUT_MS', 25000);
}

function chromeHeaderMinFreeMb() {
  return envNumber('CHROME_HEADER_MIN_FREE_MB', 120);
}

function chromeExtractMinFreeMb() {
  return envNumber('CHROME_EXTRACT_MIN_FREE_MB', 70);
}

/**
 * Time needed for navigation, player wait, selector wait, settle, and cookie harvest.
 * A configured timeout may raise this budget, but it cannot shrink it below the work.
 */
function chromeWorkBudgetMs({ playerWait = {}, settleMs = 0 } = {}) {
  const nav = Number(playerWait.navigationTimeoutMs) || navigationTimeoutMs();
  const player = Number(playerWait.playerWaitTimeoutMs) || 7000;
  const selector = Math.min(4000, player);
  const afterLoad = Number(playerWait.waitAfterLoadMs) || 4000;
  const afterClick = Number(playerWait.waitAfterClickMs) || 2000;
  const iframeRetries = Number(playerWait.iframeRetries) || 2;
  const iframeDelay = Number(playerWait.iframeRetryDelayMs) || 400;
  const settle = Math.max(0, Number(settleMs) || 0);
  const cookieHarvestMs = 400;
  const marginMs = 8000;
  return (
    nav +
    player +
    selector +
    afterLoad +
    afterClick +
    iframeRetries * iframeDelay +
    settle +
    cookieHarvestMs +
    marginMs
  );
}

function cappedChromeTimeoutMs(configuredName, budgetMs) {
  const configured = Number(process.env[configuredName]);
  const chosen =
    Number.isFinite(configured) && configured > 0
      ? Math.max(configured, budgetMs)
      : budgetMs;
  return Math.min(CHROME_TIMEOUT_CAP_MS, Math.max(budgetMs, chosen), CDP_PROTOCOL_TIMEOUT_MS - 1000);
}

function headerCaptureTimeoutMs(options = {}) {
  return cappedChromeTimeoutMs('HEADER_CAPTURE_TIMEOUT_MS', chromeWorkBudgetMs(options));
}

function streamExtractTimeoutMs(options = {}) {
  const budget = Math.max(chromeWorkBudgetMs(options), envNumber('STREAM_EXTRACT_TIMEOUT_MS', 75000));
  return cappedChromeTimeoutMs('STREAM_EXTRACT_TIMEOUT_MS', budget);
}

/** Linux MemAvailable is the usable figure. os.freemem() is only MemFree. */
function readAvailableMemoryMb() {
  try {
    const text = fs.readFileSync('/proc/meminfo', 'utf8');
    const match = text.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (match) return Math.round(Number(match[1]) / 1024);
  } catch {
    // Windows and hosts without /proc use the process free-memory figure.
  }
  return Math.round(os.freemem() / (1024 * 1024));
}

function chromeMemoryDecision({ optional = false } = {}) {
  const freeMb = readAvailableMemoryMb();
  const minFreeMb = optional ? chromeHeaderMinFreeMb() : chromeExtractMinFreeMb();
  return {
    ok: freeMb >= minFreeMb,
    freeMb,
    minFreeMb,
    optional: Boolean(optional),
  };
}

function timeoutError(code, ms) {
  const err = new Error(`${code} after ${ms}ms`);
  err.code = code;
  return err;
}

async function withTimeout(promise, ms, code) {
  let timer = null;
  const work = Promise.resolve(promise);
  // The timed-out task keeps running until the page is closed. Swallow its
  // later rejection so it cannot become an unhandled promise.
  work.catch(() => {});
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeoutError(code, ms)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * After a timeout, close pages and wait for the original exclusive task to finish.
 * The next Chrome task must not start while the old task still owns the queue.
 */
async function settleTimedOutWork(work, { cleanup, onStuck, settleMs = 10000 } = {}) {
  if (typeof cleanup === 'function') {
    await cleanup().catch(() => {});
  }
  const tracked = Promise.resolve(work).then(
    () => true,
    () => true
  );
  try {
    await withTimeout(tracked, settleMs, 'CHROME_CLEANUP_TIMEOUT');
    return true;
  } catch {
    if (typeof onStuck === 'function') {
      await onStuck().catch(() => {});
    }
    try {
      await withTimeout(tracked, settleMs, 'CHROME_CLEANUP_TIMEOUT');
      return true;
    } catch {
      return false;
    }
  }
}

function isChromeControlError(err) {
  const code = String(err?.code || '');
  return (
    code === 'HEADER_CAPTURE_TIMEOUT' ||
    code === 'STREAM_EXTRACT_TIMEOUT' ||
    code === 'CHROME_DEFERRED_LOW_MEMORY' ||
    code === 'CHROME_CLEANUP_TIMEOUT'
  );
}

module.exports = {
  CDP_PROTOCOL_TIMEOUT_MS,
  CHROME_TIMEOUT_CAP_MS,
  headerCaptureTimeoutMs,
  streamExtractTimeoutMs,
  navigationTimeoutMs,
  chromeWorkBudgetMs,
  chromeHeaderMinFreeMb,
  chromeExtractMinFreeMb,
  readAvailableMemoryMb,
  chromeMemoryDecision,
  withTimeout,
  settleTimedOutWork,
  isChromeControlError,
};
