/**
 * Manual news notification tests.
 * Uses mocks only. Does not send real FCM notifications.
 * Run: node scripts/testNewsManualNotification.js
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { loadNewsConfig } = require('../src/news/config');
const { DeliveryStore } = require('../src/news/deliveryStore');
const { deliverNews } = require('../src/news/deliveryService');
const { sendNewsArticle } = require('../src/news/telegramChannel');
const { NotificationHistoryStore } = require('../src/news/notificationHistory');
const { NewsAdminService } = require('../src/admin/services/newsAdminService');
const { signToken } = require('../src/admin/auth/jwt');
const { createApp } = require('../src/app');
const { Pipeline } = require('../src/services/pipeline');
const { guardTestPipeline, assertRealJobsBlocked } = require('./testPipelineGuard');
const { logger } = require('../src/utils/logger');

logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

let passed = 0;
let failed = 0;
function assert(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'news-manual-notify-'));
}

function envFor(dir, extra = {}) {
  return {
    NEWS_DATA_DIR: dir,
    NEWS_GITHUB_ENABLED: 'true',
    NEWS_TELEGRAM_ENABLED: 'false',
    NEWS_PUSH_ENABLED: 'true',
    NEWS_FCM_TOPIC: 'news',
    NEWS_GITHUB_TOKEN: 'news-github-token',
    NEWS_GITHUB_OWNER: 'news-owner',
    NEWS_GITHUB_REPO: 'news-repo',
    NEWS_GITHUB_BRANCH: 'main',
    NEWS_GITHUB_PATH: 'news.json',
    NEWS_AI_REWRITE_ENABLED: 'false',
    ADMIN_JWT_SECRET: 'manual-news-notify-secret',
    TZ: 'Asia/Yangon',
    ...extra,
  };
}

function article(id, extra = {}) {
  return {
    id,
    title: extra.title || `${id} headline`,
    originalTitle: extra.title || `${id} headline`,
    summary: extra.summary || `${id} summary`,
    originalSummary: extra.summary || `${id} summary`,
    url: `https://www.espn.com/soccer/story/_/id/${id}`,
    source: 'espn',
    sourceName: 'ESPN',
    attribution: 'ESPN',
    publishedAt: '2026-12-28T08:00:00.000+06:30',
    category: extra.category || 'standard',
    notifyPush: extra.category === 'breaking',
    myanmarTitle: extra.myanmarTitle || null,
    myanmarSummary: extra.myanmarSummary || null,
    translationStatus: extra.translationStatus || null,
    ...extra,
  };
}

function writeFeed(dir, articles) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'news.json'),
    JSON.stringify({
      feed: 'news',
      generatedAt: '2026-12-28T09:00:00.000Z',
      timezone: 'Asia/Yangon',
      sourceUsed: 'espn',
      count: articles.length,
      articles,
    })
  );
}

function createGithubMock() {
  const remote = { sha: null, content: null, puts: 0 };
  return {
    http: {
      get: async () => {
        if (!remote.sha) {
          const err = new Error('Not Found');
          err.response = { status: 404 };
          throw err;
        }
        return {
          data: {
            sha: remote.sha,
            content: Buffer.from(remote.content, 'utf8').toString('base64'),
          },
        };
      },
      put: async (_url, payload) => {
        remote.puts += 1;
        remote.content = Buffer.from(payload.content, 'base64').toString('utf8');
        remote.sha = `sha-${remote.puts}`;
        return { data: { content: { sha: remote.sha } } };
      },
    },
  };
}

function createMessagingMock({ fail = false, delayMs = 0 } = {}) {
  const sent = [];
  return {
    sent,
    send: async (payload) => {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (payload.topic !== 'news') throw new Error(`unexpected topic ${payload.topic}`);
      if (fail) throw new Error('fcm unavailable');
      sent.push(payload);
      return `msg-${sent.length}`;
    },
  };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(port, { method = 'GET', pathName, token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathName,
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let json = {};
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch {
            json = { raw };
          }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function run() {
  const standard = article('std-1', { title: 'Club signs new striker' });
  const breaking = article('brk-1', {
    title: 'Breaking: Club confirms emergency coaching change',
    category: 'breaking',
  });

  console.log('Automatic Breaking News stays intact');
  const autoDir = tempDir();
  const autoEnv = envFor(autoDir);
  writeFeed(autoDir, [standard, breaking]);
  const autoConfig = loadNewsConfig(autoEnv);
  const autoMessaging = createMessagingMock();
  const autoDelivery = await deliverNews({
    config: autoConfig,
    feed: JSON.parse(fs.readFileSync(autoConfig.newsPath, 'utf8')),
    githubHttp: createGithubMock().http,
    messaging: autoMessaging,
    newlyStoredIds: [standard.id, breaking.id],
  });
  assert('automatic Breaking News still sends one push', autoDelivery.push.sent === 1 && autoMessaging.sent.length === 1);
  assert('automatic push still uses breaking_news type', autoMessaging.sent[0].data.type === 'breaking_news');
  assert('automatic push still skips standard news', autoMessaging.sent[0].data.articleId === breaking.id);
  const autoHistory = new NotificationHistoryStore(autoConfig.notificationHistoryPath);
  assert(
    'automatic send is stored as automatic history',
    autoHistory.list(10).some((item) => item.newsId === breaking.id && item.notificationType === 'automatic' && item.status === 'success')
  );

  console.log('Manual notification service');
  const dir = tempDir();
  const env = envFor(dir, { NEWS_PUSH_ENABLED: 'false' });
  writeFeed(dir, [standard, breaking]);
  const news = new NewsAdminService(env);
  const messaging = createMessagingMock();

  const manualStandard = await news.sendManualNotification(
    {
      newsId: standard.id,
      title: 'Standard title',
      message: 'Standard short description',
      idempotencyKey: 'std-key-1',
    },
    { actor: 'editor-1', messaging }
  );
  assert('normal published news can be manually sent', manualStandard.ok && messaging.sent.length === 1);
  assert('manual payload uses news type and news id', messaging.sent[0].data.type === 'news' && messaging.sent[0].data.newsId === standard.id);
  assert('manual payload keeps articleId for News Detail', messaging.sent[0].data.articleId === standard.id);

  const replay = await news.sendManualNotification(
    {
      newsId: standard.id,
      title: 'Standard title',
      message: 'Standard short description',
      idempotencyKey: 'std-key-1',
    },
    { actor: 'editor-1', messaging }
  );
  assert('API retry with the same key does not send again', replay.idempotent === true && messaging.sent.length === 1);

  try {
    await news.sendManualNotification(
      { newsId: standard.id, title: 'Again', message: 'Second send', idempotencyKey: 'std-key-2' },
      { actor: 'editor-1', messaging }
    );
    assert('second manual send requires confirmation', false);
  } catch (err) {
    assert('second manual send requires confirmation', err.status === 409 && err.needsConfirmation === true);
  }

  const confirmed = await news.sendManualNotification(
    {
      newsId: standard.id,
      title: 'Again',
      message: 'Second send',
      confirmDuplicate: true,
      idempotencyKey: 'std-key-3',
    },
    { actor: 'editor-1', messaging }
  );
  assert('confirmed manual resend is allowed', confirmed.ok && messaging.sent.length === 2);

  const delivery = new DeliveryStore(loadNewsConfig(autoEnv).deliveryPath);
  delivery.markPushSent(breaking.id, { messageId: 'auto-1' });
  const breakingNews = new NewsAdminService(autoEnv);
  const breakingMessaging = createMessagingMock();
  try {
    await breakingNews.sendManualNotification(
      { newsId: breaking.id, title: 'Manual breaking', message: 'Intentional manual send' },
      { actor: 'editor-1', messaging: breakingMessaging }
    );
    assert('manual Breaking News warns after automatic send', false);
  } catch (err) {
    assert('manual Breaking News warns after automatic send', err.status === 409 && err.autoSent === true);
  }
  const breakingManual = await breakingNews.sendManualNotification(
    {
      newsId: breaking.id,
      title: 'Manual breaking',
      message: 'Intentional manual send',
      confirmDuplicate: true,
      idempotencyKey: 'brk-manual-1',
    },
    { actor: 'editor-1', messaging: breakingMessaging }
  );
  assert('Breaking News can be manually sent when confirmed', breakingManual.ok && breakingMessaging.sent.length === 1);
  assert('manual Breaking News does not reuse automatic payload type', breakingMessaging.sent[0].data.type === 'news');

  const failDir = tempDir();
  writeFeed(failDir, [standard]);
  const failNews = new NewsAdminService(envFor(failDir));
  try {
    await failNews.sendManualNotification(
      { newsId: standard.id, title: 'Fail title', message: 'Fail message', idempotencyKey: 'fail-1' },
      { actor: 'editor-1', messaging: createMessagingMock({ fail: true }) }
    );
    assert('failed FCM request is reported', false);
  } catch (err) {
    const failedHistory = new NotificationHistoryStore(loadNewsConfig(envFor(failDir)).notificationHistoryPath);
    const failedRecord = failedHistory.list(5)[0];
    assert('failed FCM request is reported', err.status === 502);
    assert(
      'failed FCM request is recorded in history',
      failedRecord?.status === 'failed' && failedRecord.notificationType === 'manual' && /fcm unavailable/.test(failedRecord.errorMessage || '')
    );
  }

  try {
    await news.sendManualNotification(
      { newsId: 'missing-id', title: 'Nope', message: 'Nope' },
      { actor: 'editor-1', messaging }
    );
    assert('unpublished or missing news id is rejected', false);
  } catch (err) {
    assert('unpublished or missing news id is rejected', /not found/i.test(err.message));
  }

  const snapshot = news.getSnapshot();
  const standardRow = snapshot.published.find((item) => item.id === standard.id);
  assert('snapshot shows Manual: Sent for the published article', standardRow?.manualStatus === 'Sent');
  assert('snapshot keeps Auto status separate', standardRow?.autoStatus === 'Not Sent');

  console.log('Admin HTTP auth and duplicate clicks');
  const httpDir = tempDir();
  const httpEnv = envFor(httpDir, { NEWS_PUSH_ENABLED: 'false' });
  writeFeed(httpDir, [standard, breaking]);
  const httpMessaging = createMessagingMock({ delayMs: 40 });
  const pipeline = new Pipeline({});
  guardTestPipeline(pipeline);
  await assertRealJobsBlocked(pipeline);
  const app = createApp({
    pipeline,
    cache: pipeline.cache,
    admin: {
      env: httpEnv,
      news: new NewsAdminService(httpEnv),
      notifications: { messaging: httpMessaging },
      logService: { add() {} },
      users: {},
    },
    env: { API_KEY: '', ENABLE_PUBLIC_JSON: 'false' },
  });
  const server = await listen(app);
  const port = server.address().port;
  const editorToken = signToken({ id: 'editor-1', username: 'editor1', role: 'editor' }, httpEnv);
  const viewerToken = signToken({ id: 'viewer-1', username: 'viewer1', role: 'viewer' }, httpEnv);
  try {
    const unauth = await request(port, {
      method: 'POST',
      pathName: `/api/admin/news/${standard.id}/notify`,
      body: { title: 'No auth', message: 'Should fail' },
    });
    assert('unauthorized users cannot send notifications', unauth.status === 401);

    const viewer = await request(port, {
      method: 'POST',
      pathName: `/api/admin/news/${standard.id}/notify`,
      token: viewerToken,
      body: { title: 'Viewer', message: 'Should fail' },
    });
    assert('viewer role cannot send notifications', viewer.status === 403);

    const firstClick = request(port, {
      method: 'POST',
      pathName: `/api/admin/news/${standard.id}/notify`,
      token: editorToken,
      body: {
        title: 'HTTP title',
        message: 'HTTP message',
        idempotencyKey: 'http-dup-1',
      },
    });
    const secondClick = request(port, {
      method: 'POST',
      pathName: `/api/admin/news/${standard.id}/notify`,
      token: editorToken,
      body: {
        title: 'HTTP title',
        message: 'HTTP message',
        idempotencyKey: 'http-dup-1',
      },
    });
    const [firstRes, secondRes] = await Promise.all([firstClick, secondClick]);
    const successes = [firstRes, secondRes].filter((item) => item.status === 200 && item.json.ok);
    assert('editor can send a manual notification over HTTP', successes.length >= 1);
    assert('duplicate clicks do not produce duplicate FCM sends', httpMessaging.sent.length === 1);

    const listed = await request(port, { pathName: '/api/admin/news', token: editorToken });
    const httpRow = (listed.json.published || []).find((item) => item.id === standard.id);
    assert('admin news snapshot includes Auto and Manual statuses', httpRow?.autoStatus === 'Not Sent' && httpRow?.manualStatus === 'Sent');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log('Telegram and live pipeline isolation');
  const telegram = await sendNewsArticle(
    standard,
    {
      ...loadNewsConfig(envFor(tempDir())),
      telegramEnabled: true,
      telegramBotToken: 'news-bot',
      telegramNewsChannelId: 'news-channel',
      telegramMonitorChatId: 'monitor-chat',
    },
    {
      httpPost: async () => ({ data: { ok: true, result: { message_id: 11 } } }),
    }
  );
  assert('existing Telegram publishing still works', telegram.ok === true);

  const pipelineSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'pipeline.js'), 'utf8');
  const mainLiveSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'admin', 'services', 'mainLiveService.js'), 'utf8');
  assert('MainLive service was not given news notification logic', !mainLiveSource.includes('sendManualPush'));
  assert('pipeline still has no manual news notification sender', !pipelineSource.includes('sendManualPush'));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
