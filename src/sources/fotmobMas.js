const crypto = require('crypto');
const axios = require('axios');
const { logger } = require('../utils/logger');

/**
 * FotMob's public match API rejects unsigned calls (x-mas-rejected: missing).
 * The site's own app bundle publishes the current signing values.
 */
const FALLBACK = {
  foo: 'production:b0e1f72a09a72f62775dbae051b3550e1dd4c063',
  buildTime: '1796218316646',
  secret: '8283478e2c944ad8938a50b755314d1dc065a56f9ec176dbfbe50abcc04d5de9',
};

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

async function loadSignParams(force = false) {
  if (cached && !force) return cached;
  try {
    const home = await axios.get('https://www.fotmob.com/', {
      timeout: 20000,
      headers: browserHeaders(),
    });
    const html = String(home.data || '');
    const bundle =
      html.match(
        /https:\/\/static\.fotmob\.com\/_next\/static\/chunks\/pages\/_app-[a-z0-9]+\.js/
      ) || html.match(/\/_next\/static\/chunks\/pages\/_app-[a-z0-9]+\.js/);
    if (!bundle) throw new Error('FotMob app bundle not found');
    const bundleUrl = bundle[0].startsWith('http')
      ? bundle[0]
      : `https://static.fotmob.com${bundle[0]}`;
    const js = await axios.get(bundleUrl, {
      timeout: 20000,
      headers: { ...browserHeaders(), Accept: '*/*' },
    });
    const parsed = parseSignParams(js.data);
    if (!parsed) throw new Error('FotMob sign params not found');
    cached = parsed;
    return cached;
  } catch (err) {
    logger.warn('FotMob sign params refresh failed, using last known values', {
      error: err.message,
    });
    cached = cached || { ...FALLBACK };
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
