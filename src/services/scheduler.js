const cron = require('node-cron');
const { logger } = require('../utils/logger');
const { getCheckIntervalMinutes, nowYangon } = require('../utils/time');
const { DomainMonitor } = require('../monitor/domain.monitor');
const {
  DEFAULT_CRONS,
  isFootballPeakWindow,
  mayRunLowPriorityHeavyJob,
} = require('../utils/jobSchedule');
const {
  morningSlotName,
  shouldRunMorningSlot,
} = require('../utils/morningRetry');
const { monitorPlanForHour } = require('./highlightMonitor');
const { isBrowserProtocolError } = require('../utils/streamExtractPolicy');

/**
 * Job schedule (Asia/Yangon) — 1GB RAM safe:
 *
 * Matches (PIPELINE_CRON, default every 5 minutes)
 * └── expire kickoff+3h → Match URL (−60/−45/−30) → m3u8 (−30…+10) → publish
 *
 * Peak football window 17:00–03:00 Yangon:
 * └── Matches only among Highlights. That job is skipped (no backlog).
 * Results still runs and waits if a match or highlight job is in progress.
 *
 * Morning scrapes, Asia/Yangon:
 * └── Highlights 05:00 and 08:00 (08:00 always runs for late 02:30 kickoffs)
 * └── Highlight playback monitor 07:40, 13:10, and 16:00 (13:10 also discovers new highlights)
 * └── Results 06:00, again 10:00 when the 06:00 scrape stored no new data
 * └── News 06:40, 09:40, 12:40, and 15:40 inside this process
 * Results defers while Matches or Highlights are actually running.
 * News waits for those jobs, and for Results, then uses RAM only during the tick.
 *
 * Domain check (DOMAIN_CHECK_CRON, default every hour) — lightweight, not a heavy scrape.
 *
 * At most ONE heavy scraper at a time (pipeline locks). Priority on contention:
 * Matches → Highlights → Results → News.
 */
class Scheduler {
  async closeBrowserAfterProtocolError() {
    if (typeof this.pipeline?.browser?.closeIfIdle === 'function') {
      return this.pipeline.browser.closeIfIdle();
    }
    return false;
  }

  constructor(pipeline, env = process.env) {
    this.pipeline = pipeline;
    this.env = env;
    this.task = null;
    this.highlightTask = null;
    this.highlightPlaybackTask = null;
    this.highlightPlaybackTasks = [];
    this.resultsTask = null;
    this.newsTask = null;
    this.domainTask = null;
    this.tickMinutes = 1;
    // Prefer monitor bootstrapped in startMonitoring (shared state file)
    this.domainMonitor =
      pipeline?.monitoring?.domainMonitor ||
      new DomainMonitor({ pipeline, env });
  }

  start() {
    const expression = this.env.PIPELINE_CRON || DEFAULT_CRONS.PIPELINE_CRON;
    const highlightExpression =
      this.env.HIGHLIGHT_CRON || DEFAULT_CRONS.HIGHLIGHT_CRON;
    const resultsExpression = this.env.RESULTS_CRON || DEFAULT_CRONS.RESULTS_CRON;
    const newsExpression = this.env.NEWS_CRON || DEFAULT_CRONS.NEWS_CRON;
    const domainExpression = this.env.DOMAIN_CHECK_CRON || '0 * * * *';
    const playbackExpression =
      this.env.HIGHLIGHT_PLAYBACK_CRON || DEFAULT_CRONS.HIGHLIGHT_PLAYBACK_CRON;

    if (!cron.validate(expression)) {
      logger.error('Invalid PIPELINE_CRON expression', { expression });
      return;
    }

    this.task = cron.schedule(
      expression,
      async () => {
        logger.info('Scheduler tick', { at: nowYangon().toISO() });
        try {
          await this.pipeline.expireStaleMatches();
        } catch (err) {
          logger.warn('Scheduled expire failed', { error: err.message });
        }
        try {
          await this.pipeline.run({ forceStreamCheck: false });
        } catch (err) {
          logger.error('Scheduled pipeline failed', { error: err.message });
          if (isBrowserProtocolError(err)) {
            logger.warn('Scheduled pipeline browser protocol error — not a server crash', {
              error: err.message,
            });
            try {
              await this.closeBrowserAfterProtocolError();
            } catch {
              // next tick launches a fresh browser
            }
            return;
          }
          try {
            const { getTelegramService } = require('./telegram.service');
            await getTelegramService().serverCrash(err);
          } catch {
            // ignore telegram failures
          }
        }
      },
      { timezone: 'Asia/Yangon' }
    );

    if (!cron.validate(highlightExpression)) {
      logger.error('Invalid HIGHLIGHT_CRON expression', {
        expression: highlightExpression,
      });
    } else {
      this.highlightTask = cron.schedule(
        highlightExpression,
        async () => {
          const at = nowYangon();
          logger.info('Highlight scheduler tick', {
            at: at.toISO(),
            expression: highlightExpression,
            peak: isFootballPeakWindow(at),
          });
          if (!mayRunLowPriorityHeavyJob(at)) {
            logger.info(
              'Peak football window (17:00–03:00 Yangon) — skip Highlights'
            );
            return;
          }
          try {
            await this.pipeline.runHighlights({
              force: false,
              slot: morningSlotName('highlights', at),
            });
          } catch (err) {
            logger.error('Scheduled highlight job failed', {
              error: err.message,
            });
          }
        },
        { timezone: 'Asia/Yangon' }
      );
    }

    if (!cron.validate(resultsExpression)) {
      logger.error('Invalid RESULTS_CRON expression', {
        expression: resultsExpression,
      });
    } else {
      this.resultsTask = cron.schedule(
        resultsExpression,
        async () => {
          const at = nowYangon();
          logger.info('Results scheduler tick', {
            at: at.toISO(),
            expression: resultsExpression,
            peak: isFootballPeakWindow(at),
          });
          if (!shouldRunMorningSlot('results', at)) {
            logger.info('Results already have new data today — skip 10:00 run');
            return;
          }
          try {
            await this.pipeline.runResults({
              slot: morningSlotName('results', at),
            });
          } catch (err) {
            logger.error('Scheduled results job failed', {
              stage: 'results',
              error: err.message,
            });
          }
        },
        { timezone: 'Asia/Yangon' }
      );
    }

    if (String(this.env.NEWS_ENABLED || 'true').trim().toLowerCase() === 'false') {
      logger.info('News scheduler disabled (NEWS_ENABLED=false)');
    } else if (!cron.validate(newsExpression)) {
      logger.error('Invalid NEWS_CRON expression', {
        expression: newsExpression,
      });
    } else {
      this.newsTask = cron.schedule(
        newsExpression,
        async () => {
          logger.info('News scheduler tick', {
            at: nowYangon().toISO(),
            expression: newsExpression,
          });
          try {
            await this.pipeline.runNews();
          } catch (err) {
            logger.error('Scheduled news job failed', { error: err.message });
          }
        },
        { timezone: 'Asia/Yangon' }
      );
    }

    if (this.env.HIGHLIGHT_PLAYBACK_ENABLED === 'false') {
      logger.info('Highlight playback check disabled (HIGHLIGHT_PLAYBACK_ENABLED=false)');
    } else {
      const playbackExpressions = String(playbackExpression)
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean);
      const invalidPlayback = playbackExpressions.filter((expression) => !cron.validate(expression));
      if (!playbackExpressions.length || invalidPlayback.length) {
        logger.error('Invalid HIGHLIGHT_PLAYBACK_CRON expression', {
          expression: playbackExpression,
          invalid: invalidPlayback,
        });
      } else {
        this.highlightPlaybackTasks = playbackExpressions.map((expression) =>
          cron.schedule(
            expression,
            async () => {
              const at = nowYangon();
              const plan = monitorPlanForHour(at.hour);
              logger.info('Highlight playback scheduler tick', {
                at: at.toISO(),
                expression,
                slot: plan.slot,
                timezone: 'Asia/Yangon',
              });
              if (!mayRunLowPriorityHeavyJob(at)) {
                logger.info(
                  'Peak football window (17:00–03:00 Yangon) — skip highlight playback check'
                );
                return;
              }
              try {
                await this.pipeline.monitorHighlightPlayback({
                  force: false,
                  hour: at.hour,
                });
              } catch (err) {
                logger.error('Scheduled highlight playback check failed', {
                  error: err.message,
                });
              }
            },
            { timezone: 'Asia/Yangon' }
          )
        );
        this.highlightPlaybackTask = this.highlightPlaybackTasks[0] || null;
      }
    }

    if (this.env.DOMAIN_CHECK_ENABLED === 'false') {
      logger.info('Domain check scheduler disabled (DOMAIN_CHECK_ENABLED=false)');
    } else if (!cron.validate(domainExpression)) {
      logger.error('Invalid DOMAIN_CHECK_CRON expression', {
        expression: domainExpression,
      });
    } else {
      this.domainTask = cron.schedule(
        domainExpression,
        async () => {
          logger.info('Domain check scheduler tick', {
            at: nowYangon().toISO(),
            expression: domainExpression,
          });
          try {
            await this.domainMonitor.checkAll();
          } catch (err) {
            // Must never stop the scraper / other jobs
            logger.warn('Scheduled domain check failed (ignored)', {
              error: err.message,
            });
          }
        },
        { timezone: 'Asia/Yangon' }
      );
    }

    logger.info('Scheduler started', {
      expression,
      highlightExpression,
      playbackExpression,
      resultsExpression,
      newsExpression,
      domainExpression,
      timezone: 'Asia/Yangon',
      peakWindow: '17:00–03:00 Asia/Yangon (Matches only)',
      newsWindow: '06:00–16:00 Asia/Yangon',
      heavyJobPriority: 'matches > highlights > results > news',
    });
  }

  stop() {
    if (this.task) {
      this.task.stop();
      this.task = null;
    }
    if (this.highlightTask) {
      this.highlightTask.stop();
      this.highlightTask = null;
    }
    for (const task of this.highlightPlaybackTasks || []) {
      task.stop();
    }
    this.highlightPlaybackTasks = [];
    this.highlightPlaybackTask = null;
    if (this.resultsTask) {
      this.resultsTask.stop();
      this.resultsTask = null;
    }
    if (this.newsTask) {
      this.newsTask.stop();
      this.newsTask = null;
    }
    if (this.domainTask) {
      this.domainTask.stop();
      this.domainTask = null;
    }
    logger.info('Scheduler stopped');
  }

  describeCadence(matches) {
    return (matches || []).map((m) => ({
      matchId: m.matchId,
      status: m.status,
      intervalMinutes: getCheckIntervalMinutes(m.kickoff, m.status),
    }));
  }
}

module.exports = { Scheduler };
