const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');
const puppeteer = require('puppeteer-core');
const { logger } = require('../utils/logger');

const CHROME_PAGE_LIST_TIMEOUT_MS = 3000;
const CHROME_PAGE_CLOSE_TIMEOUT_MS = 3000;
const CHROME_BROWSER_CLOSE_TIMEOUT_MS = 4000;

function withChromeTimeout(promise, ms, label) {
  let timer = null;
  const work = Promise.resolve(promise);
  work.catch(() => {});
  return Promise.race([
    work,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

const DEFAULT_UA =
  process.env.USER_AGENT ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Last-resort Ubuntu snap wrapper — fails under PM2 ("not a snap cgroup"). */
const LINUX_CHROMIUM_SNAP_WRAPPER = '/snap/bin/chromium';

/** Real Chromium ELF inside the snap (bypasses /snap/bin confinement). */
const LINUX_SNAP_CHROME_ELFS = [
  '/snap/chromium/current/usr/lib/chromium-browser/chrome',
  '/snap/chromium/current/usr/lib/chromium/chrome',
  '/snap/chromium/current/usr/lib/chromium-browser/chromium-browser',
];

/** Block heavy assets — huge RAM win on live-stream sites. Keep XHR/fetch/script for m3u8. */
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'stylesheet', 'font', 'media', 'texttrack', 'manifest']);

function isWindowsPath(p) {
  const s = String(p || '');
  return /^[a-zA-Z]:[\\/]/.test(s) || s.includes('\\');
}

function lowMemoryMode() {
  // Default ON for production 1GB hosts; set LOW_MEMORY_MODE=false to disable.
  if (process.env.LOW_MEMORY_MODE === 'false') return false;
  if (process.env.LOW_MEMORY_MODE === 'true') return true;
  return process.env.NODE_ENV === 'production';
}

function fileExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p);
  } catch {
    return false;
  }
}

function realpathOrSelf(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function isSnapChromeElf(p) {
  const real = String(realpathOrSelf(p) || '')
    .replace(/\\/g, '/')
    .toLowerCase();
  return (
    real.includes('/snap/chromium/') &&
    (real.endsWith('/chrome') || real.endsWith('/chromium') || real.endsWith('/chromium-browser'))
  );
}

/** Shebang scripts (Ubuntu chromium-browser) exec /snap/bin and fail under PM2. */
function isShellWrapper(p) {
  try {
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(2);
    fs.readSync(fd, buf, 0, 2, 0);
    fs.closeSync(fd);
    return buf[0] === 0x23 && buf[1] === 0x21;
  } catch {
    return false;
  }
}

/**
 * /snap/bin/chromium and apt shims fail from PM2:
 * "session-*.scope is not a snap cgroup for tag snap.chromium.chromium"
 */
function isSnapLauncher(p) {
  if (!p) return false;
  const raw = String(p).replace(/\\/g, '/').toLowerCase();
  const real = String(realpathOrSelf(p) || '')
    .replace(/\\/g, '/')
    .toLowerCase();
  if (raw.includes('/snap/bin/') || real.includes('/snap/bin/')) return true;
  if (isSnapChromeElf(p)) return false;
  if (real.includes('/snap/')) return true;
  if (process.platform !== 'win32' && isShellWrapper(p)) return true;
  return false;
}

function isTargetClosedError(err) {
  const m = String(err?.message || err || '');
  return /target closed|session closed|createTarget|Target\.createTarget|connection closed/i.test(
    m
  );
}

/**
 * CDP command timed out. Puppeteer throws this from NetworkManager.addClient
 * while a frame target attaches: "ProtocolError: Network.enable timed out".
 */
function isProtocolTimeoutError(err) {
  const m = String(err?.message || err || '');
  return (
    /Network\.enable timed out|protocolTimeout/i.test(m) ||
    (/ProtocolError/i.test(m) && /timed out/i.test(m))
  );
}

function isBrowserLaunchError(err) {
  const m = String(err?.message || err || '');
  return (
    /failed to launch the browser process|snap cgroup|not a snap cgroup|launch timeout/i.test(m) ||
    isTargetClosedError(err) ||
    isProtocolTimeoutError(err)
  );
}

/**
 * Timeout for a single CDP command (Network.enable, Target.createTarget, …).
 * Puppeteer's default is 180s. Navigation uses PUPPETEER_TIMEOUT_MS separately.
 * A 30s cap makes Network.enable fail on a busy 1GB host before Chrome answers.
 */
function resolveProtocolTimeoutMs(navigationTimeoutMs) {
  const raw = Number(process.env.PUPPETEER_PROTOCOL_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 30000) return Math.floor(raw);
  const nav = Number(navigationTimeoutMs);
  return Math.max(180000, Number.isFinite(nav) && nav > 0 ? nav : 0);
}

/** Alias — older builds called this name and crashed with "is not defined". */
function isBrowserLauncherError(err) {
  return isBrowserLaunchError(err);
}

function linuxChromeCandidates() {
  return [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    process.env.GOOGLE_CHROME_BIN,
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/opt/google/chrome/chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    ...LINUX_SNAP_CHROME_ELFS,
    LINUX_CHROMIUM_SNAP_WRAPPER,
  ]
    .map((p) => (p ? String(p).trim() : ''))
    .filter(Boolean);
}

function winChromeCandidates() {
  return [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    process.env.GOOGLE_CHROME_BIN,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ]
    .map((p) => (p ? String(p).trim() : ''))
    .filter(Boolean);
}

function existingChromeCandidates() {
  const list = process.platform === 'win32' ? winChromeCandidates() : linuxChromeCandidates();
  const seen = new Set();
  const out = [];
  for (const candidate of list) {
    if (process.platform !== 'win32' && isWindowsPath(candidate)) {
      logger.warn('Ignoring Windows Chrome path on non-Windows host', {
        path: candidate,
        platform: process.platform,
      });
      continue;
    }
    if (!fileExists(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
  }
  return out;
}

function rankChromePath(p) {
  if (!p) return 99;
  if (process.platform === 'win32') return 0;
  const envPath = String(process.env.PUPPETEER_EXECUTABLE_PATH || '').trim();
  if (envPath && p === envPath && !isSnapLauncher(p)) return -1;
  if (isSnapLauncher(p) && !isSnapChromeElf(p)) return 80;
  if (isSnapChromeElf(p)) return 50;
  const n = String(p).toLowerCase();
  if (n.includes('google-chrome')) return 0;
  if (n.includes('chromium')) return 10;
  return 20;
}

/**
 * Resolve a system Chrome/Chromium binary for puppeteer-core.
 * Never prefer /snap/bin/chromium under PM2 — it cannot start in a user slice cgroup.
 */
function resolveChromePath() {
  const existing = existingChromeCandidates();
  if (!existing.length) return undefined;
  const ranked = [...existing].sort((a, b) => rankChromePath(a) - rankChromePath(b));
  const best = ranked[0];
  const envPath = String(process.env.PUPPETEER_EXECUTABLE_PATH || '').trim();
  if (envPath && isSnapLauncher(envPath) && best !== envPath) {
    logger.warn('Ignoring snap Chromium wrapper (PM2 cgroup incompatible)', {
      configured: envPath,
      using: best,
    });
  }
  return best;
}

function buildChromeArgs(lowMem) {
  const args = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-software-rasterizer',
    '--disable-features=IsolateOrigins,site-per-process',
    '--disable-extensions',
    '--disable-plugins',
    '--disable-images',
    '--memory-pressure-off',
    '--js-flags=--max-old-space-size=128',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-breakpad',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--disable-hang-monitor',
    '--disable-ipc-flooding-protection',
    '--disable-notifications',
    '--disable-popup-blocking',
    '--disable-print-preview',
    '--disable-prompt-on-repost',
    '--disable-renderer-backgrounding',
    '--disable-sync',
    '--disable-translate',
    '--metrics-recording-only',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-pings',
    '--password-store=basic',
    '--use-mock-keychain',
    '--disable-blink-features=AutomationControlled',
  ];

  if (lowMem) {
    // 1GB: small window only. Do not cap renderer count or use --single-process —
    // Chrome already has about:blank, so newPage() then fails with Target.createTarget.
    args.push('--window-size=800,600');
  } else {
    args.push('--window-size=1280,720');
  }

  return args;
}

function resolveHeadlessMode(raw = process.env.PUPPETEER_HEADLESS) {
  const value = String(raw ?? 'true').trim().toLowerCase();
  if (value === 'false' || value === '0' || value === 'no') return false;
  if (value === 'new' || value === 'shell') return 'new';
  return true;
}

class PuppeteerManager {
  constructor(options = {}) {
    this.lowMemory = options.lowMemory ?? lowMemoryMode();
    this.headless =
      options.headless !== undefined ? options.headless : resolveHeadlessMode();
    this.timeout = Number(options.timeout || process.env.PUPPETEER_TIMEOUT_MS || 45000);
    this.protocolTimeout =
      Number(options.protocolTimeout) > 0
        ? Number(options.protocolTimeout)
        : resolveProtocolTimeoutMs(this.timeout);
    this.userAgent = options.userAgent || DEFAULT_UA;
    this.restartEvery = Number(
      options.restartEvery ||
        process.env.BROWSER_RESTART_EVERY_N_PAGES ||
        (this.lowMemory ? 5 : 25)
    );
    this.blockResources =
      options.blockResources ?? process.env.PUPPETEER_BLOCK_RESOURCES !== 'false';
    this.maxConcurrentPages = Math.max(
      1,
      Number(
        options.maxConcurrentPages ||
          process.env.PUPPETEER_MAX_PAGES ||
          process.env.SCRAPER_CONCURRENCY ||
          2
      )
    );
    // --single-process Chromium cannot host two pages; overlapping extracts
    // produce "detached Frame" and kill stream URL discovery.
    const exclusive = Math.max(1, Number(process.env.PUPPETEER_CONCURRENCY || 1));
    if (this.lowMemory) {
      this.maxConcurrentPages = Math.min(this.maxConcurrentPages, exclusive);
    }
    this.executablePath =
      options.executablePath !== undefined && !isSnapLauncher(options.executablePath)
        ? options.executablePath
        : resolveChromePath();
    this.chromeCandidates = existingChromeCandidates();
    this.browser = null;
    this.browserPid = null;
    this.pagesOpened = 0; // lifetime counter (for recycle)
    this.openPages = 0; // reserved page slots, not browser.pages() length
    this._slots = new Set();
    this.launching = null;
    this.closing = null;
    this._pageWaitQueue = [];
    this._holds = new Set();
    this._epoch = 1;
    this._taskEpoch = 1;
    this._taskOwner = null;
    this._jobOwner = null;
    this._ownerStack = [];
    this._retired = false;
  }

  pageOwner() {
    return this._jobOwner || this._taskOwner || null;
  }

  resolvePageOwner(owner) {
    const key = String(owner || '').trim();
    if (!key || key === 'extract') return this.pageOwner() || key || null;
    return key;
  }

  holdBrowser(owner) {
    const key = String(owner || '').trim();
    if (key) this._holds.add(key);
  }

  releaseHold(owner) {
    const key = String(owner || '').trim();
    if (key) this._holds.delete(key);
    if (key && this._jobOwner === key) {
      this._jobOwner = this._ownerStack.pop() || null;
      this._taskOwner = this._jobOwner;
    }
  }

  canCloseBrowser() {
    return this._holds.size === 0;
  }

  mainLiveOwnsBrowser() {
    return this._holds.has('mainLive');
  }

  /** Hung-task retirement may proceed only when no other job still owns Chrome. */
  canRetireBrowser() {
    // MainLive is an active browser user even when it is the only holder.
    // Idle restart is allowed only after that hold is released.
    if (this.mainLiveOwnsBrowser()) return false;
    return this._holds.size <= 1;
  }

  beginBrowserTask(owner) {
    const key = String(owner || '').trim();
    if (!key) return;
    // Extract tasks inherit the active heavy-job owner. They are not a separate page owner.
    if (key === 'extract') {
      this._taskOwner = this.pageOwner() || 'extract';
      this._taskEpoch = this._epoch;
      this._retired = false;
      return;
    }
    if (this._jobOwner && this._jobOwner !== key) this._ownerStack.push(this._jobOwner);
    this._jobOwner = key;
    this._taskOwner = key;
    this._taskEpoch = this._epoch;
    this._retired = false;
  }

  endBrowserTask(owner) {
    if (this._taskEpoch !== this._epoch) return;
    const key = String(owner || '').trim();
    if (key === 'extract') {
      this._taskOwner = this._jobOwner;
      return;
    }
    if (!key || this._taskOwner === key) this._taskOwner = this._jobOwner;
  }

  assertBrowserTaskUsable() {
    if (this._taskEpoch !== this._epoch || (this._retired && this._taskEpoch !== this._epoch)) {
      const err = new Error('CHROME_TASK_RETIRED');
      err.code = 'CHROME_TASK_RETIRED';
      throw err;
    }
  }

  isBrowserProcessAlive() {
    const pid = this.browserPid || this._lastBrowserPid;
    if (!pid) return Boolean(this.browser && this.browser.isConnected?.());
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      if (this._lastBrowserPid === pid) this._lastBrowserPid = null;
      return false;
    }
  }

  /**
   * Cap concurrent Puppeteer pages (default 2 on 1GB hosts).
   * Reserves a slot before the page is created to avoid races.
   */
  reservedSlotCount() {
    return this._slots.size;
  }

  async acquirePageSlot() {
    for (;;) {
      if (this._slots.size < this.maxConcurrentPages) {
        const slot = { held: true };
        this._slots.add(slot);
        this.openPages = this._slots.size;
        return slot;
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        this._pageWaitQueue.push(resolve);
      });
    }
  }

  releasePageSlot(slot) {
    if (slot) this._slots.delete(slot);
    this.openPages = this._slots.size;
    const next = this._pageWaitQueue.shift();
    if (next) next();
  }

  /** Wake waiters after browser crash/disconnect so queues do not hang. */
  drainPageWaitQueue() {
    for (const slot of this._slots) slot.held = false;
    this._slots.clear();
    this.openPages = 0;
    const waiters = this._pageWaitQueue.splice(0);
    for (const resolve of waiters) resolve();
  }

  isConnected() {
    return Boolean(this.browser && this.browser.isConnected());
  }

  mainLiveLaunchBlockedError() {
    const err = new Error('CHROME_MAINLIVE_OWNED');
    err.code = 'CHROME_MAINLIVE_OWNED';
    err.blocked = true;
    err.deferred = true;
    return err;
  }

  /** Actual Chromium start. Tests replace this and never launch a real browser. */
  launchBrowserProcess(launchOpts) {
    return puppeteer.launch(launchOpts);
  }

  /**
   * Unexpected disconnect. Keep MainLive ownership until that task releases it.
   * The disconnected PID may be killed, but no replacement browser is launched here.
   */
  handleBrowserDisconnected() {
    const pid = this.browserPid;
    const mainLiveOwned = this.mainLiveOwnsBrowser();
    logger.warn('Puppeteer browser disconnected', {
      pid,
      mainLiveOwned,
      holds: [...this._holds],
    });
    this.browser = null;
    this.browserPid = null;
    this.pagesOpened = 0;
    this.drainPageWaitQueue();
    if (pid) {
      this._lastBrowserPid = pid;
      this.forceKillPid(pid);
    }
    if (mainLiveOwned) {
      logger.warn('MainLive hold kept after Chrome disconnect — replacement launch stays blocked', {
        holds: [...this._holds],
      });
    }
  }

  async launch() {
    this.assertBrowserTaskUsable();
    if (this._retired) {
      const err = new Error('CHROME_BROWSER_RETIRED');
      err.code = 'CHROME_BROWSER_RETIRED';
      throw err;
    }
    if (this.browser && this.browser.isConnected()) return this.browser;
    // MainLive owns the current task. Do not replace or kill that browser
    // until the hold is released or retirement is proven safe.
    if (this.mainLiveOwnsBrowser()) {
      logger.warn('Skip browser launch — MainLive still owns Chrome', {
        holds: [...this._holds],
        connected: Boolean(this.browser && this.browser.isConnected()),
      });
      throw this.mainLiveLaunchBlockedError();
    }
    if (this.launching) return this.launching;

    this.launching = (async () => {
      if (this.closing) {
        await this.closing.catch(() => {});
      }

      const candidates = [];
      const seen = new Set();
      for (const p of [this.executablePath, ...(this.chromeCandidates || [])]) {
        if (!p || seen.has(p) || !fileExists(p)) continue;
        seen.add(p);
        candidates.push(p);
      }
      candidates.sort((a, b) => rankChromePath(a) - rankChromePath(b));

      if (!candidates.length) {
        const hint =
          process.platform === 'win32'
            ? 'Install Google Chrome or set PUPPETEER_EXECUTABLE_PATH'
            : 'Install Google Chrome (not snap Chromium): wget https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb && sudo apt install ./google-chrome-stable_current_amd64.deb then set PUPPETEER_EXECUTABLE_PATH=/usr/bin/google-chrome-stable';
        throw new Error(
          `puppeteer-core requires a system browser executablePath. None found. ${hint}`
        );
      }

      // Kill leftovers before a new launch (orphans from previous OOM/crash).
      await this.killOrphanChromium();

      const viewport = this.lowMemory
        ? { width: 800, height: 600 }
        : { width: 1280, height: 720 };

      // 1GB-oriented Chromium flags (merged with buildChromeArgs baseline)
      const lowMemArgs = [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-features=IsolateOrigins,site-per-process',
        '--disable-extensions',
        '--disable-plugins',
        '--disable-images',
        '--memory-pressure-off',
        '--js-flags=--max-old-space-size=128',
      ];
      const args = [
        ...new Set([...buildChromeArgs(this.lowMemory), ...(this.lowMemory ? lowMemArgs : [])]),
      ];

      let lastErr = null;
      for (const exe of candidates) {
        this.executablePath = exe;
        logger.info('Launching Puppeteer browser (puppeteer-core)', {
          headless: this.headless,
          timeout: this.timeout,
          protocolTimeout: this.protocolTimeout,
          platform: process.platform,
          executablePath: exe,
          lowMemory: this.lowMemory,
          blockResources: this.blockResources,
          maxConcurrentPages: this.maxConcurrentPages,
          argCount: args.length,
        });

        const launchOpts = {
          executablePath: exe,
          headless: this.headless,
          args,
          defaultViewport: viewport,
          ignoreHTTPSErrors: true,
          timeout: Math.min(this.timeout, 20000),
          protocolTimeout: this.protocolTimeout,
        };

        try {
          const launchMs = Number(process.env.PUPPETEER_LAUNCH_TIMEOUT_MS || 20000);
          this.browser = await Promise.race([
            this.launchBrowserProcess(launchOpts),
            new Promise((_, reject) => {
              setTimeout(
                () =>
                  reject(new Error('Failed to launch the browser process: launch timeout')),
                launchMs
              );
            }),
          ]);
          if (!this.browser?.isConnected()) {
            throw new Error('Failed to launch the browser process: disconnected immediately');
          }
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const msg = String(err?.message || err || '');
          if (!isBrowserLaunchError(err) && !isBrowserLauncherError(err)) throw err;
          logger.warn('Chromium launch failed — trying next binary', {
            executablePath: exe,
            error: msg.split('\n')[0],
          });
        }
      }

      if (!this.browser) {
        throw lastErr || new Error('Failed to launch Chromium');
      }

      try {
        const proc = this.browser.process();
        this.browserPid = proc && proc.pid ? proc.pid : null;
      } catch {
        this.browserPid = null;
      }

      this.browser.on('disconnected', () => {
        this.handleBrowserDisconnected();
      });

      this.pagesOpened = 0;
      // Do not reset openPages — newPage() may already hold a slot.
      return this.browser;
    })();

    try {
      return await this.launching;
    } finally {
      this.launching = null;
    }
  }

  async restart({ force = false } = {}) {
    if (this.mainLiveOwnsBrowser()) {
      logger.warn('Skip browser restart — MainLive still owns Chrome', {
        holds: [...this._holds],
        connected: Boolean(this.browser && this.browser.isConnected()),
      });
      throw this.mainLiveLaunchBlockedError();
    }
    if (this._holds.size > 1) {
      logger.warn('Skip browser restart — Chrome is still owned', {
        holds: [...this._holds],
      });
      return this.browser;
    }
    if (!force && this.openPages > 0) {
      logger.warn('Skip browser restart — pages still open', {
        openPages: this.openPages,
      });
      return this.browser;
    }
    logger.info('Restarting Puppeteer browser', {
      openPages: this.openPages,
      pagesOpened: this.pagesOpened,
    });
    await this.close({ force: true });
    this._retired = false;
    return this.launch();
  }

  async ensureBrowser() {
    this.assertBrowserTaskUsable();
    if (!this.browser || !this.browser.isConnected()) {
      if (this.mainLiveOwnsBrowser()) {
        logger.warn('Skip browser ensure — MainLive still owns Chrome', {
          holds: [...this._holds],
          connected: false,
        });
        throw this.mainLiveLaunchBlockedError();
      }
      return this.launch();
    }
    // Recycle only when idle — never mid-scrape with open pages
    if (this.pagesOpened >= this.restartEvery && this.openPages === 0) {
      return this.restart({ force: true });
    }
    return this.browser;
  }

  async applyPageDefaults(page) {
    await page.setUserAgent(this.userAgent);
    await page.setExtraHTTPHeaders({
      'Accept-Language': 'en-US,en;q=0.9,vi;q=0.8,zh-CN;q=0.7',
    });
    await page.setDefaultNavigationTimeout(this.timeout);
    await page.setDefaultTimeout(this.timeout);
    await page.setCacheEnabled(false);

    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    if (this.blockResources) {
      await this.enableResourceBlocking(page);
    }
  }

  async enableResourceBlocking(page) {
    if (page.__resourceBlockingEnabled) return;
    try {
      await page.setRequestInterception(true);
    } catch (err) {
      logger.debug('Request interception failed', { error: err.message });
      return;
    }

    page.on('request', (request) => {
      try {
        const type = request.resourceType();
        const url = request.url();
        // Always allow m3u8 / streaming manifests even if typed as media/other
        if (/\.m3u8(\?|$)/i.test(url) || /application\/vnd\.apple\.mpegurl/i.test(url)) {
          request.continue().catch(() => {});
          return;
        }
        if (BLOCKED_RESOURCE_TYPES.has(type)) {
          request.abort().catch(() => {});
          return;
        }
        request.continue().catch(() => {});
      } catch {
        // ignore
      }
    });

    page.__resourceBlockingEnabled = true;
  }

  releaseSlotOnce(slot) {
    if (!slot || slot.held !== true) return false;
    slot.held = false;
    this.releasePageSlot(slot);
    return true;
  }

  async newPage() {
    this.assertBrowserTaskUsable();
    const slot = await this.acquirePageSlot();
    try {
      return await this._createConfiguredPage(slot);
    } catch (err) {
      this.releaseSlotOnce(slot);
      if (!isTargetClosedError(err) && !isProtocolTimeoutError(err)) {
        throw err;
      }
      logger.warn(
        isProtocolTimeoutError(err)
          ? 'Network.enable timed out — relaunching browser once'
          : 'Chromium target closed on newPage — relaunching once',
        { error: String(err.message || err).split('\n')[0] }
      );
      try {
        await this.relaunchOwnedBrowser();
        const retrySlot = await this.acquirePageSlot();
        try {
          return await this._createConfiguredPage(retrySlot);
        } catch (err2) {
          this.releaseSlotOnce(retrySlot);
          throw err2;
        }
      } catch (err2) {
        throw err2;
      }
    }
  }

  /** Authorized relaunch for the active exclusive task after the current browser died. */
  async relaunchOwnedBrowser() {
    if (!this.canRetireBrowser()) {
      const err = new Error('CHROME_OWNED_BY_ANOTHER_JOB');
      err.code = 'CHROME_OWNED_BY_ANOTHER_JOB';
      throw err;
    }
    await this.close({ force: true, retire: true });
    this._retired = false;
  }

  async _createConfiguredPage(slot = { held: true }) {
    let page = null;
    try {
      const browser = await this.ensureBrowser();
      if (!browser?.isConnected()) {
        throw new Error('Protocol error (Target.createTarget): Target closed');
      }
      this.assertBrowserTaskUsable();
      page = await browser.newPage();
      this.pagesOpened += 1;
      page.__slotHeld = true;
      page.__slot = slot;
      page.__taskOwner = this.pageOwner();
      page.__taskEpoch = this._taskEpoch;

      page.once('close', () => {
        if (page.__slotHeld) {
          page.__slotHeld = false;
          this.releaseSlotOnce(page.__slot || slot);
        }
      });

      await this.applyPageDefaults(page);
      return page;
    } catch (err) {
      if (page) {
        await this.safeClosePage(page);
      }
      throw err;
    }
  }

  /**
   * Create a page with network interception for m3u8 capture.
   * Compatible with resource blocking (m3u8 URLs are always allowed).
   */
  async newInterceptPage(m3u8Patterns = [/\.m3u8/i]) {
    const page = await this.newPage();
    const captured = [];

    const patterns = m3u8Patterns.map((p) =>
      p instanceof RegExp ? p : new RegExp(String(p), 'i')
    );

    const byRequestId = new Map();
    const pendingCookies = new Map();
    let cdp = null;

    const cookieFromEvent = (event) => {
      const { mergeCookieHeaders: mergeCookies } = require('../utils/streamHeaders');
      const headers = event?.headers || event?.request?.headers || {};
      let cookie = headers.cookie || headers.Cookie || '';
      const rows = Array.isArray(event?.associatedCookies) ? event.associatedCookies : [];
      const parts = [];
      for (const row of rows) {
        const name = row?.cookie?.name;
        if (!name) continue;
        if (Array.isArray(row.blockedReasons) && row.blockedReasons.length) continue;
        parts.push(`${name}=${row.cookie.value ?? ''}`);
      }
      return mergeCookies(cookie, parts.join('; '));
    };

    const attachCookie = (requestId, url, headers, event) => {
      const { mergeCookieHeaders: mergeCookies } = require('../utils/streamHeaders');
      const raw = headers || {};
      const fromEvent = event ? cookieFromEvent(event) : '';
      const incoming = mergeCookies(
        raw.cookie || raw.Cookie || '',
        fromEvent || (requestId ? pendingCookies.get(requestId) : '') || ''
      );
      const existing = requestId ? byRequestId.get(requestId) : null;
      if (existing) {
        if (incoming) {
          existing.headers.cookie = mergeCookies(existing.headers.cookie || existing.headers.Cookie, incoming);
        }
        return existing;
      }
      if (!url || !patterns.some((re) => re.test(url))) return null;
      if (/vd\.apisportpulse\.com|tvc-wc-2026/i.test(url)) return null;
      const item = {
        url,
        type: 'm3u8',
        headers: { ...raw },
        at: new Date().toISOString(),
        requestId: requestId || null,
      };
      if (incoming) item.headers.cookie = mergeCookies(item.headers.cookie || item.headers.Cookie, incoming);
      captured.push(item);
      if (requestId) byRequestId.set(requestId, item);
      return item;
    };

    try {
      cdp = await page.createCDPSession();
      await cdp.send('Network.enable');
      cdp.on('Network.requestWillBeSent', (event) => {
        const request = event.request || {};
        attachCookie(event.requestId, request.url, request.headers, event);
      });
      cdp.on('Network.requestWillBeSentExtraInfo', (event) => {
        const cookie = cookieFromEvent(event);
        if (!cookie) return;
        pendingCookies.set(event.requestId, cookie);
        const item = byRequestId.get(event.requestId);
        if (item) attachCookie(event.requestId, item.url, { cookie });
      });
      cdp.on('Network.responseReceivedExtraInfo', (event) => {
        const headers = event.headers || {};
        const setCookie = headers['set-cookie'] || headers['Set-Cookie'] || '';
        if (!setCookie) return;
        pendingCookies.set(
          event.requestId,
          [pendingCookies.get(event.requestId), setCookie].filter(Boolean).join('\n')
        );
        const item = byRequestId.get(event.requestId);
        if (item) attachCookie(event.requestId, item.url, { cookie: setCookie });
      });
    } catch (err) {
      logger.debug('CDP playlist cookie capture unavailable', { error: err.message });
      cdp = null;
    }

    const onRequest = (request) => {
      attachCookie(null, request.url(), request.headers());
    };

    const onResponse = async (response) => {
      try {
        const url = response.url();
        const headers = response.headers() || {};
        const contentType = String(headers['content-type'] || '');
        const looksHls =
          patterns.some((re) => re.test(url)) ||
          /mpegurl|x-mpegURL|vnd\.apple\.mpegurl/i.test(contentType);
        if (!looksHls) return;
        attachCookie(null, url, {
          'User-Agent': this.userAgent,
          Referer: page.url(),
          ...(headers['set-cookie'] ? { cookie: headers['set-cookie'] } : {}),
        });
      } catch {
        // ignore response parse errors
      }
    };

    page.on('request', onRequest);
    page.on('response', onResponse);

    page.__streamCapture = {
      captured,
      patterns,
      cdp,
      cleanup: () => {
        try {
          page.off('request', onRequest);
          page.off('response', onResponse);
        } catch {
          // page may already be closed
        }
        if (cdp) {
          cdp.detach().catch(() => {});
          cdp = null;
        }
      },
      getUniqueStreams() {
        const { mergeCookieHeaders: mergeCookies } = require('../utils/streamHeaders');
        const byUrl = new Map();
        for (const item of captured) {
          const key = String(item.url || '').split('?')[0].toLowerCase();
          if (!key) continue;
          const cookie = item.headers?.cookie || item.headers?.Cookie || '';
          const prev = byUrl.get(key);
          if (!prev) {
            byUrl.set(key, {
              ...item,
              headers: { ...(item.headers || {}) },
            });
            continue;
          }
          if (cookie) {
            prev.headers.cookie = mergeCookies(prev.headers.cookie || prev.headers.Cookie, cookie);
          }
          if (!prev.headers.Referer && !prev.headers.referer) {
            prev.headers.referer = item.headers?.referer || item.headers?.Referer || '';
          }
        }
        return [...byUrl.values()];
      },
    };

    return page;
  }

  async safeClosePage(page) {
    if (!page) return;
    try {
      if (page.__streamCapture?.cleanup) page.__streamCapture.cleanup();
    } catch {
      // ignore
    }
    try {
      if (!page.isClosed()) {
        await withChromeTimeout(page.close(), CHROME_PAGE_CLOSE_TIMEOUT_MS, 'CHROME_PAGE_CLOSE_TIMEOUT'); // close event releases the slot
      }
      if (page.__slotHeld) {
        page.__slotHeld = false;
        this.releaseSlotOnce(page.__slot);
      }
    } catch (err) {
      logger.debug('Page close failed', { error: err.message });
      if (page.__slotHeld) {
        page.__slotHeld = false;
        this.releaseSlotOnce(page.__slot);
      }
    }
  }

  forceKillPid(pid) {
    if (!pid) return;
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
      } else {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already dead
        }
        // Also try process group if Chromium was launched with its own group
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    } catch (err) {
      logger.debug('forceKillPid failed', { pid, error: err.message });
    }
  }

  /**
   * Kill only the PID we launched. Never pkill google-chrome --no-sandbox:
   * that matches the live Puppeteer browser and causes Target.createTarget: Target closed.
   */
  async killOrphanChromium() {
    if (this.browser && this.browser.isConnected()) return;
    if (this.browserPid) {
      this.forceKillPid(this.browserPid);
    }
  }

  /** Close temporary pages without shutting down a browser another task still needs. */
  async closeOpenPages(options = {}) {
    const owner = String(this.resolvePageOwner(options.owner || this.pageOwner()) || '').trim();
    if (!this.browser || !this.browser.isConnected()) {
      if (!owner || !this._holds.size || this.canCloseBrowser(owner)) this.drainPageWaitQueue();
      return;
    }
    let pages = null;
    let listTimedOut = false;
    try {
      pages = await withChromeTimeout(
        this.browser.pages(),
        CHROME_PAGE_LIST_TIMEOUT_MS,
        'CHROME_PAGE_LIST_TIMEOUT'
      );
    } catch (err) {
      pages = null;
      listTimedOut = String(err?.message || '') === 'CHROME_PAGE_LIST_TIMEOUT';
      logger.warn('Chrome page list failed — keeping openPages count', {
        openPages: this.openPages,
        error: err.message,
      });
    }
    if (!pages) {
      if (listTimedOut && this.canRetireBrowser()) {
        logger.warn('Chrome page list timed out — retiring browser', {
          openPages: this.openPages,
          owner: owner || null,
        });
        await this.close({ force: true, retire: true });
      }
      return;
    }
    for (const page of pages || []) {
      if (owner && page?.__taskOwner && page.__taskOwner !== owner) continue;
      // Untagged pages belong to the current holder. A finishing job must not
      // close them while another owner, including MainLive, still holds Chrome.
      if (owner && !page?.__taskOwner && (!this._holds.has(owner) || this._holds.size > 1)) continue;
      try {
        await withChromeTimeout(
          this.safeClosePage(page),
          CHROME_PAGE_CLOSE_TIMEOUT_MS,
          'CHROME_PAGE_CLOSE_TIMEOUT'
        );
      } catch (err) {
        logger.debug('Page close failed during extraction stop', { error: err.message });
      }
    }
    this.openPages = this._slots.size;
    logger.info('Chrome pages closed after extraction stop', {
      openPages: this.openPages,
      owner: owner || null,
    });
  }

  async closeIfIdle() {
    if (this.openPages > 0 || this.launching || this._holds.size > 0) {
      logger.info('Skip browser close — extraction still active', {
        openPages: this.openPages,
        holds: [...this._holds],
      });
      return false;
    }
    await this.close({ force: true });
    logger.info('Chrome closed — extraction queue idle');
    return true;
  }

  /**
   * Retire a browser whose exclusive task is no longer safe to keep.
   * The process is killed before a later task may launch a replacement.
   */
  async retireUnusableBrowser() {
    if (!this.canRetireBrowser()) {
      logger.warn('Skip browser retirement — active owner still using Chrome', {
        holds: [...this._holds],
      });
      return false;
    }
    this._retired = true;
    this._epoch += 1;
    await this.close({ force: true });
    const deadline = Date.now() + 5000;
    while (this.isBrowserProcessAlive() && Date.now() < deadline) {
      this.forceKillPid(this._lastBrowserPid || this.browserPid);
      await sleep(100);
    }
    return !this.isBrowserProcessAlive();
  }

  async close(options = {}) {
    const owner = String(options.owner || '').trim();
    const force = options.force === true;
    const retire = options.retire === true;
    if (!force && !retire && !this.canCloseBrowser()) {
      logger.info('Skip browser close — Chrome is still owned', {
        owner: owner || null,
        holds: [...this._holds],
      });
      return false;
    }
    if ((force || retire) && !this.canRetireBrowser() && options.allowSharedRetire !== true) {
      logger.info('Skip browser retirement — another owner still holds Chrome', {
        owner: owner || null,
        holds: [...this._holds],
      });
      return false;
    }
    if (this.closing) return this.closing;
    if (!this.browser && !this.browserPid) {
      await this.killOrphanChromium();
      return true;
    }

    this.closing = (async () => {
      const pid = this.browserPid;
      const browser = this.browser;
      this._lastBrowserPid = pid;
      this.browser = null;
      this.browserPid = null;
      this.pagesOpened = 0;
      this.drainPageWaitQueue();

      if (browser) {
        try {
          // Close leftover pages first to free renderer RAM faster
          const pages = await withChromeTimeout(
            browser.pages(),
            CHROME_PAGE_LIST_TIMEOUT_MS,
            'CHROME_PAGE_LIST_TIMEOUT'
          ).catch(() => []);
          await Promise.all(
            (pages || []).map((p) =>
              withChromeTimeout(p.close(), CHROME_PAGE_CLOSE_TIMEOUT_MS, 'CHROME_PAGE_CLOSE_TIMEOUT').catch(
                () => {}
              )
            )
          );
        } catch {
          // ignore
        }
        try {
          await withChromeTimeout(
            browser.close(),
            CHROME_BROWSER_CLOSE_TIMEOUT_MS,
            'CHROME_BROWSER_CLOSE_TIMEOUT'
          );
        } catch (err) {
          logger.warn('Browser close failed', { error: err.message });
          if (pid) this.forceKillPid(pid);
        }
      }

      // Ensure process is gone (OOM / hung Chromium)
      if (pid) {
        await sleep(300);
        try {
          process.kill(pid, 0); // throws if dead
          logger.warn('Chromium still alive after close — SIGKILL', { pid });
          this.forceKillPid(pid);
        } catch {
          // process already dead — good
        }
        if (!this.isBrowserProcessAlive()) this._lastBrowserPid = null;
      }

      await this.killOrphanChromium();
    })();

    try {
      await this.closing;
    } finally {
      this.closing = null;
    }
    return true;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Load the match page quickly, then wait briefly for player network idle.
 * networkidle0 is never used — ads keep sockets open and would burn the 1GB timeout.
 * A player-wait timeout is not a failure; extraction continues on the loaded DOM.
 */
async function gotoMatchPage(page, url, options = {}) {
  if (!page || page.isClosed()) {
    throw new Error('BROWSER_ERROR');
  }
  const waitUntil = options.waitUntil || 'domcontentloaded';
  const timeout = Number(options.timeout || 25000);
  const playerWaitUntil = options.playerWaitUntil || 'networkidle2';
  const playerWaitTimeoutMs = Number(options.playerWaitTimeoutMs || 8000);

  await page.goto(url, { waitUntil, timeout });

  if (page.isClosed()) throw new Error('BROWSER_ERROR');

  if (playerWaitUntil === 'networkidle2' || playerWaitUntil === 'networkidle0') {
    const concurrency = playerWaitUntil === 'networkidle0' ? 0 : 2;
    try {
      if (typeof page.waitForNetworkIdle === 'function') {
        await page.waitForNetworkIdle({
          idleTime: 500,
          timeout: playerWaitTimeoutMs,
          concurrency,
        });
      }
    } catch {
      // Player ads / websocket keep the page "busy" — DOM is still usable.
    }
  }

  try {
    await page.waitForSelector('iframe, video, #player, .player', {
      timeout: Math.min(4000, playerWaitTimeoutMs),
    });
  } catch {
    // Some pages inject the player after a click; continue to extract.
  }
}

/**
 * Process-wide Puppeteer task queue. Match URL discovery must never open
 * four browsers at once; default PUPPETEER_CONCURRENCY=1.
 */
class PuppeteerTaskQueue {
  constructor(concurrency = 1) {
    this.concurrency = Math.max(1, Number(concurrency) || 1);
    this.active = 0;
    this.maxActiveSeen = 0;
    this.pending = [];
    this.current = null;
    this._seq = 0;
  }

  run(fn) {
    return new Promise((resolve, reject) => {
      this.pending.push({
        id: ++this._seq,
        fn,
        resolve,
        reject,
        released: false,
        abandoned: false,
      });
      this.pump();
    });
  }

  release(job) {
    if (!job || job.released) return false;
    job.released = true;
    if (this.current === job) this.current = null;
    this.active = Math.max(0, this.active - 1);
    this.pump();
    return true;
  }

  /**
   * Release a hung slot only after the original browser process is confirmed dead.
   * The abandoned task may settle later, but it must not decrement the queue again.
   */
  abandonCurrent(reason = 'hung_task') {
    if (!this.current || this.current.released) return false;
    this.current.abandoned = true;
    this.current.abandonReason = reason;
    return this.release(this.current);
  }

  pump() {
    while (this.active < this.concurrency && this.pending.length) {
      const job = this.pending.shift();
      this.active += 1;
      this.current = job;
      this.maxActiveSeen = Math.max(this.maxActiveSeen, this.active);
      Promise.resolve()
        .then(() => job.fn())
        .then(
          (value) => {
            if (!job.abandoned) job.resolve(value);
          },
          (err) => {
            if (!job.abandoned) job.reject(err);
          }
        )
        .finally(() => {
          this.release(job);
        });
    }
  }
}

let globalPuppeteerQueue = null;

function puppeteerConcurrency() {
  const fromEnv = Number(process.env.PUPPETEER_CONCURRENCY);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return Math.floor(fromEnv);
  try {
    const { PUPPETEER_CONCURRENCY } = require('../utils/scraperConfig');
    return Math.max(1, Number(PUPPETEER_CONCURRENCY) || 1);
  } catch {
    return 1;
  }
}

function getGlobalPuppeteerQueue() {
  if (!globalPuppeteerQueue) {
    globalPuppeteerQueue = new PuppeteerTaskQueue(puppeteerConcurrency());
  }
  return globalPuppeteerQueue;
}

function runExclusivePuppeteerTask(fn, browser = null, owner = null) {
  return getGlobalPuppeteerQueue().run(async () => {
    if (browser && typeof browser.beginBrowserTask === 'function') {
      browser.beginBrowserTask(owner || browser._taskOwner || 'extract');
    }
    try {
      return await fn();
    } finally {
      if (browser && typeof browser.endBrowserTask === 'function') {
        browser.endBrowserTask(owner || 'extract');
      }
    }
  });
}

/**
 * After timeout cleanup fails, retire the browser and release the queue only
 * when the original process is confirmed unusable. A live process keeps the
 * queue blocked so a second Chrome session cannot overlap the hung task.
 */
async function recoverHungExclusiveTask(browser, work, { settleMs = 10000 } = {}) {
  const queue = getGlobalPuppeteerQueue();
  const canRetire =
    typeof browser?.canRetireBrowser === 'function'
      ? browser.canRetireBrowser()
      : typeof browser?.canCloseBrowser === 'function'
        ? browser.canCloseBrowser()
        : true;
  if (browser && !canRetire) {
    return { recovered: false, retired: false, abandoned: false, blocked: true };
  }
  let retired = false;
  if (browser && typeof browser.retireUnusableBrowser === 'function') {
    retired = await browser.retireUnusableBrowser();
  } else if (browser && typeof browser.close === 'function') {
    await browser.close({ force: true });
    retired = typeof browser.isBrowserProcessAlive === 'function' ? !browser.isBrowserProcessAlive() : true;
  }
  const tracked = Promise.resolve(work).then(
    () => true,
    () => true
  );
  try {
    await withTimeoutForRecovery(tracked, settleMs);
    return { recovered: true, retired, abandoned: false };
  } catch {
    const alive =
      browser && typeof browser.isBrowserProcessAlive === 'function'
        ? browser.isBrowserProcessAlive()
        : false;
    if (!retired || alive) {
      return { recovered: false, retired, abandoned: false, blocked: true };
    }
    const abandoned = queue.abandonCurrent('hung_after_browser_retire');
    return { recovered: abandoned, retired, abandoned, blocked: !abandoned };
  }
}

async function withTimeoutForRecovery(promise, ms) {
  let timer = null;
  try {
    await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('CHROME_RECOVERY_TIMEOUT')), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  PuppeteerManager,
  DEFAULT_UA,
  resolveChromePath,
  isBrowserLaunchError,
  isBrowserLauncherError,
  isTargetClosedError,
  isProtocolTimeoutError,
  resolveProtocolTimeoutMs,
  isSnapLauncher,
  LINUX_CHROMIUM_DEFAULT: LINUX_CHROMIUM_SNAP_WRAPPER,
  LINUX_CHROMIUM_SNAP_WRAPPER,
  lowMemoryMode,
  buildChromeArgs,
  puppeteerConcurrency,
  getGlobalPuppeteerQueue,
  runExclusivePuppeteerTask,
  recoverHungExclusiveTask,
  PuppeteerTaskQueue,
  gotoMatchPage,
};
