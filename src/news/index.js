'use strict';

const PROTECTED_DELIVERY_FLAGS = [
  'NEWS_GITHUB_ENABLED',
  'NEWS_TELEGRAM_ENABLED',
  'NEWS_FCM_ENABLED',
  'NEWS_PUSH_ENABLED',
  'NEWS_AI_REWRITE_ENABLED',
];

function preserveExplicitFlags(env = process.env) {
  const preserved = {};
  for (const key of PROTECTED_DELIVERY_FLAGS) {
    if (Object.prototype.hasOwnProperty.call(env, key) && String(env[key]).trim() !== '') {
      preserved[key] = env[key];
    }
  }
  return preserved;
}

function restoreExplicitFlags(preserved, env = process.env) {
  for (const [key, value] of Object.entries(preserved || {})) {
    env[key] = value;
  }
  return env;
}

function loadNewsEnv() {
  const preserved = preserveExplicitFlags(process.env);
  require('dotenv').config({ override: true });
  restoreExplicitFlags(preserved, process.env);
  return process.env;
}

loadNewsEnv();

const path = require('path');
const cron = require('node-cron');
const { loadNewsConfig } = require('./config');
const { logger } = require('./logger');
const { runNewsTick } = require('./newsAgent');

const LIVE_SRC_ROOT = path.resolve(__dirname, '..');
const FORBIDDEN = [
  'index.js',
  path.join('services', 'pipeline.js'),
  path.join('services', 'streamEngine.js'),
  path.join('services', 'fixtureService.js'),
  path.join('services', 'streamValidator.js'),
  path.join('services', 'githubService.js'),
  path.join('services', 'cacheService.js'),
  path.join('services', 'telegram.service.js'),
  path.join('admin', 'services', 'mainLiveService.js'),
  path.join('browser', 'puppeteerManager.js'),
];

function normalizeModulePath(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function assertIsolation() {
  const loaded = new Set(Object.keys(require.cache).map((entry) => normalizeModulePath(entry)));
  for (const relative of FORBIDDEN) {
    const target = normalizeModulePath(path.resolve(LIVE_SRC_ROOT, relative));
    if (loaded.has(target)) {
      throw new Error(`News Agent isolation violated: loaded src/${relative.replace(/\\/g, '/')}`);
    }
  }
}

async function tick(config) {
  try {
    assertIsolation();
    return await runNewsTick({ config, log: logger });
  } catch (err) {
    logger.error('News Agent tick failed', { error: err.message });
    return { ok: false, error: err.message };
  }
}

async function main() {
  const config = loadNewsConfig(process.env);
  const once = process.argv.includes('--once');

  logger.info('Football News Agent starting', {
    once,
    cron: config.cron,
    timezone: config.timezone,
    maxArticlesPerRun: config.maxArticlesPerRun,
    sources: config.sources.map((source) => source.id),
    aiRewriteEnabled: config.aiRewriteEnabled,
    openaiConfigured: Boolean(config.openaiApiKey),
    telegramEnabled: config.telegramEnabled,
    telegramBotConfigured: Boolean(config.telegramBotToken),
    githubEnabled: config.githubEnabled,
    fcmEnabled: config.fcmEnabled,
    pushEnabled: config.pushEnabled,
  });

  if (once) {
    const result = await tick(config);
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  const standalone = process.argv.includes('--standalone');
  if (!standalone) {
    logger.warn(
      'News cron now runs inside football-streaming. Not arming a second news process. Use --once for a manual tick, or --standalone only for isolated staging.'
    );
    return;
  }

  if (!cron.validate(config.cron)) {
    throw new Error(`Invalid NEWS_CRON: ${config.cron}`);
  }

  cron.schedule(
    config.cron,
    () => {
      tick(config).catch((err) => {
        logger.error('Scheduled news tick failed', { error: err.message });
      });
    },
    { timezone: config.timezone }
  );

  logger.info('Football News Agent scheduler armed', {
    cron: config.cron,
    timezone: config.timezone,
    standalone: true,
  });
}

if (require.main === module) {
  main().catch((err) => {
    logger.error('Football News Agent failed to start', { error: err.message });
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  tick,
  assertIsolation,
  loadNewsEnv,
  preserveExplicitFlags,
  restoreExplicitFlags,
  PROTECTED_DELIVERY_FLAGS,
};
