// override: PM2 keeps the previous GITHUB_TOKEN in the process environment.
// Without this, editing .env and restarting still uploads with the old token.
require('dotenv').config({ override: true });

const { logger } = require('./utils/logger');
const { assertProductionEnv } = require('./utils/productionChecks');
const { Pipeline } = require('./services/pipeline');
const { Scheduler } = require('./services/scheduler');
const { createApp } = require('./app');
const { createAdminContext } = require('./admin/services/adminContext');
const { startMonitoring } = require('./monitor');

async function main() {
  assertProductionEnv(process.env);

  const pipeline = new Pipeline(process.env);
  const { cache, github } = pipeline;

  const admin = createAdminContext({ pipeline, cache, github, env: process.env });
  await admin.users.ensureSeedAdmin();
  pipeline.attachAdmin(admin);

  const monitoring = startMonitoring({ pipeline, env: process.env });
  pipeline.attachMonitoring(monitoring);

  const app = createApp({ pipeline, cache, admin, env: process.env });
  const port = Number(process.env.PORT || 3000);
  // Bind all interfaces so EC2 public IP / security-group:3000 can reach the admin panel
  const host = process.env.HOST || '0.0.0.0';

  const server = app.listen(port, host, () => {
    logger.info(`API listening on http://${host}:${port}`, {
      timezone: 'Asia/Yangon',
      adminPanel: `http://${host}:${port}/admin`,
    });
    monitoring.telegram.serverStarted().catch(() => {});
    // Saved MainLive rows are not retried by the match scraper. Push them on
    // boot so a token change reaches GitHub without another admin edit.
    if (admin.mainLive?.list?.().length) {
      admin.publish
        .publishMainLive({ actor: 'boot' })
        .then((result) => {
          logger.info('Boot MainLive GitHub publish', {
            matches: result?.delivery?.matchCount ?? null,
            uploaded: result?.github?.uploaded === true,
            reason: result?.github?.reason || null,
            error: result?.warning || result?.github?.error || null,
          });
        })
        .catch((err) => {
          logger.error('Boot MainLive GitHub publish failed', { error: err.message });
        });
    }
  });

  const scheduler = new Scheduler(pipeline, process.env);
  scheduler.start();

  // Boot: one job at a time (1GB EC2). Pipeline → highlights → results → news.
  // Avoid forceStreamCheck:true — it deep-scrapes fixtures and OOMs t3.micro.
  setTimeout(() => {
    pipeline
      .run({ forceStreamCheck: false })
      .catch((err) => {
        logger.error('Initial pipeline run failed', { error: err.message });
      })
      .finally(() => {
        setTimeout(() => {
          // Peak hours skip highlights. A feed older than 30 hours is already
          // missing from GitHub, so catch up once instead of waiting for 05:00.
          const highlight1 = pipeline.cache.getDelivery('highlight1');
          const scrapedAt = Date.parse(highlight1?.scraped_at || '');
          const stale =
            !Number.isFinite(scrapedAt) || Date.now() - scrapedAt > 30 * 60 * 60 * 1000;
          pipeline
            .runHighlights({ force: stale })
            .catch((err) => {
              logger.error('Initial highlight job failed', { error: err.message });
            })
            .finally(() => {
              setTimeout(() => {
                pipeline
                  .runResults()
                  .catch((err) => {
                    logger.error('Initial results job failed', { error: err.message });
                  })
                  .finally(() => {
                    setTimeout(() => {
                      pipeline.runNews().catch((err) => {
                        logger.error('Initial news job failed', { error: err.message });
                      });
                    }, 15000);
                  });
              }, 15000);
            });
        }, 15000);
      });
  }, 10000);

  const shutdown = async (signal) => {
    logger.info(`Received ${signal}, shutting down`);
    scheduler.stop();
    try {
      monitoring.stop();
    } catch {
      // ignore
    }
    server.close();
    try {
      await pipeline.browser.close({ force: true, allowSharedRetire: true });
    } catch {
      // ignore
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(async (err) => {
  logger.error('Fatal startup error', { error: err.message, stack: err.stack });
  try {
    const { getTelegramService } = require('./services/telegram.service');
    await getTelegramService().serverCrash(err);
  } catch {
    // ignore
  }
  process.exit(1);
});
