const { FotMobSource } = require('../sources/fotmob');
const { EspnSource, normalizeFixtureSource } = require('../sources/espn');
const { SocoliveFixtureSource } = require('../sources/socoliveFixtures');
const { logger } = require('../utils/logger');
const { MatchMerger } = require('./matchMerger');

class FixtureService {
  constructor({
    config,
    espnConfig,
    socoliveConfig,
    fixtureSource,
    normalizer,
    browserManager,
    socoliveEnabled = true,
  } = {}) {
    this.normalizer = normalizer;
    this.fixtureSource = normalizeFixtureSource(fixtureSource);
    this.socoliveEnabled = socoliveEnabled !== false;
    this.fotmob = new FotMobSource({
      config: config,
      normalizer,
    });
    this.espn = new EspnSource({ config: espnConfig, normalizer, browserManager });
    this.socolive = new SocoliveFixtureSource({
      config: socoliveConfig,
      normalizer,
      browserManager,
    });
    this.merger = new MatchMerger();
  }

  finish(fixtures) {
    const merged = this.merger.mergeFixtures(fixtures);
    logger.info('Fixtures ready after filter/normalize', {
      count: merged.length,
      leagues: [...new Set(merged.map((m) => m.league))],
      source: merged[0]?.source || this.fixtureSource,
    });
    return merged.sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff)));
  }

  async collectOfficial(sourceName, loader) {
    try {
      const fixtures = this.finish(await loader());
      return { ok: true, fixtures };
    } catch (err) {
      logger.warn(`${sourceName} fixtures unavailable`, { error: err.message });
      return { ok: false, fixtures: [], error: err.message };
    }
  }

  async collectFromSocolive() {
    const fixtures = this.finish(await this.socolive.collectFixtures());
    if (!fixtures.length) {
      throw new Error('Socolive returned no today/tomorrow fixtures');
    }
    logger.info('Using Socolive fixtures because FotMob and ESPN listed none', {
      count: fixtures.length,
    });
    return fixtures;
  }

  async collect() {
    logger.info('Fixture source selected', { fixtureSource: this.fixtureSource });

    const order =
      this.fixtureSource === 'espn'
        ? ['espn', 'fotmob']
        : this.fixtureSource === 'fotmob'
          ? ['fotmob', 'espn']
          : ['fotmob', 'espn'];

    const errors = [];
    for (const sourceName of order) {
      const result =
        sourceName === 'espn'
          ? await this.collectOfficial('ESPN', () => this.espn.collectFixtures())
          : await this.collectOfficial('FotMob', () => this.fotmob.collectFixtures());
      if (result.fixtures.length) return result.fixtures;
      if (!result.ok) errors.push(`${sourceName}: ${result.error}`);
      else logger.info(`${sourceName} listed no today/tomorrow fixtures`);
    }

    if (!this.socoliveEnabled) {
      logger.info('Socolive fixture fallback skipped because the source is disabled');
    } else {
      try {
        return await this.collectFromSocolive();
      } catch (err) {
        logger.warn('Socolive fallback failed', { error: err.message });
        errors.push(`socolive: ${err.message}`);
      }
    }

    if (errors.length) {
      throw new Error(`No fixtures from FotMob, ESPN, or Socolive: ${errors.join('; ')}`);
    }
    return [];
  }
}

module.exports = { FixtureService, normalizeFixtureSource };
