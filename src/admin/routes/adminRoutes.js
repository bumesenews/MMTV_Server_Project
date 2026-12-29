const express = require('express');
const { authRequired, requireRole, ROLES } = require('../auth/middleware');
const {
  formatDate,
  formatTime,
  toYangon,
  combineDateAndTime,
  isStreamExtractEligible,
  minutesUntilKickoff,
  STREAM_EXTRACT_LEAD_MIN,
} = require('../../utils/time');
const { clearSourceMatchUrl } = require('../../utils/matchUrlDiscovery');
const { assertFeedKey } = require('../services/feedAdminService');
const { collectSourceFailuresFromMatches } = require('../services/dashboardService');
const {
  toAdminMatchDoc,
  listAdminEntries,
  overlayManualStatusesForAdmin,
} = require('../../utils/adminMatch');
const { postedMatchUrlRows } = require('../services/mainLiveService');
const { saveBulkManualMatchUrls } = require('../services/manualMatchUrlSave');

function extractAndPublishMainLive(ctx, matchId, options) {
  return require('../services/mainLiveExtract').extractAndPublishMainLive(
    ctx,
    matchId,
    options
  );
}

function createAdminRouter(ctx) {
  const router = express.Router();
  const auth = authRequired(ctx.env);
  const editor = requireRole(ROLES.EDITOR);
  const admin = requireRole(ROLES.ADMIN);

  // ---------- Auth ----------
  router.post('/auth/login', async (req, res) => {
    try {
      await ctx.users.ensureSeedAdmin();
      const result = await ctx.users.login(req.body?.username, req.body?.password);
      ctx.logService.add({
        category: 'admin',
        action: 'login',
        message: `Login ${result.user.username}`,
        actor: result.user.username,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(401).json({ ok: false, error: err.message });
    }
  });

  router.post('/auth/change-password', auth, async (req, res) => {
    try {
      await ctx.users.changeOwnPassword(req.admin.sub, {
        currentPassword: req.body?.currentPassword,
        newPassword: req.body?.newPassword,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'password_change',
        message: `Changed password for ${req.admin.username}`,
        actor: req.admin.username,
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.get('/auth/me', auth, (req, res) => {
    const user = ctx.users.findById(req.admin.sub);
    if (!user) return res.status(401).json({ ok: false, error: 'User not found' });
    res.json({
      ok: true,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        active: user.active,
      },
    });
  });

  // ---------- Dashboard ----------
  router.get('/dashboard', auth, (_req, res) => {
    res.json({ ok: true, dashboard: ctx.dashboard.get() });
  });

  router.get('/results/status', auth, (_req, res) => {
    try {
      const { readResultsStatus } = require('../../services/results/resultsPipeline');
      res.json({ ok: true, results: readResultsStatus(process.env) });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ---------- MainLive (admin-owned mainlive.json — separate from matches.json) ----------
  router.get('/mainlive', auth, async (_req, res) => {
    try {
      const expired = ctx.mainLive.purgeExpired();
      const statusChanged =
        typeof ctx.mainLive.applyAutoStatuses === 'function'
          ? ctx.mainLive.applyAutoStatuses()
          : 0;
      let published = null;
      if (expired.length || statusChanged) {
        published = await ctx.publish.publishMainLive({
          actor: _req.admin?.username || 'system',
        });
        if (expired.length) {
          ctx.logService.add({
            category: 'admin',
            action: 'mainlive_purge_expired',
            message: `Purged ${expired.length} MainLive match(es) older than 3 hours`,
            actor: _req.admin?.username || 'system',
            meta: { matchIds: expired },
          });
        }
        if (statusChanged) {
          ctx.logService.add({
            category: 'admin',
            action: 'mainlive_auto_status',
            message: `Auto-updated status for ${statusChanged} MainLive match(es)`,
            actor: _req.admin?.username || 'system',
            meta: { changed: statusChanged },
          });
        }
      }
      const delivery = ctx.cache.getDelivery('mainlive');
      const matches = ctx.mainLive.list();
      res.json({
        ok: true,
        matches,
        generatedAt: delivery?.generatedAt || null,
        matchCount: delivery?.matchCount ?? matches.length,
        purgedExpired: expired,
        statusChanged,
        published,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/mainlive', auth, editor, async (req, res) => {
    try {
      const body = req.body || {};
      if (!body.homeLogo && body.homeTeam) {
        body.homeLogo = ctx.teams.findLogo(body.homeTeam) || body.homeLogo;
      }
      if (!body.awayLogo && body.awayTeam) {
        body.awayLogo = ctx.teams.findLogo(body.awayTeam) || body.awayLogo;
      }
      if (!body.leagueIcon && body.league) {
        body.leagueIcon = ctx.leagues.getIcon(body.league) || body.leagueIcon;
      }

      const match = ctx.mainLive.create(body);
      let published = await ctx.publish.publishMainLive({
        actor: req.admin.username,
      });
      let extraction = null;
      if (match.matchUrl) {
        const extracted = await extractAndPublishMainLive(ctx, match.matchId, {
          actor: req.admin.username,
          force: true,
        });
        extraction = extracted.extraction;
        if (extracted.published) published = extracted.published;
      }

      ctx.logService.add({
        category: 'admin',
        action: 'mainlive_create',
        message: `Created MainLive match ${match.matchId}`,
        actor: req.admin.username,
        meta: { matchId: match.matchId, matchUrl: Boolean(match.matchUrl) },
      });

      res.json({
        ok: true,
        match: ctx.mainLive.get(match.matchId) || match,
        published,
        extraction,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.patch('/mainlive/:matchId', auth, editor, async (req, res) => {
    try {
      const { matchId } = req.params;
      const patch = req.body || {};
      if (patch.kickoff && !(patch.date || patch.time)) {
        const dt = toYangon(patch.kickoff);
        if (dt) {
          patch.kickoff = dt.toISO();
          patch.date = formatDate(dt);
          patch.time = formatTime(dt);
        }
      }
      // When admin sends date/time, MainLiveService treats them as Asia/Yangon wall clock.
      // Manual status change locks auto management; explicit statusLocked:false releases it.
      if (patch.status != null && patch.statusLocked === undefined) {
        patch.statusLocked = true;
      }

      const previousUrl = ctx.mainLive.get(matchId)?.matchUrl || null;
      const match = ctx.mainLive.update(matchId, patch);
      if (!match) {
        const published = await ctx.publish.publishMainLive({
          actor: req.admin.username,
        });
        ctx.logService.add({
          category: 'admin',
          action: 'mainlive_update',
          message: `Removed ended MainLive match ${matchId}`,
          actor: req.admin.username,
          meta: patch,
        });
        return res.json({ ok: true, match: null, removed: true, published });
      }
      let published = await ctx.publish.publishMainLive({
        actor: req.admin.username,
      });
      let extraction = null;
      const urlChanged =
        patch.matchUrl !== undefined &&
        String(match.matchUrl || '') !== String(previousUrl || '');
      if (match.matchUrl && (urlChanged || patch.extract === true)) {
        const extracted = await extractAndPublishMainLive(ctx, match.matchId, {
          actor: req.admin.username,
          force: true,
        });
        extraction = extracted.extraction;
        if (extracted.published) published = extracted.published;
      }

      ctx.logService.add({
        category: 'admin',
        action: 'mainlive_update',
        message: `Updated MainLive match ${matchId}`,
        actor: req.admin.username,
        meta: patch,
      });

      res.json({
        ok: true,
        match: ctx.mainLive.get(matchId) || match,
        published,
        extraction,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.delete('/mainlive/:matchId', auth, editor, async (req, res) => {
    try {
      const { matchId } = req.params;
      ctx.mainLive.remove(matchId);
      const published = await ctx.publish.publishMainLive({
        actor: req.admin.username,
      });

      ctx.logService.add({
        category: 'admin',
        action: 'mainlive_delete',
        message: `Deleted MainLive match ${matchId}`,
        actor: req.admin.username,
      });

      res.json({ ok: true, published, deleted: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.post('/mainlive/:matchId/match-url', auth, editor, async (req, res) => {
    try {
      const { matchId } = req.params;
      const body = req.body || {};
      const matchUrls = postedMatchUrlRows(body);
      if (!matchUrls.length) throw new Error('Match URL is required');
      ctx.mainLive.update(matchId, {
        matchUrls,
        matchUrlSource: body.source || body.matchUrlSource || undefined,
      });
      const publishedInitial = await ctx.publish.publishMainLive({
        actor: req.admin.username,
      });
      const extracted = await extractAndPublishMainLive(ctx, matchId, {
        actor: req.admin.username,
        force: true,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'mainlive_match_url',
        message: `MainLive match URL saved for ${matchId}`,
        actor: req.admin.username,
        meta: {
          matchId,
          matchUrl: matchUrls[0]?.url || matchUrls[0]?.matchUrl || null,
          queued: extracted.extraction?.queued === true,
        },
      });
      res.json({
        ok: true,
        match: extracted.match,
        extraction: extracted.extraction,
        published: extracted.published || publishedInitial,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.get('/mainlive/:matchId/streams', auth, (req, res) => {
    const match = ctx.mainLive.get(req.params.matchId);
    if (!match) return res.status(404).json({ ok: false, error: 'MainLive match not found' });
    res.json({ ok: true, streams: match.streams || [] });
  });

  router.post('/mainlive/:matchId/streams', auth, editor, async (req, res) => {
    try {
      const { match, stream } = ctx.mainLive.addStream(req.params.matchId, req.body || {});
      const published = await ctx.publish.publishMainLive({
        actor: req.admin.username,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'mainlive_stream_add',
        message: `Added stream ${stream.name} to MainLive ${req.params.matchId}`,
        actor: req.admin.username,
        meta: { matchId: req.params.matchId, streamId: stream.id },
      });
      res.json({ ok: true, match, stream, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.delete('/mainlive/:matchId/streams/:streamId', auth, editor, async (req, res) => {
    try {
      const match = ctx.mainLive.removeStream(req.params.matchId, req.params.streamId);
      const published = await ctx.publish.publishMainLive({
        actor: req.admin.username,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'mainlive_stream_delete',
        message: `Removed stream ${req.params.streamId} from MainLive ${req.params.matchId}`,
        actor: req.admin.username,
      });
      res.json({ ok: true, match, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** Clear every stream URL on a MainLive match (streams[] + streamUrl). */
  router.delete('/mainlive/:matchId/stream-url', auth, editor, async (req, res) => {
    try {
      const match = ctx.mainLive.clearStreams(req.params.matchId);
      const published = await ctx.publish.publishMainLive({
        actor: req.admin.username,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'mainlive_stream_url_clear',
        message: `Cleared stream URL(s) for MainLive ${req.params.matchId}`,
        actor: req.admin.username,
      });
      res.json({ ok: true, match, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // ---------- Matches (scraped matches.json) ----------
  router.post('/matches/restore-from-github', auth, editor, async (req, res) => {
    try {
      if (!ctx.pipeline?.restoreMatchesFromGithub) {
        return res.status(500).json({ ok: false, error: 'Pipeline restore unavailable' });
      }
      const result = await ctx.pipeline.restoreMatchesFromGithub({
        actor: req.admin?.username || 'admin',
      });
      ctx.logService.add({
        category: 'admin',
        action: 'matches_restore_github',
        message: result.ok
          ? `Restored ${result.restored} matches from GitHub`
          : `Restore failed: ${result.reason || 'unknown'}`,
        actor: req.admin.username,
        meta: result,
      });
      if (!result.ok) {
        return res.status(400).json({
          ok: false,
          error: result.reason || 'restore_failed',
          ...result,
        });
      }
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get('/matches', auth, async (_req, res) => {
    if (ctx.adminMatches) await ctx.adminMatches.load();
    const delivery =
      typeof ctx.cache.getDelivery === 'function'
        ? ctx.cache.getDelivery('matches')
        : null;
    const current = ctx.cache.getCurrent();
    const payload =
      current && Array.isArray(current.matches) && current.matches.length
        ? current
        : delivery && Array.isArray(delivery.matches)
          ? delivery
          : current;
    const overrides = ctx.overrides.all();
    const manual = ctx.manualMatches.all();
    const adminById = Object.fromEntries(
      (ctx.adminMatches ? ctx.adminMatches.listSync() : []).map((e) => [e.matchId, e])
    );
    const matches = (payload?.matches || []).map((m) => ({
      ...m,
      override: overrides[m.matchId] || null,
      isManual: Boolean(m.manual || manual[m.matchId]),
      adminManual: m.adminManual || adminById[m.matchId] || null,
    }));
    // Include hidden matches for admin (from overrides even if filtered out of public JSON)
    for (const [matchId, ov] of Object.entries(overrides)) {
      if (ov.hidden && !matches.find((m) => m.matchId === matchId)) {
        matches.push({
          matchId,
          hidden: true,
          override: ov,
          homeTeam: ov.homeTeam || '(hidden)',
          awayTeam: ov.awayTeam || '',
          league: ov.league || '',
          status: ov.status || 'Scheduled',
          streams: ov.manualStreams || [],
          isManual: Boolean(manual[matchId]),
        });
      }
    }
    // Manual matches not yet in cache
    for (const [matchId, m] of Object.entries(manual)) {
      if (!matches.find((x) => x.matchId === matchId)) {
        matches.push({ ...m, isManual: true, override: overrides[matchId] || null });
      }
    }
    const visible = ctx.adminMatches
      ? overlayManualStatusesForAdmin(matches, ctx.adminMatches._doc)
      : matches;
    res.json({
      ok: true,
      matches: visible,
      generatedAt: payload?.generatedAt || current?.generatedAt || null,
      timezone: payload?.timezone || current?.timezone || 'Asia/Yangon',
      matchCount: visible.length,
      meta: payload?.meta || current?.meta || null,
    });
  });

  router.post('/matches', auth, editor, async (req, res) => {
    try {
      const body = req.body || {};
      // Prefer logos from team catalog when not provided
      if (!body.homeLogo && body.homeTeam) {
        body.homeLogo = ctx.teams.findLogo(body.homeTeam) || body.homeLogo;
      }
      if (!body.awayLogo && body.awayTeam) {
        body.awayLogo = ctx.teams.findLogo(body.awayTeam) || body.awayLogo;
      }
      if (!body.leagueIcon && body.league) {
        body.leagueIcon = ctx.leagues.getIcon(body.league) || body.leagueIcon;
      }

      const match = ctx.manualMatches.create(body);

      // Seed override so status/stream edits stay locked
      ctx.overrides.updateMatch(match.matchId, {
        status: match.status,
        statusLocked: true,
        kickoff: match.kickoff,
        date: match.date,
        time: match.time,
        league: match.league,
        leagueIcon: match.leagueIcon,
        homeTeam: match.homeTeam,
        awayTeam: match.awayTeam,
      });
      if (match.streams?.[0]?.url) {
        try {
          ctx.overrides.addManualStream(match.matchId, {
            url: match.streams[0].url,
            quality: match.streams[0].quality,
            name: match.streams[0].name,
            headers: match.streams[0].headers,
          });
        } catch {
          // ignore duplicate
        }
      }

      const current = ctx.cache.getCurrent() || {
        matches: [],
        highlights: [],
        meta: {},
      };
      const without = (current.matches || []).filter((m) => m.matchId !== match.matchId);
      current.matches = [...without, match];
      ctx.cache.writeJson(ctx.cache.currentPath, current);

      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'manual_match_create' },
      });

      ctx.logService.add({
        category: 'admin',
        action: 'match_create',
        message: `Created manual match ${match.matchId}`,
        actor: req.admin.username,
        meta: { matchId: match.matchId },
      });

      res.json({ ok: true, match, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.delete('/matches/:matchId', auth, editor, async (req, res) => {
    try {
      const { matchId } = req.params;
      const wasManual = Boolean(ctx.manualMatches.get(matchId));
      const existingOverride = ctx.overrides.get(matchId);
      const alreadyHidden = Boolean(existingOverride?.hidden);
      let purgedStub = false;
      let hidden = false;

      if (wasManual) {
        ctx.manualMatches.remove(matchId);
        if (existingOverride) ctx.overrides.removeMatch(matchId);
      } else if (alreadyHidden) {
        // Second delete (or delete of a "(hidden)" stub) permanently clears the override.
        ctx.overrides.removeMatch(matchId);
        purgedStub = true;
      } else {
        // Hide scraped match from public feed
        ctx.overrides.updateMatch(matchId, { hidden: true });
        hidden = true;
      }

      const current = ctx.cache.getCurrent();
      if (current?.matches) {
        current.matches = current.matches.filter((m) => m.matchId !== matchId);
        ctx.cache.writeJson(ctx.cache.currentPath, current);
      }

      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: {
          reason: wasManual
            ? 'manual_match_delete'
            : purgedStub
              ? 'match_hidden_stub_purge'
              : 'match_hide',
        },
      });

      ctx.logService.add({
        category: 'admin',
        action: wasManual
          ? 'match_delete'
          : purgedStub
            ? 'match_hidden_stub_purge'
            : 'match_hide',
        message: wasManual
          ? `Deleted match ${matchId}`
          : purgedStub
            ? `Purged hidden stub ${matchId}`
            : `Hidden match ${matchId}`,
        actor: req.admin.username,
      });

      res.json({
        ok: true,
        published,
        deleted: wasManual || purgedStub,
        hidden,
        purgedStub,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.patch('/matches/:matchId', auth, editor, async (req, res) => {
    try {
      const { matchId } = req.params;
      const patch = req.body || {};
      if (patch.kickoff) {
        const dt = toYangon(patch.kickoff);
        if (dt) {
          patch.kickoff = dt.toISO();
          patch.date = formatDate(dt);
          patch.time = formatTime(dt);
        }
      } else if (patch.date || patch.time) {
        // datetime-local / admin wall clock → Asia/Yangon (not browser UTC)
        const existing = ctx.overrides.get(matchId) || {};
        const currentMatch =
          ctx.cache.getCurrent()?.matches?.find((m) => m.matchId === matchId) || {};
        const date = patch.date || existing.date || currentMatch.date;
        const time = patch.time || existing.time || currentMatch.time || '00:00';
        const dt = combineDateAndTime(date, time);
        if (!dt || !dt.isValid) throw new Error('Invalid date/time');
        patch.kickoff = dt.toISO();
        patch.date = formatDate(dt);
        patch.time = formatTime(dt);
      }
      if (patch.status != null) patch.statusLocked = true;
      const override = ctx.overrides.updateMatch(matchId, patch);

      if (ctx.manualMatches.get(matchId)) {
        ctx.manualMatches.update(matchId, patch);
      }

      // Also patch in-memory/current cache fields before republish
      const current = ctx.cache.getCurrent();
      if (current?.matches) {
        const idx = current.matches.findIndex((m) => m.matchId === matchId);
        if (idx >= 0) {
          current.matches[idx] = {
            ...current.matches[idx],
            ...(patch.status != null
              ? { status: patch.status, manualStatus: patch.status, statusLocked: true }
              : {}),
            ...(patch.kickoff
              ? { kickoff: patch.kickoff, date: patch.date, time: patch.time }
              : {}),
            ...(patch.league != null ? { league: patch.league } : {}),
            ...(patch.leagueIcon != null ? { leagueIcon: patch.leagueIcon } : {}),
          };
          ctx.cache.writeJson(ctx.cache.currentPath, current);
        }
      }

      if (patch.status != null && ctx.adminMatches) {
        const row =
          (ctx.cache.getCurrent()?.matches || []).find((m) => m.matchId === matchId) || {};
        await ctx.adminMatches.setManualStatus(
          matchId,
          patch.status,
          {
            ...row,
            matchId,
            status: patch.status,
            statusLocked: true,
          },
          { actor: req.admin.username }
        );
      }

      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'match_update' },
      });

      ctx.logService.add({
        category: 'admin',
        action: 'match_update',
        message: `Updated match ${matchId}`,
        actor: req.admin.username,
        meta: patch,
      });

      res.json({ ok: true, override, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  function currentMatchList() {
    const current = ctx.cache.getCurrent();
    if (current && Array.isArray(current.matches)) return current.matches;
    const delivery =
      typeof ctx.cache.getDelivery === 'function' ? ctx.cache.getDelivery('matches') : null;
    return Array.isArray(delivery?.matches) ? delivery.matches : [];
  }

  function markManualStreamsRemoved(matchId, { streamId = '', url = '', all = false } = {}) {
    const current = ctx.cache.getCurrent();
    if (!current?.matches) return;
    const idx = current.matches.findIndex((match) => match.matchId === matchId);
    if (idx < 0) return;
    const prev = current.matches[idx];
    const keys = new Set(prev.removedManualStreamKeys || []);
    if (all) {
      for (const stream of prev.streams || []) {
        if (String(stream?.source || '').toLowerCase() !== 'manual') continue;
        if (stream.manualId || stream.id) keys.add(String(stream.manualId || stream.id));
        if (stream.url) keys.add(String(stream.url));
      }
    }
    if (streamId) keys.add(String(streamId));
    if (url) keys.add(String(url));
    const removedKeys = [...keys];
    const streams = (prev.streams || []).filter((stream) => {
      if (String(stream?.source || '').toLowerCase() !== 'manual') return true;
      if (all) return false;
      const id = String(stream.manualId || stream.id || '');
      const link = String(stream.url || '');
      if (streamId && id === String(streamId)) return false;
      if (url && link === String(url)) return false;
      return true;
    });
    const streamUrl = streams.some((stream) => stream.url === prev.streamUrl)
      ? prev.streamUrl
      : streams.find((stream) => stream.url)?.url || null;
    current.matches[idx] = {
      ...prev,
      streams,
      streamUrl,
      streamHeaders: streamUrl ? prev.streamHeaders : null,
      hasStreams: streams.some((stream) => stream.active !== false && stream.url),
      streamCount: streams.filter((stream) => stream.active !== false && stream.url).length,
      removedManualStreamKeys: removedKeys,
    };
    ctx.cache.writeJson(ctx.cache.currentPath, current);
  }

  // ---------- Manual streams ----------
  router.get('/manual-streams', auth, (_req, res) => {
    const streams = ctx.overrides.listManualStreams(currentMatchList());
    res.json({ ok: true, count: streams.length, streams });
  });

  router.delete('/manual-streams', auth, editor, async (req, res) => {
    try {
      const removedStored = ctx.overrides.clearAllManualStreams();
      const current = ctx.cache.getCurrent();
      if (current?.matches) {
        for (const match of current.matches) {
          if ((match.streams || []).some((stream) => String(stream?.source || '').toLowerCase() === 'manual')) {
            markManualStreamsRemoved(match.matchId, { all: true });
          }
        }
      }
      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'manual_stream_delete_all' },
      });
      ctx.logService.add({
        category: 'manual_stream',
        action: 'delete_all',
        message: `Removed ${removedStored} saved manual streams`,
        actor: req.admin.username,
      });
      res.json({ ok: true, removed: removedStored, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.delete('/manual-streams/:matchId', auth, editor, async (req, res) => {
    try {
      const matchId = req.params.matchId;
      const streamId = String(req.query.streamId || req.body?.streamId || '');
      const url = String(req.query.url || req.body?.url || '');
      if (!streamId && !url) {
        res.status(400).json({ ok: false, error: 'streamId or url is required' });
        return;
      }
      ctx.overrides.removeListedManualStream(matchId, { streamId, url });
      markManualStreamsRemoved(matchId, { streamId, url });
      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'manual_stream_delete', matchId },
      });
      ctx.logService.add({
        category: 'manual_stream',
        action: 'delete',
        message: `Removed manual stream for ${matchId}`,
        actor: req.admin.username,
      });
      res.json({ ok: true, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.get('/matches/:matchId/streams', auth, (req, res) => {
    const ov = ctx.overrides.get(req.params.matchId);
    res.json({ ok: true, manualStreams: ov?.manualStreams || [] });
  });

  router.post('/matches/:matchId/streams', auth, editor, async (req, res) => {
    try {
      const stream = ctx.overrides.addManualStream(req.params.matchId, req.body || {});
      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'manual_stream_add' },
      });
      ctx.logService.add({
        category: 'manual_stream',
        action: 'add',
        message: `Added manual stream for ${req.params.matchId}`,
        actor: req.admin.username,
        meta: { streamId: stream.id, url: stream.url },
      });
      res.json({ ok: true, stream, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.patch('/matches/:matchId/streams/:streamId', auth, editor, async (req, res) => {
    try {
      const stream = ctx.overrides.updateManualStream(
        req.params.matchId,
        req.params.streamId,
        req.body || {}
      );
      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'manual_stream_update' },
      });
      ctx.logService.add({
        category: 'manual_stream',
        action: 'update',
        message: `Updated manual stream ${req.params.streamId}`,
        actor: req.admin.username,
      });
      res.json({ ok: true, stream, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.delete('/matches/:matchId/streams/:streamId', auth, editor, async (req, res) => {
    try {
      ctx.overrides.removeManualStream(req.params.matchId, req.params.streamId);
      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'manual_stream_delete' },
      });
      ctx.logService.add({
        category: 'manual_stream',
        action: 'delete',
        message: `Removed manual stream ${req.params.streamId}`,
        actor: req.admin.username,
      });
      res.json({ ok: true, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /**
   * Clear stream URL(s) on SecondLive / matches.json for one fixture:
   * cache streams + streamUrl, manual streams, and admin-match streamUrl.
   */
  router.delete('/matches/:matchId/stream-url', auth, editor, async (req, res) => {
    try {
      const { matchId } = req.params;
      ctx.overrides.clearManualStreams(matchId);

      if (ctx.adminMatches) {
        await ctx.adminMatches.clearStreamUrl(matchId, {
          actor: req.admin.username,
        });
      }

      const current = ctx.cache.getCurrent();
      let match = null;
      if (current?.matches) {
        const idx = current.matches.findIndex((m) => m.matchId === matchId);
        if (idx >= 0) {
          const prev = current.matches[idx];
          // streamsCleared stops syncMatchesForDelivery from merging old
          // streamUrl/streams back from the previous matches.json publish.
          match = {
            ...prev,
            streams: [],
            streamUrl: null,
            streamHeaders: null,
            hasStreams: false,
            streamCount: 0,
            streamStatus: null,
            validationStatus: null,
            validationReason: null,
            streamsCleared: true,
          };
          if (match.adminManual && typeof match.adminManual === 'object') {
            match.adminManual = { ...match.adminManual, streamUrl: '' };
          }
          delete match.adminSkipExtract;
          current.matches[idx] = match;
          ctx.cache.writeJson(ctx.cache.currentPath, current);
        }
      }

      if (!match) {
        throw new Error('Match not found');
      }

      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'stream_url_clear', matchId },
      });

      // Drop the one-shot clear flag from live cache after a successful publish
      // so the next scraper run can attach a newly found stream.
      const after = ctx.cache.getCurrent();
      if (after?.matches) {
        const i = after.matches.findIndex((m) => m.matchId === matchId);
        if (i >= 0 && after.matches[i]?.streamsCleared) {
          const row = { ...after.matches[i] };
          delete row.streamsCleared;
          after.matches[i] = row;
          ctx.cache.writeJson(ctx.cache.currentPath, after);
          match = row;
        }
      }

      ctx.logService.add({
        category: 'admin',
        action: 'match_stream_url_clear',
        message: `Cleared stream URL(s) for match ${matchId}`,
        actor: req.admin.username,
      });

      res.json({ ok: true, match, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // ---------- Manual match URLs (streaming site page — scraper extracts m3u8) ----------
  router.post('/matches/match-urls', auth, editor, async (req, res) => {
    try {
      const body = req.body || {};
      if (!Array.isArray(body.matches) && !Array.isArray(body.matchUrls)) {
        return res.status(400).json({ ok: false, error: 'matches array is required' });
      }
      const result = await saveBulkManualMatchUrls(ctx, body, {
        actor: req.admin.username,
      });
      return res.json(result);
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.get('/matches/:matchId/match-url', auth, (req, res) => {
    const ov = ctx.overrides.get(req.params.matchId);
    res.json({ ok: true, manualMatchUrls: ov?.manualMatchUrls || [] });
  });

  router.post('/matches/:matchId/match-url', auth, editor, async (req, res) => {
    try {
      const { matchId } = req.params;
      const body = req.body || {};
      const entry = ctx.overrides.addManualMatchUrl(matchId, {
        source: body.source,
        url: body.matchUrl || body.url,
        addedBy: req.admin.username,
      });
      if (ctx.adminMatches && (body.matchUrl || body.url || body.streamUrl)) {
        await ctx.adminMatches.upsert(
          {
            matchId,
            source: entry.source,
            matchUrl: body.matchUrl || body.url,
            streamUrl: body.streamUrl,
            quality: body.quality || body.streamName,
            headers: body.headers,
          },
          { actor: req.admin.username }
        );
      }

      const current = ctx.cache.getCurrent();
      if (!current?.matches) {
        throw new Error('Match cache not available');
      }
      const idx = current.matches.findIndex((m) => m.matchId === matchId);
      if (idx < 0) {
        throw new Error('Match not found in cache. Run the scraper first or create the match.');
      }

      current.matches[idx] = ctx.overrides.applyManualMatchUrlsToFixture(current.matches[idx]);
      if (ctx.adminMatches) {
        await ctx.adminMatches.load();
        current.matches[idx] = ctx.adminMatches.applyToMatches([current.matches[idx]])[0];
      }
      ctx.cache.writeJson(ctx.cache.currentPath, current);

      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'manual_match_url_add' },
      });

      ctx.logService.add({
        category: 'manual_match_url',
        action: 'add',
        message: `Added manual match URL for ${matchId} (${entry.source})`,
        actor: req.admin.username,
        meta: { matchId, source: entry.source, url: entry.url },
      });

      const match = current.matches[idx];
      const minsUntilKickoff = minutesUntilKickoff(match?.kickoff);
      const extractionEligible = isStreamExtractEligible(match?.kickoff);
      // Save + CONFIRMED on the chosen site. Other websites are not searched.
      // m3u8 extract opens this saved page from −45 until +30. forceStreamCheck cannot bypass that gate.
      let extractionQueued = false;
      let extractionResult = null;
      if (extractionEligible) {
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
          ctx.logService.add({
            category: 'scraper',
            action: 'manual_match_url_extract',
            message: `Stream extract after manual match URL failed (queued retry): ${err.message}`,
            actor: req.admin.username,
            meta: { matchId },
          });
        }
      }

      res.json({
        ok: true,
        entry,
        match,
        published,
        extractionEligible,
        extractionQueued,
        extractionReason: extractionResult?.reason || null,
        minutesUntilKickoff: minsUntilKickoff,
        extractLeadMinutes: STREAM_EXTRACT_LEAD_MIN,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.delete('/matches/:matchId/match-url/:source', auth, editor, async (req, res) => {
    try {
      const { matchId } = req.params;
      const source = decodeURIComponent(req.params.source);
      ctx.overrides.removeManualMatchUrl(matchId, source);
      if (ctx.adminMatches) {
        await ctx.adminMatches.remove(matchId, { actor: req.admin.username });
      }

      const current = ctx.cache.getCurrent();
      if (current?.matches) {
        const idx = current.matches.findIndex((m) => m.matchId === matchId);
        if (idx >= 0) {
          let next = clearSourceMatchUrl(current.matches[idx], source);
          next = ctx.overrides.applyManualMatchUrlsToFixture(next);
          current.matches[idx] = next;
          ctx.cache.writeJson(ctx.cache.currentPath, current);
        }
      }

      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'manual_match_url_delete' },
      });

      ctx.logService.add({
        category: 'manual_match_url',
        action: 'delete',
        message: `Removed manual match URL for ${matchId} (${source})`,
        actor: req.admin.username,
      });

      res.json({ ok: true, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // ---------- Leagues ----------
  router.get('/leagues', auth, (_req, res) => {
    res.json({ ok: true, leagues: ctx.leagues.list() });
  });

  router.post('/leagues', auth, editor, async (req, res) => {
    try {
      const league = ctx.leagues.add(req.body || {});
      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'league_add' },
      });
      ctx.logService.add({
        category: 'admin',
        action: 'league_add',
        message: `Added league ${league.standardName}`,
        actor: req.admin.username,
      });
      res.json({ ok: true, league, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.patch('/leagues/:name', auth, editor, async (req, res) => {
    try {
      const name = decodeURIComponent(req.params.name);
      const body = req.body || {};
      const league =
        body.enabled != null && body.iconUrl === undefined && Object.keys(body).length === 1
          ? ctx.leagues.setEnabled(name, body.enabled !== false)
          : ctx.leagues.update(name, body);
      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'league_update' },
      });
      ctx.logService.add({
        category: 'admin',
        action: 'league_update',
        message: `Updated league ${name}`,
        actor: req.admin.username,
        meta: body,
      });
      res.json({ ok: true, league, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.delete('/leagues/:name', auth, editor, async (req, res) => {
    try {
      const name = decodeURIComponent(req.params.name);
      ctx.leagues.remove(name);
      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'league_delete' },
      });
      ctx.logService.add({
        category: 'admin',
        action: 'league_delete',
        message: `Deleted league ${name}`,
        actor: req.admin.username,
      });
      res.json({ ok: true, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // ---------- Teams ----------
  router.get('/teams', auth, (_req, res) => {
    res.json({ ok: true, teams: ctx.teams.listAll() });
  });

  router.post('/teams', auth, editor, async (req, res) => {
    try {
      const team = ctx.teams.add(req.body || {});
      ctx.logService.add({
        category: 'admin',
        action: 'team_add',
        message: `Added team ${team.standardName}`,
        actor: req.admin.username,
      });
      res.json({ ok: true, team });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.delete('/teams/:name', auth, editor, async (req, res) => {
    try {
      const name = decodeURIComponent(req.params.name);
      ctx.teams.remove(name);
      ctx.logService.add({
        category: 'admin',
        action: 'team_delete',
        message: `Deleted team ${name}`,
        actor: req.admin.username,
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // ---------- Sources ----------
  router.get('/sources', auth, async (_req, res) => {
    try {
      let remote = null;
      try {
        remote = await ctx.config.getSourcesConfig();
      } catch {
        remote = null;
      }
      const local = ctx.sources.list(remote?.content || null);
      const matchFailures = collectSourceFailuresFromMatches(
        ctx.cache?.getCurrent?.()?.matches || []
      );
      const sources = local.map((s) => {
        const extra = matchFailures.get(s.name);
        return {
          ...s,
          lastError: s.lastError || extra?.lastError || null,
          lastErrorAt: s.lastErrorAt || extra?.lastErrorAt || null,
          failedMatchCount: extra?.matches.length || 0,
          failedMatches: extra?.matches.slice(0, 12) || [],
        };
      });
      res.json({
        ok: true,
        sources,
        config: remote?.content || null,
        configOrigin: remote?.origin || null,
        remoteEmpty: Boolean(remote?.remoteEmpty),
        remoteError: remote?.remoteError || null,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.patch('/sources/match-stream-sites', auth, admin, async (req, res) => {
    try {
      if (!req.body?.cakhia || !req.body?.socolive) {
        throw new Error('Cakhia and Socolive websites are required');
      }
      const result = await ctx.config.updateMatchStreamDomains(
        {
          cakhia: req.body.cakhia,
          socolive: req.body.socolive,
          highlight2: req.body.highlight2,
          results: req.body.results,
        },
        {
          actor: req.admin.username,
          message: 'chore: update Cakhia, Socolive, Highlight 2, and Results websites via admin',
        }
      );
      ctx.logService.add({
        category: 'admin',
        action: 'match_stream_sites',
        message: 'Updated Cakhia and Socolive websites',
        actor: req.admin.username,
        meta: result,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.patch('/sources/fixture-source', auth, admin, async (req, res) => {
    try {
      const result = await ctx.config.updateFixtureSource(req.body?.fixtureSource, {
        actor: req.admin.username,
        message: `chore: set fixtureSource=${req.body?.fixtureSource} via admin`,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'fixture_source',
        message: `Fixture source set to ${result.fixtureSource}`,
        actor: req.admin.username,
        meta: result,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.patch('/sources/:name/enabled', auth, editor, async (req, res) => {
    try {
      const source = ctx.sources.setEnabled(req.params.name, req.body?.enabled !== false);
      // Mirror enabled flag into sources.json (local + GitHub)
      await ctx.config.updateSourceEntry(
        req.params.name,
        { enabled: source.enabled },
        { actor: req.admin.username, message: `chore: ${req.params.name} enabled=${source.enabled}` }
      );
      ctx.logService.add({
        category: 'admin',
        action: 'source_toggle',
        message: `${req.params.name} enabled=${source.enabled}`,
        actor: req.admin.username,
      });
      res.json({ ok: true, source });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.put('/sources/config', auth, admin, async (req, res) => {
    try {
      const content = req.body?.content || req.body;
      if (!content?.sources) throw new Error('Invalid sources.json payload');
      const sanitized = ctx.config.sanitizeSourcesContent(content);
      const result = await ctx.config.saveSourcesConfig(sanitized, {
        actor: req.admin.username,
        message: req.body?.message,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'config_save',
        message: 'Saved sources.json',
        actor: req.admin.username,
        meta: result,
      });
      res.json({ ok: true, ...result, content: sanitized });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.get('/admin-match', auth, async (_req, res) => {
    try {
      let origin = 'pipeline-cache';
      let filePath = ctx.config
        ? `${ctx.config.configPath}/${ctx.config.adminMatchFile}`
        : 'config/admin-match.json';
      let raw = null;

      const current = ctx.cache.getCurrent();
      if (current && Array.isArray(current.matches) && current.matches.length) {
        raw = current;
        origin = 'pipeline-cache';
      }

      if (!raw && ctx.adminMatches) {
        try {
          const stored = await ctx.adminMatches.load();
          if (listAdminEntries(stored).length) {
            raw = stored;
            origin = 'admin-match-store';
          }
        } catch (_) {
          /* fall through to GitHub / empty doc */
        }
      }

      if (!raw) {
        const result = await ctx.config.getAdminMatchConfig();
        raw = result?.content || null;
        origin = result?.origin || 'config';
        if (result?.path) filePath = result.path;
      }

      const content = toAdminMatchDoc({
        ...(raw && typeof raw === 'object' ? raw : {}),
        matches: listAdminEntries(raw),
      });

      res.json({
        ok: true,
        content,
        origin,
        path: filePath,
        matches: content.matches || [],
        matchCount: content.matchCount ?? (content.matches || []).length,
        generatedAt: content.generatedAt || null,
        timezone: content.timezone || 'Asia/Yangon',
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.put('/admin-match', auth, editor, async (req, res) => {
    try {
      const content = req.body?.content || req.body;
      const result = await ctx.config.saveAdminMatchConfig(content, {
        actor: req.admin.username,
        message: req.body?.message,
      });
      if (ctx.adminMatches) await ctx.adminMatches.load(true);
      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'admin_match_save' },
      });
      ctx.logService.add({
        category: 'admin',
        action: 'admin_match_save',
        message: 'Saved admin-match.json',
        actor: req.admin.username,
        meta: result,
      });
      res.json({ ok: true, ...result, published, content });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.put('/admin-match/:matchId', auth, editor, async (req, res) => {
    try {
      const { matchId } = req.params;
      const body = req.body || {};
      const upserted = await ctx.adminMatches.upsert(
        {
          matchId,
          source: body.source,
          matchUrl: body.matchUrl,
          streamUrl: body.streamUrl,
          quality: body.quality,
          headers: body.headers,
        },
        { actor: req.admin.username }
      );
      const current = ctx.cache.getCurrent();
      if (current?.matches) {
        const idx = current.matches.findIndex((m) => m.matchId === matchId);
        if (idx >= 0) {
          current.matches[idx] = ctx.adminMatches.applyToMatches([current.matches[idx]])[0];
          ctx.cache.writeJson(ctx.cache.currentPath, current);
        }
      }
      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'admin_match_upsert' },
      });
      ctx.logService.add({
        category: 'admin',
        action: 'admin_match_upsert',
        message: `Saved admin-match ${matchId}`,
        actor: req.admin.username,
        meta: { matchId },
      });
      res.json({ ok: true, entry: upserted.entry, saved: upserted.saved, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.delete('/admin-match/:matchId', auth, editor, async (req, res) => {
    try {
      const { matchId } = req.params;
      await ctx.adminMatches.remove(matchId, { actor: req.admin.username });
      const published = await ctx.publish.republishFromCache({
        actor: req.admin.username,
        meta: { reason: 'admin_match_delete' },
      });
      res.json({ ok: true, published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.get('/leagues/config', auth, async (_req, res) => {
    try {
      const result = await ctx.config.getLeaguesConfig();
      res.json({
        ok: true,
        content: result.content,
        origin: result.origin,
        path: result.path,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.put('/leagues/config', auth, admin, async (req, res) => {
    try {
      const content = req.body?.content || req.body;
      const result = await ctx.config.saveLeaguesConfig(content, {
        actor: req.admin.username,
        message: req.body?.message,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'leagues_config_save',
        message: 'Saved leagues.json',
        actor: req.admin.username,
        meta: result,
      });
      res.json({ ok: true, ...result, content });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** Push server-local config/sources.json up to GitHub (fixes empty remote editor). */
  router.post('/sources/config/sync', auth, admin, async (req, res) => {
    try {
      const result = await ctx.config.syncLocalSourcesToGithub({
        actor: req.admin.username,
        message: req.body?.message,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'sources_config_sync',
        message: 'Synced local sources.json to GitHub',
        actor: req.admin.username,
        meta: result,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** Push server-local config/leagues.json up to GitHub (fixes stale remote allow-list). */
  router.post('/leagues/config/sync', auth, admin, async (req, res) => {
    try {
      const result = await ctx.config.syncLocalLeaguesToGithub({
        actor: req.admin.username,
        message: req.body?.message,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'leagues_config_sync',
        message: 'Synced local leagues.json to GitHub',
        actor: req.admin.username,
        meta: result,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.get('/app-version', auth, async (_req, res) => {
    try {
      const result = await ctx.appVersion.get();
      res.json({
        ok: true,
        content: result.content,
        origin: result.origin,
        path: result.path,
        rawUrl: ctx.appVersion.rawUrl,
        githubEnabled: ctx.appVersion.enabled,
        remoteError: result.remoteError || null,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.put('/app-version', auth, admin, async (req, res) => {
    try {
      const content = req.body?.content || req.body;
      const result = await ctx.appVersion.save(content, {
        actor: req.admin.username,
        message: req.body?.message,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'app_version_save',
        message: 'Saved app version JSON',
        actor: req.admin.username,
        meta: { uploaded: result.uploaded, rawUrl: result.rawUrl, keySet: Boolean(result.content?.key) },
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.post('/app-version/sync', auth, admin, async (req, res) => {
    try {
      const result = await ctx.appVersion.syncLocalToGithub({
        actor: req.admin.username,
        message: req.body?.message,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'app_version_sync',
        message: 'Synced local app version JSON to GitHub',
        actor: req.admin.username,
        meta: {
          uploaded: result.uploaded,
          rawUrl: result.rawUrl,
          origin: result.origin,
          keySet: Boolean(result.content?.key),
        },
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.patch('/sources/:name/config', auth, admin, async (req, res) => {
    try {
      const result = await ctx.config.updateSourceEntry(req.params.name, req.body || {}, {
        actor: req.admin.username,
      });
      ctx.logService.add({
        category: 'admin',
        action: 'source_config',
        message: `Updated config for ${req.params.name}`,
        actor: req.admin.username,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // ---------- Notifications ----------
  router.get('/notifications/templates', auth, (_req, res) => {
    res.json({ ok: true, templates: ctx.notifications.templates() });
  });

  router.get('/notifications/history', auth, (req, res) => {
    res.json({
      ok: true,
      history: ctx.notifications.history(Number(req.query.limit) || 100),
      fcmReady: Boolean(ctx.notifications.messaging),
      fcmError: ctx.notifications.initError,
    });
  });

  router.get('/notifications/server-alerts', auth, (req, res) => {
    const { listServerAlerts } = require('../services/serverAlertStore');
    res.json({
      ok: true,
      alerts: listServerAlerts(Number(req.query.limit) || 100, ctx.dataDir),
    });
  });

  router.post('/notifications/send', auth, editor, async (req, res) => {
    try {
      const entry = await ctx.notifications.send(req.body || {}, req.admin.username);
      res.json({ ok: true, entry });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // ---------- Delivery feeds (highlight1, highlight2, news, results) ----------
  router.get('/feeds', auth, async (_req, res) => {
    try {
      const feeds = await Promise.all(
        ['highlight1', 'highlight2', 'news', 'results'].map((key) =>
          key === 'news' ? ctx.news.readDeliveryFeed() : ctx.publish.readFeed(key)
        )
      );
      res.json({ ok: true, feeds });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.get('/feeds/:feedKey', auth, async (req, res) => {
    try {
      const feedKey = String(req.params.feedKey || '').trim().toLowerCase();
      const feed =
        feedKey === 'news'
          ? ctx.news.readDeliveryFeed()
          : await ctx.publish.readFeed(req.params.feedKey);
      res.json({ ok: true, ...feed });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.put('/feeds/:feedKey', auth, editor, async (req, res) => {
    try {
      const feedKey = assertFeedKey(req.params.feedKey);
      const published =
        feedKey === 'news'
          ? await ctx.news.publishDeliveryFeed(req.body)
          : await ctx.publish.publishFeed(feedKey, req.body, {
              actor: req.admin.username,
            });
      ctx.logService.add({
        category: 'admin',
        action: 'feed_publish',
        message: `Published ${feedKey}.json (${published.summary?.count ?? 0} items)`,
        actor: req.admin.username,
        meta: { feedKey, github: published.github },
      });
      res.json({ ok: true, ...published });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.post('/pipeline/highlight-playback', auth, editor, async (req, res) => {
    try {
      const result = await ctx.pipeline.pruneUnplayableHighlights({ force: true });
      ctx.logService.add({
        category: 'scraper',
        action: 'highlight_playback',
        message: `Highlight playback check outcome=${result.reason || result.report?.outcome || 'done'}`,
        actor: req.admin.username,
        meta: result,
      });
      if (['already_running', 'busy', 'peak_window'].includes(result.reason)) {
        return res.status(409).json({
          ok: false,
          error: 'Highlight playback check did not run.',
          reason: result.reason,
        });
      }
      res.json({ ok: Boolean(result.ok), ...result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/pipeline/highlights', auth, editor, async (req, res) => {
    try {
      const result = await ctx.pipeline.runHighlights({
        force: Boolean(req.body?.force),
      });
      ctx.logService.add({
        category: 'scraper',
        action: 'highlights_run',
        message: `Highlight job ok=${result.ok}`,
        actor: req.admin.username,
        meta: result,
      });
      if (
        result.reason === 'already_running' ||
        result.reason === 'pipeline_running' ||
        result.reason === 'playback_running'
      ) {
        return res.status(409).json({
          ok: false,
          error: 'Another job is running. Try again shortly.',
          reason: result.reason,
        });
      }
      res.json({ ok: Boolean(result.ok), ...result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/pipeline/news', auth, editor, async (req, res) => {
    try {
      const result = await ctx.pipeline.runNews();
      ctx.logService.add({
        category: 'scraper',
        action: 'news_run',
        message: `News job ok=${Boolean(result.ok)} reason=${result.reason || 'ok'}`,
        actor: req.admin.username,
        meta: {
          ok: Boolean(result.ok),
          reason: result.reason || null,
          queued: Boolean(result.queued),
        },
      });
      if (
        result.reason === 'already_running' ||
        result.reason === 'live_busy' ||
        result.queued
      ) {
        return res.status(409).json({
          ok: false,
          error: 'A higher-priority job is running. News stayed queued.',
          reason: result.reason,
        });
      }
      res.json({ ok: Boolean(result.ok), ...result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/pipeline/results', auth, editor, async (req, res) => {
    try {
      const result = await ctx.pipeline.runResults();
      ctx.logService.add({
        category: 'scraper',
        action: 'results_run',
        message: `Results job ok=${Boolean(result.ok)} reason=${result.reason || 'ok'}`,
        actor: req.admin.username,
        meta: {
          ok: Boolean(result.ok),
          reason: result.reason || null,
          deferred: Boolean(result.deferred),
          count: result.delivery?.count ?? null,
          github: result.github?.reason || null,
        },
      });
      if (result.reason === 'deferred' || result.reason === 'already_running') {
        return res.status(409).json({
          ok: false,
          error: 'A higher-priority job is running. Results stayed queued.',
          reason: result.reason,
        });
      }
      res.json({
        ok: Boolean(result.ok),
        reason: result.reason || null,
        deferred: Boolean(result.deferred),
        github: result.github || null,
        count: result.delivery?.count ?? 0,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ---------- News (manual fallback when OpenAI is unusable) ----------
  router.get('/news', auth, (_req, res) => {
    try {
      res.json({ ok: true, ...ctx.news.getSnapshot() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/news/manual', auth, editor, (req, res) => {
    try {
      const result = ctx.news.createManual(req.body || {}, { actor: req.admin.username });
      ctx.logService.add({
        category: 'admin',
        action: 'news_manual_create',
        message: `Added manual news ${result.article.id}`,
        actor: req.admin.username,
        meta: { id: result.article.id },
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.patch('/news/manual/:id', auth, editor, (req, res) => {
    try {
      const result = ctx.news.updateManual(req.params.id, req.body || {}, { actor: req.admin.username });
      ctx.logService.add({
        category: 'admin',
        action: 'news_manual_update',
        message: `Updated manual news ${req.params.id}`,
        actor: req.admin.username,
        meta: { id: req.params.id },
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.delete('/news/manual/:id', auth, editor, (req, res) => {
    try {
      const result = ctx.news.deleteManual(req.params.id);
      ctx.logService.add({
        category: 'admin',
        action: 'news_manual_delete',
        message: `Deleted manual news ${req.params.id}`,
        actor: req.admin.username,
        meta: { id: req.params.id },
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.put('/news/collected/:id/translation', auth, editor, (req, res) => {
    try {
      const result = ctx.news.setTranslation(req.params.id, req.body || {}, { actor: req.admin.username });
      ctx.logService.add({
        category: 'admin',
        action: 'news_manual_translation',
        message: `Saved manual Myanmar translation for ${req.params.id}`,
        actor: req.admin.username,
        meta: { id: req.params.id },
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.delete('/news/collected/:id/translation', auth, editor, (req, res) => {
    try {
      const result = ctx.news.clearTranslation(req.params.id);
      ctx.logService.add({
        category: 'admin',
        action: 'news_manual_translation_clear',
        message: `Cleared manual Myanmar translation for ${req.params.id}`,
        actor: req.admin.username,
        meta: { id: req.params.id },
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.get('/news/notifications/history', auth, (req, res) => {
    try {
      const config = ctx.news.config();
      res.json({
        ok: true,
        history: ctx.news.readNotificationHistory(config, Number(req.query.limit) || 50),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/news/:id/notify', auth, editor, async (req, res) => {
    try {
      const result = await ctx.news.sendManualNotification(
        {
          ...(req.body || {}),
          newsId: req.params.id,
          idempotencyKey: req.body?.idempotencyKey || req.headers['idempotency-key'] || null,
        },
        {
          actor: req.admin.sub || req.admin.username,
          messaging: ctx.notifications?.messaging || null,
        }
      );
      ctx.logService.add({
        category: 'admin',
        action: 'news_manual_notification',
        message: `Manual news notification ${result.notification?.newsId || req.params.id}`,
        actor: req.admin.username,
        meta: {
          newsId: req.params.id,
          notificationId: result.notification?.notificationId || null,
          idempotent: Boolean(result.idempotent),
        },
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(err.status || 400).json({
        ok: false,
        error: err.message,
        needsConfirmation: Boolean(err.needsConfirmation),
        autoSent: Boolean(err.autoSent),
        manualSent: Boolean(err.manualSent),
        notification: err.notification || null,
      });
    }
  });

  // ---------- Logs ----------
  router.get('/logs', auth, (req, res) => {
    res.json({
      ok: true,
      logs: ctx.logService.list({
        limit: Number(req.query.limit) || 200,
        category: req.query.category || null,
      }),
    });
  });

  // ---------- Pipeline ----------
  router.post('/pipeline/run', auth, editor, async (req, res) => {
    try {
      const result = await ctx.pipeline.run({
        forceStreamCheck: Boolean(req.body?.force),
      });
      ctx.logService.add({
        category: 'scraper',
        action: 'manual_run',
        message: `Pipeline run ok=${result.ok}`,
        actor: req.admin.username,
        meta: { reason: result.reason, matchCount: result.payload?.matches?.length },
      });

      if (result.reason === 'already_running') {
        return res.status(409).json({
          ok: false,
          error: 'Scraper already running. Wait for the current run to finish, then try again.',
          reason: 'already_running',
        });
      }

      if (!result.ok) {
        return res.status(500).json({
          ...result,
          error: result.reason || 'Pipeline failed',
        });
      }

      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ---------- Users ----------
  router.get('/users', auth, admin, (_req, res) => {
    res.json({ ok: true, users: ctx.users.list() });
  });

  router.post('/users', auth, requireRole(ROLES.SUPER_ADMIN), async (req, res) => {
    try {
      const user = await ctx.users.createUser(req.body || {});
      ctx.logService.add({
        category: 'admin',
        action: 'user_create',
        message: `Created user ${user.username}`,
        actor: req.admin.username,
      });
      res.json({ ok: true, user });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.patch('/users/:id', auth, requireRole(ROLES.SUPER_ADMIN), async (req, res) => {
    try {
      const user = await ctx.users.updateUser(req.params.id, req.body || {});
      res.json({ ok: true, user });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.post('/users/:id/password', auth, requireRole(ROLES.SUPER_ADMIN), async (req, res) => {
    try {
      await ctx.users.setPassword(req.params.id, req.body?.password || req.body?.newPassword);
      ctx.logService.add({
        category: 'admin',
        action: 'password_reset',
        message: `Reset password for user ${req.params.id}`,
        actor: req.admin.username,
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  return router;
}

module.exports = { createAdminRouter };
