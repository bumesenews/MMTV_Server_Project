const { resolveLeagueIcon } = require('../utils/fotmobLogos');
const { nowYangon, formatTime12, formatDateDisplay, minutesUntilKickoff } = require('../utils/time');
const { hashPayload, sanitizeForCompare } = require('../utils/compare');
const { enrichMatchState } = require('./statusService');
const {
  aggregateStreamStatus,
  firstValidatedStreamUrl,
  firstValidatedStreamHeaders,
  isValidatedStream,
  aggregateValidationFields,
  maxSourceAttempts,
} = require('../utils/streamExtractPolicy');
const {
  getSourceMatchUrlState,
  sourceHasSavedMatchUrl,
  sanitizeSourcePages,
} = require('../utils/matchUrlDiscovery');
const { finalizeStreamList, isManualStream } = require('../utils/streamCloneCleanup');
const {
  stripRetiredStreamingMatch,
  RETIRED_STREAMING_SOURCE_NAMES,
} = require('../sources/matchStreamSites');
const fs = require('fs');
const path = require('path');
const {
  fillOriginFromReferer,
  isFlutterPublishableStream,
  sourceConfigMap,
  sourceConfigForStream,
  http403PublicFields,
} = require('../utils/streamHeaders');

let cachedLocalSourceConfigs = null;

function loadLocalSourceConfigs() {
  if (cachedLocalSourceConfigs) return cachedLocalSourceConfigs;
  try {
    const file = path.resolve(process.cwd(), process.env.LOCAL_CONFIG_DIR || './config', 'sources.json');
    cachedLocalSourceConfigs = sourceConfigMap(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    cachedLocalSourceConfigs = {};
  }
  return cachedLocalSourceConfigs;
}

function publishSourceConfigs(meta = {}) {
  if (meta?.sourceConfigs) return sourceConfigMap(meta.sourceConfigs);
  if (meta?.sourcesDoc) return sourceConfigMap(meta.sourcesDoc);
  return loadLocalSourceConfigs();
}

function withoutPendingStreams(streams, sourceConfigs = {}) {
  return (streams || []).filter((stream) =>
    isFlutterPublishableStream(stream, sourceConfigForStream(stream, sourceConfigs))
  );
}

function publishableTopLevelStream(match, flutterStreams, sourceConfigs = {}) {
  const url = String(match?.streamUrl || '').trim();
  if (!url) return null;
  const listed = (match?.streams || []).find((stream) => String(stream?.url || '').trim() === url);
  const candidate = listed || {
    url,
    source: match.matchUrlSource || match.source || flutterStreams?.[0]?.source,
    headers: match.streamHeaders,
    streamHeaders: match.streamHeaders,
    headersPending: match.headersPending,
    cookieRequired: match.cookieRequired,
    manualId: match.manualId,
    validation: match.validation,
    validationStatus: match.validationStatus,
    validationReason: match.validationReason,
  };
  if (!isFlutterPublishableStream(candidate, sourceConfigForStream(candidate, sourceConfigs))) return null;
  return candidate;
}

function publicStreamSearch(streamSearch) {
  if (!streamSearch || typeof streamSearch !== 'object') return streamSearch;
  const sources = {};
  for (const [name, state] of Object.entries(streamSearch.sources || {})) {
    if (!state || typeof state !== 'object') {
      sources[name] = state;
      continue;
    }
    const { pendingStreams, ...rest } = state;
    sources[name] = rest;
  }
  return { ...streamSearch, sources };
}
const { selectUniqueNamedStreams } = require('../utils/streamServerName');

const STREAM_SOURCE_LABELS = {
  cakhia: 'Cakhia',
  socolive: 'Socolive',
  manual: 'Manual',
};

const SOURCE_NAME_TOKENS = new Set(
  [
    ...Object.keys(STREAM_SOURCE_LABELS),
    ...Object.values(STREAM_SOURCE_LABELS),
    'stream',
    ...RETIRED_STREAMING_SOURCE_NAMES,
  ].map((s) => String(s).toLowerCase())
);

function looksLikeDomain(value) {
  const s = String(value || '').trim();
  if (!s) return false;
  return /https?:\/\//i.test(s) || /\b[\w-]+\.[a-z]{2,}(?:\/|\b)/i.test(s);
}

function streamSourceLabel(source) {
  const key = String(source || '').trim().toLowerCase();
  if (!key || key === 'stream') return '';
  if (looksLikeDomain(key)) return '';
  if (STREAM_SOURCE_LABELS[key]) return STREAM_SOURCE_LABELS[key];
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function streamButtonName(stream) {
  const quality = String(stream?.quality || '').trim();
  const name = String(stream?.name || '').trim();
  const raw = looksLikeDomain(quality)
    ? looksLikeDomain(name)
      ? ''
      : name
    : quality || (looksLikeDomain(name) ? '' : name);
  if (!raw) return 'HD';
  const kept = raw
    .split(/[\s·./]+/)
    .map((part) => part.trim())
    .filter((part) => part && !SOURCE_NAME_TOKENS.has(part.toLowerCase()));
  const button = kept.join(' ').trim();
  return (button || 'HD').toUpperCase();
}

/** Public stream title: button only (HD ROY / LOGAN), never a domain or source host. */
function flutterStreamName(stream) {
  return streamButtonName(stream);
}

/** Player label: CAKHIA JOHAN / CAKHIA ROY — source + this stream's button, once. */
function publicStreamLabel(stream) {
  const button = streamButtonName(stream);
  const src = String(stream?.source || '').trim().toUpperCase();
  if (!src || src === 'STREAM') return button;
  if (button === src) return src;
  return `${src} ${button}`;
}

function isGenericHdStream(stream) {
  const src = String(stream?.source || '').trim().toLowerCase();
  const label = String(stream?.name || stream?.quality || '').trim().toUpperCase();
  return (!src || src === 'stream') && (label === 'HD' || label === 'WATCH NOW' || !label);
}

function sourceAllowsPublishedStream(match, sourceName) {
  const name = String(sourceName || '').trim();
  if (!name) return true;
  if (name.toLowerCase() === 'manual') return true;
  return sourceHasSavedMatchUrl(getSourceMatchUrlState(match, name));
}

/** Keep real streams only. Never copy streams[0] onto other AVAILABLE sources. */
function expandStreamsForAvailableSources(match, sourceConfigs = {}) {
  const real = withoutPendingStreams(match?.streams, sourceConfigs).filter(
    (s) => s && String(s.url || '').trim() && !isGenericHdStream(s)
  );
  return selectUniqueNamedStreams(finalizeStreamList(real, match));
}

function isEncryptedStreamUrl(value) {
  return String(value || '').startsWith('ENC:v1:');
}

/** True when streamUrl is only the encrypted form of streams[] (or the reverse). */
function streamUrlAlreadyRepresented(url, flutterStreams) {
  const top = String(url || '').trim();
  if (!top) return true;
  if (flutterStreams.some((s) => String(s.url || '').trim() === top)) return true;
  if (!flutterStreams.length) return false;
  const topEnc = isEncryptedStreamUrl(top);
  const listEnc = flutterStreams.some((s) => isEncryptedStreamUrl(s.url));
  return topEnc !== listEnc;
}

/** Top-level streamUrl must appear in streams[] so the player feed is not empty. */
function ensureStreamUrlInList(match, flutterStreams, sourceConfigs = {}) {
  const url = String(match?.streamUrl || '').trim();
  if (!url || streamUrlAlreadyRepresented(url, flutterStreams)) return flutterStreams;
  if (!publishableTopLevelStream(match, flutterStreams, sourceConfigs)) return flutterStreams;
  const listedTop = publishableTopLevelStream(match, flutterStreams, sourceConfigs);
  const headers = flutterPlaybackHeaders(
    listedTop?.streamHeaders || listedTop?.headers || match.streamHeaders
  );
  const source = String(
    listedTop?.source || match.matchUrlSource || match.source || flutterStreams[0]?.source || ''
  ).trim();
  const extracted = listedTop || flutterStreams[0] || { source, quality: 'HD' };
  return [
    {
      source: source || undefined,
      type: 'm3u8',
      quality: streamButtonName(extracted),
      name: flutterStreamName(extracted),
      url,
      headers,
      streamHeaders: headers,
      active: true,
      checkedAt: match.lastAttemptAt || null,
      ...(http403PublicFields(listedTop) || {}),
      ...(listedTop?.manualId ? { manualId: listedTop.manualId } : {}),
    },
    ...flutterStreams,
  ];
}

function flutterPlaybackHeaders(raw) {
  if (!raw || typeof raw !== 'object') {
    return { 'User-Agent': '', Referer: '' };
  }
  const headers = {
    'User-Agent': raw['User-Agent'] || raw['user-agent'] || '',
    Referer: raw.Referer || raw.referer || '',
  };
  const origin = raw.Origin || raw.origin;
  if (origin) headers.Origin = origin;
  const cookie = raw.Cookie || raw.cookie;
  if (cookie) headers.Cookie = cookie;
  return headers;
}

/**
 * Generate Flutter-facing JSON payload.
 * Includes live matches and highlights.
 */
function generateFlutterJson(matches, meta = {}, extras = {}) {
  const sourceConfigs = publishSourceConfigs(meta);
  const cleanedMatches = (matches || []).map((raw) => {
    // Status from kickoff windows (Scheduled / PREPARING_STREAM / LIVE / END)
    const m = stripRetiredStreamingMatch(enrichMatchState(raw));
    const ended = String(m.status || '') === 'END';
    const streamStatus =
      m.streamStatus ||
      aggregateStreamStatus(m.streamSearch, {
        hasValidatedStream: withoutPendingStreams(m.streams, sourceConfigs).some((s) => isValidatedStream(s)),
        stopped: Boolean(m.streamSearch?.stopped),
        mins: minutesUntilKickoff(m.kickoff),
      });
    const validation =
      m.validationStatus != null || m.validationReason != null
        ? {
            validationStatus: m.validationStatus || null,
            validationReason: m.validationReason || null,
          }
        : aggregateValidationFields(m, streamStatus);
    const flutterStreams = ended
      ? []
      : dedupePublicStreams(
      ensureStreamUrlInList(
        m,
        expandStreamsForAvailableSources(m, sourceConfigs)
          .filter((s) => s && s.url)
          .map((s) => ({
            source: s.source,
            type: s.type || 'm3u8',
            quality: streamButtonName(s),
            name: flutterStreamName(s),
            url: s.url,
            headers: flutterPlaybackHeaders(s.streamHeaders || s.headers),
            streamHeaders: flutterPlaybackHeaders(s.streamHeaders || s.headers),
            active: s.active !== false,
            checkedAt: s.checkedAt || null,
            ...(http403PublicFields(s) || {}),
            ...(s.manualId ? { manualId: s.manualId } : {}),
          })),
        sourceConfigs
      )
    );
    return {
    matchId: m.matchId,
    league: m.league,
    leagueIcon: resolveLeagueIcon(m),
    homeTeam: m.homeTeam,
    awayTeam: m.awayTeam,
    homeTeamId: m.homeTeamId || null,
    awayTeamId: m.awayTeamId || null,
    homeLogo: m.homeLogo || null,
    awayLogo: m.awayLogo || null,
    date: formatDateDisplay(m.kickoff) || m.date,
    time: formatTime12(m.kickoff) || m.time,
    kickoff: m.kickoff,
    timezone: m.timezone || 'Asia/Yangon',
    status: m.status || 'Scheduled',
    h2h: m.h2h != null ? m.h2h : null,
    fotmobMatchId: m.fotmobMatchId || m.fotmobId || null,
    leagueId: m.leagueId || m.leagueFotmobId || null,
    leagueName: m.leagueName || m.league || null,
    source: m.source || (m.streams || []).find((s) => s && s.url)?.source || null,
    manual: Boolean(m.manual),
    statusLocked: Boolean(m.statusLocked),
    pinned: Boolean(m.pinned),
    featured: Boolean(m.featured),
    hasStreams: flutterStreams.length > 0,
    streamCount: flutterStreams.length,
    originalNames: m.originalNames || {},
    sourcePages: sanitizeSourcePages(m),
    streams: flutterStreams,
    streamAttempts: m.streamAttempts || {},
    matchUrl: m.matchUrl || null,
    matchUrlStatus: m.matchUrlStatus || 'MATCH_URL_PENDING',
    matchUrlAttempts: Number(m.matchUrlAttempts) || 0,
    lastMatchUrlAttemptAt: m.lastMatchUrlAttemptAt || null,
    matchUrlSource: m.matchUrlSource || null,
    streamUrl: (() => {
      if (ended) return null;
      const top = publishableTopLevelStream(m, flutterStreams, sourceConfigs);
      if (top?.url) return top.url;
      const listed = flutterStreams.find((stream) => stream?.url);
      return listed?.url || firstValidatedStreamUrl({ ...m, streams: withoutPendingStreams(m.streams, sourceConfigs) }, sourceConfigs) || null;
    })(),
    streamHeaders: (() => {
      if (ended) return null;
      const top = publishableTopLevelStream(m, flutterStreams, sourceConfigs);
      const raw =
        top?.streamHeaders ||
        top?.headers ||
        flutterStreams[0]?.streamHeaders ||
        flutterStreams[0]?.headers ||
        firstValidatedStreamHeaders({ ...m, streams: withoutPendingStreams(m.streams, sourceConfigs) }, sourceConfigs);
      return raw ? flutterPlaybackHeaders(raw) : null;
    })(),
    streamStatus,
    attempts: Number(m.attempts) || maxSourceAttempts(m.streamSearch) || 0,
    validationStatus: validation.validationStatus,
    validationReason: validation.validationReason,
    lastAttemptAt: m.lastAttemptAt || null,
    // Kickoff-relative stream-search state (Flutter-safe; optional)
    ...(m.streamSearch && typeof m.streamSearch === 'object'
      ? { streamSearch: publicStreamSearch(m.streamSearch) }
      : {}),
    ...(m.matchUrlSearch && typeof m.matchUrlSearch === 'object'
      ? { matchUrlSearch: m.matchUrlSearch }
      : {}),
    updatedAt: m.updatedAt || new Date().toISOString(),
  };
  });

  const highlights = (extras.highlights || meta.highlights || []).map((h) => ({
    id: h.id,
    title: h.title,
    img: h.img || null,
    url: h.url || null,
    matchDate: h.matchDate || null,
    embedUrl: h.embedUrl || null,
    m3u8: h.m3u8 || null,
    headers: h.headers || null,
    source: h.source || 'highlight',
  }));

  const payload = {
    version: 1,
    generatedAt: nowYangon().toISO(),
    timezone: 'Asia/Yangon',
    matchCount: cleanedMatches.length,
    matches: cleanedMatches,
    highlights,
    highlightCount: highlights.length,
    meta: {
      ...meta,
      liveCount: cleanedMatches.filter((m) => m.status === 'LIVE').length,
      scheduledCount: cleanedMatches.filter((m) => m.status === 'Scheduled').length,
      endedCount: cleanedMatches.filter((m) => m.status === 'END').length,
      manualStreamCount: cleanedMatches.reduce(
        (n, m) => n + (m.streams || []).filter((s) => s.source === 'manual').length,
        0
      ),
      highlightCount: highlights.length,
    },
  };

  // Avoid nesting bulky arrays twice in meta
  delete payload.meta.highlights;
  // Scraper site config belongs in config/sources.json, not the Flutter feed
  delete payload.meta.sourcesDoc;
  delete payload.meta.sourceConfigs;

  payload.meta.checksum = hashPayload(sanitizeForCompare(payload));
  return payload;
}

const PUBLIC_STREAM_KEYS = new Set([
  'type',
  'name',
  'source',
  'url',
  'headers',
  'streamHeaders',
  'active',
  'validationStatus',
  'validationReason',
]);

const PUBLIC_MATCH_KEYS = [
  'matchId',
  'league',
  'leagueIcon',
  'homeTeam',
  'awayTeam',
  'homeTeamId',
  'awayTeamId',
  'homeLogo',
  'awayLogo',
  'date',
  'time',
  'kickoff',
  'timezone',
  'status',
  'h2h',
  'fotmobMatchId',
  'leagueId',
  'leagueName',
  'pinned',
  'featured',
  'hasStreams',
  'streamCount',
  'streams',
  'streamUrl',
  'streamHeaders',
  'streamStatus',
  'originalNames',
];

function toPublicStream(stream) {
  if (!stream || !stream.url) return null;
  const out = {};
  for (const key of PUBLIC_STREAM_KEYS) {
    if (stream[key] !== undefined) out[key] = stream[key];
  }
  out.name = publicStreamLabel(stream);
  const source = String(out.source || stream.source || '').trim();
  if (source) out.source = source;
  else delete out.source;
  delete out.quality;
  const blocked = http403PublicFields(stream);
  if (blocked) {
    out.validationStatus = blocked.validationStatus;
    out.validationReason = blocked.validationReason;
  } else {
    delete out.validationStatus;
    delete out.validationReason;
  }
  // Same header shape as matches.json (UA / Referer / Origin / Cookie when present).
  const rawHeaders = out.headers || out.streamHeaders || stream.headers || stream.streamHeaders;
  if (rawHeaders && typeof rawHeaders === 'object') {
    const headers = fillOriginFromReferer(flutterPlaybackHeaders(rawHeaders));
    out.headers = headers;
    out.streamHeaders = headers;
  } else if (isManualStream(stream)) {
    const headers = fillOriginFromReferer(out.headers || out.streamHeaders || null);
    if (headers) {
      out.headers = headers;
      out.streamHeaders = fillOriginFromReferer(out.streamHeaders || headers);
    }
  }
  return out;
}

/** Flutter GitHub matches.json — fixture + stream only (no Match URL / admin / debug). */
function toPublicMatch(match, meta = {}) {
  if (!match) return match;
  match = stripRetiredStreamingMatch(match);
  const sourceConfigs = publishSourceConfigs(meta);
  if (String(match.status || '') === 'END') {
    const ended = {};
    for (const key of PUBLIC_MATCH_KEYS) {
      if (key === 'streams') continue;
      if (match[key] !== undefined) ended[key] = match[key];
    }
    ended.streams = [];
    ended.streamUrl = null;
    ended.streamHeaders = null;
    ended.hasStreams = false;
    ended.streamCount = 0;
    return ended;
  }
  let streams = selectUniqueNamedStreams(
    dedupePublicStreams(finalizeStreamList(withoutPendingStreams(match.streams, sourceConfigs), match))
  );
  const out = {};
  for (const key of PUBLIC_MATCH_KEYS) {
    if (key === 'streams') continue;
    if (match[key] !== undefined) out[key] = match[key];
  }
  const publishableTop = publishableTopLevelStream(match, streams, sourceConfigs);
  if (publishableTop?.url) {
    out.streamUrl = publishableTop.url;
    out.streamHeaders = publishableTop.streamHeaders || publishableTop.headers || out.streamHeaders || null;
  } else if (streams[0]) {
    out.streamUrl = streams[0].url;
    out.streamHeaders = streams[0].streamHeaders || streams[0].headers || null;
  } else {
    out.streamUrl = null;
    out.streamHeaders = null;
  }
  const topUrl = String(out.streamUrl || '').trim();
  if (topUrl && !streamUrlAlreadyRepresented(topUrl, streams) && publishableTopLevelStream({
    ...match,
    streamUrl: topUrl,
    streamHeaders: out.streamHeaders,
  }, streams, sourceConfigs)) {
    const extracted = streams[0] || {
      source: match.matchUrlSource || match.source,
      quality: 'HD',
    };
    const listedTop =
      publishableTop ||
      (match.streams || []).find((stream) => String(stream?.url || '').trim() === topUrl) ||
      streams.find((stream) => String(stream?.url || '').trim() === topUrl);
    streams = [
      {
        type: 'm3u8',
        name: flutterStreamName(extracted),
        source: extracted.source || match.matchUrlSource || match.source || undefined,
        url: topUrl,
        headers: out.streamHeaders || null,
        streamHeaders: out.streamHeaders || null,
        active: true,
        ...(http403PublicFields(listedTop) || {}),
      },
      ...streams,
    ];
  }
  const named = streams.filter((s) => !isGenericHdStream(s));
  streams = named.length ? named : streams;
  out.streams = selectUniqueNamedStreams(
    finalizeStreamList(streams.map(toPublicStream).filter(Boolean))
  );
  out.hasStreams = out.streams.length > 0;
  out.streamCount = out.streams.length;
  return out;
}

function publicStreamIdentityKey(stream) {
  const source = String(stream?.source || '').trim().toLowerCase() || 'unknown';
  const url = String(stream?.url || '')
    .trim()
    .split('#')[0]
    .toLowerCase();
  return `${source}::${url}`;
}

/** Same source + same m3u8 only. Different sources keep separate rows. */
function dedupePublicStreams(streams) {
  const seen = new Set();
  const out = [];
  for (const stream of streams || []) {
    const url = String(stream?.url || '').trim();
    if (!url) continue;
    const key = publicStreamIdentityKey(stream);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(stream);
  }
  return out;
}

function toPublicMatchesPayload(payload, meta = {}) {
  if (!payload || !Array.isArray(payload.matches)) return payload;
  const matches = payload.matches.map((match) => toPublicMatch(match, meta));
  const next = {
    version: payload.version || 1,
    generatedAt: payload.generatedAt,
    timezone: payload.timezone || 'Asia/Yangon',
    matchCount: matches.length,
    matches,
    meta: {
      feed: 'matches',
      liveCount: matches.filter((m) => m.status === 'LIVE').length,
      scheduledCount: matches.filter((m) => m.status === 'Scheduled').length,
      endedCount: matches.filter((m) => m.status === 'END').length,
    },
  };
  next.meta.checksum = hashPayload(sanitizeForCompare(next));
  return next;
}

module.exports = {
  generateFlutterJson,
  flutterPlaybackHeaders,
  flutterStreamName,
  publicStreamLabel,
  toPublicMatch,
  toPublicMatchesPayload,
  expandStreamsForAvailableSources,
  dedupePublicStreams,
  isManualStream,
};
