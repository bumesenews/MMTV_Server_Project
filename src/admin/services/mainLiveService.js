const path = require('path');
const crypto = require('crypto');
const { JsonStore } = require('../store/jsonStore');
const { generateMatchId } = require('../../utils/matchId');
const { combineDateAndTime, formatDate, formatTime, formatTime12, formatDateDisplay, toYangon, nowYangon } = require('../../utils/time');
const { hashPayload, sanitizeForCompare } = require('../../utils/compare');
const { toPublicMatch } = require('../../services/jsonGenerator');
const { encryptPublicMatchesPayload } = require('../../utils/streamUrlCrypto');
const { looksLikeM3u8, matchUrlEntries } = require('./mainLiveExtractPolicy');
const { keepFirstPlayableStream } = require('../../utils/streamExtractPolicy');
const { fillOriginFromReferer, isFlutterPublishableStream } = require('../../utils/streamHeaders');
const {
  isMainLiveAutoStatusEligible,
  resolveMainLiveAutoStatus,
} = require('./mainLiveStatus');
const { resolveManualMatchUrlSource } = require('../../sources/matchStreamSites');

/**
 * Admin-owned MainLive feed (mainlive.json) — separate from scraped matches.json.
 * Stored locally; published to delivery + GitHub on change.
 */
class MainLiveService {
  constructor(dataDir = path.resolve(process.cwd(), 'data/admin')) {
    this.store = new JsonStore(path.join(dataDir, 'mainlive-matches.json'), {
      matches: {},
    });
  }

  all() {
    return this.store.read().matches || {};
  }

  list() {
    return Object.values(this.all()).sort((a, b) =>
      String(a.kickoff || '').localeCompare(String(b.kickoff || ''))
    );
  }

  get(matchId) {
    return this.all()[matchId] || null;
  }

  create(input = {}) {
    const homeTeam = String(input.homeTeam || '').trim();
    const awayTeam = String(input.awayTeam || '').trim();
    const league = String(input.league || '').trim();
    if (!homeTeam || !awayTeam) throw new Error('Home and away teams are required');
    if (!league) throw new Error('League is required');

    const date = String(input.date || '').trim();
    const time = String(input.time || '').trim() || '00:00';
    // Admin date+time are always Asia/Yangon wall clock. Prefer them over kickoff ISO
    // so a client Date/UTC ISO cannot shift the intended Yangon kickoff.
    let kickoff = null;
    if (date) {
      kickoff = combineDateAndTime(date, time);
    } else if (input.kickoff) {
      kickoff = toYangon(input.kickoff);
    }
    if (!kickoff || !kickoff.isValid) {
      throw new Error('Invalid date/time (use Asia/Yangon yyyy-MM-dd and HH:mm)');
    }

    const matchId = input.matchId || generateMatchId(homeTeam, awayTeam, kickoff);
    const existing = this.all();
    if (existing[matchId]) throw new Error(`Match already exists: ${matchId}`);

    const status = normalizeStatus(input.status);
    if (status === 'END') {
      throw new Error('Ended matches are not kept on MainLive');
    }
    let streams = normalizeStreamsInput(input);
    const matchUrls = normalizeMatchUrlList(input, []);
    // Manual is the default. Auto starts only when the admin sends statusLocked: false.
    const statusLocked =
      input.statusLocked !== undefined ? Boolean(input.statusLocked) : true;

    const match = {
      matchId,
      manual: true,
      statusLocked,
      league,
      leagueIcon: String(input.leagueIcon || '').trim() || null,
      homeTeam,
      awayTeam,
      homeLogo: String(input.homeLogo || '').trim() || null,
      awayLogo: String(input.awayLogo || '').trim() || null,
      homeTeamId: null,
      awayTeamId: null,
      date: formatDate(kickoff),
      time: formatTime(kickoff),
      kickoff: kickoff.toISO(),
      timezone: 'Asia/Yangon',
      status,
      pinned: Boolean(input.pinned),
      featured: Boolean(input.featured),
      embed: normalizeEmbed(input.embed),
      streams,
      hasStreams: streams.length > 0,
      streamCount: streams.length,
      streamUrl: streams[0]?.url || null,
      streamHeaders: streams[0]?.headers || null,
      matchUrl: null,
      matchUrlSource: null,
      matchUrls: [],
      matchUrlStatus: null,
      matchUrlExtractAt: null,
      matchUrlExtractAttempts: 0,
      matchUrlExtractError: null,
      originalNames: {},
      sourcePages: {},
      streamAttempts: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    assertNoDuplicatePostedUrls(input.matchUrls);
    assertUniqueMainLiveMatchUrls(existing, matchId, matchUrls);
    assignMatchUrls(match, matchUrls, null);
    existing[matchId] = match;
    this.store.write({ matches: existing });
    return match;
  }

  update(matchId, patch = {}) {
    const all = this.all();
    const current = all[matchId];
    if (!current) throw new Error('MainLive match not found');

    const next = { ...current };
    for (const key of [
      'league',
      'leagueIcon',
      'homeTeam',
      'awayTeam',
      'homeLogo',
      'awayLogo',
      'pinned',
      'featured',
    ]) {
      if (patch[key] !== undefined) {
        if (
          (key === 'leagueIcon' || key === 'homeLogo' || key === 'awayLogo') &&
          String(patch[key] || '').trim() === ''
        ) {
          next[key] = null;
        } else if (key === 'pinned' || key === 'featured') {
          next[key] = Boolean(patch[key]);
        } else {
          next[key] = patch[key];
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(next, 'search')) {
      delete next.search;
    }

    if (patch.embed !== undefined) {
      next.embed = normalizeEmbed(patch.embed);
    }

    if (patch.status !== undefined) {
      next.status = normalizeStatus(patch.status);
      next.statusLocked = true;
    }
    // Explicit unlock resumes auto status at any kickoff time.
    if (patch.statusLocked !== undefined) {
      next.statusLocked = Boolean(patch.statusLocked);
    }

    if (patch.date || patch.time || patch.kickoff) {
      const date = patch.date || next.date;
      const time = patch.time || next.time || '00:00';
      // Prefer explicit Asia/Yangon date+time from admin over kickoff ISO.
      const kickoff =
        patch.date || patch.time
          ? combineDateAndTime(date, time)
          : toYangon(patch.kickoff);
      if (!kickoff || !kickoff.isValid) {
        throw new Error('Invalid date/time (use Asia/Yangon yyyy-MM-dd and HH:mm)');
      }
      next.kickoff = kickoff.toISO();
      next.date = formatDate(kickoff);
      next.time = formatTime(kickoff);
      next.timezone = 'Asia/Yangon';
      if (next.kickoff !== current.kickoff) {
        next.matchUrlExtractAt = null;
        next.matchUrlExtractAttempts = 0;
      }
    }

    if (
      patch.matchUrls !== undefined ||
      patch.matchUrl !== undefined ||
      patch.matchUrlSource !== undefined ||
      patch.source !== undefined
    ) {
      assertNoDuplicatePostedUrls(patch.matchUrls);
      const urls = normalizeMatchUrlList(patch, matchUrlEntries(current));
      assertUniqueMainLiveMatchUrls(all, matchId, urls);
      assignMatchUrls(next, urls, current);
    }

    if (Array.isArray(patch.streams)) {
      next.streams = normalizeStreamsInput({ streams: patch.streams });
      next.hasStreams = next.streams.length > 0;
      next.streamCount = next.streams.length;
      next.streamUrl = next.streams[0]?.url || null;
      next.streamHeaders = next.streams[0]?.headers || null;
    } else if (patch.streamUrl !== undefined || patch.streamName !== undefined) {
      // Legacy single-stream patch — replace first / set one stream
      // Empty streamUrl clears all streams (same as clearStreams).
      if (patch.streamUrl !== undefined && !String(patch.streamUrl || '').trim()) {
        next.streams = [];
      } else {
        next.streams = normalizeStreamsInput({
          streamUrl: patch.streamUrl !== undefined ? patch.streamUrl : next.streams?.[0]?.url,
          streamName:
            patch.streamName !== undefined
              ? patch.streamName
              : next.streams?.[0]?.name || next.streams?.[0]?.quality || 'HD',
          userAgent: next.streams?.[0]?.headers?.['User-Agent'],
          referer: next.streams?.[0]?.headers?.Referer,
          origin: next.streams?.[0]?.headers?.Origin,
          cookie: next.streams?.[0]?.headers?.Cookie,
        });
      }
      next.hasStreams = next.streams.length > 0;
      next.streamCount = next.streams.length;
      next.streamUrl = next.streams[0]?.url || null;
      next.streamHeaders = next.streams[0]?.headers || null;
    }

    next.manual = true;
    next.updatedAt = new Date().toISOString();
    if (next.status === 'END') {
      delete all[matchId];
      this.store.write({ matches: all });
      return null;
    }
    all[matchId] = next;
    this.store.write({ matches: all });
    return next;
  }

  /**
   * Persist auto status for unlocked MainLive rows at any kickoff time.
   * A row that reaches END is deleted. Ended matches are not kept.
   * Returns how many matches changed.
   */
  applyAutoStatuses({ nowSec = null } = {}) {
    const all = this.all();
    const opts = nowSec != null ? { nowSec } : {};
    let changed = 0;
    for (const [matchId, match] of Object.entries(all)) {
      if (match.status === 'END') {
        delete all[matchId];
        changed += 1;
        continue;
      }
      if (match.statusLocked) continue;
      if (!isMainLiveAutoStatusEligible(match.kickoff)) continue;
      const status = resolveMainLiveAutoStatus(match, opts);
      if (status === 'END') {
        delete all[matchId];
        changed += 1;
        continue;
      }
      if (status === match.status) continue;
      all[matchId] = {
        ...match,
        status,
        updatedAt: new Date().toISOString(),
      };
      changed += 1;
    }
    if (changed) this.store.write({ matches: all });
    return changed;
  }

  markExtractStatus(matchId, { status, error = null, queued = false, touchExtractAt = true, url = null } = {}) {
    const all = this.all();
    const current = all[matchId];
    if (!current) throw new Error('MainLive match not found');
    const stamp = touchExtractAt ? new Date().toISOString() : null;
    const urls = matchUrlEntries(current).map((row) => {
      if (url && row.url !== url) return row;
      if (!url && row.status === 'AVAILABLE') return row;
      return {
        ...row,
        status: status || row.status,
        error,
        extractedAt: touchExtractAt ? stamp : row.extractedAt,
      };
    });
    const primary = urls.find((row) => row.url === current.matchUrl) || urls[0] || null;
    const next = {
      ...current,
      matchUrls: urls,
      matchUrlStatus: aggregateMatchUrlStatus(urls) || status || current.matchUrlStatus,
      matchUrlExtractError: primary ? primary.error : error,
      matchUrlExtractAt: primary ? primary.extractedAt : current.matchUrlExtractAt,
      matchUrlExtractQueued: Boolean(queued),
      updatedAt: new Date().toISOString(),
    };
    all[matchId] = next;
    this.store.write({ matches: all });
    return next;
  }

  applyExtractResult(matchId, extraction = {}) {
    const all = this.all();
    const current = all[matchId];
    if (!current) throw new Error('MainLive match not found');

    const pageUrl = String(extraction.matchUrl || current.matchUrl || '').trim();
    const found = keepFirstPlayableStream(
      Array.isArray(extraction.streams)
        ? extraction.streams.filter((s) => isFlutterPublishableStream(s, extraction.sourceConfig || {}))
        : []
    );
    const sourceName = String(extraction.source || current.matchUrlSource || 'stream').trim();
    const preserveExisting =
      extraction.preserveExisting === true ||
      extraction.deferred === true ||
      extraction.ok === false ||
      found.length === 0;
    if (preserveExisting) {
      const urls = matchUrlEntries(current).map((row) => {
        if (pageUrl && row.url !== pageUrl) return row;
        const attempts = Number(row.attempts) || 0;
        const keptStreams = (current.streams || []).some((stream) => {
          if (!stream?.url) return false;
          const savedPage = String(stream.pageUrl || stream.matchPageUrl || '').trim();
          return !pageUrl || !savedPage || savedPage === pageUrl;
        });
        return {
          ...row,
          source: sourceName || row.source,
          status: keptStreams ? row.status || 'AVAILABLE' : 'FAILED',
          error: keptStreams ? extraction.error || row.error || null : extraction.error || 'NOT_FOUND',
          attempts: keptStreams ? attempts : attempts + 1,
          extractedAt: new Date().toISOString(),
        };
      });
      const primary = urls.find((row) => row.url === current.matchUrl) || urls[0] || null;
      const next = {
        ...current,
        streams: current.streams || [],
        hasStreams: (current.streams || []).length > 0,
        streamCount: (current.streams || []).length,
        matchUrls: urls,
        matchUrlStatus: current.matchUrlStatus,
        matchUrlExtractError: extraction.error || current.matchUrlExtractError || null,
        matchUrlExtractAttempts: primary?.attempts || current.matchUrlExtractAttempts || 0,
        matchUrlExtractAt: primary?.extractedAt || new Date().toISOString(),
        matchUrlExtractQueued: false,
        updatedAt: new Date().toISOString(),
      };
      all[matchId] = next;
      this.store.write({ matches: all });
      return next;
    }
    const isManual = (s) => String(s?.source || '').toLowerCase() === 'manual';
    const manual = (current.streams || []).filter(
      (s) => isManual(s) && String(s.pageUrl || '') !== pageUrl
    );
    const kept = (current.streams || []).filter((s) => {
      if (isManual(s)) return false;
      if (pageUrl && String(s.pageUrl || '') === pageUrl) return false;
      if (!s.pageUrl && pageUrl && pageUrl === String(current.matchUrl || '').trim()) return false;
      return true;
    });
    const auto = found.map((s) => ({
      ...s,
      id: s.id || newStreamId(),
      source: sourceName,
      pageUrl: pageUrl || s.pageUrl || null,
      checkedAt: new Date().toISOString(),
    }));
    const streams = [...manual, ...kept, ...auto];
    const ok = found.length > 0;
    const urls = matchUrlEntries(current).map((row) => {
      if (pageUrl && row.url !== pageUrl) return row;
      const attempts = Number(row.attempts) || 0;
      return {
        ...row,
        source: sourceName || row.source,
        status: ok ? 'AVAILABLE' : 'FAILED',
        error: ok ? null : extraction.error || 'NOT_FOUND',
        attempts: ok ? attempts : attempts + 1,
        extractedAt: new Date().toISOString(),
      };
    });
    const primary = urls.find((row) => row.url === current.matchUrl) || urls[0] || null;
    const next = {
      ...current,
      streams,
      hasStreams: streams.length > 0,
      streamCount: streams.length,
      streamUrl: streams[0]?.url || null,
      streamHeaders: streams[0]?.headers || null,
      matchUrls: urls,
      matchUrlSource: primary?.source || sourceName || current.matchUrlSource,
      matchUrlStatus: aggregateMatchUrlStatus(urls),
      matchUrlExtractError: primary?.status === 'FAILED' ? primary.error : null,
      matchUrlExtractAttempts: primary?.attempts || 0,
      matchUrlExtractAt: primary?.extractedAt || new Date().toISOString(),
      matchUrlExtractQueued: false,
      sourcePages: sourcePagesFromUrls(urls),
      updatedAt: new Date().toISOString(),
    };
    all[matchId] = next;
    this.store.write({ matches: all });
    return next;
  }

  addStream(matchId, input = {}) {
    const all = this.all();
    const current = all[matchId];
    if (!current) throw new Error('MainLive match not found');

    const built = normalizeStreamsInput({
      streams: [input],
      streamUrl: input.url || input.streamUrl,
      streamName: input.name || input.quality || input.streamName,
      userAgent: input.userAgent || input.headers?.['User-Agent'],
      referer: input.referer || input.headers?.Referer,
      origin: input.origin || input.headers?.Origin,
      cookie: input.cookie || input.headers?.Cookie,
    });
    if (!built.length) throw new Error('Stream URL is required');

    const stream = built[0];
    const streams = [...(current.streams || []), stream];
    const next = {
      ...current,
      streams,
      hasStreams: true,
      streamCount: streams.length,
      updatedAt: new Date().toISOString(),
    };
    all[matchId] = next;
    this.store.write({ matches: all });
    return { match: next, stream };
  }

  removeStream(matchId, streamId) {
    const all = this.all();
    const current = all[matchId];
    if (!current) throw new Error('MainLive match not found');

    const before = current.streams || [];
    let streams = before.filter((s) => s.id !== streamId);
    if (streams.length === before.length) {
      const idx = Number(streamId);
      if (Number.isInteger(idx) && idx >= 0 && idx < before.length) {
        streams = before.filter((_, i) => i !== idx);
      } else {
        throw new Error('Stream not found');
      }
    }

    const next = {
      ...current,
      streams,
      hasStreams: streams.length > 0,
      streamCount: streams.length,
      streamUrl: streams[0]?.url || null,
      streamHeaders: streams[0]?.headers || null,
      updatedAt: new Date().toISOString(),
    };
    all[matchId] = next;
    this.store.write({ matches: all });
    return next;
  }

  /** Remove every m3u8 / streamUrl from a MainLive match and republish-ready store. */
  clearStreams(matchId) {
    const all = this.all();
    const current = all[matchId];
    if (!current) throw new Error('MainLive match not found');

    const next = {
      ...current,
      streams: [],
      hasStreams: false,
      streamCount: 0,
      streamUrl: null,
      streamHeaders: null,
      updatedAt: new Date().toISOString(),
    };
    all[matchId] = next;
    this.store.write({ matches: all });
    return next;
  }

  remove(matchId) {
    const all = this.all();
    if (!all[matchId]) throw new Error('MainLive match not found');
    delete all[matchId];
    this.store.write({ matches: all });
    return true;
  }

  /**
   * Delete MainLive matches whose kickoff was at least maxAgeHours ago (default 3h).
   * Returns removed matchIds.
   */
  purgeExpired({ maxAgeHours = 3, now = null } = {}) {
    const base = now ? toYangon(now) : nowYangon();
    if (!base || !base.isValid) return [];
    const cutoff = base.minus({ hours: maxAgeHours });
    const all = this.all();
    const removed = [];
    for (const [matchId, match] of Object.entries(all)) {
      const kickoff =
        toYangon(match?.kickoff) ||
        (match?.date ? combineDateAndTime(match.date, match.time || '00:00') : null);
      if (!kickoff || !kickoff.isValid) continue;
      if (kickoff <= cutoff) {
        delete all[matchId];
        removed.push(matchId);
      }
    }
    if (removed.length) this.store.write({ matches: all });
    return removed;
  }

  /**
   * Build Flutter delivery payload for mainlive.json (same shape as matches.json).
   */
  toDeliveryPayload() {
    // Refresh unlocked statuses before encrypt/publish.
    this.applyAutoStatuses();
    const matches = this.list().map((m) =>
      attachPublishedMatchUrls(
        toPublicMatch({
          ...m,
          // Flutter / matches.json clock: "7:30 PM" (store stays 24h HH:mm for admin).
          date: formatDateDisplay(m.kickoff) || m.date,
          time: formatTime12(m.kickoff) || m.time,
        }),
        m
      )
    );
    const payload = {
      version: 1,
      generatedAt: nowYangon().toISO(),
      timezone: 'Asia/Yangon',
      matchCount: matches.length,
      matches,
      meta: {
        feed: 'mainlive',
        source: 'admin',
        liveCount: matches.filter((m) => m.status === 'LIVE').length,
        scheduledCount: matches.filter((m) => m.status === 'Scheduled').length,
        endedCount: matches.filter((m) => m.status === 'END').length,
      },
    };
    payload.meta.checksum = hashPayload(sanitizeForCompare(payload));
    return encryptPublicMatchesPayload(payload);
  }
}

/** Public mainlive.json keeps embed. Numbered matchurl fields and search are not published. */
function attachPublishedMatchUrls(published, stored) {
  const next = published && typeof published === 'object' ? { ...published } : {};
  for (const key of Object.keys(next)) {
    if (/^matchurl\d+$/i.test(key)) delete next[key];
  }
  delete next.search;
  next.embed = normalizeEmbed(stored?.embed);
  return next;
}

function normalizeEmbed(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

function aggregateMatchUrlStatus(urls) {
  if (!urls.length) return null;
  if (urls.some((row) => row.status === 'SEARCHING')) return 'SEARCHING';
  if (urls.some((row) => row.status === 'AVAILABLE')) return 'AVAILABLE';
  if (urls.every((row) => row.status === 'FAILED')) return 'FAILED';
  if (urls.some((row) => row.status === 'SCHEDULED')) return 'SCHEDULED';
  return 'SEARCHING';
}

function sourcePagesFromUrls(urls) {
  const pages = {};
  urls.forEach((row, index) => {
    const key = row.source || `page${index + 1}`;
    if (!pages[key]) pages[key] = row.url;
    else pages[`${key}-${index + 1}`] = row.url;
  });
  return pages;
}

function normalizeMatchUrlList(input = {}, previous = []) {
  const prev = Array.isArray(previous) ? previous : [];
  const prevByUrl = new Map(prev.map((row) => [row.url, row]));
  if (Array.isArray(input.matchUrls)) {
    return dedupeMatchUrls(input.matchUrls, prevByUrl);
  }
  if (input.matchUrl !== undefined || input.url !== undefined) {
    const url = String(input.matchUrl ?? input.url ?? '').trim();
    if (!url) return [];
    return dedupeMatchUrls(
      [{ url, source: input.matchUrlSource || input.source || '' }],
      prevByUrl
    );
  }
  if (input.matchUrlSource !== undefined || input.source !== undefined) {
    const source = String(input.matchUrlSource || input.source || '').trim() || null;
    return prev.map((row, index) => (index === 0 ? { ...row, source } : row));
  }
  return prev;
}

function assertNoDuplicatePostedUrls(rows) {
  if (!Array.isArray(rows)) return;
  const seen = new Set();
  let slot = 0;
  for (const raw of rows) {
    const url = normalizeAdminPageUrl(
      typeof raw === 'string' ? raw : raw?.url || raw?.matchUrl || ''
    );
    if (!url) continue;
    slot += 1;
    if (seen.has(url)) {
      throw new Error(`This page URL is already on this match: ${url}`);
    }
    seen.add(url);
  }
}

/** A page URL can belong to only one MainLive match. */
function assertUniqueMainLiveMatchUrls(all, matchId, urls) {
  const taken = new Map();
  for (const [id, match] of Object.entries(all || {})) {
    if (id === matchId) continue;
    matchUrlEntries(match).forEach((row) => {
      const url = normalizeAdminPageUrl(row.url);
      if (!url || taken.has(url)) return;
      taken.set(url, match);
    });
  }
  const seen = new Set();
  urls.forEach((row) => {
    const url = normalizeAdminPageUrl(row?.url);
    if (!url) return;
    if (seen.has(url)) {
      throw new Error(`This page URL is already on this match: ${url}`);
    }
    seen.add(url);
    const other = taken.get(url);
    if (!other) return;
    const label =
      [other.homeTeam, other.awayTeam].filter(Boolean).join(' vs ') || other.matchId;
    throw new Error(`This page URL is already used on ${label}: ${url}`);
  });
}

function normalizeAdminPageUrl(raw) {
  let url = String(raw || '').trim();
  if (!url) return '';
  if (/^\/\//.test(url)) return `https:${url}`;
  if (!/^https?:\/\//i.test(url) && /^[\w.-]+\.[a-z]{2,}([/:?#]|$)/i.test(url)) {
    return `https://${url}`;
  }
  return url;
}

function postedMatchUrlRows(body = {}) {
  const rows = [];
  const seen = new Set();
  const push = (raw, fallbackSource) => {
    if (raw == null || raw === '') return;
    const url = normalizeAdminPageUrl(
      typeof raw === 'string' ? raw : raw?.url || raw?.matchUrl || ''
    );
    if (!url || seen.has(url)) return;
    seen.add(url);
    if (typeof raw === 'string') {
      rows.push({ url, source: fallbackSource || '' });
      return;
    }
    rows.push({ ...raw, url });
  };
  if (Array.isArray(body.matchUrls)) {
    for (const row of body.matchUrls) push(row, body.source || body.matchUrlSource);
  } else {
    push(body.matchUrls, body.source || body.matchUrlSource);
  }
  push(body.matchUrl, body.source || body.matchUrlSource);
  push(body.url, body.source || body.matchUrlSource);
  return rows;
}

function dedupeMatchUrls(rawRows, prevByUrl) {
  const out = [];
  for (const raw of rawRows) {
    const url = normalizeAdminPageUrl(
      typeof raw === 'string' ? raw : raw?.url || raw?.matchUrl || ''
    );
    if (!url || out.some((row) => row.url === url)) continue;
    const prev = prevByUrl.get(url);
    const hasSource =
      raw &&
      typeof raw === 'object' &&
      (Object.prototype.hasOwnProperty.call(raw, 'source') ||
        Object.prototype.hasOwnProperty.call(raw, 'matchUrlSource'));
    const requested = hasSource
      ? String(raw.source || raw.matchUrlSource || '').trim() || null
      : prev?.source || null;
    const source = looksLikeM3u8(url)
      ? requested
      : resolveManualMatchUrlSource(requested, url);
    out.push({
      url,
      source,
      status: looksLikeM3u8(url) ? 'AVAILABLE' : prev?.status || 'SEARCHING',
      error: prev?.error || null,
      attempts: prev?.attempts || 0,
      extractedAt: prev?.extractedAt || null,
    });
  }
  return out;
}

function assignMatchUrls(next, urls, current) {
  const previousPrimary = String(current?.matchUrl || '').trim();
  next.matchUrls = urls;
  const first = urls[0] || null;
  next.matchUrl = first?.url || null;
  next.matchUrlSource = first?.source || null;
  const primaryChanged = next.matchUrl !== previousPrimary;
  const kept = new Set(urls.map((row) => row.url));
  next.streams = (next.streams || []).filter((stream) => {
    const page = String(stream.pageUrl || '').trim();
    if (page) return kept.has(page);
    const manual = String(stream.source || '').toLowerCase() === 'manual';
    if (manual) return true;
    return !primaryChanged;
  });
  for (const row of urls) {
    if (!looksLikeM3u8(row.url)) continue;
    const already = (next.streams || []).some((stream) => String(stream.url || '').trim() === row.url);
    if (!already) {
      const added = normalizeStreamsInput({ streamUrl: row.url, streamName: 'HD' });
      for (const stream of added) stream.pageUrl = row.url;
      next.streams = [...(next.streams || []), ...added];
    }
    row.status = 'AVAILABLE';
    row.error = null;
  }
  next.hasStreams = next.streams.length > 0;
  next.streamCount = next.streams.length;
  next.streamUrl = next.streams[0]?.url || null;
  next.streamHeaders = next.streams[0]?.headers || null;
  next.sourcePages = sourcePagesFromUrls(urls);
  next.matchUrlStatus = aggregateMatchUrlStatus(urls);
  next.matchUrlExtractAttempts = first?.attempts || 0;
  next.matchUrlExtractAt = first?.extractedAt || null;
  next.matchUrlExtractError = first?.status === 'FAILED' ? first.error : null;
  if (primaryChanged && next.matchUrl && !looksLikeM3u8(next.matchUrl)) {
    const fresh = urls.find((row) => row.url === next.matchUrl);
    if (fresh && !fresh.extractedAt) {
      next.matchUrlExtractAttempts = 0;
      next.matchUrlExtractAt = null;
      next.matchUrlExtractError = null;
    }
  }
}

function newStreamId() {
  return `ml_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * Build stream.headers for Flutter playback
 * (UA / Referer / optional Origin / optional Cookie).
 */
function normalizeStreamHeaders(raw = {}, fallback = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const headers = {
    'User-Agent': String(
      src['User-Agent'] || src['user-agent'] || src.userAgent || fallback.userAgent || ''
    ).trim(),
    Referer: String(
      src.Referer || src.referer || fallback.referer || ''
    ).trim(),
  };
  const origin = String(
    src.Origin || src.origin || fallback.origin || ''
  ).trim();
  if (origin) headers.Origin = origin;
  const cookie = String(
    src.Cookie || src.cookie || fallback.cookie || ''
  ).trim();
  if (cookie) headers.Cookie = cookie;
  return fillOriginFromReferer(headers);
}

/**
 * Accept either:
 * - streams: [{ name|quality, url, headers?, type? }, ...]
 * - legacy streamUrl + streamName
 */
function normalizeStreamsInput(input = {}) {
  const rows = [];

  if (Array.isArray(input.streams) && input.streams.length) {
    for (const raw of input.streams) {
      if (!raw || typeof raw !== 'object') continue;
      const url = String(raw.url || raw.streamUrl || '').trim();
      if (!url) continue;
      const name =
        String(raw.name || raw.quality || raw.streamName || 'HD').trim() || 'HD';
      const headerSource = {
        ...(raw.streamHeaders && typeof raw.streamHeaders === 'object' ? raw.streamHeaders : {}),
        ...(raw.headers && typeof raw.headers === 'object' ? raw.headers : {}),
      };
      const headers = normalizeStreamHeaders(headerSource, {
        userAgent: raw.userAgent,
        referer: raw.referer,
        origin: raw.origin,
        cookie: raw.cookie || raw.playbackCookie || headerSource.Cookie || headerSource.cookie,
      });
      rows.push({
        id: String(raw.id || '').trim() || newStreamId(),
        source: String(raw.source || 'manual').trim() || 'manual',
        type: String(raw.type || 'm3u8').trim() || 'm3u8',
        quality: name,
        name,
        url,
        headers,
        streamHeaders: headers,
        active: raw.active !== false,
        priority: Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 1000 - rows.length,
        checkedAt: new Date().toISOString(),
      });
    }
  }

  if (!rows.length) {
    const url = String(input.streamUrl || input.url || '').trim();
    if (url) {
      const name = String(input.streamName || input.quality || 'HD').trim() || 'HD';
      const headers = normalizeStreamHeaders(
        {
          ...(input.streamHeaders && typeof input.streamHeaders === 'object' ? input.streamHeaders : {}),
          ...(input.headers && typeof input.headers === 'object' ? input.headers : {}),
        },
        {
          userAgent: input.userAgent,
          referer: input.referer,
          origin: input.origin,
          cookie: input.cookie || input.playbackCookie,
        }
      );
      rows.push({
        id: newStreamId(),
        source: 'manual',
        type: 'm3u8',
        quality: name,
        name,
        url,
        headers,
        streamHeaders: headers,
        active: true,
        priority: 1000,
        checkedAt: new Date().toISOString(),
      });
    }
  }

  return rows;
}

function normalizeStatus(raw) {
  const s = String(raw || 'Scheduled').trim();
  if (s === 'LIVE' || s === 'END' || s === 'Scheduled' || s === 'PREPARING_STREAM') return s;
  const lower = s.toLowerCase();
  if (lower === 'live') return 'LIVE';
  if (lower === 'end' || lower === 'ended' || lower === 'finished') return 'END';
  if (lower.includes('prepar')) return 'PREPARING_STREAM';
  return 'Scheduled';
}

module.exports = {
  MainLiveService,
  normalizeAdminPageUrl,
  postedMatchUrlRows,
  isMainLiveAutoStatusEligible,
  resolveMainLiveAutoStatus,
};
