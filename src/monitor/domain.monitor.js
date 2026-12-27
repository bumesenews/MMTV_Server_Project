const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { logger } = require('../utils/logger');
const { getTelegramService } = require('../services/telegram.service');
const { DEFAULT_UA } = require('../browser/puppeteerManager');
const {
  originOf,
  hostKey,
  rewriteSourcesDoc,
  verifySameSiteHtml,
  readSourcesFile,
  writeSourcesFile,
  autoUpdateEnabled,
} = require('./domainAutoUpdate');

const DEFAULT_STATE_PATH = path.resolve(
  process.cwd(),
  process.env.DOMAIN_CHECK_STATE_PATH || './data/domain-check-state.json'
);

/**
 * Periodic domain health checks for enabled streaming sources.
 *
 * - Probe configured primary domain every hour (DOMAIN_CHECK_CRON)
 * - Immediate Telegram if the site redirects to a new host
 * - After N consecutive failures: look for mirrors / variants, then alert down
 * - After a confirmed same-site move, rewrite local sources.json when DOMAIN_AUTO_UPDATE is on
 */
class DomainMonitor {
  constructor({ pipeline, telegram, env = process.env, statePath, sourcesPath } = {}) {
    this.pipeline = pipeline || null;
    this.env = env;
    this.telegram = telegram || getTelegramService(env);
    this.statePath = statePath || DEFAULT_STATE_PATH;
    this.sourcesPath =
      sourcesPath ||
      path.resolve(process.cwd(), env.LOCAL_CONFIG_DIR || './config', 'sources.json');
    this.failThreshold = Math.max(
      1,
      Number(env.DOMAIN_CHECK_FAIL_THRESHOLD || 1)
    );
    this.timeoutMs = Number(env.DOMAIN_CHECK_TIMEOUT_MS || 12000);
    this.state = this._loadState();
    this.running = false;
  }

  /**
   * Check all enabled streaming sources. Never throws to callers.
   */
  async checkAll() {
    if (this.running) {
      logger.debug('Domain check already running — skip');
      return { ok: false, reason: 'already_running' };
    }
    this.running = true;
    const results = [];

    try {
      const sources = await this._listEnabledStreamingSources();
      for (const source of sources) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const row = await this._checkSource(source);
          results.push(row);
        } catch (err) {
          logger.warn('Domain check source error (ignored)', {
            source: source.name,
            error: err.message,
          });
          results.push({
            source: source.name,
            ok: false,
            error: err.message,
          });
        }
      }
      this._saveState();
      return { ok: true, results };
    } catch (err) {
      logger.warn('Domain check cycle failed (ignored)', { error: err.message });
      return { ok: false, reason: err.message };
    } finally {
      this.running = false;
    }
  }

  async _listEnabledStreamingSources() {
    if (!this.pipeline?.configLoader) return [];

    const config = await this.pipeline.configLoader.load(true);
    let sourcesDoc = config.sources;
    if (this.pipeline.admin?.sources?.applyToSourcesDoc) {
      sourcesDoc = this.pipeline.admin.sources.applyToSourcesDoc(sourcesDoc);
    }

    const list = sourcesDoc?.sources || [];
    return list
      .filter((cfg) => cfg && cfg.enabled !== false)
      .filter((cfg) => cfg.type === 'streaming' || cfg.name === 'highlight2' || cfg.name === 'results')
      .filter((cfg) => {
        if (this.pipeline.admin?.sources?.isEnabled) {
          return this.pipeline.admin.sources.isEnabled(cfg.name);
        }
        return true;
      })
      .map((cfg) => {
        const domains = [
          ...(cfg.domains || []),
          ...(cfg.mirrorDomains || []),
        ].filter(Boolean);
        return {
          name: cfg.name,
          primary: domains[0] || cfg.paths?.page || null,
          domains,
          config: cfg,
        };
      })
      .filter((s) => s.name && s.primary);
  }

  async _checkSource(source) {
    const name = source.name;
    const primary = this._normalizeUrl(source.primary);
    const watchedHost = this._hostKey(primary);

    let st = this.state.sources[name] || {
      watchedDomain: primary,
      consecutiveFailures: 0,
      lastOkAt: null,
      lastFailAt: null,
      lastCheckAt: null,
      alertedChange: null,
      alertedDown: null,
    };

    // Admin updated configured domain → reset tracking; future checks use new domain
    if (this._hostKey(st.watchedDomain) !== watchedHost) {
      st = {
        ...st,
        watchedDomain: primary,
        consecutiveFailures: 0,
        alertedChange: null,
        alertedDown: null,
        lastCheckAt: null,
      };
    } else {
      st.watchedDomain = primary;
    }

    await this._retryPendingDomainAlert(name, st);

    const probe = await this._probeUrl(primary);
    st.lastCheckAt = new Date().toISOString();

    if (probe.reachable && this._sameSite(primary, probe.finalUrl || primary)) {
      st.consecutiveFailures = 0;
      st.lastOkAt = st.lastCheckAt;
      st.alertedDown = null;
      this.state.sources[name] = st;
      return {
        source: name,
        ok: true,
        domain: primary,
        status: probe.status,
      };
    }

    // Live but landed on a different host (common VN stream-site hops).
    if (probe.reachable && probe.finalUrl && !this._sameSite(primary, probe.finalUrl)) {
      const moved = this._originOf(probe.finalUrl) || probe.finalUrl;
      return this._recordDomainChange(name, st, primary, moved, source.config);
    }

    st.consecutiveFailures = Number(st.consecutiveFailures || 0) + 1;
    st.lastFailAt = st.lastCheckAt;
    this.state.sources[name] = st;

    if (st.consecutiveFailures < this.failThreshold) {
      logger.info('Domain check failed (waiting for threshold)', {
        source: name,
        domain: primary,
        failures: st.consecutiveFailures,
        threshold: this.failThreshold,
        error: probe.error || `http_${probe.status}`,
      });
      return {
        source: name,
        ok: false,
        pending: true,
        failures: st.consecutiveFailures,
        domain: primary,
      };
    }

    // Threshold reached — investigate redirects / new domain
    const discovery = await this._discoverNewDomain(source, primary, probe);

    if (discovery?.newDomain) {
      return this._recordDomainChange(name, st, primary, discovery.newDomain, source.config);
    }

    // Website down / unreachable — not a domain change
    const downKey = `${watchedHost}:${probe.error || probe.status || 'down'}`;
    if (st.alertedDown !== downKey) {
      try {
        await this.telegram.websiteError({
          source: name,
          website: this._displayHost(primary),
          error:
            probe.error ||
            (probe.status ? `HTTP ${probe.status}` : 'unreachable'),
          consecutiveFailures: st.consecutiveFailures,
        });
      } catch (err) {
        logger.warn('Telegram website-error alert failed (ignored)', {
          source: name,
          error: err.message,
        });
      }
      st.alertedDown = downKey;
    }

    this.state.sources[name] = st;
    return {
      source: name,
      ok: false,
      websiteError: true,
      domain: primary,
      error: probe.error || `http_${probe.status}`,
    };
  }

  /**
   * After repeated failures: follow redirects / try mirrors / URL variants.
   * Returns { newDomain } only when a different working host is found.
   */
  async _discoverNewDomain(source, primary, initialProbe) {
    const primaryHost = this._hostKey(primary);
    const candidates = [];

    if (initialProbe?.finalUrl && !this._sameSite(primary, initialProbe.finalUrl)) {
      candidates.push(initialProbe.finalUrl);
    }

    const redirectTarget = await this._readRedirectLocation(primary);
    if (redirectTarget) candidates.push(redirectTarget);

    for (const variant of this._urlVariants(primary)) {
      if (!this._sameSite(primary, variant)) candidates.push(variant);
    }

    for (const d of source.domains || []) {
      if (this._hostKey(d) !== primaryHost) {
        candidates.push(this._normalizeUrl(d));
      }
    }

    const seen = new Set();
    for (const raw of candidates) {
      const url = this._normalizeUrl(raw);
      const host = this._hostKey(url);
      if (!host || host === primaryHost || seen.has(host)) continue;
      seen.add(host);

      // eslint-disable-next-line no-await-in-loop
      const probe = await this._probeUrl(url);
      if (probe.reachable && this._sameSite(url, probe.finalUrl || url)) {
        const origin = this._originOf(probe.finalUrl || url);
        return { newDomain: origin || url, via: host };
      }
    }

    return null;
  }

  async _recordDomainChange(name, st, primary, newDomain, sourceConfig) {
    const oldHost = this._displayHost(primary);
    const newHost = this._displayHost(newDomain);
    const changeKey = `${oldHost}->${newHost}`;

    if (st.alertedChange === changeKey && st.autoUpdated === changeKey) {
      logger.debug('Domain change already handled — skip duplicate', {
        source: name,
        changeKey,
      });
      this.state.sources[name] = st;
      return {
        source: name,
        ok: false,
        domainChanged: true,
        duplicate: true,
        oldDomain: oldHost,
        newDomain: newHost,
        autoUpdated: true,
      };
    }

    const update = await this._maybeAutoUpdateDomain({
      name,
      sourceConfig,
      oldDomain: primary,
      newDomain,
    });

    const alreadyAlerted = update.updated
      ? st.alertedAuto === changeKey
      : st.alertedChange === changeKey;
    if (!alreadyAlerted) {
      const sent = await this._sendDomainChangeAlert({
        source: name,
        oldDomain: oldHost,
        newDomain: newHost,
        autoUpdated: update.updated,
        updatedSources: update.sources,
        reason: update.reason,
        changeKey,
      });
      if (sent) {
        st.alertedChange = changeKey;
        if (update.updated) st.alertedAuto = changeKey;
        st.pendingDomainAlert = null;
      } else {
        st.pendingDomainAlert = {
          source: name,
          oldDomain: oldHost,
          newDomain: newHost,
          autoUpdated: update.updated,
          updatedSources: update.sources,
          reason: update.reason,
          changeKey,
        };
      }
    }

    st.autoUpdated = update.updated ? changeKey : st.autoUpdated || null;
    st.consecutiveFailures = 0;
    if (update.updated) {
      st.watchedDomain = originOf(newDomain);
    }
    this.state.sources[name] = st;
    return {
      source: name,
      ok: update.updated,
      domainChanged: true,
      autoUpdated: update.updated,
      updatedSources: update.sources,
      reason: update.reason,
      oldDomain: oldHost,
      newDomain: newHost,
    };
  }

  _telegramSendOk(result) {
    if (result == null) return true;
    return result.ok !== false;
  }

  async _sendDomainChangeAlert(payload) {
    try {
      const result = await this.telegram.streamingDomainChanged({
        source: payload.source,
        oldDomain: payload.oldDomain,
        newDomain: payload.newDomain,
        autoUpdated: payload.autoUpdated,
        updatedSources: payload.updatedSources,
        reason: payload.reason,
      });
      if (this._telegramSendOk(result)) return true;
      logger.warn('Telegram domain-change alert was not sent', {
        source: payload.source,
        reason: result?.reason || 'send_failed',
      });
      return false;
    } catch (err) {
      logger.warn('Telegram domain-change alert failed (ignored)', {
        source: payload.source,
        error: err.message,
      });
      return false;
    }
  }

  async _retryPendingDomainAlert(name, st) {
    const pending = st?.pendingDomainAlert;
    if (!pending) return;
    const sent = await this._sendDomainChangeAlert(pending);
    if (!sent) return;
    st.alertedChange = pending.changeKey;
    if (pending.autoUpdated) st.alertedAuto = pending.changeKey;
    st.pendingDomainAlert = null;
    this.state.sources[name] = st;
  }

  async _maybeAutoUpdateDomain({ name, sourceConfig, oldDomain, newDomain }) {
    if (!autoUpdateEnabled(this.env)) {
      return { updated: false, sources: [], reason: 'auto_update_disabled' };
    }

    const verified = await this._verifyNewDomain(newDomain, sourceConfig);
    if (!verified.ok) {
      logger.warn('Domain auto-update skipped; new host did not look like the same site', {
        source: name,
        newDomain,
        reason: verified.reason,
      });
      return { updated: false, sources: [], reason: verified.reason };
    }

    try {
      const current = readSourcesFile(this.sourcesPath);
      const rewritten = rewriteSourcesDoc(current, { oldDomain, newDomain });
      if (!rewritten.changed) {
        return { updated: false, sources: [], reason: 'no_matching_host' };
      }
      writeSourcesFile(this.sourcesPath, rewritten.doc);
      if (this.pipeline?.configLoader?.load) {
        await this.pipeline.configLoader.load(true);
      }
      if (this.pipeline?.admin?.config?.saveSourcesConfig) {
        try {
          await this.pipeline.admin.config.saveSourcesConfig(rewritten.doc, {
            actor: 'domain-monitor',
            message: `chore: auto-update stream domain ${hostKey(oldDomain)} -> ${hostKey(newDomain)}`,
          });
        } catch (err) {
          logger.warn('Domain auto-update saved locally but GitHub sync failed', {
            source: name,
            error: err.message,
          });
        }
      }
      logger.info('Domain auto-updated in sources.json', {
        source: name,
        oldDomain,
        newDomain: originOf(newDomain),
        sources: rewritten.sources,
      });
      return { updated: true, sources: rewritten.sources, reason: verified.reason };
    } catch (err) {
      logger.warn('Domain auto-update failed', {
        source: name,
        error: err.message,
      });
      return { updated: false, sources: [], reason: err.message };
    }
  }

  async _verifyNewDomain(newDomain, sourceConfig) {
    const page = await this._probeUrl(newDomain);
    if (!page.reachable) {
      return { ok: false, reason: page.error || 'unreachable' };
    }
    if (page.finalUrl && hostKey(page.finalUrl) !== hostKey(newDomain)) {
      return { ok: false, reason: 'redirected_again' };
    }
    return verifySameSiteHtml(page.body || '', sourceConfig || {});
  }

  async _probeUrl(url) {
    const target = this._normalizeUrl(url);
    try {
      const res = await axios.get(target, {
        timeout: this.timeoutMs,
        maxRedirects: 5,
        validateStatus: () => true,
        headers: {
          'User-Agent': this.env.USER_AGENT || DEFAULT_UA,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        },
        maxContentLength: 256 * 1024,
        maxBodyLength: 256 * 1024,
        responseType: 'text',
      });

      const finalUrl =
        res.request?.res?.responseUrl ||
        res.request?.responseURL ||
        res.config?.url ||
        target;

      const reachable = Number.isFinite(res.status);
      const healthy = reachable && res.status > 0 && res.status < 500;

      return {
        reachable: healthy,
        status: res.status,
        finalUrl,
        body: typeof res.data === 'string' ? res.data : '',
        error: healthy ? null : `http_${res.status}`,
      };
    } catch (err) {
      return {
        reachable: false,
        status: err.response?.status || null,
        finalUrl: null,
        body: '',
        error: err.code || err.message || 'request_failed',
      };
    }
  }

  async _readRedirectLocation(url) {
    const target = this._normalizeUrl(url);
    try {
      const res = await axios.get(target, {
        timeout: this.timeoutMs,
        maxRedirects: 0,
        validateStatus: (s) => s >= 200 && s < 400,
        headers: {
          'User-Agent': this.env.USER_AGENT || DEFAULT_UA,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        },
        maxContentLength: 64 * 1024,
        responseType: 'text',
      });
      const loc = res.headers?.location;
      if (loc) return new URL(loc, target).toString();
    } catch (err) {
      const loc = err.response?.headers?.location;
      if (loc) {
        try {
          return new URL(loc, target).toString();
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  _urlVariants(url) {
    const out = [];
    try {
      const u = new URL(this._normalizeUrl(url));
      const host = u.hostname;
      const bare = host.replace(/^www\./i, '');
      const withWww = host.startsWith('www.') ? host : `www.${bare}`;
      for (const scheme of ['https:', 'http:']) {
        out.push(`${scheme}//${bare}/`);
        out.push(`${scheme}//${withWww}/`);
      }
    } catch {
      // ignore
    }
    return out;
  }

  _normalizeUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    return `https://${raw}`;
  }

  _hostKey(url) {
    try {
      const u = new URL(this._normalizeUrl(url));
      return u.hostname.replace(/^www\./i, '').toLowerCase();
    } catch {
      return String(url || '')
        .replace(/^https?:\/\//i, '')
        .replace(/^www\./i, '')
        .split('/')[0]
        .toLowerCase();
    }
  }

  _displayHost(url) {
    try {
      const u = new URL(this._normalizeUrl(url));
      return u.host || u.hostname;
    } catch {
      return this._hostKey(url) || String(url || '');
    }
  }

  _originOf(url) {
    try {
      const u = new URL(this._normalizeUrl(url));
      return `${u.protocol}//${u.host}/`;
    } catch {
      return this._normalizeUrl(url);
    }
  }

  _sameSite(a, b) {
    return this._hostKey(a) === this._hostKey(b);
  }

  _loadState() {
    try {
      if (!fs.existsSync(this.statePath)) return { sources: {} };
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      return { sources: raw.sources || {} };
    } catch {
      return { sources: {} };
    }
  }

  _saveState() {
    try {
      const dir = path.dirname(this.statePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, this.statePath);
    } catch (err) {
      logger.debug('Domain check state save failed', { error: err.message });
    }
  }
}

module.exports = { DomainMonitor };
