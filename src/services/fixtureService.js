const { FotMobSource } = require('../sources/fotmob');
const { EspnSource, normalizeFixtureSource } = require('../sources/espn');
const { logger } = require('../utils/logger');
const { MatchMerger } = require('./matchMerger');

class FixtureService {
  constructor({ config, espnConfig, fixtureSource, normalizer } = {}) {
    this.normalizer = normalizer;
    this.fixtureSource = normalizeFixtureSource(fixtureSource);
    this.fotmob = new FotMobSource({
      config: config,
      normalizer,
    });
    this.espn = new EspnSource({ config: espnConfig, normalizer });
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

  async collectFromEspn() {
    const fixtures = await this.espn.collectFixtures();
    const merged = this.finish(fixtures);
    if (!merged.length) {
      throw new Error('ESPN returned no allow-list fixtures');
    }
    return merged;
  }

  async collect() {
    logger.info('Fixture source selected', { fixtureSource: this.fixtureSource });
    if (this.fixtureSource === 'espn') return this.collectFromEspn();
    if (this.fixtureSource === 'fotmob') {
      return this.finish(await this.fotmob.collectFixtures());
    }
    try {
      return this.finish(await this.fotmob.collectFixtures());
    } catch (err) {
      logger.warn('FotMob fixtures unavailable — trying ESPN', { error: err.message });
      try {
        return await this.collectFromEspn();
      } catch (fallbackErr) {
        logger.warn('ESPN fallback failed', { error: fallbackErr.message });
      }
      throw err;
    }
  }
}

module.exports = { FixtureService, normalizeFixtureSource };
