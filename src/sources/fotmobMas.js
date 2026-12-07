const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { logger } = require('../utils/logger');

/**
 * FotMob's public match API rejects unsigned calls (x-mas-rejected: missing)
 * and rejects a stale signature (x-mas-rejected: build-too-old). The site's
 * app bundle publishes the current signing values. Some datacenter responses
 * omit that script, so the last values parsed from the bundle are kept on disk
 * and these constants match the bundle published on 2026-12-07.
 */
const FALLBACK = {
  foo: 'production:f46f64c24dd1994c11127ab2e5ad6e008af4037f',
  buildTime: '1796652128807',
  secret: '47bca23b9fd6fe524a922caca21c4654f56cfac3be236b7742826117cabcd6f2',
};

const SIGN_CACHE = path.join(__dirname, '../../data/cache/fotmob-sign.json');
const HOME_URLS = ['https://www.fotmob.com/', 'https://www.fotmob.com/matches'];
const FOO_RE = /foo:"(production:[0-9a-f]+)",buildTime:"(\d+)"/;
const SECRET_RE = /JSON\.stringify\(n\)\}([0-9a-f]{32,})/;

let cached = null;
let clockSkewMs = 0;

function browserHeaders() {
  return {
    'User-Agent':
      process.env.USER_AGENT ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: 'text/html,application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: 'https://www.fotmob.com/',
  };
}

function signPath(path, params) {
  const body = {
    url: path,
    code: Date.now() + clockSkewMs,
    foo: params.foo,
    buildTime: params.buildTime,
  };
  const signature = crypto
    .createHash('md5')
    .update(`${JSON.stringify(body)}${params.secret}`)
    .digest('hex')
    .toUpperCase();
  return Buffer.from(JSON.stringify({ body, signature }), 'utf8').toString('base64');
}

function parseSignParams(source) {
  const text = String(source || '');
  const foo = FOO_RE.exec(text);
  const secret = SECRET_RE.exec(text);
  if (!foo || !secret) return null;
  return { foo: foo[1], buildTime: foo[2], secret: secret[1] };
}

function bundleUrlFromHtml(html) {
  const text = String(html || '')
    .replace(/\\u002F/gi, '/')
    .replace(/\\\//g, '/');
  const abs = text.match(
    /https:\/\/static\.fotmob\.com\/_next\/static\/chunks\/(?:pages\/)?_app-[a-z0-9]+\.js/
  );
  if (abs) return abs[0];
  const rel = text.match(/\/_next\/static\/chunks\/(?:pages\/)?_app-[a-z0-9]+\.js/);
  if (rel) return `https://static.fotmob.com${rel[0]}`;
  const hash = text.match(/_app-([a-z0-9]{8,})\.js/);
  if (hash) {
    return `https://static.fotmob.com/_next/static/chunks/pages/_app-${hash[1]}.js`;
  }
  return null;
}

function readSignCache() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SIGN_CACHE, 'utf8'));
    if (parsed && parsed.foo && parsed.buildTime && parsed.secret) {
      return {
        foo: String(parsed.foo),
        buildTime: String(parsed.buildTime),
        secret: String(parsed.secret),
      };
    }
  } catch {
    /* no saved params yet */
  }
  return null;
}

function writeSignCache(params) {
  try {
    fs.mkdirSync(path.dirname(SIGN_CACHE), { recursive: true });
    fs.writeFileSync(SIGN_CACHE, JSON.stringify(params));
  } catch (err) {
    logger.warn('FotMob sign params cache write failed', { error: err.message });
  }
}

async function loadSignParams(force = false) {
  if (cached && !force) return cached;
  try {
    let bundleUrl = null;
    let lastStatus = 0;
    for (const pageUrl of HOME_URLS) {
      const home = await axios.get(pageUrl, {
        timeout: 20000,
        headers: browserHeaders(),
        validateStatus: (status) => status < 500,
      });
      lastStatus = home.status;
      bundleUrl = bundleUrlFromHtml(home.data);
      if (bundleUrl) break;
    }
    if (!bundleUrl) {
      throw new Error(`FotMob app bundle not found (homepage HTTP ${lastStatus})`);
    }
    const js = await axios.get(bundleUrl, {
      timeout: 20000,
      headers: { ...browserHeaders(), Accept: '*/*' },
      validateStatus: (status) => status < 500,
    });
    if (js.status >= 400) {
      throw new Error(`FotMob app bundle HTTP ${js.status}`);
    }
    const parsed = parseSignParams(js.data);
    if (!parsed) throw new Error('FotMob sign params not found');
    cached = parsed;
    writeSignCache(parsed);
    return cached;
  } catch (err) {
    logger.warn('FotMob sign params refresh failed, using last known values', {
      error: err.message,
    });
    cached = cached || readSignCache() || { ...FALLBACK };
    return cached;
  }
}

async function masHeaders(path, { refresh = false } = {}) {
  const params = await loadSignParams(refresh);
  return { 'x-mas': signPath(path, params) };
}

function noteMasRejection(reason, dateHeader) {
  if (reason === 'code-expired') {
    const server = Date.parse(dateHeader || '');
    if (!Number.isNaN(server)) clockSkewMs = server - Date.now();
    return { retry: true, refresh: false };
  }
  if (
    !reason ||
    reason === 'missing' ||
    reason === 'bad-signature' ||
    reason === 'build-too-old'
  ) {
    cached = null;
    return { retry: true, refresh: true };
  }
  return { retry: false, refresh: false };
}

module.exports = {
  masHeaders,
  noteMasRejection,
  parseSignParams,
};
