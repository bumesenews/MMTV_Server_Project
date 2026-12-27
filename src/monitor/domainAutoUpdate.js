'use strict';

const fs = require('fs');
const path = require('path');

const PARKING_MARKERS = [
  'buy this domain',
  'domain is for sale',
  'this domain may be for sale',
  'parked domain',
  'sedoparking',
  'godaddy.com/park',
  'hugedomains.com',
  'dan.com/buy-domain',
];

function normalizeUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  return `https://${raw}`;
}

function hostKey(url) {
  try {
    const u = new URL(normalizeUrl(url));
    return u.hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return String(url || '')
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .split('/')[0]
      .toLowerCase();
  }
}

function originOf(url) {
  try {
    const u = new URL(normalizeUrl(url));
    return `${u.protocol}//${u.host}/`;
  } catch {
    return normalizeUrl(url);
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceHostInText(text, oldHost, newOrigin) {
  const raw = String(text || '');
  const oldKey = hostKey(oldHost);
  if (!raw || !oldKey) return raw;
  let nextOrigin;
  try {
    nextOrigin = new URL(originOf(newOrigin));
  } catch {
    return raw;
  }
  const hostPattern = escapeRegExp(oldKey);
  const withScheme = new RegExp(`https?:\\/\\/(?:www\\.)?${hostPattern}(?=[:\\/?#]|$)`, 'gi');
  let next = raw.replace(withScheme, `${nextOrigin.protocol}//${nextOrigin.host}`);
  const bare = new RegExp(`(^|[^A-Za-z0-9.-])(?:www\\.)?${hostPattern}(?=$|[^A-Za-z0-9.-])`, 'gi');
  next = next.replace(bare, `$1${nextOrigin.host}`);
  return next;
}

function rewriteValue(value, oldHost, newOrigin) {
  if (typeof value === 'string') return replaceHostInText(value, oldHost, newOrigin);
  if (Array.isArray(value)) return value.map((item) => rewriteValue(item, oldHost, newOrigin));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = rewriteValue(item, oldHost, newOrigin);
    }
    return out;
  }
  return value;
}

function sourceUsesHost(source, oldHost) {
  const key = hostKey(oldHost);
  if (!source || !key) return false;
  return JSON.stringify(source).toLowerCase().includes(key);
}

function rewriteSourcesDoc(doc, { oldDomain, newDomain }) {
  const oldHost = hostKey(oldDomain);
  const nextOrigin = originOf(newDomain);
  if (!doc || !Array.isArray(doc.sources) || !oldHost || !nextOrigin) {
    throw new Error('Cannot rewrite sources.json without a sources list and both domains');
  }
  if (hostKey(nextOrigin) === oldHost) {
    return { doc, changed: false, sources: [] };
  }

  const changed = [];
  const sources = doc.sources.map((source) => {
    if (!sourceUsesHost(source, oldHost)) return source;
    changed.push(source.name);
    return rewriteValue(source, oldHost, nextOrigin);
  });

  if (changed.length === 0) {
    return { doc, changed: false, sources: [] };
  }

  return {
    doc: {
      ...doc,
      updatedAt: new Date().toISOString(),
      sources,
    },
    changed: true,
    sources: changed,
  };
}

function extractSelectorTokens(source) {
  const tokens = [];
  const groups = source?.selectors && typeof source.selectors === 'object' ? source.selectors : {};
  for (const list of Object.values(groups)) {
    if (!Array.isArray(list)) continue;
    for (const selector of list) {
      const classes = String(selector || '').match(/\.([A-Za-z0-9_-]+)/g) || [];
      for (const cls of classes) tokens.push(cls.slice(1));
    }
  }
  return [...new Set(tokens)];
}

function looksLikeParkingPage(html) {
  const text = String(html || '').toLowerCase();
  return PARKING_MARKERS.some((marker) => text.includes(marker));
}

function verifySameSiteHtml(html, source) {
  const body = String(html || '');
  if (body.trim().length < 200) {
    return { ok: false, reason: 'empty_or_short' };
  }
  if (looksLikeParkingPage(body)) {
    return { ok: false, reason: 'parking_page' };
  }
  const tokens = extractSelectorTokens(source);
  if (tokens.length === 0) {
    return { ok: true, reason: 'no_selectors' };
  }
  const hit = tokens.find((token) => body.includes(token));
  if (!hit) {
    return { ok: false, reason: 'selectors_missing' };
  }
  return { ok: true, reason: `selector:${hit}` };
}

function readSourcesFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeSourcesFile(filePath, doc) {
  const { applyMatchStreamAllowlist } = require('../sources/matchStreamSites');
  const next = applyMatchStreamAllowlist(doc);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
  return next;
}

function autoUpdateEnabled(env = process.env) {
  return String(env.DOMAIN_AUTO_UPDATE || 'true').toLowerCase() !== 'false';
}

module.exports = {
  PARKING_MARKERS,
  normalizeUrl,
  hostKey,
  originOf,
  replaceHostInText,
  rewriteSourcesDoc,
  extractSelectorTokens,
  looksLikeParkingPage,
  verifySameSiteHtml,
  readSourcesFile,
  writeSourcesFile,
  autoUpdateEnabled,
};
