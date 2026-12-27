const path = require('path');
const { JsonStore } = require('../store/jsonStore');
const { listManageableSourceNames } = require('../../sources/registry');
const {
  applyMatchStreamAllowlist,
  isAllowedMatchStreamSource,
  isRetiredStreamingSourceName,
} = require('../../sources/matchStreamSites');

/** Fallback names when sources.json is unavailable. */
const DEFAULT_SOURCE_NAMES = listManageableSourceNames(null);

class SourceAdminService {
  constructor(dataDir = path.resolve(process.cwd(), 'data/admin')) {
    const sources = {};
    for (const name of DEFAULT_SOURCE_NAMES) {
      sources[name] = {
        name,
        enabled: true,
        lastSuccessAt: null,
        lastErrorAt: null,
        lastError: null,
        totalStreamsCollected: 0,
        lastStreamCount: 0,
      };
    }
    this.store = new JsonStore(path.join(dataDir, 'source-settings.json'), { sources });
  }

  knownNames(sourcesDoc = null) {
    const fromStore = Object.keys(this.store.read().sources || {});
    return [...new Set([...listManageableSourceNames(sourcesDoc), ...fromStore])].filter(
      (name) => !isRetiredSourceName(name)
    );
  }

  list(sourcesDoc = null) {
    const doc = this.store.read();
    return this.knownNames(sourcesDoc).map((name) => {
      const row = doc.sources?.[name] || { name, enabled: true };
      return {
        name,
        enabled: row.enabled !== false,
        lastSuccessAt: row.lastSuccessAt || null,
        lastErrorAt: row.lastErrorAt || null,
        lastError: row.lastError || null,
        totalStreamsCollected: row.totalStreamsCollected || 0,
        lastStreamCount: row.lastStreamCount || 0,
      };
    });
  }

  isEnabled(name) {
    const row = this.store.read().sources?.[name];
    if (!row) return true;
    return row.enabled !== false;
  }

  setEnabled(name, enabled) {
    const key = String(name || '').trim().toLowerCase();
    if (isRetiredSourceName(key) || isRetiredStreamingSourceName(key)) {
      throw new Error(`${key} is not used for match URLs or stream URLs`);
    }
    this.store.update((doc) => {
      doc.sources = doc.sources || {};
      doc.sources[name] = {
        ...(doc.sources[name] || { name }),
        name,
        enabled: Boolean(enabled),
        updatedAt: new Date().toISOString(),
      };
      return doc;
    });
    return this.list().find((s) => s.name === name);
  }

  recordSuccess(name, streamCount = 0) {
    const names = name === 'highlight1' ? ['highlight1', 'highlight'] : [name];
    this.store.update((doc) => {
      doc.sources = doc.sources || {};
      for (const key of names) {
        const cur = doc.sources?.[key] || { name: key, enabled: true, totalStreamsCollected: 0 };
        doc.sources[key] = {
          ...cur,
          name: key,
          lastSuccessAt: new Date().toISOString(),
          lastStreamCount: streamCount,
          totalStreamsCollected: (cur.totalStreamsCollected || 0) + streamCount,
          lastError: null,
        };
      }
      return doc;
    });
  }

  recordError(name, error) {
    this.store.update((doc) => {
      const cur = doc.sources?.[name] || { name, enabled: true };
      doc.sources = doc.sources || {};
      doc.sources[name] = {
        ...cur,
        name,
        lastErrorAt: new Date().toISOString(),
        lastError: String(error || 'unknown'),
      };
      return doc;
    });
  }

  /**
   * Apply local enable flags onto sources.json document before scraper run.
   */
  applyToSourcesDoc(sourcesDoc) {
    const allowed = applyMatchStreamAllowlist(sourcesDoc);
    const list = allowed?.sources || [];
    return {
      ...allowed,
      sources: list.map((s) => ({
        ...s,
        enabled: this.isEnabled(s.name) && s.enabled !== false,
      })),
    };
  }
}

/** Old feeds that must not appear as match sources or failed-source errors. */
const RETIRED_SOURCE_NAMES = new Set([
  'highlight',
  'myanmartv',
  'myanmattv',
  'xoilac',
  'phut',
  '90phut',
  'mitomtm',
  'mitom',
  'luongson',
  'yyzb',
]);

function isRetiredSourceName(name) {
  const key = String(name || '').trim().toLowerCase();
  return RETIRED_SOURCE_NAMES.has(key) || isRetiredStreamingSourceName(key);
}

function isManageableStreamingSource(name) {
  return isAllowedMatchStreamSource(name);
}

module.exports = {
  SourceAdminService,
  SOURCE_NAMES: DEFAULT_SOURCE_NAMES,
  isRetiredSourceName,
  isManageableStreamingSource,
};
