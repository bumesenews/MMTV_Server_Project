const express = require('express');
const cors = require('cors');
const path = require('path');
const { createApiRouter } = require('./routes/api');
const { createAdminRouter } = require('./admin/routes/adminRoutes');
const { logger } = require('./utils/logger');
const { protectPublicMatchesPayload } = require('./utils/streamUrlCrypto');

function createApp({ pipeline, cache, admin, env = process.env }) {
  const app = express();
  // Behind nginx/ALB set TRUST_PROXY=1 so req.ip / rate limits stay accurate.
  if (env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true') {
    app.set('trust proxy', 1);
  }
  app.use(cors());
  app.use(express.json({ limit: '2mb' }));

  const apiKey = env.API_KEY || '';
  const publicJson = env.ENABLE_PUBLIC_JSON === 'true';

  function requireApiKey(req, res) {
    if (
      publicJson &&
      req.method === 'GET' &&
      (req.path === '/matches' ||
        req.path.startsWith('/flutter/') ||
        req.path === '/highlights')
    ) {
      return true;
    }
    // An empty API_KEY is never valid authentication for internal routes.
    if (!apiKey) {
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return false;
    }
    const header = req.header('x-api-key') || req.query.apiKey;
    if (header !== apiKey) {
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return false;
    }
    return true;
  }

  function callerHasApiKey(req) {
    if (!apiKey) return false;
    const presented = req.header('x-api-key') || req.query.apiKey;
    return presented === apiKey;
  }

  function publicMatchesBody(payload) {
    return protectPublicMatchesPayload(payload);
  }

  function sendDelivery(res, feed, fallback = null) {
    const data = cache.getDelivery(feed) ?? fallback;
    if (data == null) return res.status(404).json({ ok: false, error: 'No data' });
    return res.json(data);
  }

  // Admin web UI
  const adminPublic = path.resolve(process.cwd(), 'public/admin');
  app.use('/admin', express.static(adminPublic));
  app.get('/admin', (_req, res) => {
    res.sendFile(path.join(adminPublic, 'index.html'));
  });

  app.get('/', (_req, res) => {
    res.json({
      name: 'Football Live Streaming Backend',
      timezone: 'Asia/Yangon',
      adminPanel: '/admin',
      feeds: {
        mainlive: '/flutter/mainlive.json',
        matches: '/flutter/matches.json',
        highlight: '/flutter/highlight1.json',
        highlight1: '/flutter/highlight1.json',
        highlight2: '/flutter/highlight2.json',
        results: '/flutter/results.json',
        news: '/flutter/news.json',
        appVersion: '/flutter/app-version.json',
      },
      endpoints: [
        'GET /api/health',
        'GET /api/matches',
        'GET /flutter/mainlive.json',
        'GET /flutter/matches.json',
        'GET /flutter/highlight1.json',
        'GET /flutter/highlight2.json',
        'GET /flutter/results.json',
        'GET /flutter/news.json',
        'GET /flutter/app-version.json',
        'POST /api/pipeline/run',
        'POST /api/admin/auth/login',
        'GET /api/admin/dashboard',
      ],
    });
  });

  // Flutter delivery aliases (same shapes as GitHub raw JSON)
  app.get('/flutter/mainlive.json', (req, res) => {
    if (!publicJson && !requireApiKey(req, res)) return;
    const data = cache.getDelivery('mainlive');
    if (data == null) return res.status(404).json({ ok: false, error: 'No data' });
    // Public MainLive responses use the same read-time stream protection as Matches.
    // A valid API key keeps the stored internal payload unchanged.
    if (callerHasApiKey(req)) return res.json(data);
    return res.json(publicMatchesBody(data));
  });

  app.get('/flutter/matches.json', (req, res) => {
    if (!publicJson && !requireApiKey(req, res)) return;
    const delivery = cache.getDelivery('matches');
    if (delivery) return res.json(publicMatchesBody(delivery));
    const data = cache.getCurrent();
    if (!data) return res.status(404).json({ ok: false, error: 'No data' });
    return res.json(publicMatchesBody(data));
  });

  app.get('/flutter/highlight.json', (req, res) => {
    if (!publicJson && !requireApiKey(req, res)) return;
    return sendDelivery(res, 'highlight1', cache.getDelivery('highlight'));
  });

  app.get('/flutter/highlight1.json', (req, res) => {
    if (!publicJson && !requireApiKey(req, res)) return;
    return sendDelivery(res, 'highlight1', cache.getDelivery('highlight'));
  });

  app.get('/flutter/highlight2.json', (req, res) => {
    if (!publicJson && !requireApiKey(req, res)) return;
    return sendDelivery(res, 'highlight2');
  });

  app.get('/flutter/results.json', (req, res) => {
    if (!publicJson && !requireApiKey(req, res)) return;
    return sendDelivery(res, 'results');
  });

  app.get('/flutter/news.json', (req, res) => {
    if (!publicJson && !requireApiKey(req, res)) return;
    try {
      const { loadNewsConfig } = require('./news/config');
      const { readJsonResult } = require('./news/duplicateStore');
      const feed = readJsonResult(loadNewsConfig().newsPath);
      if (feed.status !== 'ok' || feed.data == null) {
        return res.status(404).json({ ok: false, error: 'No data' });
      }
      return res.json(feed.data);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/flutter/highlights.json', (req, res) => {
    if (!publicJson && !requireApiKey(req, res)) return;
    return sendDelivery(res, 'highlight');
  });

  app.get('/flutter/app-version.json', (req, res) => {
    if (!publicJson && !requireApiKey(req, res)) return;
    if (admin?.appVersion) {
      return res.json(admin.appVersion.readLocalForPublic());
    }
    return res.status(404).json({ ok: false, error: 'No data' });
  });

  app.use('/api', createApiRouter({
    pipeline,
    cache,
    requireApiKey,
    publicMatchesBody: (req, payload) => (callerHasApiKey(req) ? payload : publicMatchesBody(payload)),
  }));

  if (admin) {
    app.use('/api/admin', createAdminRouter(admin));
  }

  app.use((err, _req, res, _next) => {
    logger.error('Express error', { error: err.message });
    res.status(500).json({ ok: false, error: 'Internal server error' });
  });

  return app;
}

module.exports = { createApp };
