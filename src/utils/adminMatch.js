const { applyAdminMatchUrl } = require('./matchUrlDiscovery');

function emptyAdminMatchDoc() {
  return {
    version: 1,
    generatedAt: null,
    timezone: 'Asia/Yangon',
    matchCount: 0,
    matches: [],
    meta: { feed: 'admin-match' },
  };
}

/** Full former matches.json row (fixture + matchUrl + streams + h2h), not a sparse override. */
function isFullAdminMatch(m) {
  return Boolean(
    m &&
      (m.homeTeam ||
        m.awayTeam ||
        m.kickoff ||
        m.h2h !== undefined ||
        m.matchUrlSearch ||
        m.sourcePages)
  );
}

function toAdminMatchDoc(content) {
  const matches = Array.isArray(content?.matches) ? content.matches : [];
  const meta =
    content?.meta && typeof content.meta === 'object' ? { ...content.meta } : {};
  meta.feed = 'admin-match';
  return {
    version: content?.version || 1,
    generatedAt: content?.generatedAt || null,
    timezone: content?.timezone || 'Asia/Yangon',
    matchCount: content?.matchCount ?? matches.length,
    matches,
    meta,
  };
}

/** File name under GITHUB_CONFIG_PATH. Default: admin-match.json */
function adminMatchFileName(env = process.env) {
  const raw = String(env.GITHUB_ADMIN_MATCH_PATH || 'admin-match.json').trim().replace(/^\/+/, '');
  const base = String(env.GITHUB_CONFIG_PATH || 'config').replace(/\/+$/, '');
  if (raw.startsWith(`${base}/`)) return raw.slice(base.length + 1);
  return raw || 'admin-match.json';
}

function listAdminEntries(doc) {
  const raw = doc?.matches;
  if (Array.isArray(raw)) {
    return raw.filter((e) => e && e.matchId);
  }
  if (raw && typeof raw === 'object') {
    return Object.values(raw).filter((e) => e && e.matchId);
  }
  return [];
}

function normalizeAdminEntry(input = {}) {
  const matchId = String(input.matchId || '').trim();
  if (!matchId) return null;
  const matchUrl = String(input.matchUrl || input.url || '').trim();
  const streamUrl = String(input.streamUrl || '').trim();
  const source = String(input.source || '').trim().toLowerCase();
  const headers = input.headers && typeof input.headers === 'object' ? input.headers : {};
  return {
    matchId,
    source: source || '',
    matchUrl,
    streamUrl,
    quality: String(input.quality || input.streamName || 'HD').trim() || 'HD',
    headers: {
      'User-Agent': String(headers['User-Agent'] || headers.userAgent || '').trim(),
      Referer: String(headers.Referer || headers.referer || '').trim(),
      ...(headers.Origin || headers.origin
        ? { Origin: String(headers.Origin || headers.origin).trim() }
        : {}),
      ...(headers.Cookie || headers.cookie
        ? { Cookie: String(headers.Cookie || headers.cookie).trim() }
        : {}),
    },
    updatedAt: input.updatedAt || new Date().toISOString(),
  };
}

function withMergedManualStatuses(base, matches, local, remote) {
  const manualStatuses = {
    ...collectManualStatuses(remote),
    ...collectManualStatuses(local),
  };
  const stamped = (matches || []).map((match) => {
    const locked = match?.matchId ? manualStatuses[match.matchId] : null;
    if (!locked?.status) return match;
    return {
      ...match,
      status: locked.status,
      manualStatus: locked.status,
      statusLocked: true,
    };
  });
  return toAdminMatchDoc({
    ...(base || {}),
    matches: stamped,
    matchCount: stamped.length,
    meta: {
      ...((base && base.meta) || {}),
      feed: 'admin-match',
      manualStatuses,
    },
  });
}

function mergeAdminMatchDocs(local, remote) {
  const localMatches = listAdminEntries(local);
  const remoteMatches = listAdminEntries(remote);
  if (!localMatches.length && !remoteMatches.length) {
    return withMergedManualStatuses(local || remote || emptyAdminMatchDoc(), [], local, remote);
  }
  if (!localMatches.length) return withMergedManualStatuses(remote, remoteMatches, local, remote);
  if (!remoteMatches.length) return withMergedManualStatuses(local, localMatches, local, remote);

  const localFull = localMatches.some(isFullAdminMatch);
  const remoteFull = remoteMatches.some(isFullAdminMatch);
  if (localFull || remoteFull) {
    const byId = new Map();
    for (const m of remoteMatches) {
      if (m?.matchId) byId.set(m.matchId, m);
    }
    for (const m of localMatches) {
      if (!m?.matchId) continue;
      if (isFullAdminMatch(m)) {
        byId.set(m.matchId, m);
        continue;
      }
      const prev = byId.get(m.matchId);
      const overlay = normalizeAdminEntry(m);
      byId.set(
        m.matchId,
        prev && overlay ? applyAdminEntryToFixture(prev, overlay) : m
      );
    }
    const base = localFull ? local : remote;
    return withMergedManualStatuses(base, [...byId.values()], local, remote);
  }

  const byId = new Map();
  for (const entry of remoteMatches) {
    const n = normalizeAdminEntry(entry);
    if (n) byId.set(n.matchId, n);
  }
  for (const entry of localMatches) {
    const n = normalizeAdminEntry(entry);
    if (n) byId.set(n.matchId, n);
  }
  return withMergedManualStatuses({ version: 1 }, [...byId.values()], local, remote);
}

function upsertAdminEntry(doc, input) {
  const entry = normalizeAdminEntry({
    ...input,
    updatedAt: new Date().toISOString(),
  });
  if (!entry) throw new Error('matchId is required');
  const matches = listAdminEntries(doc);
  const idx = matches.findIndex((e) => e.matchId === entry.matchId);
  if (idx >= 0 && isFullAdminMatch(matches[idx])) {
    const next = matches.slice();
    next[idx] = applyAdminEntryToFixture(matches[idx], entry);
    return toAdminMatchDoc({ ...doc, matches: next, matchCount: next.length });
  }
  const rest = matches.filter((e) => e.matchId !== entry.matchId);
  if (matches.some(isFullAdminMatch)) {
    const next = [...rest, { matchId: entry.matchId, ...entry }];
    return toAdminMatchDoc({ ...doc, matches: next, matchCount: next.length });
  }
  return { version: 1, matches: [...rest, entry] };
}

function removeAdminEntry(doc, matchId) {
  const id = String(matchId || '').trim();
  const matches = listAdminEntries(doc);
  if (matches.some(isFullAdminMatch)) {
    const next = matches.map((m) => {
      if (m.matchId !== id) return m;
      const copy = { ...m };
      delete copy.adminManual;
      delete copy.adminSkipExtract;
      return copy;
    });
    return toAdminMatchDoc({ ...doc, matches: next, matchCount: next.length });
  }
  return {
    version: 1,
    matches: matches.filter((e) => e.matchId !== id),
  };
}

/** Clear stored streamUrl / streams for one admin-match row (keeps Match URL). */
function clearAdminStreamUrl(doc, matchId) {
  const id = String(matchId || '').trim();
  const matches = listAdminEntries(doc);
  let changed = false;
  const next = matches.map((m) => {
    if (m.matchId !== id) return m;
    changed = true;
    if (isFullAdminMatch(m)) {
      const copy = {
        ...m,
        streams: [],
        streamUrl: null,
        streamHeaders: null,
        hasStreams: false,
        streamCount: 0,
        streamStatus: null,
        streamsCleared: true,
      };
      if (copy.adminManual && typeof copy.adminManual === 'object') {
        copy.adminManual = { ...copy.adminManual, streamUrl: '' };
      }
      delete copy.adminSkipExtract;
      return copy;
    }
    return {
      ...m,
      streamUrl: '',
      quality: m.quality || 'HD',
      headers: m.headers || { 'User-Agent': '', Referer: '' },
      streamsCleared: true,
      updatedAt: new Date().toISOString(),
    };
  });
  if (!changed) return doc;
  return toAdminMatchDoc({ ...doc, matches: next, matchCount: next.length });
}

function findAdminEntry(doc, matchId) {
  const id = String(matchId || '').trim();
  return listAdminEntries(doc).find((e) => e.matchId === id) || null;
}

function adminManualStream(entry) {
  if (!entry?.streamUrl) return null;
  return {
    source: 'manual',
    type: 'm3u8',
    quality: entry.quality || 'HD',
    name: entry.quality || 'HD',
    url: entry.streamUrl,
    headers: entry.headers || { 'User-Agent': '', Referer: '' },
    streamHeaders: entry.headers || { 'User-Agent': '', Referer: '' },
    active: true,
    priority: 1000,
    adminStream: true,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Stamp an existing FotMob fixture with admin-match.json (no new scraper).
 */
function applyAdminEntryToFixture(fixture, entry) {
  if (!fixture || !entry) return fixture;
  let next = fixture;
  const source = entry.source || fixture.matchUrlSource || 'cakhia';
  if (entry.matchUrl) {
    next = applyAdminMatchUrl(next, source, entry.matchUrl);
  }
  const stream = adminManualStream(entry);
  if (stream) {
    const others = (next.streams || []).filter((s) => !s.adminStream);
    next = {
      ...next,
      streams: [stream, ...others],
      streamUrl: stream.url,
      streamHeaders: stream.headers,
      adminSkipExtract: true,
    };
  }
  return {
    ...next,
    adminManual: {
      matchUrl: entry.matchUrl || '',
      streamUrl: entry.streamUrl || '',
      source,
    },
  };
}

function hasText(value) {
  return Boolean(String(value || '').trim());
}

/**
 * Keep AUTO Match URL / stream from a previous admin-match.json row.
 * Does not mark the fixture manual — discovery can still improve it.
 */
function applyStickyStoredMatch(fixture, stored) {
  if (!fixture || !stored || !isFullAdminMatch(stored)) return fixture;
  const next = { ...fixture };
  if (!hasText(next.matchUrl) && hasText(stored.matchUrl)) {
    next.matchUrl = stored.matchUrl;
    next.matchUrlStatus = stored.matchUrlStatus || next.matchUrlStatus || 'MATCH_URL_CONFIRMED';
    next.matchUrlSource = stored.matchUrlSource || next.matchUrlSource || null;
    next.matchUrlAttempts = Math.max(
      Number(next.matchUrlAttempts) || 0,
      Number(stored.matchUrlAttempts) || 0
    );
    next.lastMatchUrlAttemptAt =
      next.lastMatchUrlAttemptAt || stored.lastMatchUrlAttemptAt || null;
    const nextPages = next.sourcePages && typeof next.sourcePages === 'object'
      ? next.sourcePages
      : {};
    const prevPages = stored.sourcePages && typeof stored.sourcePages === 'object'
      ? stored.sourcePages
      : {};
    if (!Object.keys(nextPages).length && Object.keys(prevPages).length) {
      next.sourcePages = { ...prevPages };
    } else if (!Object.keys(next.sourcePages || {}).length && hasText(stored.matchUrlSource)) {
      next.sourcePages = { [String(stored.matchUrlSource).trim().toLowerCase()]: stored.matchUrl };
    }
    if (stored.matchUrlSearch && typeof stored.matchUrlSearch === 'object') {
      next.matchUrlSearch = next.matchUrlSearch && typeof next.matchUrlSearch === 'object'
        ? {
            ...stored.matchUrlSearch,
            ...next.matchUrlSearch,
            sources: {
              ...(stored.matchUrlSearch.sources || {}),
              ...(next.matchUrlSearch.sources || {}),
            },
          }
        : stored.matchUrlSearch;
    }
  }
  // Admin one-shot clear: keep streams empty and do not restore from stored.
  // Only honor fixture.streamsCleared (not stored) so a later scrape can refill.
  if (fixture.streamsCleared) {
    next.streams = [];
    next.streamUrl = null;
    next.streamHeaders = null;
    next.hasStreams = false;
    next.streamCount = 0;
    next.streamStatus = null;
    next.streamsCleared = true;
    return next;
  }
  if (!hasText(next.streamUrl) && hasText(stored.streamUrl)) {
    next.streamUrl = stored.streamUrl;
    next.streamHeaders = next.streamHeaders || stored.streamHeaders || null;
    next.streamStatus = next.streamStatus || stored.streamStatus || null;
  }
  if (!(next.streams || []).length && (stored.streams || []).length) {
    next.streams = stored.streams;
  }
  return next;
}

function snapshotFromMatch(match) {
  if (!match || typeof match !== 'object') return null;
  return {
    matchId: match.matchId,
    homeTeam: match.homeTeam || '',
    awayTeam: match.awayTeam || '',
    league: match.league || '',
    leagueIcon: match.leagueIcon || null,
    date: match.date || '',
    time: match.time || '',
    kickoff: match.kickoff || null,
    matchUrl: match.matchUrl || null,
    streamUrl: match.streamUrl || null,
    streams: Array.isArray(match.streams) ? match.streams : [],
  };
}

/** Admin-picked SecondLive statuses. Automatic sync must not drop these. */
function collectManualStatuses(doc) {
  const raw = doc?.meta?.manualStatuses;
  const map = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [id, rec] of Object.entries(raw)) {
      if (!id || !rec?.status || rec.statusLocked === false) continue;
      map[id] = {
        status: rec.status,
        statusLocked: true,
        updatedAt: rec.updatedAt || null,
        ...(rec.snapshot && typeof rec.snapshot === 'object'
          ? { snapshot: rec.snapshot }
          : {}),
      };
    }
  }
  for (const match of listAdminEntries(doc)) {
    if (!match?.matchId || !match.statusLocked || !match.status || map[match.matchId]) continue;
    map[match.matchId] = {
      status: match.status,
      statusLocked: true,
      updatedAt: match.updatedAt || null,
      snapshot: snapshotFromMatch(match),
    };
  }
  return map;
}

function applyStoredManualStatus(match, doc) {
  if (!match?.matchId) return match;
  const rec = collectManualStatuses(doc)[match.matchId];
  if (!rec?.status) return match;
  return {
    ...match,
    status: rec.status,
    manualStatus: rec.status,
    statusLocked: true,
  };
}

/**
 * Write one admin-picked status onto admin-match.json.
 * Stored under meta.manualStatuses so a later full sync cannot replace it.
 */
function isEndedAdminStatus(status) {
  const value = String(status || '').trim().toLowerCase();
  return value === 'end' || value === 'ended' || value === 'finished';
}

function setManualMatchStatus(doc, matchId, status, snapshot = null) {
  const id = String(matchId || '').trim();
  const nextStatus = isEndedAdminStatus(status) ? 'END' : String(status || '').trim();
  if (!id || !nextStatus) throw new Error('matchId and status are required');
  const base = toAdminMatchDoc(doc || emptyAdminMatchDoc());
  const manualStatuses = collectManualStatuses(base);
  const prev = manualStatuses[id] || {};
  const snap =
    snapshot && typeof snapshot === 'object'
      ? { ...snapshotFromMatch(snapshot), matchId: id }
      : prev.snapshot || null;
  manualStatuses[id] = {
    status: nextStatus,
    statusLocked: true,
    updatedAt: new Date().toISOString(),
    ...(snap ? { snapshot: { ...snap, status: nextStatus, statusLocked: true } } : {}),
  };
  // A manual End leaves the Match list. The lock stays so the next scrape
  // cannot put the same fixture back before kickoff+3h.
  const matches = listAdminEntries(base)
    .filter((match) => !(match.matchId === id && nextStatus === 'END'))
    .map((match) => {
      if (match.matchId !== id) return match;
      return {
        ...match,
        status: nextStatus,
        manualStatus: nextStatus,
        statusLocked: true,
      };
    });
  return toAdminMatchDoc({
    ...base,
    matches,
    matchCount: matches.length,
    meta: {
      ...(base.meta || {}),
      feed: 'admin-match',
      manualStatuses,
    },
  });
}

function preserveDiscoveredFields(previousDoc, nextDoc) {
  const prevById = new Map(
    listAdminEntries(previousDoc).map((m) => [m.matchId, m])
  );
  // Previous locks win. A pipeline republish must not replace an admin status.
  const manualStatuses = {
    ...collectManualStatuses(nextDoc),
    ...collectManualStatuses(previousDoc),
  };
  const matches = listAdminEntries(nextDoc).map((m) => {
    const prev = prevById.get(m.matchId);
    let sticky = prev ? applyStickyStoredMatch(m, prev) : m;
    const prevManualUrl = String(prev?.adminManual?.matchUrl || '').trim();
    const keptManualUrl = String(sticky?.matchUrl || sticky?.adminManual?.matchUrl || '').trim();
    if (prevManualUrl && !sticky.adminManual && (!keptManualUrl || keptManualUrl === prevManualUrl)) {
      sticky = { ...sticky, adminManual: { ...prev.adminManual } };
    }
    const locked = manualStatuses[sticky.matchId];
    if (!locked?.status) return sticky;
    return {
      ...sticky,
      status: locked.status,
      manualStatus: locked.status,
      statusLocked: true,
    };
  });
  const prevMeta =
    previousDoc?.meta && typeof previousDoc.meta === 'object' ? previousDoc.meta : {};
  const nextMeta = nextDoc?.meta && typeof nextDoc.meta === 'object' ? nextDoc.meta : {};
  return toAdminMatchDoc({
    ...nextDoc,
    matches,
    matchCount: matches.length,
    meta: {
      ...nextMeta,
      ...prevMeta,
      feed: 'admin-match',
      manualStatuses,
    },
  });
}

function extractOverrideEntry(stored) {
  if (!stored?.matchId) return null;
  const manual = stored.adminManual;
  if (manual && (manual.matchUrl || manual.streamUrl)) {
    return normalizeAdminEntry({
      matchId: stored.matchId,
      source: manual.source || stored.matchUrlSource || stored.source,
      matchUrl: manual.matchUrl,
      streamUrl: manual.streamUrl,
      quality: stored.quality,
      headers: stored.streamHeaders || stored.headers,
    });
  }
  const manualSource = Object.entries(stored.matchUrlSearch?.sources || {}).find(
    ([, row]) => row?.manual && String(row.matchUrl || '').trim() && !row.broken
  );
  if (manualSource) {
    return normalizeAdminEntry({
      matchId: stored.matchId,
      source: manualSource[0],
      matchUrl: manualSource[1].matchUrl,
      streamUrl: stored.adminManual?.streamUrl || '',
      quality: stored.quality,
      headers: stored.streamHeaders || stored.headers,
    });
  }
  if (!isFullAdminMatch(stored) && (stored.matchUrl || stored.streamUrl)) {
    return normalizeAdminEntry(stored);
  }
  return null;
}

function listOverrideEntries(doc) {
  return listAdminEntries(doc).map(extractOverrideEntry).filter(Boolean);
}

function applyAdminMatchDocToMatches(matches = [], doc) {
  const storedById = new Map(
    listAdminEntries(doc).map((e) => [e.matchId, e])
  );
  const overrideById = new Map(
    listOverrideEntries(doc).map((e) => [e.matchId, e])
  );
  const stamped = !storedById.size
    ? matches || []
    : (matches || []).map((m) => {
        const stored = storedById.get(m.matchId);
        let next = stored ? applyStickyStoredMatch(m, stored) : m;
        const entry = overrideById.get(m.matchId);
        return entry ? applyAdminEntryToFixture(next, entry) : next;
      });
  return stamped.map((match) => applyStoredManualStatus(match, doc));
}

/**
 * Admin panel list: saved manual status wins. A manual End is omitted —
 * that row has left the Match list and must not be put back from its snapshot.
 */
function overlayManualStatusesForAdmin(matches, doc) {
  const list = (matches || [])
    .map((match) => applyStoredManualStatus(match, doc))
    .filter((match) => !isEndedAdminStatus(match.status) && !isEndedAdminStatus(match.manualStatus));
  const seen = new Set(list.map((match) => match.matchId).filter(Boolean));
  for (const [matchId, rec] of Object.entries(collectManualStatuses(doc))) {
    if (seen.has(matchId) || isEndedAdminStatus(rec.status)) continue;
    const snap = rec.snapshot && typeof rec.snapshot === 'object' ? rec.snapshot : {};
    list.push({
      ...snap,
      matchId,
      homeTeam: snap.homeTeam || '(saved)',
      awayTeam: snap.awayTeam || '',
      league: snap.league || '',
      status: rec.status,
      manualStatus: rec.status,
      statusLocked: true,
      streams: Array.isArray(snap.streams) ? snap.streams : [],
    });
  }
  return list;
}

module.exports = {
  emptyAdminMatchDoc,
  isFullAdminMatch,
  toAdminMatchDoc,
  adminMatchFileName,
  listAdminEntries,
  listOverrideEntries,
  extractOverrideEntry,
  normalizeAdminEntry,
  mergeAdminMatchDocs,
  upsertAdminEntry,
  removeAdminEntry,
  clearAdminStreamUrl,
  findAdminEntry,
  adminManualStream,
  applyAdminEntryToFixture,
  applyStickyStoredMatch,
  preserveDiscoveredFields,
  applyAdminMatchDocToMatches,
  collectManualStatuses,
  applyStoredManualStatus,
  setManualMatchStatus,
  overlayManualStatusesForAdmin,
};
