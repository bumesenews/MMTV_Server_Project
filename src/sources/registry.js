const { SocoliveSource } = require('./socolive');
const { GenericStreamingSource } = require('./genericStreamingSource');
const {
  isAllowedMatchStreamSource,
  listMatchStreamSourceNames,
} = require('./matchStreamSites');

/**
 * Parser registry for Puppeteer streaming sources.
 *
 * To add a new website:
 * 1. Add an entry in config/sources.json (type: "streaming", enabled, domains, selectors…)
 * 2. Optionally register a custom parser class here if discovery/extraction differs
 * 3. Enable the source
 *
 * Sources without a custom parser use GenericStreamingSource (config-driven).
 */
const PARSER_REGISTRY = {
  socolive: SocoliveSource,
};

/** Sources collected via StreamEngine (Puppeteer multi-source merge). */
const ENGINE_STREAMING_TYPES = new Set(['streaming']);

function resolveStreamingParser(config = {}) {
  const parserKey = String(config.parser || config.name || '').toLowerCase();
  return PARSER_REGISTRY[parserKey] || GenericStreamingSource;
}

function isEngineStreamingSource(config = {}) {
  if (!config || config.enabled === false) return false;
  // Match URL and stream URL discovery is limited to Cakhia and Socolive.
  if (!isAllowedMatchStreamSource(config.name)) return false;
  // type: "streaming" is enough — extractionMethod (axios-first / puppeteer / …)
  // only controls how extractStreams runs, not whether the source is included.
  return ENGINE_STREAMING_TYPES.has(config.type);
}

/**
 * Build enabled StreamEngine sources from sources.json, sorted by priority (desc).
 */
function buildEngineStreamingSources(sourcesDoc, { browserManager, normalizer, isEnabled } = {}) {
  const list = sourcesDoc?.sources || [];
  const enabled = list
    .filter((cfg) => isEngineStreamingSource(cfg))
    .filter((cfg) => (typeof isEnabled === 'function' ? isEnabled(cfg.name) : true))
    .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0));

  return enabled.map((config) => {
    const Cls = resolveStreamingParser(config);
    return new Cls({
      name: config.name,
      config,
      browserManager,
      normalizer,
    });
  });
}

function listManageableSourceNames(sourcesDoc) {
  const fromConfig = (sourcesDoc?.sources || [])
    .filter((s) => {
      if (s?.type === 'streaming') return isAllowedMatchStreamSource(s.name);
      return ['highlights', 'results'].includes(s?.type);
    })
    .map((s) => s.name);
  const defaults = [
    ...listMatchStreamSourceNames(),
    'highlight1',
    'highlight2',
    'results',
  ];
  return [...new Set([...defaults, ...fromConfig])];
}

function priorityMapFromSourcesDoc(sourcesDoc, extras = { manual: 1000 }) {
  const map = { ...extras };
  for (const s of sourcesDoc?.sources || []) {
    if (s?.name == null) continue;
    if (s.priority != null) map[String(s.name).toLowerCase()] = Number(s.priority) || 0;
  }
  return map;
}

module.exports = {
  PARSER_REGISTRY,
  GenericStreamingSource,
  resolveStreamingParser,
  isEngineStreamingSource,
  buildEngineStreamingSources,
  listManageableSourceNames,
  priorityMapFromSourcesDoc,
};
