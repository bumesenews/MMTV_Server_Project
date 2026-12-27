const { GenericStreamingSource } = require('./genericStreamingSource');
const { originOf, otherMatchUrlSourceName } = require('./matchStreamSites');

/**
 * One-off extractor for an admin Match URL that is not Cakhia or Socolive.
 * GenericStreamingSource.extractStreams tries Axios first, then Chrome.
 */
function createOtherMatchPageSource({ name, matchUrl, browser, normalizer } = {}) {
  const origin = originOf(matchUrl);
  const sourceName = String(name || otherMatchUrlSourceName(matchUrl) || 'other')
    .trim()
    .toLowerCase();
  const stored = origin ? origin.replace(/\/$/, '') : '';
  const config = {
    name: sourceName,
    type: 'streaming',
    enabled: true,
    priority: 50,
    domains: stored ? [stored] : [],
    playbackHeaders: origin ? { Referer: origin } : {},
    headers: origin ? { Referer: origin } : {},
  };
  return new GenericStreamingSource({
    name: sourceName,
    config,
    browserManager: browser || null,
    normalizer: normalizer || null,
  });
}

module.exports = { createOtherMatchPageSource };
