const { logger, logEvent, events } = require('../utils/logger');
const {
  getCheckIntervalMinutes,
  minutesUntilKickoff,
  resolveStreamSearchSlot,
  resolveAnyMatchUrlSlot,
  isStreamSearchStopped,
  STREAM_EXTRACT_LEAD_MIN,
  STREAM_SEARCH_STOP_AFTER_MIN,
  nowYangon,
  nowUtcUnixSeconds,
} = require('../utils/time');
const { StreamValidator } = require('./streamValidator');
const { MatchMerger } = require('./matchMerger');
const { enrichMatchState } = require('./statusService');
const {
  needsMatchUrlDiscovery,
  applySourceDiscoveryResult,
  skipDiscoveryKeepKnown,
  finalizeMatchUrlStatus,
  getSourceMatchUrlState,
  sourceHasSavedMatchUrl,
  matchUrlHuntCatchupSlot,
  matchUrlJobKey,
  isTransientDiscoverError,
  classifySourceError,
} = require('../utils/matchUrlDiscovery');
const { MATCH_URL_STATUS } = require('../utils/streamUrlHelper');
const { selectedServerNameSet } = require('../utils/streamServerName');
const { JobQueue, scraperConcurrency } = require('../utils/jobQueue');
const {
  STREAM_SOURCE_STATUS,
  MAX_POST_KICKOFF_ATTEMPTS,
  extractJobKey,
  isValidatedStream,
  isHttp403BlockedStream,
  isKeptAfterValidation,
  sourceHasValidatedStream,
  decideSourceExtract,
  nextSourceStateAfterAttempt,
  aggregateStreamStatus,
  firstValidatedStreamUrl,
  firstValidatedStreamHeaders,
  aggregateValidationFields,
  maxSourceAttempts,
  normalizeValidationReason,
  normalizeExtractError,
  isKnownValidationReason,
  isBrowserProtocolError,
  readSourceExtractState,
  sourceNeedsMorePlayerStreams,
} = require('../utils/streamExtractPolicy');
const { isFlutterPublishableStream } = require('../utils/streamHeaders');

/**
 * Production multi-source streaming extraction engine (matches.json).
 *
 * Kickoff-relative search slots (no fixed daily times):
 *  Match URL: −60 / −45 / −30 (max 3 per source)
 *  Stream extract: −30 / −20 / −10 / −5 / kickoff / +5 / +10
 * Stop all searching at +15m (keep already-found valid streams).
 *
 * Per source: skip once AVAILABLE; permanently FAILED after 3 post-kickoff attempts;
 * extract jobs queued at SCRAPER_CONCURRENCY (default 2).
 * Match-by-match sequential processing; all enabled sources checked.
 */
class StreamEngine {
  constructor({ sources = [], validator, merger, scraperMonitor, onMatchUpdated } = {}) {
    this.sources = sources
      .filter((s) => s && s.config?.enabled !== false)
      .sort(
        (a, b) => Number(b.config?.priority || 0) - Number(a.config?.priority || 0)
      );
    const sourceConfigs = {};
    for (const src of this.sources) {
      if (src?.name) sourceConfigs[src.name] = src.config || {};
    }
    this.validator = validator || new StreamValidator({ sourceConfigs });
    this.merger = merger || new MatchMerger(this.validator);
    this.lastCheckByMatch = new Map();
    this.scraperMonitor = scraperMonitor || null;
    this.onMatchUpdated = typeof onMatchUpdated === 'function' ? onMatchUpdated : null;
    this.extractQueue = new JobQueue({ concurrency: scraperConcurrency() });
    this._matchApplyLocks = new Map();
    this.lastDiscoverMeta = {};
    this._activeMatchUrlJobs = new Set();
    this.lastDiscoveryAt = null;
    this.lastDiscoverySummary = null;
    this.lastExtractAt = null;
    this.lastExtractSummary = null;
  }

  shouldCheck(match) {
    const status = match.status || 'Scheduled';
    const interval = getCheckIntervalMinutes(match.kickoff, status);
    if (interval == null) return false;

    const last = this.lastCheckByMatch.get(match.matchId);
    if (!last) return true;

    const elapsedMin = (Date.now() - last) / 60000;
    return elapsedMin >= interval;
  }

  markChecked(matchId) {
    this.lastCheckByMatch.set(matchId, Date.now());
  }

  ensureStreamSearch(match) {
    const prev = match.streamSearch && typeof match.streamSearch === 'object'
      ? match.streamSearch
      : {};
    const sources = { ...(prev.sources || {}) };

    // Preserve AVAILABLE only for sources that already have a *validated* stream
    for (const s of match.streams || []) {
      const name = s?.source;
      if (!name || !isValidatedStream(s)) continue;
      const existing = sources[name] || {};
      if (existing.status === STREAM_SOURCE_STATUS.AVAILABLE) continue;
      sources[name] = {
        status: STREAM_SOURCE_STATUS.AVAILABLE,
        attempts: Number(existing.attempts) || 1,
        postKickoffAttempts: Number(existing.postKickoffAttempts) || 0,
        lastError: null,
        lastAttemptAt: existing.lastAttemptAt || null,
        updatedAt: existing.updatedAt || new Date().toISOString(),
        slotsDone: { ...(existing.slotsDone || {}) },
      };
    }

    return {
      started: Boolean(prev.started) || Object.keys(sources).length > 0,
      stopped: Boolean(prev.stopped),
      stopTime: prev.stopTime || null,
      slotsDone: { ...(prev.slotsDone || {}) },
      sources,
    };
  }

  sourceState(streamSearch, sourceName) {
    return readSourceExtractState(streamSearch, sourceName);
  }

  /**
   * True extract never ran: no per-source attempts and no validated streams.
   * Ignores a stale started=true stamp from the old idle path.
   */
  extractNeverReallyStarted(fixture) {
    const search =
      fixture?.streamSearch && typeof fixture.streamSearch === 'object'
        ? fixture.streamSearch
        : {};
    if (search.stopped) return false;
    if (Object.keys(search.sources || {}).length > 0) return false;
    const hasStream =
      Boolean(fixture?.streamUrl) ||
      (Array.isArray(fixture?.streams) &&
        fixture.streams.some((s) => isValidatedStream(s)));
    return !hasStream;
  }

  /**
   * Pipeline hung through the stream window with no extract started.
   * Allow one catch-up search until 30 minutes after kickoff.
   */
  missedExtractCatchup(fixture) {
    const search = fixture?.streamSearch && typeof fixture.streamSearch === 'object'
      ? fixture.streamSearch
      : {};
    if (search.stopped) return false;
    if (!this.extractNeverReallyStarted(fixture)) return false;
    const mins = minutesUntilKickoff(fixture?.kickoff);
    if (mins == null) return false;
    if (mins > STREAM_EXTRACT_LEAD_MIN) return false;
    if (mins <= -STREAM_SEARCH_STOP_AFTER_MIN) return false;
    return true;
  }

  /**
   * Match URL present (Admin/manual or discovery) but no validated m3u8 yet.
   * Runs from −30 through kickoff+30 — not only after kickoff — so Admin URLs
   * added mid-window are not stuck behind shouldCheck / missed slots.
   */
  lateUrlExtractCatchup(fixture) {
    const mins = minutesUntilKickoff(fixture?.kickoff);
    if (mins == null) return false;
    if (mins > STREAM_EXTRACT_LEAD_MIN) return false;
    if (mins <= -STREAM_SEARCH_STOP_AFTER_MIN) return false;
    return this.sources.some((s) => {
      if (!sourceHasSavedMatchUrl(getSourceMatchUrlState(fixture, s.name))) return false;
      const st = readSourceExtractState(fixture?.streamSearch, s.name);
      if (
        st.status === STREAM_SOURCE_STATUS.FAILED &&
        st.postKickoffAttempts >= MAX_POST_KICKOFF_ATTEMPTS
      ) {
        return false;
      }
      return !sourceHasValidatedStream(fixture, s.name);
    });
  }

  /**
   * Source already has a playable URL but not TOM + HDTOM (or max player tabs).
   * Re-extract while the match is still LIVE.
   */
  incompletePlayerCatchup(fixture) {
    const mins = minutesUntilKickoff(fixture?.kickoff);
    if (mins == null || mins > STREAM_EXTRACT_LEAD_MIN) return false;
    if (mins <= -STREAM_SEARCH_STOP_AFTER_MIN) return false;
    return this.sources.some((s) => {
      if (!sourceHasSavedMatchUrl(getSourceMatchUrlState(fixture, s.name))) return false;
      const st = readSourceExtractState(fixture?.streamSearch, s.name);
      if (
        st.status === STREAM_SOURCE_STATUS.FAILED &&
        st.postKickoffAttempts >= MAX_POST_KICKOFF_ATTEMPTS
      ) {
        return false;
      }
      return sourceNeedsMorePlayerStreams(fixture, s.name);
    });
  }

  catchupSlot() {
    return {
      id: 'catchup',
      attempt: 1,
      postKickoff: true,
      minExclusive: -STREAM_SEARCH_STOP_AFTER_MIN,
      maxInclusive: -STREAM_SEARCH_STOP_AFTER_MIN,
    };
  }

  /**
   * Whether this match should deep-extract streams in the current kickoff slot.
   * force=true may re-run a completed slot, but MUST NOT bypass the −30 lead
   * gate or the kickoff+30 stop (checked before force).
   */
  shouldExtractStreams(fixture, { force = false } = {}) {
    if (fixture?.adminSkipExtract && fixture?.streamUrl) return false;
    const mins = minutesUntilKickoff(fixture.kickoff);
    if (mins == null) return false;
    // Hard gate: never extract before −30m, even with forceStreamCheck.
    if (mins > STREAM_EXTRACT_LEAD_MIN) return false;
    // Hard gate: never extract once 30 minutes after kickoff have passed.
    if (mins <= -STREAM_SEARCH_STOP_AFTER_MIN) return false;

    const catchup =
      this.missedExtractCatchup(fixture) ||
      this.lateUrlExtractCatchup(fixture) ||
      this.incompletePlayerCatchup(fixture);
    if (!catchup) {
      if (isStreamSearchStopped(fixture.kickoff, fixture.streamSearch)) return false;
      if (mins <= -STREAM_SEARCH_STOP_AFTER_MIN) return false;
    }

    if (force) return true;

    const slot =
      resolveStreamSearchSlot(fixture.kickoff) || (catchup ? this.catchupSlot() : null);
    if (!slot) return catchup;

    const search = this.ensureStreamSearch(fixture);
    const anyDue = this.sources.some((s) => {
      const decision = decideSourceExtract({
        sourceName: s.name,
        streamSearch: search,
        matchUrlState: getSourceMatchUrlState(fixture, s.name),
        slot,
        stopped: false,
        force,
        match: fixture,
      });
      return !decision.skip;
    });
    return anyDue || catchup;
  }

  markSlotDone(streamSearch, slotId) {
    return {
      ...streamSearch,
      started: true,
      slotsDone: { ...streamSearch.slotsDone, [slotId]: true },
    };
  }

  markStopped(streamSearch) {
    return {
      ...streamSearch,
      started: true,
      stopped: true,
      stopTime: streamSearch.stopTime || nowYangon().toISO(),
    };
  }

  /**
   * Legacy streamAttempts flags kept for Flutter/backward compatibility.
   */
  syncLegacyAttempts(streamSearch, mins) {
    const attempts = {};
    const done = streamSearch.slotsDone || {};
    if (done.t30 || (mins != null && mins <= 30)) attempts.t30 = true;
    if (done.t20 || (mins != null && mins <= 20)) attempts.t20 = true;
    if (done.t15 || (mins != null && mins <= 15)) attempts.t15 = true;
    if (done.t10 || (mins != null && mins <= 10)) attempts.t10 = true;
    if (done.t5 || (mins != null && mins <= 5)) attempts.t5 = true;
    if (done.t0 || (mins != null && mins <= 0)) attempts.t0 = true;
    if (done.tP5 || (mins != null && mins <= -5)) attempts.tP5 = true;
    if (done.tP10 || (mins != null && mins <= -10)) attempts.tP10 = true;
    return attempts;
  }

  async persistProgress(match) {
    if (!this.onMatchUpdated) return;
    try {
      await this.onMatchUpdated(match);
    } catch (err) {
      logger.warn('onMatchUpdated failed', {
        matchId: match.matchId,
        error: err.message,
      });
    }
  }

  /**
   * Process fixtures match-by-match (sequential). Sources checked independently.
   */
  async collectForFixtures(fixtures, { force = false } = {}) {
    const list = [...(fixtures || [])];
    if (!list.length) return [];

    // Discover per source and persist Match URLs as soon as a site succeeds.
    // Dead mirrors (DNS) must not block Cakhia/Xoilac hits from being saved.
    const workingById = new Map(list.map((f) => [f.matchId, f]));
    const urlBySourceMatch = {};
    const mergeSourceHits = (sourceName, matches) => {
      urlBySourceMatch[sourceName] = new Map();
      for (const m of matches || []) {
        if (m.matchId && m.matchUrl) {
          urlBySourceMatch[sourceName].set(m.matchId, m);
        }
      }
    };
    const applyKnownDiscovery = async () => {
      for (const fixture of list) {
        const current = workingById.get(fixture.matchId) || fixture;
        const next = this.applyDiscoveryToFixture(
          enrichMatchState(current),
          urlBySourceMatch
        );
        workingById.set(next.matchId, next);
        const beforePages = current.sourcePages || {};
        const afterPages = next.sourcePages || {};
        const matchUrlSaved = Object.keys(afterPages).some(
          (name) => afterPages[name] && afterPages[name] !== beforePages[name]
        );
        const huntStarted =
          (Number(next.matchUrlAttempts) || 0) >
            (Number(current.matchUrlAttempts) || 0) ||
          Object.keys(next.matchUrlSearch?.sources || {}).length >
            Object.keys(current.matchUrlSearch?.sources || {}).length;
        if (matchUrlSaved || huntStarted) {
          await this.persistProgress(next);
        }
      }
    };

    await this.discoverAll(list, {
      onSourceComplete: async (sourceName, matches) => {
        mergeSourceHits(sourceName, matches);
        await applyKnownDiscovery();
      },
    });
    await applyKnownDiscovery();

    list.sort((a, b) => {
      const ma = workingById.get(a.matchId) || a;
      const mb = workingById.get(b.matchId) || b;
      const aHas = (ma.streams || []).some((s) => isValidatedStream(s));
      const bHas = (mb.streams || []).some((s) => isValidatedStream(s));
      if (aHas !== bHas) return aHas ? 1 : -1;
      const aUrl = this.sources.some((s) =>
        sourceHasSavedMatchUrl(getSourceMatchUrlState(ma, s.name))
      );
      const bUrl = this.sources.some((s) =>
        sourceHasSavedMatchUrl(getSourceMatchUrlState(mb, s.name))
      );
      if (aUrl !== bUrl) return aUrl ? -1 : 1;
      return (
        (minutesUntilKickoff(ma.kickoff) ?? 9999) -
        (minutesUntilKickoff(mb.kickoff) ?? 9999)
      );
    });

    const resultsById = new Map();
    const jobs = [];
    const order = [];

    for (const fixture of list) {
      try {
        let base = enrichMatchState(workingById.get(fixture.matchId) || fixture);
        let streamSearch = this.ensureStreamSearch(base);
        const mins = minutesUntilKickoff(base.kickoff);
        order.push(base.matchId);

        const stillNeedUrl = this.sources.some((s) =>
          needsMatchUrlDiscovery(base, s.name, nowUtcUnixSeconds())
        );
        const huntEndedMatch =
          stillNeedUrl && resolveAnyMatchUrlSlot(base.kickoff);
        const huntEndedStream =
          this.lateUrlExtractCatchup({ ...base, streamSearch }) ||
          this.missedExtractCatchup({ ...base, streamSearch }) ||
          this.incompletePlayerCatchup({ ...base, streamSearch });
        if (base.status === 'END' && !huntEndedMatch && !huntEndedStream) {
          streamSearch = this.markStopped(streamSearch);
          this.extractQueue.cancelMatch(base.matchId);
          const ended = this.stampStreamFields(
            enrichMatchState({
              ...base,
              streamSearch,
              streamAttempts: this.syncLegacyAttempts(streamSearch, mins),
            }),
            mins
          );
          this.markChecked(ended.matchId);
          resultsById.set(ended.matchId, ended);
          continue;
        }

        const allowLateExtract =
          this.missedExtractCatchup({ ...base, streamSearch }) ||
          this.lateUrlExtractCatchup({ ...base, streamSearch }) ||
          this.incompletePlayerCatchup({ ...base, streamSearch }) ||
          stillNeedUrl;
        if (
          isStreamSearchStopped(base.kickoff, streamSearch) &&
          !allowLateExtract
        ) {
          streamSearch = this.markStopped(streamSearch);
          this.extractQueue.cancelMatch(base.matchId);
          const stopped = this.stampStreamFields(
            enrichMatchState({
              ...base,
              streamSearch,
              streamAttempts: this.syncLegacyAttempts(streamSearch, mins),
            }),
            mins
          );
          this.markChecked(stopped.matchId);
          resultsById.set(stopped.matchId, stopped);
          continue;
        }

        const needsUrgentExtract =
          this.missedExtractCatchup({ ...base, streamSearch }) ||
          this.lateUrlExtractCatchup({ ...base, streamSearch }) ||
          this.incompletePlayerCatchup({ ...base, streamSearch });

        // Catch-up must not be blocked by lastCheck throttle — Admin Match URLs
        // added while LIVE often land right after a recent idle cycle.
        if (!force && !needsUrgentExtract && !this.shouldCheck(base)) {
          const idle = this.stampStreamFields(
            enrichMatchState({
              ...base,
              streamSearch,
              streamAttempts: this.syncLegacyAttempts(streamSearch, mins),
            }),
            mins
          );
          resultsById.set(idle.matchId, idle);
          continue;
        }

        const extract = this.shouldExtractStreams(
          { ...base, streamSearch },
          { force }
        );
        const slot =
          resolveStreamSearchSlot(base.kickoff) ||
          (needsUrgentExtract ? this.catchupSlot() : null);

        if (!extract) {
          // Do NOT stamp started=true here — that falsely blocks missedExtractCatchup
          // when we never queued an extract job (e.g. no Match URL yet / no slot).
          const idle = this.stampStreamFields(
            enrichMatchState({
              ...base,
              streamSearch,
              streamAttempts: this.syncLegacyAttempts(streamSearch, mins),
            }),
            mins
          );
          // Premature Admin/force runs (before −30) must not throttle the first
          // in-window extract via lastCheckByMatch.
          if (mins != null && mins <= STREAM_EXTRACT_LEAD_MIN) {
            this.markChecked(idle.matchId);
          }
          resultsById.set(idle.matchId, idle);
          continue;
        }

        streamSearch = {
          ...streamSearch,
          started: true,
          stopped: false,
          sources: { ...(streamSearch.sources || {}) },
        };

        for (const source of this.sources) {
          const urlState = getSourceMatchUrlState(base, source.name);
          const found = urlBySourceMatch[source.name]?.get(base.matchId);
          const matchUrl =
            urlState.matchUrl ||
            found?.matchUrl ||
            String(base.sourcePages?.[source.name] || '').trim() ||
            null;
          const decision = decideSourceExtract({
            sourceName: source.name,
            streamSearch,
            matchUrlState: {
              ...urlState,
              matchUrl,
              status: matchUrl
                ? urlState.status || MATCH_URL_STATUS.CONFIRMED
                : urlState.status,
            },
            slot,
            stopped: false,
            force,
            match: base,
          });

          if (decision.markFailed) {
            streamSearch.sources[source.name] = {
              ...this.sourceState(streamSearch, source.name),
              status: STREAM_SOURCE_STATUS.FAILED,
              updatedAt: new Date().toISOString(),
            };
            continue;
          }

          if (decision.skip) {
            continue;
          }

          const prev = this.sourceState(streamSearch, source.name);
          const attempt = (Number(prev.attempts) || 0) + 1;
          streamSearch.sources[source.name] = {
            ...prev,
            status: STREAM_SOURCE_STATUS.SEARCHING,
            updatedAt: new Date().toISOString(),
          };

          jobs.push({
            key: extractJobKey(base.matchId, source.name, slot?.id || attempt),
            matchId: base.matchId,
            source,
            matchUrl: decision.matchUrl,
            slot,
            attempt,
            originalNames: found?.originalNames || null,
          });
          logger.info('Stream extract queued', {
            matchId: base.matchId,
            source: source.name,
            slot: slot?.id || null,
            attempt,
          });
        }

        const working = this.stampStreamFields(
          enrichMatchState({
            ...base,
            streamSearch,
            streamAttempts: this.syncLegacyAttempts(streamSearch, mins),
          }),
          mins
        );
        resultsById.set(working.matchId, working);
      } catch (err) {
        logEvent(events.SCRAPER_ERROR, 'Match stream collection failed', {
          matchId: fixture.matchId,
          error: err.message,
        });
        resultsById.set(fixture.matchId, enrichMatchState(fixture));
        order.push(fixture.matchId);
      }
    }

    if (jobs.length) {
      logger.info('Stream extract queue start', {
        jobs: jobs.length,
        concurrency: 1,
        matches: resultsById.size,
      });
      const extractResults = [];
      const pendingByMatch = new Map();
      for (const job of jobs) {
        if (!pendingByMatch.has(job.matchId)) pendingByMatch.set(job.matchId, []);
        pendingByMatch.get(job.matchId).push(job);
      }
      const extractOrder = [...order].sort((a, b) => {
        const ja = pendingByMatch.get(a);
        const jb = pendingByMatch.get(b);
        if (ja && !jb) return -1;
        if (!ja && jb) return 1;
        const ma = resultsById.get(a);
        const mb = resultsById.get(b);
        const aReady =
          ja && !(ma?.streams || []).some((s) => isValidatedStream(s)) ? 0 : 1;
        const bReady =
          jb && !(mb?.streams || []).some((s) => isValidatedStream(s)) ? 0 : 1;
        if (aReady !== bReady) return aReady - bReady;
        const da = minutesUntilKickoff(ma?.kickoff);
        const db = minutesUntilKickoff(mb?.kickoff);
        return (da ?? 9999) - (db ?? 9999);
      });
      const queuedIds = [...new Set(jobs.map((j) => j.matchId))];
      for (const matchId of queuedIds) {
        const queued = resultsById.get(matchId);
        if (queued) await this.persistProgress(queued);
      }
      for (const matchId of extractOrder) {
        const batch = pendingByMatch.get(matchId);
        if (!batch?.length) continue;
        const batchResults = await this.extractQueue.run(
          batch,
          (job) => this.runExtractJob(job, resultsById),
          { concurrency: 1 }
        );
        extractResults.push(...(batchResults || []));
      }
      this.lastExtractAt = new Date().toISOString();
      this.lastExtractSummary = {
        queued: jobs.length,
        completed: (extractResults || []).filter((r) => !r.skipped).length,
        duplicates: (extractResults || []).filter((r) => r.reason === 'duplicate')
          .length,
        stopped: (extractResults || []).filter((r) => r.reason === 'stopped')
          .length,
      };
    }

    const results = [];
    const seen = new Set();
    for (const id of order) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const match = resultsById.get(id);
      if (!match) continue;
      const mins = minutesUntilKickoff(match.kickoff);
      let streamSearch = match.streamSearch || this.ensureStreamSearch(match);
      const slot = resolveStreamSearchSlot(match.kickoff);
      const extractedThisSlot = Boolean(
        slot?.id &&
          Object.values(streamSearch.sources || {}).some((s) => s?.slotsDone?.[slot.id])
      );
      if (extractedThisSlot) streamSearch = this.markSlotDone(streamSearch, slot.id);
      if (
        isStreamSearchStopped(match.kickoff, streamSearch) &&
        !this.lateUrlExtractCatchup({ ...match, streamSearch }) &&
        !this.missedExtractCatchup({ ...match, streamSearch }) &&
        !this.sources.some((s) =>
          needsMatchUrlDiscovery(match, s.name, nowUtcUnixSeconds())
        )
      ) {
        streamSearch = this.markStopped(streamSearch);
      }
      const finalMatch = this.stampStreamFields(
        enrichMatchState({
          ...match,
          streamSearch,
          streamAttempts: this.syncLegacyAttempts(streamSearch, mins),
        }),
        mins
      );
      this.markChecked(finalMatch.matchId);
      results.push(finalMatch);
    }

    return results;
  }

  stampStreamFields(match, mins = minutesUntilKickoff(match?.kickoff)) {
    const hasValidated = (match?.streams || []).some((s) => isValidatedStream(s));
    const hasBlocked = (match?.streams || []).some((s) => isHttp403BlockedStream(s));
    const streamSearch = match?.streamSearch || {};
    let lastAttemptAt = match.lastAttemptAt || null;
    for (const src of Object.values(streamSearch.sources || {})) {
      if (src?.lastAttemptAt && (!lastAttemptAt || src.lastAttemptAt > lastAttemptAt)) {
        lastAttemptAt = src.lastAttemptAt;
      }
    }
    let streamStatus = aggregateStreamStatus(streamSearch, {
      hasValidatedStream: hasValidated,
      stopped: Boolean(streamSearch.stopped),
      mins,
    });
    let validation = aggregateValidationFields(
      { ...match, streamSearch },
      streamStatus
    );
    if (!hasValidated && hasBlocked) {
      streamStatus = 'BLOCKED';
      validation = {
        validationStatus: 'HTTP_403',
        validationReason: 'HTTP_403',
      };
    }
    const first = (match?.streams || []).find((s) => isValidatedStream(s));
    const sourceConfigs = {};
    for (const src of this.sources) {
      if (src?.name) sourceConfigs[src.name] = src.config || {};
    }
    return {
      ...match,
      streamStatus,
      streamUrl: firstValidatedStreamUrl(match, sourceConfigs),
      streamHeaders: firstValidatedStreamHeaders(match, sourceConfigs),
      lastAttemptAt,
      attempts: maxSourceAttempts(streamSearch),
      validationStatus: validation.validationStatus,
      validationReason: validation.validationReason,
      source: first?.source || match.source || null,
    };
  }

  async withMatchLock(matchId, fn) {
    const prev = this._matchApplyLocks.get(matchId) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    this._matchApplyLocks.set(
      matchId,
      prev.then(
        () => gate,
        () => gate
      )
    );
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async runExtractJob(job, resultsById) {
    const { matchId, source, matchUrl, slot } = job;
    if (this.extractQueue.isCancelled(matchId)) {
      return { skipped: true, reason: 'stopped' };
    }

    const current = resultsById.get(matchId);
    if (!current) return { skipped: true, reason: 'missing_match' };

    const catchupJob = slot?.id === 'catchup';
    const pastLiveWindow = (() => {
      const mins = minutesUntilKickoff(current.kickoff);
      return mins != null && mins <= -STREAM_SEARCH_STOP_AFTER_MIN;
    })();
    if (pastLiveWindow) {
      this.extractQueue.cancelMatch(matchId);
      return { skipped: true, reason: 'stopped' };
    }
    if (
      !catchupJob &&
      (current.streamSearch?.stopped ||
        isStreamSearchStopped(current.kickoff, current.streamSearch))
    ) {
      this.extractQueue.cancelMatch(matchId);
      return { skipped: true, reason: 'stopped' };
    }

    let lastValidationReason = null;
    const validateStreams = async (raw) => {
      let checked;
      if (typeof this.validator.validateMany === 'function') {
        checked = await this.validator.validateMany(raw, {
          sourceConfig: source.config,
        });
      } else {
        checked = await this.validator.fastHealthCheckMany(raw);
      }
      const failed = (checked || []).find(
        (s) => s?.validation && s.validation.ok === false
      );
      if (failed) {
        lastValidationReason = normalizeValidationReason(
          failed.validation.state || failed.validation.reason
        );
      }
      return (checked || []).filter((s) => isKeptAfterValidation(s));
    };

    let streams = [];
    let playable = [];
    let error = null;
    let extractionMethod = null;
    try {
      if (
        this.extractQueue.isCancelled(matchId) ||
        pastLiveWindow ||
        (!catchupJob &&
          (current.streamSearch?.stopped ||
            isStreamSearchStopped(current.kickoff, current.streamSearch)))
      ) {
        this.extractQueue.cancelMatch(matchId);
        return { skipped: true, reason: 'stopped' };
      }
      streams = await source.extractStreams(matchUrl, {
        validateStreams,
        shouldAbort: () => {
          const latest = resultsById.get(matchId) || current;
          if (this.extractQueue.isCancelled(matchId)) {
            return true;
          }
          if (catchupJob) {
            const mins = minutesUntilKickoff(latest.kickoff);
            return mins != null && mins <= -STREAM_SEARCH_STOP_AFTER_MIN;
          }
          if (this.abortRequested) return true;
          if (latest.streamSearch?.stopped) return true;
          return isStreamSearchStopped(latest.kickoff, latest.streamSearch);
        },
        skipServerNames: [...selectedServerNameSet(current.streams)],
        nameFirst: true,
        capturePlaybackHeaders: true,
        savedStreams: [
          ...(current.streams || []),
          ...Object.values(current.streamSearch?.sources || {}).flatMap(
            (state) => state?.pendingStreams || []
          ),
        ],
      });
      if (
        streams?.length &&
        !streams.every((s) => s.validation && typeof s.validation.ok === 'boolean')
      ) {
        streams = await validateStreams(streams);
      }
      const sourceConfig = source?.config || {};
      const pendingHeld = (streams || []).filter(
        (s) =>
          s?.url &&
          (s.headersPending ||
            (isKeptAfterValidation(s) && !isFlutterPublishableStream(s, sourceConfig)))
      );
      streams = (streams || []).filter(
        (s) => isKeptAfterValidation(s) && isFlutterPublishableStream(s, sourceConfig)
      );
      streams = this.validator.dedupeAndRank(streams);
      playable = streams.filter((s) => isValidatedStream(s));
      if (pendingHeld.length) streams = [...streams, ...pendingHeld];
      extractionMethod = streams[0]?.extractionMethod || null;
      if (!playable.length) {
        error = streams.some((s) => isHttp403BlockedStream(s))
          ? 'HTTP_403'
          : lastValidationReason || error;
      }
    } catch (err) {
      if (err?.code === 'CHROME_DEFERRED_LOW_MEMORY') {
        logger.warn('Chrome extract deferred — keeping saved streams', {
          matchId,
          source: source.name,
          reason: 'low_memory',
        });
        return { skipped: true, reason: 'low_memory', deferred: true };
      }
      error = normalizeExtractError(err);
      logEvent(events.SCRAPER_ERROR, 'Streaming source failed — continuing', {
        source: source.name,
        matchId,
        error: err.message,
      });
      const validationLike =
        isKnownValidationReason(err.message) || isBrowserProtocolError(err);
      if (this.scraperMonitor && !validationLike) {
        await this.scraperMonitor
          .notifySourceFailed(source.name, err, {
            url: matchUrl || source.baseUrl,
          })
          .catch(() => {});
      }
      const mgr = source?.browser;
      if (
        mgr &&
        typeof mgr.restart === 'function' &&
        typeof mgr.isConnected === 'function' &&
        !mgr.isConnected()
      ) {
        try {
          await mgr.restart({ force: true });
        } catch {
          // ignore
        }
      }
    }

    await this.withMatchLock(matchId, async () => {
      const working = resultsById.get(matchId) || current;
      if (
        !catchupJob &&
        isStreamSearchStopped(working.kickoff, working.streamSearch) &&
        !streams.length
      ) {
        this.extractQueue.cancelMatch(matchId);
        return;
      }

      const mins = minutesUntilKickoff(working.kickoff);
      const streamSearch = {
        ...(working.streamSearch || this.ensureStreamSearch(working)),
        sources: { ...((working.streamSearch && working.streamSearch.sources) || {}) },
      };
      const previous = this.sourceState(streamSearch, source.name);
      const pendingStreams = (streams || []).filter(
        (stream) =>
          stream?.url &&
          (stream.headersPending ||
            (isKeptAfterValidation(stream) && !isFlutterPublishableStream(stream, source?.config || {})))
      );
      const publishable = (streams || []).filter((stream) =>
        isFlutterPublishableStream(stream, source?.config || {})
      );
      const headersPending = pendingStreams.length > 0;
      streamSearch.sources[source.name] = nextSourceStateAfterAttempt({
        previous,
        slot: headersPending ? null : slot,
        validatedStreams: headersPending ? [] : playable.filter((stream) => !stream.headersPending),
        error: headersPending ? 'HEADER_CAPTURE_DEFERRED' : error,
        extractionMethod,
      });
      if (headersPending) {
        streamSearch.sources[source.name] = {
          ...streamSearch.sources[source.name],
          status: previous.status === 'AVAILABLE' ? previous.status : 'SEARCHING',
          extractPassComplete: false,
          lastError: 'HEADER_CAPTURE_DEFERRED',
          pendingStreams: pendingStreams.map((stream) => ({
            ...stream,
            headersPending: true,
          })),
        };
      } else if (streamSearch.sources[source.name]) {
        const { pendingStreams: _drop, ...restState } = streamSearch.sources[source.name];
        streamSearch.sources[source.name] = restState;
      }

      let next = {
        ...working,
        streamSearch,
        streamAttempts: this.syncLegacyAttempts(streamSearch, mins),
      };

      if (publishable.length) {
        next = this.merger.mergeMatch(next, [
          {
            source: source.name,
            matchUrl,
            streams: publishable,
            originalNames: job.originalNames || {
              [source.name]: working.originalNames?.[source.name],
            },
            sourceLive: working.status === 'LIVE',
          },
        ]);
      }

      next = this.stampStreamFields(enrichMatchState(next), mins);
      resultsById.set(matchId, next);
      await this.persistProgress(next);
    });

    logger.info('Stream extract finished', {
      matchId,
      source: source.name,
      slot: slot?.id || null,
      streams: streams.length,
      result: streams.length ? 'SUCCESS' : error || 'NOT_FOUND',
      errorClass: error ? classifySourceError(error) : null,
    });

    return { matchId, source: source.name, streams: streams.length, error };
  }

  /**
   * Stamp Match URL state from this cycle's discovery (or keep previously saved URLs).
   */
  applyDiscoveryToFixture(fixture, urlBySourceMatch = {}) {
    const nowIso = new Date().toISOString();
    const nowSec = nowUtcUnixSeconds();
    const slot =
      resolveAnyMatchUrlSlot(fixture.kickoff, nowSec) ||
      matchUrlHuntCatchupSlot(fixture.kickoff, nowSec);
    let next = fixture;

    const completed = new Set([
      ...Object.keys(urlBySourceMatch || {}),
      ...Object.keys(this.lastDiscoverMeta || {}),
    ]);

    for (const source of this.sources) {
      if (!completed.has(source.name)) continue;
      const found = urlBySourceMatch[source.name]?.get(fixture.matchId);
        if (needsMatchUrlDiscovery(next, source.name, nowSec)) {
          if (!found && this.lastDiscoverMeta[source.name]?.transient) {
            next = skipDiscoveryKeepKnown(next, source.name);
            continue;
          }
          const jobKey = matchUrlJobKey(next.matchId, source.name, slot);
          if (this._activeMatchUrlJobs.has(jobKey)) {
            next = skipDiscoveryKeepKnown(next, source.name);
            continue;
          }
          this._activeMatchUrlJobs.add(jobKey);
          try {
            next = applySourceDiscoveryResult(
              next,
              source.name,
              found
                ? {
                    matchUrl: found.matchUrl,
                    status: found.matchUrlStatus,
                    confidence: found.confidence,
                    accepted: true,
                  }
                : null,
              slot,
              nowIso
            );
          } finally {
            this._activeMatchUrlJobs.delete(jobKey);
          }
        } else {
        next = skipDiscoveryKeepKnown(next, source.name);
      }
    }

    return finalizeMatchUrlStatus(next, nowSec);
  }

  /**
   * Discover match pages once per source.
   * Skips Today-page scrape when no fixture is in a Match URL slot
   * (−60 / −45 / −30) or when that source already has a saved Match URL.
   */
  async discoverAll(fixtures = [], { onSourceComplete } = {}) {
    const bySource = {};
    const nowSec = nowUtcUnixSeconds();
    this.lastDiscoverMeta = {};
    const sourceSummaries = [];
    const emit = async (sourceName, matches) => {
      if (typeof onSourceComplete !== 'function') return;
      try {
        await onSourceComplete(sourceName, matches);
      } catch (err) {
        logger.warn('onSourceComplete failed', {
          source: sourceName,
          error: err.message,
        });
      }
    };

    for (const source of this.sources) {
      try {
        const known = [];
        const due = [];
        for (const f of fixtures || []) {
          const st = getSourceMatchUrlState(f, source.name);
          if (sourceHasSavedMatchUrl(st)) {
            known.push({
              matchId: f.matchId,
              matchUrl: st.matchUrl,
              matchUrlStatus: st.status,
              confidence: st.confidence,
              source: source.name,
              originalNames: f.originalNames,
            });
            continue;
          }
          if (needsMatchUrlDiscovery(f, source.name, nowSec)) {
            due.push(f);
          }
        }

        if (!due.length) {
          logger.info('Skipping Today-page scrape — no Match URL search due', {
            source: source.name,
            known: known.length,
          });
          bySource[source.name] = known;
          this.lastDiscoverMeta[source.name] = {
            failed: false,
            transient: false,
            result: 'SKIPPED',
            known: known.length,
          };
          sourceSummaries.push({
            source: source.name,
            result: 'SKIPPED',
            known: known.length,
            due: 0,
          });
          await emit(source.name, known);
          continue;
        }

        logger.info('Discovering Match URLs (Today page)', {
          source: source.name,
          due: due.length,
          known: known.length,
        });

        let found = [];
        if (typeof source.discoverMatchesForFixtures === 'function') {
          found = await source.discoverMatchesForFixtures(due);
        } else {
          found = await source.discoverMatches();
        }

        const merged = [...known];
        const seen = new Set(known.map((k) => k.matchId));
        let newlyFound = 0;
        for (const m of found || []) {
          if (m?.matchId && m.matchUrl && !seen.has(m.matchId)) {
            merged.push(m);
            seen.add(m.matchId);
            newlyFound += 1;
          }
        }
        bySource[source.name] = merged;
        const result = newlyFound > 0 ? 'SUCCESS' : 'NOT_FOUND';
        this.lastDiscoverMeta[source.name] = {
          failed: false,
          transient: false,
          matched: merged.length,
          newlyFound,
          result,
        };
        sourceSummaries.push({
          source: source.name,
          result,
          known: known.length,
          due: due.length,
          newlyFound,
        });
        this.scraperMonitor?.recordSourceResult(source.name, {
          ok: true,
          url: source.baseUrl || source.config?.domains?.[0],
        });
        await emit(source.name, merged);
      } catch (err) {
        const errorClass = classifySourceError(err);
        const transient = isTransientDiscoverError(err);
        logEvent(events.SCRAPER_ERROR, 'Discover-all source failed — continuing', {
          source: source.name,
          error: err.message,
          errorClass,
          transient,
        });
        // Keep already-saved Match URLs for this source; do not wipe known.
        const knownOnError = [];
        for (const f of fixtures || []) {
          const st = getSourceMatchUrlState(f, source.name);
          if (sourceHasSavedMatchUrl(st)) {
            knownOnError.push({
              matchId: f.matchId,
              matchUrl: st.matchUrl,
              matchUrlStatus: st.status,
              confidence: st.confidence,
              source: source.name,
              originalNames: f.originalNames,
            });
          }
        }
        this.lastDiscoverMeta[source.name] = {
          failed: true,
          transient,
          error: err.message,
          errorClass,
          result: errorClass,
        };
        bySource[source.name] = knownOnError;
        sourceSummaries.push({
          source: source.name,
          result: errorClass,
          known: knownOnError.length,
          error: err.message,
        });
        if (this.scraperMonitor) {
          await this.scraperMonitor
            .notifySourceFailed(source.name, err, {
              url: source.baseUrl || source.config?.domains?.[0],
            })
            .catch(() => {});
        }
        await emit(source.name, knownOnError);
      }
    }

    this.lastDiscoveryAt = new Date().toISOString();
    this.lastDiscoverySummary = { sources: sourceSummaries };
    return bySource;
  }
}

module.exports = { StreamEngine, MAX_POST_KICKOFF_ATTEMPTS };
