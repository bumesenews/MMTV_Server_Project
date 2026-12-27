const { DEFAULT_UA } = require('../browser/puppeteerManager');

const PLAYBACK_UA_MOBILE =
  'Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

const PLAYBACK_HEADER_NAMES = new Set([
  'User-Agent',
  'Referer',
  'Origin',
  'Cookie',
  'Accept',
]);

const CANONICAL_HEADER_NAMES = {
  'user-agent': 'User-Agent',
  referer: 'Referer',
  origin: 'Origin',
  cookie: 'Cookie',
  accept: 'Accept',
};

const SENSITIVE_HEADER_RE = /cookie|auth|token|set-cookie|authorization|api[-_]?key/i;

function canonicalizeHeaderName(name) {
  const key = String(name || '').toLowerCase();
  return CANONICAL_HEADER_NAMES[key] || name;
}

function isBlank(value) {
  return value == null || String(value).trim() === '';
}

function pickPlaybackHeaders(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw)) {
    const name = canonicalizeHeaderName(key);
    if (!PLAYBACK_HEADER_NAMES.has(name)) continue;
    if (isBlank(value)) continue;
    out[name] = String(value);
  }
  return out;
}

function originFromUrl(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function playlistIdentity(url) {
  try {
    const parsed = new URL(String(url || '').trim());
    return `${parsed.origin}${parsed.pathname}`.toLowerCase();
  } catch {
    return String(url || '').split('?')[0].toLowerCase();
  }
}

/**
 * Cookie header the browser would send to targetUrl.
 * Puppeteer request.headers() omits Cookie, so playback uses page.cookies().
 */
function cookieHeaderForUrl(cookies, targetUrl) {
  let target;
  try {
    target = new URL(String(targetUrl || '').trim());
  } catch {
    return '';
  }
  const host = target.hostname.toLowerCase();
  const path = target.pathname || '/';
  const secure = target.protocol === 'https:';
  const pairs = [];
  const seen = new Set();
  for (const cookie of cookies || []) {
    const name = String(cookie?.name || '').trim();
    const value = cookie?.value == null ? '' : String(cookie.value);
    if (!name || !value) continue;
    const domain = String(cookie.domain || '').replace(/^\./, '').toLowerCase();
    if (domain && host !== domain && !host.endsWith(`.${domain}`)) continue;
    if (cookie.secure && !secure) continue;
    const cookiePath = String(cookie.path || '/') || '/';
    const pathOk =
      cookiePath === '/' ||
      path === cookiePath ||
      path.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`);
    if (!pathOk) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    pairs.push(`${name}=${value}`);
  }
  return pairs.join('; ');
}

const COOKIE_ATTRIBUTE_NAMES = new Set([
  'path',
  'domain',
  'secure',
  'httponly',
  'expires',
  'max-age',
  'samesite',
  'priority',
  'partitioned',
]);

/**
 * Turn a Cookie or Set-Cookie header into `name=value; name2=value2`.
 * Set-Cookie attributes (Path, HttpOnly, …) are not playback cookies.
 */
function normalizeCookieHeader(raw) {
  const text = Array.isArray(raw) ? raw.filter(Boolean).join('\n') : String(raw || '');
  if (!text.trim()) return '';
  const chunks = text.split(/\r?\n|,\s*(?=[^;,\s]+=)/);
  const pairs = [];
  const seen = new Set();
  for (const chunk of chunks) {
    for (const part of chunk.split(';')) {
      const piece = part.trim();
      if (!piece) continue;
      const eq = piece.indexOf('=');
      if (eq <= 0) continue;
      const name = piece.slice(0, eq).trim();
      const value = piece.slice(eq + 1).trim();
      if (!name || !value || COOKIE_ATTRIBUTE_NAMES.has(name.toLowerCase())) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      pairs.push(`${name}=${value}`);
    }
  }
  return pairs.join('; ');
}

function mergeCookieHeaders(primary, extra) {
  const first = normalizeCookieHeader(primary);
  const second = normalizeCookieHeader(extra);
  if (!first) return second;
  if (!second) return first;
  return normalizeCookieHeader(`${first}; ${second}`);
}

/**
 * Playback Cookie for a saved stream.
 * The playlist request wins. The browser jar and the player document.cookie fill gaps.
 */
function combinePlaybackCookies({ requestCookie = '', cookies, urls, documentCookie = '' } = {}) {
  let header = normalizeCookieHeader(requestCookie);
  header = mergeCookieHeaders(header, cookieHeaderForPlayback(cookies, urls));
  header = mergeCookieHeaders(header, documentCookie);
  return header;
}

/** Site cookies plus playlist-host cookies. The app sends this on every segment. */
function cookieHeaderForPlayback(cookies, urls) {
  const pairs = [];
  const seen = new Set();
  for (const url of urls || []) {
    const header = cookieHeaderForUrl(cookies, url);
    for (const part of header.split(';')) {
      const piece = part.trim();
      if (!piece) continue;
      const name = piece.slice(0, piece.indexOf('='));
      if (!name || seen.has(name)) continue;
      seen.add(name);
      pairs.push(piece);
    }
  }
  return pairs.join('; ');
}

/**
 * Headers copied from the browser playlist request.
 * These are the Referer, User-Agent, Origin, and Cookie a manual entry uses.
 */
function applyBrowserPlaybackHeaders(headers, {
  requestHeaders,
  cookies,
  pageUrl = '',
  streamUrl = '',
  frameUrls = [],
  documentCookie = '',
} = {}) {
  const next = pickPlaybackHeaders(headers);
  const captured = pickPlaybackHeaders(requestHeaders);
  if (captured['User-Agent']) next['User-Agent'] = captured['User-Agent'];
  if (captured.Referer) next.Referer = captured.Referer;
  if (captured.Origin) next.Origin = captured.Origin;
  const requestCookie = normalizeCookieHeader(captured.Cookie);
  const playbackCookie = combinePlaybackCookies({
    requestCookie,
    cookies,
    urls: [streamUrl, next.Referer, pageUrl, ...frameUrls],
    documentCookie,
  });
  if (playbackCookie) next.Cookie = playbackCookie;
  if (!next['User-Agent']) next['User-Agent'] = process.env.USER_AGENT || DEFAULT_UA;
  if (!next.Referer && pageUrl) next.Referer = String(pageUrl);
  if (!next.Origin && next.Referer) {
    const origin = originFromUrl(next.Referer);
    if (origin) next.Origin = origin;
  }
  return next;
}

function originReferer(url) {
  const origin = originFromUrl(url);
  return origin ? `${origin}/` : '';
}

/**
 * Cakhia list_stream players sit on hexvaridstreamnode; the HLS CDN
 * (domaincdn / domainkqt) 403s when Referer is the public site homepage.
 */
const CAKHIA_PLAYER_REFERER = 'https://ck.hexvaridstreamnode.com/';
const SOCO_PLAYER_REFERER = 'https://soco.textliveupdaterz.com/';

const CDN_PLAYER_REFERERS = [
  { host: /(?:^|\.)(?:domaincdn|domainkqt)\.cc$/i, referer: CAKHIA_PLAYER_REFERER },
  { host: /(?:^|\.)xl365\./i, referer: CAKHIA_PLAYER_REFERER },
  { host: /livecdn\.tv$/i, referer: CAKHIA_PLAYER_REFERER },
  { host: /livefeedtextbox\.com$/i, referer: SOCO_PLAYER_REFERER },
  { host: /edgevaultmedia\.com$/i, referer: SOCO_PLAYER_REFERER },
  // EC2 logs: channel m3u8 on this host 403s unless Referer/Origin are the CDN itself.
  { host: /quickscoreboardz\.com$/i, referer: 'SELF' },
];

const GENERIC_PLAYER_REFERERS = [CAKHIA_PLAYER_REFERER, SOCO_PLAYER_REFERER];

function inferPlayerReferer(streamUrl) {
  try {
    const url = String(streamUrl || '');
    const host = new URL(url).hostname;
    const hit = CDN_PLAYER_REFERERS.find((row) => row.host.test(host));
    if (!hit) return '';
    if (hit.referer === 'SELF') return originReferer(url);
    return hit.referer;
  } catch {
    return '';
  }
}

function sourcePublicHosts(sourceConfig = {}, matchPageUrl = '') {
  const hosts = new Set();
  const add = (value) => {
    try {
      const host = new URL(value).hostname;
      if (host) hosts.add(host.toLowerCase());
    } catch {
      // ignore
    }
  };
  for (const domain of [].concat(sourceConfig.domains || [], sourceConfig.mirrorDomains || [])) {
    add(domain);
  }
  if (matchPageUrl) add(matchPageUrl);
  return hosts;
}

function isPublicHomepageReferer(value, sourceConfig = {}, matchPageUrl = '') {
  const raw = String(value || '').trim();
  if (!raw) return false;
  try {
    return sourcePublicHosts(sourceConfig, matchPageUrl).has(new URL(raw).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function defaultPlayerReferer(sourceConfig = {}) {
  const name = String(sourceConfig.name || '').toLowerCase();
  if (/soco/.test(name)) return SOCO_PLAYER_REFERER;
  return CAKHIA_PLAYER_REFERER;
}

function sourceSiteHosts(sourceConfig = {}) {
  const hosts = new Set();
  const add = (value) => {
    try {
      const host = new URL(value).hostname;
      if (host) hosts.add(host.toLowerCase());
    } catch {
      // ignore
    }
  };
  add(sourcePlaybackHeaders(sourceConfig).Referer);
  for (const domain of [].concat(sourceConfig.domains || [], sourceConfig.mirrorDomains || [])) {
    add(domain);
  }
  return hosts;
}

function isSiteReferer(value, sourceConfig = {}, matchPageUrl = '') {
  const raw = String(value || '').trim();
  if (!raw) return false;
  if (matchPageUrl && raw === String(matchPageUrl)) return true;
  try {
    return sourceSiteHosts(sourceConfig).has(new URL(raw).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function sourceDomainReferer(sourceConfig = {}) {
  const domain = Array.isArray(sourceConfig.domains) ? sourceConfig.domains[0] : '';
  if (!domain) return '';
  try {
    const parsed = new URL(domain);
    return `${parsed.origin}/`;
  } catch {
    return String(domain);
  }
}

/**
 * Source playback headers. Prefer dedicated playbackHeaders; otherwise reuse
 * existing source.headers for playback-relevant keys only.
 */
function sourcePlaybackHeaders(sourceConfig = {}) {
  const playback = pickPlaybackHeaders(sourceConfig.playbackHeaders);
  if (Object.keys(playback).length) return playback;
  return pickPlaybackHeaders(sourceConfig.headers);
}

function isDefaultUserAgent(ua) {
  const value = String(ua || '');
  if (!value) return true;
  if (value === DEFAULT_UA) return true;
  if (process.env.USER_AGENT && value === process.env.USER_AGENT) return true;
  return false;
}

function globalDefaultHeaders() {
  return {
    Accept: '*/*',
    'User-Agent': process.env.USER_AGENT || DEFAULT_UA,
  };
}

/**
 * Merge playback headers:
 *   stream-specific → source-specific → global/default
 *
 * Guessed match-page Referer / default desktop UA do not override configured
 * source playback headers. A distinct captured Referer (embed/CDN) does.
 */
function mergePlaybackHeaders({
  streamHeaders,
  sourceConfig = {},
  matchPageUrl = '',
  streamUrl = '',
} = {}) {
  const merged = { ...globalDefaultHeaders() };
  if (matchPageUrl) merged.Referer = String(matchPageUrl);

  const source = sourcePlaybackHeaders(sourceConfig);
  Object.assign(merged, source);

  const inferred = inferPlayerReferer(streamUrl);
  if (inferred) merged.Referer = inferred;

  const stream = pickPlaybackHeaders(streamHeaders);
  for (const [name, value] of Object.entries(stream)) {
    if (isBlank(value)) continue;
    if (name === 'User-Agent' && source['User-Agent'] && isDefaultUserAgent(value)) {
      continue;
    }
    if (name === 'Referer' && isSiteReferer(value, sourceConfig, matchPageUrl)) {
      continue;
    }
    merged[name] = value;
  }

  // Off-site HLS 403s when Referer is the public homepage.
  if (streamUrl && isPublicHomepageReferer(merged.Referer, sourceConfig, matchPageUrl)) {
    let streamHost = '';
    try {
      streamHost = new URL(streamUrl).hostname.toLowerCase();
    } catch {
      streamHost = '';
    }
    if (streamHost && !sourcePublicHosts(sourceConfig, matchPageUrl).has(streamHost)) {
      merged.Referer = inferred || defaultPlayerReferer(sourceConfig);
    }
  }

  if (merged.Referer && isBlank(merged.Origin)) {
    const origin = originFromUrl(merged.Referer);
    if (origin) merged.Origin = origin;
  }

  return merged;
}

function sourceOnlyPlaybackHeaders(sourceConfig = {}, matchPageUrl = '') {
  return mergePlaybackHeaders({
    streamHeaders: {},
    sourceConfig,
    matchPageUrl: sourcePlaybackHeaders(sourceConfig).Referer || matchPageUrl,
  });
}

function playbackHeadersForClient(headers) {
  const picked = pickPlaybackHeaders(headers);
  delete picked.Accept;
  return picked;
}

function headerPresence(headers, name) {
  const value = headers?.[name];
  return isBlank(value) ? 'none' : 'configured';
}

function redactHeadersForLog(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (SENSITIVE_HEADER_RE.test(key) || SENSITIVE_HEADER_RE.test(String(value || ''))) {
      out[key] = isBlank(value) ? 'none' : 'configured';
      continue;
    }
    if (['User-Agent', 'Referer', 'Origin'].includes(canonicalizeHeaderName(key))) {
      out[key] = isBlank(value) ? 'none' : 'configured';
      continue;
    }
    out[key] = isBlank(value) ? 'none' : 'configured';
  }
  return out;
}

function headersEqual(a, b) {
  const left = pickPlaybackHeaders(a);
  const right = pickPlaybackHeaders(b);
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (String(left[key] || '') !== String(right[key] || '')) return false;
  }
  return true;
}

function containsSensitive(value) {
  return SENSITIVE_HEADER_RE.test(String(value || ''));
}

/**
 * Manual admin streams store User-Agent, Referer, and Cookie, but Origin was
 * omitted unless the admin typed it. Players need Origin next to Referer.
 * Keep a typed Origin. When it is blank, use the Referer origin.
 */
/**
 * Browser reuse still waits for a captured Cookie, or a finished header pass.
 * Flutter publishing uses source-specific rules and does not treat Cookie as
 * universally mandatory.
 */
function playbackHeadersCaptured(stream) {
  const headers = fillOriginFromReferer(
    pickPlaybackHeaders(stream?.streamHeaders || stream?.headers || {})
  );
  if (!headers.Referer || !headers['User-Agent'] || !headers.Origin) return false;
  if (headers.Cookie) return true;
  return stream?.keepPlaybackHeaders === true;
}

const SOURCE_PLAYBACK_RULES = {
  default: { referer: true, userAgent: true, origin: true, cookie: false },
};

function sourceNameOf(stream, sourceConfig) {
  return String(stream?.source || sourceConfig?.name || '')
    .trim()
    .toLowerCase();
}

/**
 * Source-specific playback rules.
 * Cookie is required only when the source or stream says so, or when that
 * source's configured playback headers already include a Cookie.
 */
function playbackHeaderRules(stream, sourceConfig = {}) {
  const source = sourceNameOf(stream, sourceConfig);
  const configured = SOURCE_PLAYBACK_RULES[source] || SOURCE_PLAYBACK_RULES.default;
  const configuredCookie = Boolean(
    pickPlaybackHeaders(sourceConfig.playbackHeaders).Cookie ||
      pickPlaybackHeaders(sourceConfig.headers).Cookie
  );
  const cookieRequired =
    stream?.cookieRequired === true ||
    sourceConfig.cookieRequired === true ||
    configured.cookie === true ||
    configuredCookie;
  return {
    referer: configured.referer !== false,
    userAgent: configured.userAgent !== false,
    origin: configured.origin !== false,
    cookie: Boolean(cookieRequired),
  };
}

function isManualPlaybackStream(stream) {
  if (!stream) return false;
  if (stream.manualId) return true;
  return String(stream.source || '').trim().toLowerCase() === 'manual';
}

function normalizePlaybackValidation(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
}

function validationTokens(stream) {
  return [
    stream?.validation?.state,
    stream?.validation?.reason,
    stream?.validationStatus,
    stream?.validationReason,
  ]
    .map((value) => normalizePlaybackValidation(value))
    .filter(Boolean);
}

function isHttp401Validation(stream) {
  return validationTokens(stream).some((token) => token === 'HTTP_401' || token === '401');
}

function isHttp403Token(value) {
  const token = normalizePlaybackValidation(value);
  return token === 'HTTP_403' || token === '403';
}

function playbackValidationMarker(stream) {
  if (isHttp401Validation(stream)) return null;
  const values = [
    stream?.validation?.state,
    stream?.validation?.reason,
    stream?.validationStatus,
    stream?.validationReason,
  ];
  for (const value of values) {
    if (isHttp403Token(value)) return 'HTTP_403';
  }
  return null;
}

/**
 * Genuine HTTP 403 identity.
 * A validator result must say HTTP 403 in validation.state or validation.reason.
 * Public rows that no longer carry validation may keep the published marker.
 * HTTP 401 and unrelated marker strings never qualify.
 */
function isGenuineHttp403PlaybackStream(stream) {
  if (!stream?.url || isManualPlaybackStream(stream)) return false;
  if (isHttp401Validation(stream)) return false;
  const state = stream?.validation?.state;
  const reason = stream?.validation?.reason;
  if (stream?.validation && (state || reason)) {
    return isHttp403Token(state) || isHttp403Token(reason);
  }
  return isHttp403Token(stream?.validationStatus) || isHttp403Token(stream?.validationReason);
}

function isHttp403PlaybackStream(stream) {
  return isGenuineHttp403PlaybackStream(stream);
}

function http403PublicFields(stream) {
  if (!isHttp403PlaybackStream(stream)) return null;
  return {
    validationStatus: 'HTTP_403',
    validationReason: 'HTTP_403',
  };
}

/**
 * Automatic publish readiness. Referer, User-Agent, and Origin are required.
 * Cookie is required only for sources whose rule says so.
 */
function playbackHeadersReady(stream, sourceConfig = {}) {
  if (!stream || stream.headersPending) return false;
  const headers = fillOriginFromReferer(
    pickPlaybackHeaders(stream?.streamHeaders || stream?.headers || {})
  );
  const rules = playbackHeaderRules(stream, sourceConfig);
  if (rules.referer && !headers.Referer) return false;
  if (rules.userAgent && !headers['User-Agent']) return false;
  if (rules.origin && !headers.Origin) return false;
  if (rules.cookie && !headers.Cookie) return false;
  return true;
}

function sourceConfigMap(sourceConfigs) {
  if (!sourceConfigs) return {};
  if (Array.isArray(sourceConfigs)) {
    const map = {};
    for (const row of sourceConfigs) {
      const name = String(row?.name || '').trim().toLowerCase();
      if (name) map[name] = row;
    }
    return map;
  }
  if (Array.isArray(sourceConfigs.sources)) return sourceConfigMap(sourceConfigs.sources);
  const map = {};
  for (const [name, row] of Object.entries(sourceConfigs)) {
    const key = String(name || '').trim().toLowerCase();
    if (key) map[key] = row && typeof row === 'object' ? row : {};
  }
  return map;
}

function sourceConfigForStream(stream, sourceConfigs = {}) {
  const map = sourceConfigMap(sourceConfigs);
  const name = String(stream?.source || '').trim().toLowerCase();
  return (name && map[name]) || {};
}

function streamsHaveRequiredPlaybackHeaders(streams) {
  const list = Array.isArray(streams) ? streams.filter((stream) => stream?.url) : [];
  return list.length > 0 && list.every((stream) => playbackHeadersCaptured(stream));
}

/**
 * Optional Chrome header capture is only needed when a validated stream is
 * still missing publish headers. Cookie is required only when the source says so.
 */
function streamsReadyWithoutBrowserCapture(streams, sourceConfig = {}) {
  const list = Array.isArray(streams) ? streams.filter((stream) => stream?.url) : [];
  if (!list.length) return false;
  return list.every(
    (stream) =>
      playbackHeadersCaptured(stream) || isFlutterPublishableStream(stream, sourceConfig)
  );
}

/** Automatic streams may publish only when their source header rules pass. */
function isSingleSourceConfig(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value.playbackHeaders ||
        value.headers ||
        value.cookieRequired != null ||
        Array.isArray(value.domains) ||
        value.type)
  );
}

function isFlutterPublishableStream(stream, sourceConfigOrMap = {}) {
  if (!stream?.url || stream.headersPending) return false;
  if (isManualPlaybackStream(stream)) return true;
  if (isHttp403PlaybackStream(stream)) return true;
  const config = isSingleSourceConfig(sourceConfigOrMap)
    ? sourceConfigOrMap
    : sourceConfigForStream(stream, sourceConfigOrMap);
  return playbackHeadersReady(stream, config);
}

/**
 * MainLive raw header view.
 * Captured stream headers win. Explicit source playbackHeaders may fill gaps.
 * Global defaults, match-page guesses, and Cakhia/Socolive player Referers are not added.
 */
function rawMainLivePlaybackHeaders(stream, sourceConfig = {}) {
  const captured = pickPlaybackHeaders(stream?.streamHeaders || stream?.headers || {});
  const headerCookie = pickPlaybackHeaders(stream?.headers || {}).Cookie;
  const streamCookie = pickPlaybackHeaders(stream?.streamHeaders || {}).Cookie;
  const source = sourcePlaybackHeaders(sourceConfig);
  const merged = { ...source, ...captured };
  const cookie = mergeCookieHeaders(
    mergeCookieHeaders(headerCookie, streamCookie),
    stream?.playbackCookie
  );
  if (cookie) merged.Cookie = cookie;
  else if (source.Cookie) merged.Cookie = source.Cookie;
  return fillOriginFromReferer(merged);
}

/** Ordinary MainLive rows must already have captured or explicit source headers. */
function rawMainLiveHeadersReady(stream, sourceConfig = {}) {
  if (!stream?.url || stream.headersPending) return false;
  if (isManualPlaybackStream(stream)) return true;
  if (isGenuineHttp403PlaybackStream(stream)) return true;
  const headers = rawMainLivePlaybackHeaders(stream, sourceConfig);
  return playbackHeadersReady(
    { ...stream, headers, streamHeaders: headers },
    sourceConfig
  );
}

function samePlaybackSource(left, right) {
  const a = String(left || '').trim().toLowerCase();
  const b = String(right || '').trim().toLowerCase();
  return Boolean(a) && a === b;
}

/** A pending header capture is not playable, even when the HLS URL already validated. */
function isPublishablePlaybackStream(stream, sourceConfig = {}) {
  return isFlutterPublishableStream(stream, sourceConfig);
}

/** Copy previously saved playback headers onto a newly extracted stream with the same source and playlist. */
function reuseSavedPlaybackHeaders(streams, savedStreams) {
  const saved = Array.isArray(savedStreams) ? savedStreams : [];
  return (streams || []).map((stream) => {
    if (!stream?.url || playbackHeadersCaptured(stream)) return stream;
    const hit = saved.find(
      (item) =>
        item?.url &&
        samePlaybackSource(item.source, stream.source) &&
        playlistIdentity(item.url) === playlistIdentity(stream.url)
    );
    if (!hit || !playbackHeadersCaptured(hit)) return stream;
    const headers = {
      ...pickPlaybackHeaders(stream.streamHeaders || stream.headers || {}),
      ...pickPlaybackHeaders(hit.streamHeaders || hit.headers || {}),
    };
    return {
      ...stream,
      headers,
      streamHeaders: headers,
      keepPlaybackHeaders: hit.keepPlaybackHeaders === true || Boolean(headers.Cookie),
    };
  });
}

function fillOriginFromReferer(headers) {
  if (!headers || typeof headers !== 'object') return headers || null;
  const current = String(headers.Origin || headers.origin || '').trim();
  if (current) {
    if (headers.Origin === current && !headers.origin) return headers;
    const next = { ...headers, Origin: current };
    delete next.origin;
    return next;
  }
  const referer = String(headers.Referer || headers.referer || '').trim();
  const origin = originFromUrl(referer);
  if (!origin) return headers;
  return { ...headers, Origin: origin };
}

module.exports = {
  PLAYBACK_UA_MOBILE,
  PLAYBACK_HEADER_NAMES,
  pickPlaybackHeaders,
  sourcePlaybackHeaders,
  sourceDomainReferer,
  mergePlaybackHeaders,
  sourceOnlyPlaybackHeaders,
  playbackHeadersForClient,
  headerPresence,
  redactHeadersForLog,
  headersEqual,
  originFromUrl,
  originReferer,
  fillOriginFromReferer,
  playbackHeadersCaptured,
  playbackHeaderRules,
  playbackHeadersReady,
  streamsHaveRequiredPlaybackHeaders,
  streamsReadyWithoutBrowserCapture,
  isFlutterPublishableStream,
  rawMainLivePlaybackHeaders,
  rawMainLiveHeadersReady,
  isHttp403PlaybackStream,
  isGenuineHttp403PlaybackStream,
  isHttp401Validation,
  http403PublicFields,
  playbackValidationMarker,
  sourceConfigMap,
  sourceConfigForStream,
  reuseSavedPlaybackHeaders,
  isPublishablePlaybackStream,
  samePlaybackSource,
  playlistIdentity,
  cookieHeaderForUrl,
  cookieHeaderForPlayback,
  normalizeCookieHeader,
  mergeCookieHeaders,
  combinePlaybackCookies,
  applyBrowserPlaybackHeaders,
  inferPlayerReferer,
  GENERIC_PLAYER_REFERERS,
  isSiteReferer,
  containsSensitive,
  canonicalizeHeaderName,
};
