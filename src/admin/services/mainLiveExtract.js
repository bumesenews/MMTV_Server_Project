const { StreamValidator } = require('../../services/streamValidator');
const { flutterStreamName } = require('../../services/jsonGenerator');
const {
  playbackHeadersForClient,
  rawMainLivePlaybackHeaders,
  rawMainLiveHeadersReady,
} = require('../../utils/streamHeaders');
const {
  isKeptAfterValidation,
  keepFirstPlayableStream,
  normalizeValidationReason,
  normalizeExtractError,
} = require('../../utils/streamExtractPolicy');
const {
  isFlutterPublishableStream,
  isGenuineHttp403PlaybackStream,
} = require('../../utils/streamHeaders');
const { logger } = require('../../utils/logger');
const {
  looksLikeM3u8,
  resolveSourceFromUrl,
  resolveMainLiveExtractSource,
  mainLiveExtractPlan,
  urlExtractPlan,
  matchUrlEntries,
  needsMainLiveExtract,
} = require('./mainLiveExtractPolicy');
const { createOtherMatchPageSource } = require('../../sources/otherMatchPageSource');
const { resolveManualMatchUrlSource } = require('../../sources/matchStreamSites');

function mapExtractedStream(raw, { sourceName, matchUrl, sourceConfig }) {
  // Map captured headers and explicit source playback headers only.
  // Fallback Referer, Origin, and User-Agent values are not publish proof.
  const headers = playbackHeadersForClient(
    rawMainLivePlaybackHeaders(raw, { ...(sourceConfig || {}), name: sourceConfig?.name || sourceName })
  );
  const name = flutterStreamName({ ...raw, source: sourceName });
  const mapped = {
    source: sourceName,
    type: String(raw.type || 'm3u8').trim() || 'm3u8',
    quality: name,
    name,
    url: String(raw.url || '').trim(),
    headers,
    streamHeaders: headers,
    active: raw.active !== false,
    extractionMethod: raw.extractionMethod || null,
  };
  // Keep a genuine validator HTTP 403. Do not promote HTTP 401 or a bare marker string.
  if (isGenuineHttp403PlaybackStream({ ...raw, source: raw?.source || sourceName })) {
    mapped.validation = {
      ok: false,
      state: 'HTTP_403',
      reason: 'HTTP_403',
      statusCode: raw?.validation?.statusCode ?? 403,
    };
    mapped.validationStatus = 'HTTP_403';
    mapped.validationReason = 'HTTP_403';
  }
  return mapped;
}

/**
 * Pull validated m3u8s from an admin-entered streaming match page.
 */
function savedStreamsForPage(streams, pageUrl) {
  const page = String(pageUrl || '').trim();
  return (Array.isArray(streams) ? streams : []).filter((stream) => {
    if (!stream?.url || stream.headersPending) return false;
    const savedPage = String(stream.pageUrl || stream.matchPageUrl || '').trim();
    if (!page) return true;
    if (!savedPage) return false;
    return savedPage === page;
  });
}

async function extractMainLiveStreams({ pipeline, matchUrl, sourceName, savedStreams = [] } = {}) {
  const url = String(matchUrl || '').trim();
  if (!url) {
    return { ok: false, error: 'Match URL is required', source: sourceName || null, streams: [] };
  }
  if (looksLikeM3u8(url)) {
    return {
      ok: true,
      source: sourceName || 'manual',
      streams: [
        mapExtractedStream(
          { url, quality: 'HD', name: 'HD', source: sourceName || 'manual' },
          { sourceName: sourceName || 'manual', matchUrl: url, sourceConfig: {} }
        ),
      ],
      error: null,
    };
  }

  const config = await pipeline.configLoader.load();
  const sources = pipeline.buildStreamingSources(config.sources);
  let source = resolveMainLiveExtractSource(sources, url, sourceName);
  if (!source) {
    source = createOtherMatchPageSource({
      name: resolveManualMatchUrlSource(sourceName, url),
      matchUrl: url,
      browser: pipeline.browser,
      normalizer: pipeline.normalizer,
    });
  }

  const validator = new StreamValidator({
    sourceConfigs: { [source.name]: source.config || {} },
  });
  let lastValidationReason = null;
  const validateStreams = async (raw) => {
    const checked = await validator.validateMany(raw, {
      sourceConfig: source.config,
    });
    const failed = (checked || []).find((s) => s?.validation && s.validation.ok === false);
    if (failed) {
      lastValidationReason = normalizeValidationReason(
        failed.validation.state || failed.validation.reason
      );
    }
    return (checked || []).filter((s) => isKeptAfterValidation(s));
  };

  let streams = [];
  let error = null;
  try {
    streams = await source.extractStreams(url, {
      validateStreams,
      capturePlaybackHeaders: true,
      nameFirst: true,
      savedStreams: savedStreamsForPage(savedStreams, url),
    });
    if (
      streams?.length &&
      !streams.every((s) => s.validation && typeof s.validation.ok === 'boolean')
    ) {
      streams = await validateStreams(streams);
    }
    const pending = (streams || []).some((stream) => stream?.headersPending);
    streams = (streams || []).filter((s) => isKeptAfterValidation(s) && !s.headersPending);
    // Judge raw captured headers before mapping can add any fallback values.
    const rawReady = streams.filter((stream) =>
      rawMainLiveHeadersReady(
        { ...stream, source: stream?.source || source.name },
        source.config || {}
      )
    );
    const rawHeaderRejected = rawReady.length !== streams.length;
    streams = validator.dedupeAndRank(rawReady);
    if (pending || (rawHeaderRejected && !streams.length)) {
      error = 'HEADER_CAPTURE_DEFERRED';
      streams = [];
    } else if (!streams.length) {
      error = lastValidationReason || 'NOT_FOUND';
    }
  } catch (err) {
    const deferred = err?.code === 'CHROME_DEFERRED_LOW_MEMORY';
    error = deferred
      ? 'CHROME_DEFERRED_LOW_MEMORY'
      : normalizeExtractError(err) || err.message || 'EXTRACT_FAILED';
    logger.warn('MainLive match URL extract failed', {
      url,
      source: source.name,
      error: err.message,
      deferred,
    });
    return {
      ok: false,
      source: source.name,
      streams: [],
      error,
      deferred,
      preserveExisting: true,
    };
  }

  const mapped = keepFirstPlayableStream(
    streams
      .map((s) =>
        mapExtractedStream(s, {
          sourceName: source.name,
          matchUrl: url,
          sourceConfig: source.config || {},
        })
      )
      .filter((stream) => isFlutterPublishableStream(stream, source.config || {}))
  );

  return {
    ok: mapped.length > 0,
    source: source.name,
    streams: mapped,
    error: mapped.length ? null : error || 'HEADER_CAPTURE_DEFERRED',
    preserveExisting: mapped.length === 0,
  };
}

function queueMainLiveExtract(ctx, matchId, due, reason) {
  if (ctx.pipeline) {
    ctx.pipeline._pendingMainLiveExtract = true;
    ctx.pipeline._pendingMainLiveForce = true;
  }
  const match = ctx.mainLive.markExtractStatus(matchId, {
    status: 'SEARCHING',
    error: null,
    queued: true,
  });
  return {
    match,
    extraction: { queued: true, reason, urls: due.map((item) => item.entry.url) },
    published: null,
  };
}

/**
 * Save is already done. Extract m3u8 and republish mainlive.json when found.
 * MainLive takes the shared heavy-job lock and Chrome hold first. If Matches,
 * Highlights, Results, News, Playback, or another MainLive extract owns that
 * slot, queue for the next drain. pipeline.running alone is not the gate.
 */
async function extractAndPublishMainLive(ctx, matchId, { actor = 'admin', force = true } = {}) {
  const current = ctx.mainLive.get(matchId);
  if (!current) throw new Error('MainLive match not found');
  const entries = matchUrlEntries(current);
  if (!entries.length) {
    return { match: current, extraction: { skipped: true, reason: 'no_match_url' }, published: null };
  }

  const planned = entries.map((entry) => ({
    entry,
    plan: urlExtractPlan(current, entry, { force }),
  }));
  const due = planned.filter((item) => item.plan.due);
  if (!due.length) {
    const reason = planned.find((item) => item.plan.reason === 'before_lead')?.plan.reason
      || planned[0]?.plan.reason
      || 'not_due';
    const match =
      reason === 'before_lead'
        ? ctx.mainLive.markExtractStatus(matchId, {
            status: 'SCHEDULED',
            error: null,
            touchExtractAt: false,
          })
        : current;
    return {
      match,
      extraction: { skipped: true, reason },
      published: null,
    };
  }

  const pipeline = ctx.pipeline;
  if (typeof pipeline?._mainLiveExtractBlocked === 'function' && pipeline._mainLiveExtractBlocked()) {
    const reason = pipeline.running ? 'pipeline_busy' : 'heavy_job_running';
    return queueMainLiveExtract(ctx, matchId, due, reason);
  }

  const runExtract = async () => {
    let match = current;
    const results = [];
    for (const item of due) {
      ctx.mainLive.markExtractStatus(matchId, { status: 'SEARCHING', error: null, url: item.entry.url });
      const extraction = await extractMainLiveStreams({
        pipeline: ctx.pipeline,
        matchUrl: item.entry.url,
        sourceName: item.entry.source,
        savedStreams: savedStreamsForPage(match.streams || current.streams || [], item.entry.url),
      });
      extraction.matchUrl = item.entry.url;
      match = ctx.mainLive.applyExtractResult(matchId, extraction);
      results.push(extraction);
    }
    const published = await ctx.publish.publishMainLive({ actor });
    const extraction = {
      ok: results.some((item) => item.ok),
      streams: results.flatMap((item) => item.streams || []),
      urls: due.map((item) => item.entry.url),
      error: results.every((item) => item.ok) ? null : results.find((item) => !item.ok)?.error || null,
    };
    return { match, extraction, published };
  };

  if (typeof pipeline?._withMainLiveOwnership === 'function') {
    const owned = await pipeline._withMainLiveOwnership(runExtract, { allowMatchesOwner: false });
    if (owned?.queued) {
      return queueMainLiveExtract(ctx, matchId, due, owned.reason || 'heavy_job_running');
    }
    return owned;
  }

  if (typeof pipeline?._beginMainLiveExtract === 'function') {
    pipeline._beginMainLiveExtract();
  }
  try {
    return await runExtract();
  } finally {
    if (typeof pipeline?._endMainLiveExtract === 'function') {
      pipeline._endMainLiveExtract();
    }
  }
}

module.exports = {
  looksLikeM3u8,
  resolveSourceFromUrl,
  resolveMainLiveExtractSource,
  mainLiveExtractPlan,
  urlExtractPlan,
  matchUrlEntries,
  needsMainLiveExtract,
  mapExtractedStream,
  savedStreamsForPage,
  extractMainLiveStreams,
  extractAndPublishMainLive,
};
