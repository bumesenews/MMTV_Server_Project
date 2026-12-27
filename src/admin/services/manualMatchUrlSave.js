'use strict';

const {
  isStreamExtractEligible,
  minutesUntilKickoff,
  STREAM_EXTRACT_LEAD_MIN,
} = require('../../utils/time');

function normalizeAdminMatchUrl(raw) {
  let url = String(raw || '').trim();
  if (!url) return '';
  if (/^\/\//.test(url)) return `https:${url}`;
  if (!/^https?:\/\//i.test(url) && /^[\w.-]+\.[a-z]{2,}([/:?#]|$)/i.test(url)) {
    return `https://${url}`;
  }
  return url;
}

function isHttpMatchUrl(url) {
  try {
    const parsed = new URL(url);
    return /^https?:$/i.test(parsed.protocol);
  } catch {
    return false;
  }
}

function postedBulkMatchUrlRows(body = {}) {
  if (Array.isArray(body.matches)) return body.matches;
  if (Array.isArray(body.matchUrls)) return body.matchUrls;
  return [];
}

async function applyManualMatchUrlToCache(ctx, matchId) {
  const current = ctx.cache.getCurrent();
  if (!current?.matches) {
    throw new Error('Match cache not available');
  }
  const idx = current.matches.findIndex((match) => match.matchId === matchId);
  if (idx < 0) {
    throw new Error('Match not found in cache. Run the scraper first or create the match.');
  }
  current.matches[idx] = ctx.overrides.applyManualMatchUrlsToFixture(current.matches[idx]);
  if (ctx.adminMatches) {
    await ctx.adminMatches.load();
    current.matches[idx] = ctx.adminMatches.applyToMatches([current.matches[idx]])[0];
  }
  return { current, match: current.matches[idx], idx };
}

async function queueManualMatchUrlExtract(ctx, match, actor) {
  const extractionEligible = isStreamExtractEligible(match?.kickoff);
  let extractionQueued = false;
  let extractionResult = null;
  if (!extractionEligible) {
    return {
      extractionEligible,
      extractionQueued,
      extractionResult,
      minutesUntilKickoff: minutesUntilKickoff(match?.kickoff),
      extractLeadMinutes: STREAM_EXTRACT_LEAD_MIN,
    };
  }
  try {
    extractionResult = await ctx.pipeline.run({ forceStreamCheck: true });
    const started = extractionResult?.ok === true || extractionResult?.queued === true;
    extractionQueued = started;
    if (!started) {
      ctx.pipeline._pendingMatches = true;
      ctx.pipeline._pendingForceStreamCheck = true;
      extractionQueued = true;
    }
  } catch (err) {
    ctx.pipeline._pendingMatches = true;
    ctx.pipeline._pendingForceStreamCheck = true;
    extractionQueued = true;
    ctx.logService?.add({
      category: 'scraper',
      action: 'manual_match_url_extract',
      message: `Stream extract after manual match URL failed (queued retry): ${err.message}`,
      actor,
      meta: { matchId: match?.matchId || null },
    });
  }
  return {
    extractionEligible,
    extractionQueued,
    extractionResult,
    minutesUntilKickoff: minutesUntilKickoff(match?.kickoff),
    extractLeadMinutes: STREAM_EXTRACT_LEAD_MIN,
  };
}

/**
 * Save many manual Match URLs in one request.
 * Empty rows are skipped. Invalid rows stay failed. Successful rows reuse
 * the same override + admin-match write path as a single Add URL.
 */
async function saveBulkManualMatchUrls(ctx, body = {}, { actor } = {}) {
  const rows = postedBulkMatchUrlRows(body);
  const results = [];
  const seen = new Set();
  const seenSources = new Set();
  let saved = 0;
  let failed = 0;
  let skipped = 0;
  let extractMatch = null;

  const current = ctx.cache.getCurrent();
  if (!current?.matches) {
    throw new Error('Match cache not available');
  }

  for (const row of rows) {
    const matchId = String(row?.matchId || '').trim();
    const source = String(row?.source || '').trim();
    const url = normalizeAdminMatchUrl(row?.url || row?.matchUrl || '');
    if (!url) {
      skipped += 1;
      results.push({ matchId, source, url: '', ok: false, skipped: true, error: 'empty' });
      continue;
    }
    if (!matchId) {
      failed += 1;
      results.push({ matchId, source, url, ok: false, error: 'matchId is required' });
      continue;
    }
    if (!source) {
      failed += 1;
      results.push({ matchId, source, url, ok: false, error: 'Select a source' });
      continue;
    }
    if (!isHttpMatchUrl(url)) {
      failed += 1;
      results.push({ matchId, source, url, ok: false, error: 'Invalid Match URL' });
      continue;
    }
    const sourceKey = `${matchId}::${source.toLowerCase()}`;
    const dedupeKey = `${sourceKey}::${url}`;
    if (seen.has(dedupeKey) || seenSources.has(sourceKey)) {
      skipped += 1;
      results.push({ matchId, source, url, ok: false, skipped: true, error: 'duplicate' });
      continue;
    }
    seen.add(dedupeKey);
    seenSources.add(sourceKey);

    const exists = current.matches.some((match) => match.matchId === matchId);
    if (!exists) {
      failed += 1;
      results.push({
        matchId,
        source,
        url,
        ok: false,
        error: 'Match not found in cache. Run the scraper first or create the match.',
      });
      continue;
    }

    try {
      const entry = ctx.overrides.addManualMatchUrl(matchId, {
        source,
        url,
        addedBy: actor || null,
      });
      if (ctx.adminMatches) {
        await ctx.adminMatches.upsert(
          {
            matchId,
            source: entry.source,
            matchUrl: url,
          },
          { actor }
        );
      }
      const applied = await applyManualMatchUrlToCache(ctx, matchId);
      saved += 1;
      if (!extractMatch && isStreamExtractEligible(applied.match?.kickoff)) {
        extractMatch = applied.match;
      }
      results.push({
        matchId,
        source: entry.source,
        url: entry.url,
        ok: true,
        entry,
      });
    } catch (err) {
      failed += 1;
      results.push({ matchId, source, url, ok: false, error: err.message });
    }
  }

  if (!saved) {
    return {
      ok: true,
      saved,
      failed,
      skipped,
      results,
      error: failed ? 'No Match URLs were saved' : 'No valid Match URLs to save',
    };
  }

  const latest = ctx.cache.getCurrent();
  ctx.cache.writeJson(ctx.cache.currentPath, latest);
  const published = await ctx.publish.republishFromCache({
    actor,
    meta: { reason: 'manual_match_url_bulk_add', saved },
  });
  ctx.logService?.add({
    category: 'manual_match_url',
    action: 'bulk_add',
    message: `Saved ${saved} manual match URL${saved === 1 ? '' : 's'}`,
    actor,
    meta: { saved, failed, skipped },
  });

  const extract = extractMatch
    ? await queueManualMatchUrlExtract(ctx, extractMatch, actor)
    : {
        extractionEligible: false,
        extractionQueued: false,
        extractionResult: null,
        minutesUntilKickoff: null,
        extractLeadMinutes: STREAM_EXTRACT_LEAD_MIN,
      };

  return {
    ok: true,
    saved,
    failed,
    skipped,
    results,
    published,
    extractionEligible: extract.extractionEligible,
    extractionQueued: extract.extractionQueued,
    extractionReason: extract.extractionResult?.reason || null,
  };
}

module.exports = {
  normalizeAdminMatchUrl,
  isHttpMatchUrl,
  postedBulkMatchUrlRows,
  saveBulkManualMatchUrls,
};
