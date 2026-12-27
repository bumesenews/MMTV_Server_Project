const fs = require('fs');
const path = require('path');

/**
 * Automatic Match URL and stream URL discovery is limited to these two websites.
 * Admin Match URLs may also point at other websites.
 * Other streaming sources stay unused for discovery even if a remote sources.json still lists them.
 * Highlight and results feeds are separate and are not part of this allowlist.
 */
const MATCH_STREAM_SITES = Object.freeze([
  Object.freeze({
    name: 'cakhia',
    label: 'Cakhia',
    domain: 'https://cakhiazcl.tv/',
  }),
  Object.freeze({
    name: 'socolive',
    label: 'Socolive',
    domain: 'https://socolivezbc.tv/',
  }),
]);

const ALLOWED_MATCH_STREAM_NAMES = new Set(MATCH_STREAM_SITES.map((site) => site.name));
const OTHER_MATCH_URL_SOURCE = 'other';

/** Previous hosts for these two sources. Replaced on load so a stale config cannot keep the old site. */
const STALE_MATCH_STREAM_HOSTS = Object.freeze({
  cakhia: new Set(['cakhiapp.io', 'cakhiazaa.tv', 'cakhiaza.tv', 'cakhiaz.tv']),
  socolive: new Set(['socoliveza.tv', 'socolivepp.tv', 'socolivez.tv']),
});

const RETIRED_STREAMING_SOURCE_NAMES = Object.freeze([
  'xoilac',
  'phut',
  '90phut',
  'mitomtm',
  'mitom',
  'luongson',
  'yyzb',
]);

function normalizeSourceName(name) {
  return String(name || '')
    .trim()
    .toLowerCase();
}

function matchStreamSite(name) {
  const key = normalizeSourceName(name);
  return MATCH_STREAM_SITES.find((site) => site.name === key) || null;
}

function isAllowedMatchStreamSource(name) {
  return ALLOWED_MATCH_STREAM_NAMES.has(normalizeSourceName(name));
}

function isOtherMatchUrlSource(name) {
  const key = normalizeSourceName(name);
  return key === OTHER_MATCH_URL_SOURCE || key.startsWith(`${OTHER_MATCH_URL_SOURCE}:`);
}

function otherMatchUrlSourceName(url) {
  const host = hostOf(url);
  return host ? `${OTHER_MATCH_URL_SOURCE}:${host}` : OTHER_MATCH_URL_SOURCE;
}

function hostMatchesSite(pageHost, siteHost) {
  if (!pageHost || !siteHost) return false;
  return pageHost === siteHost || pageHost.endsWith(`.${siteHost}`) || siteHost.endsWith(`.${pageHost}`);
}

function currentMatchStreamHosts() {
  const hosts = {
    cakhia: new Set(),
    socolive: new Set(),
  };
  for (const site of MATCH_STREAM_SITES) {
    const host = hostOf(site.domain);
    if (host) hosts[site.name].add(host);
    for (const stale of STALE_MATCH_STREAM_HOSTS[site.name] || []) {
      hosts[site.name].add(stale);
    }
  }
  try {
    const file = path.resolve(
      process.cwd(),
      process.env.LOCAL_CONFIG_DIR || './config',
      'sources.json'
    );
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const source of doc.sources || []) {
      if (!isAllowedMatchStreamSource(source?.name)) continue;
      for (const domain of [].concat(source.domains || [], source.mirrorDomains || [])) {
        const host = hostOf(domain);
        if (host) hosts[normalizeSourceName(source.name)].add(host);
      }
    }
  } catch {
    // Default and stale hosts still identify Cakhia and Socolive.
  }
  return hosts;
}

function matchStreamSourceForHost(url) {
  const host = hostOf(url);
  if (!host) return '';
  const hosts = currentMatchStreamHosts();
  for (const site of MATCH_STREAM_SITES) {
    for (const siteHost of hosts[site.name] || []) {
      if (hostMatchesSite(host, siteHost)) return site.name;
    }
  }
  return '';
}

/**
 * Store a manual Match URL under Cakhia/Socolive when the host is one of those
 * sites. Any other http(s) page is stored as other:<host> so extract can use
 * the generic Axios-then-Chrome path.
 */
function resolveManualMatchUrlSource(source, url) {
  const raw = String(url || '').trim();
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid Match URL');
  }
  if (!/^https?:$/i.test(parsed.protocol)) {
    throw new Error('Invalid Match URL');
  }
  const hostSource = matchStreamSourceForHost(raw);
  if (hostSource) return hostSource;
  return otherMatchUrlSourceName(raw);
}

function isRetiredStreamingSourceName(name) {
  return RETIRED_STREAMING_SOURCE_NAMES.includes(normalizeSourceName(name));
}

function hostOf(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw.includes('://') ? raw : `https://${raw}`);
    return parsed.hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

function originOf(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw.includes('://') ? raw : `https://${raw}`);
    if (!/^https?:$/i.test(parsed.protocol)) return '';
    return `${parsed.protocol}//${parsed.host}/`;
  } catch {
    return '';
  }
}

function domainWithoutSlash(value) {
  const origin = originOf(value);
  return origin ? origin.replace(/\/$/, '') : '';
}

function currentStreamingDomain(source = {}) {
  return (Array.isArray(source.domains) && source.domains[0]) || source.paths?.home || '';
}

function shouldUseDefaultDomain(name, domain) {
  const host = hostOf(domain);
  if (!host) return true;
  const site = matchStreamSite(name);
  if (site && host === hostOf(site.domain)) return false;
  return STALE_MATCH_STREAM_HOSTS[normalizeSourceName(name)]?.has(host) === true;
}

function withStreamingDomain(source, domain) {
  const origin = originOf(domain);
  const stored = domainWithoutSlash(domain);
  if (!origin || !stored) return source;
  const next = {
    ...source,
    domains: [stored],
    notes: origin,
    playbackHeaders: {
      ...(source.playbackHeaders || {}),
      Referer: origin,
    },
  };
  if (next.headers && typeof next.headers === 'object') {
    next.headers = { ...next.headers, Referer: origin };
  }
  return next;
}

function applyAllowedStreamingSource(source) {
  const site = matchStreamSite(source?.name);
  if (!site) return null;
  let next = { ...source, name: site.name, type: source.type || 'streaming' };
  const domain = currentStreamingDomain(next);
  if (shouldUseDefaultDomain(site.name, domain)) {
    next = withStreamingDomain(next, site.domain);
  } else {
    next = withStreamingDomain(next, domain);
  }
  return next;
}

/**
 * Drop streaming sources that are not Cakhia or Socolive.
 * Keep fixtures, highlights, and results.
 * Move stale Cakhia/Socolive hosts onto the current two websites and keep Referer in sync.
 */
function applyMatchStreamAllowlist(sourcesDoc) {
  if (!sourcesDoc || typeof sourcesDoc !== 'object') {
    return { sources: [] };
  }
  const list = Array.isArray(sourcesDoc.sources) ? sourcesDoc.sources : [];
  const sources = [];
  for (const source of list) {
    if (!source || typeof source !== 'object') continue;
    if (source.type === 'streaming') {
      const next = applyAllowedStreamingSource(source);
      if (next) sources.push(next);
      continue;
    }
    sources.push(source);
  }
  return { ...sourcesDoc, sources };
}

function setMatchStreamDomains(sourcesDoc, domainsByName = {}) {
  const next = applyMatchStreamAllowlist(sourcesDoc);
  next.sources = next.sources.map((source) => {
    if (source?.type !== 'streaming') return source;
    const requested = domainsByName[source.name];
    if (!requested) return source;
    const origin = originOf(requested);
    if (!origin) {
      throw new Error(`${source.name} website must be an http(s) URL`);
    }
    return withStreamingDomain(source, origin);
  });
  return setFeedSiteDomains(next, domainsByName);
}

function replaceHostInSource(source, oldHost, newOrigin) {
  if (!source || !oldHost || !newOrigin) return source;
  const replace = (value) => {
    if (typeof value === 'string') {
      const hostPattern = oldHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const withScheme = new RegExp(`https?:\\/\\/(?:www\\.)?${hostPattern}(?=[:\\/?#]|$)`, 'gi');
      let next = value.replace(withScheme, newOrigin.replace(/\/$/, ''));
      const bare = new RegExp(`(^|[^A-Za-z0-9.-])(?:www\\.)?${hostPattern}(?=$|[^A-Za-z0-9.-])`, 'gi');
      return next.replace(bare, `$1${hostOf(newOrigin)}`);
    }
    if (Array.isArray(value)) return value.map(replace);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, item] of Object.entries(value)) out[key] = replace(item);
      return out;
    }
    return value;
  };
  return replace(source);
}

function pathOfUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw.includes('://') ? raw : `https://${raw}`);
    return parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
  } catch {
    return '';
  }
}

function withFeedDomain(source, requested) {
  const origin = originOf(requested);
  if (!origin) {
    throw new Error(`${source?.name || 'feed'} website must be an http(s) URL`);
  }
  const oldDomain =
    (Array.isArray(source.domains) && source.domains[0]) || source.paths?.page || source.paths?.list || '';
  const oldHost = hostOf(oldDomain);
  let next = oldHost ? replaceHostInSource(source, oldHost, origin) : { ...source };
  if (source.name === 'results' || source.type === 'results') {
    const requestedPath = pathOfUrl(requested);
    const keptPath = requestedPath || pathOfUrl(oldDomain) || '/kqbd/';
    const pagePath = keptPath.endsWith('/') ? keptPath : `${keptPath}/`;
    const page = `${origin.replace(/\/$/, '')}${pagePath}`;
    next = {
      ...next,
      domains: [page],
      paths: { ...(next.paths || {}), page },
    };
    return next;
  }
  next = {
    ...next,
    domains: [origin],
    notes: next.notes && String(next.notes).includes(hostOf(origin))
      ? next.notes
      : origin,
  };
  return next;
}

/** Update Highlight 2 and Results websites. These feeds are separate from Cakhia/Socolive streams. */
function setFeedSiteDomains(sourcesDoc, domainsByName = {}) {
  if (!sourcesDoc || typeof sourcesDoc !== 'object') return sourcesDoc;
  const list = Array.isArray(sourcesDoc.sources) ? sourcesDoc.sources : [];
  sourcesDoc.sources = list.map((source) => {
    if (!source || (source.name !== 'highlight2' && source.name !== 'results')) return source;
    const requested = domainsByName[source.name];
    if (!requested) return source;
    return withFeedDomain(source, requested);
  });
  return sourcesDoc;
}

function assertAllowedMatchStreamSource(name, { allowEmpty = false } = {}) {
  const key = normalizeSourceName(name);
  if (!key) {
    if (allowEmpty) return '';
    throw new Error('Match URL source must be cakhia or socolive');
  }
  if (!isAllowedMatchStreamSource(key)) {
    throw new Error('Match URL source must be cakhia or socolive');
  }
  return key;
}

function assertManualMatchUrlSource(name, { allowEmpty = false } = {}) {
  const key = normalizeSourceName(name);
  if (!key) {
    if (allowEmpty) return '';
    throw new Error('Match URL source is required');
  }
  if (isAllowedMatchStreamSource(key) || isOtherMatchUrlSource(key)) return key;
  throw new Error('Match URL source must be cakhia, socolive, or another website');
}

function listMatchStreamSourceNames() {
  return MATCH_STREAM_SITES.map((site) => site.name);
}

function withoutRetiredEntries(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const next = {};
  for (const [name, value] of Object.entries(record)) {
    if (!isRetiredStreamingSourceName(name)) next[name] = value;
  }
  return next;
}

function withoutRetiredSearch(search) {
  if (!search || typeof search !== 'object') return search;
  return {
    ...search,
    sources: withoutRetiredEntries(search.sources),
  };
}

/** Drop saved pages and streams that belong to retired streaming sites. */
function stripRetiredStreamingMatch(match) {
  if (!match || typeof match !== 'object') return match;
  const streams = Array.isArray(match.streams)
    ? match.streams.filter((stream) => !isRetiredStreamingSourceName(stream?.source))
    : match.streams;
  const matchUrlSource = isRetiredStreamingSourceName(match.matchUrlSource)
    ? null
    : match.matchUrlSource;
  const source = isRetiredStreamingSourceName(match.source) ? null : match.source;
  return {
    ...match,
    source,
    matchUrlSource,
    streams,
    sourcePages: withoutRetiredEntries(match.sourcePages),
    originalNames: withoutRetiredEntries(match.originalNames),
    streamAttempts: withoutRetiredEntries(match.streamAttempts),
    streamSearch: withoutRetiredSearch(match.streamSearch),
    matchUrlSearch: withoutRetiredSearch(match.matchUrlSearch),
  };
}

module.exports = {
  MATCH_STREAM_SITES,
  ALLOWED_MATCH_STREAM_NAMES,
  RETIRED_STREAMING_SOURCE_NAMES,
  OTHER_MATCH_URL_SOURCE,
  normalizeSourceName,
  matchStreamSite,
  isAllowedMatchStreamSource,
  isOtherMatchUrlSource,
  otherMatchUrlSourceName,
  matchStreamSourceForHost,
  resolveManualMatchUrlSource,
  isRetiredStreamingSourceName,
  applyMatchStreamAllowlist,
  setMatchStreamDomains,
  setFeedSiteDomains,
  assertAllowedMatchStreamSource,
  assertManualMatchUrlSource,
  listMatchStreamSourceNames,
  stripRetiredStreamingMatch,
  hostOf,
  originOf,
};
