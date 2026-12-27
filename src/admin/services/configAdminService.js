const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { githubHeaders, hasSources } = require('../../services/configLoader');
const { adminMatchFileName, toAdminMatchDoc } = require('../../utils/adminMatch');
const { hasDataChanged } = require('../../utils/compare');
const {
  applyMatchStreamAllowlist,
  isAllowedMatchStreamSource,
  setMatchStreamDomains,
} = require('../../sources/matchStreamSites');

/**
 * Edit remote GitHub config files (sources.json etc.) without touching AWS scraper code.
 */
class ConfigAdminService {
  constructor(env = process.env) {
    this.env = env;
    this.localDir = path.resolve(process.cwd(), env.LOCAL_CONFIG_DIR || './config');
    this.configPath = env.GITHUB_CONFIG_PATH || 'config';
    this.adminMatchFile = adminMatchFileName(env);
  }

  get enabled() {
    return Boolean(this.env.GITHUB_TOKEN && this.env.GITHUB_OWNER && this.env.GITHUB_REPO);
  }

  apiUrl(filePath) {
    const owner = this.env.GITHUB_OWNER;
    const repo = this.env.GITHUB_REPO;
    return `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}`;
  }

  async getRemoteFile(relativePath) {
    const filePath = `${this.configPath}/${relativePath}`.replace(/\/+/g, '/');
    try {
      const { data } = await axios.get(this.apiUrl(filePath), {
        headers: githubHeaders(this.env.GITHUB_TOKEN),
        params: { ref: this.env.GITHUB_BRANCH || 'main' },
        timeout: 20000,
      });
      if (!data.content) {
        return null;
      }
      const content = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
      return { sha: data.sha, content, path: filePath, origin: 'github' };
    } catch (err) {
      if (err.response?.status === 404) return null;
      throw err;
    }
  }

  readLocalFile(relativePath) {
    const file = path.join(this.localDir, relativePath);
    if (!fs.existsSync(file)) return null;
    return {
      sha: null,
      content: JSON.parse(fs.readFileSync(file, 'utf8')),
      path: file,
      origin: 'local',
    };
  }

  sanitizeSourcesContent(content) {
    return applyMatchStreamAllowlist(content || { sources: [] });
  }

  wrapSourcesResult(result) {
    if (!result) return result;
    return { ...result, content: this.sanitizeSourcesContent(result.content) };
  }

  async getSourcesConfig() {
    const local = this.readLocalFile('sources.json');
    if (this.enabled) {
      try {
        const remote = await this.getRemoteFile('sources.json');
        if (hasSources(remote?.content)) return this.wrapSourcesResult(remote);
        if (hasSources(local?.content)) {
          return this.wrapSourcesResult({
            ...local,
            remoteEmpty: Boolean(remote),
            remoteOrigin: remote ? 'github' : null,
          });
        }
        if (remote) return this.wrapSourcesResult(remote);
      } catch (err) {
        if (hasSources(local?.content)) {
          return this.wrapSourcesResult({ ...local, remoteError: err.message });
        }
        throw err;
      }
    }
    if (!local) throw new Error('sources.json not found');
    return this.wrapSourcesResult(local);
  }

  async saveSourcesConfig(content, { message, actor } = {}) {
    content = this.sanitizeSourcesContent(content);
    if (!Array.isArray(content?.sources) || !content.sources.length) {
      const existing = this.readLocalFile('sources.json');
      if (hasSources(existing?.content)) {
        throw new Error(
          'Refusing to overwrite sources.json with an empty sources list. Load local config or push it to GitHub first.'
        );
      }
    }

    // Always mirror locally so AWS scraper has immediate fallback
    const localPath = path.join(this.localDir, 'sources.json');
    fs.writeFileSync(localPath, JSON.stringify(content, null, 2), 'utf8');

    if (!this.enabled) {
      return {
        saved: true,
        origin: 'local',
        uploaded: false,
        reason: 'github_not_configured',
        content,
      };
    }

    const remote = await this.getRemoteFile('sources.json');
    if (remote && !hasDataChanged(remote.content, content)) {
      return { saved: true, origin: 'github', uploaded: false, reason: 'unchanged', content };
    }

    const filePath = `${this.configPath}/sources.json`.replace(/\/+/g, '/');
    const body = {
      message:
        message ||
        `chore: update sources config via admin (${actor || 'admin'}) ${new Date().toISOString()}`,
      content: Buffer.from(JSON.stringify(content, null, 2), 'utf8').toString('base64'),
      branch: this.env.GITHUB_BRANCH || 'main',
      ...(remote?.sha ? { sha: remote.sha } : {}),
    };

    const { data } = await axios.put(this.apiUrl(filePath), body, {
      headers: githubHeaders(this.env.GITHUB_TOKEN),
      timeout: 30000,
    });

    return {
      saved: true,
      origin: 'github',
      uploaded: true,
      commit: data.commit?.sha || null,
      htmlUrl: data.content?.html_url || null,
      content,
    };
  }

  async getLeaguesConfig() {
    if (this.enabled) {
      const remote = await this.getRemoteFile('leagues.json');
      if (remote) return remote;
    }
    const local = this.readLocalFile('leagues.json');
    if (!local) throw new Error('leagues.json not found');
    return local;
  }

  async saveLeaguesConfig(content, { message, actor } = {}) {
    if (!content || !Array.isArray(content.allowedLeagues)) {
      throw new Error('leagues config must include allowedLeagues array');
    }
    const localPath = path.join(this.localDir, 'leagues.json');
    fs.writeFileSync(localPath, JSON.stringify(content, null, 2), 'utf8');

    if (!this.enabled) {
      return { saved: true, origin: 'local', uploaded: false, reason: 'github_not_configured' };
    }

    const remote = await this.getRemoteFile('leagues.json');
    if (remote && !hasDataChanged(remote.content, content)) {
      return { saved: true, origin: 'github', uploaded: false, reason: 'unchanged' };
    }

    const filePath = `${this.configPath}/leagues.json`.replace(/\/+/g, '/');
    const body = {
      message:
        message ||
        `chore: update leagues config via admin (${actor || 'admin'}) ${new Date().toISOString()}`,
      content: Buffer.from(JSON.stringify(content, null, 2), 'utf8').toString('base64'),
      branch: this.env.GITHUB_BRANCH || 'main',
      ...(remote?.sha ? { sha: remote.sha } : {}),
    };

    const { data } = await axios.put(this.apiUrl(filePath), body, {
      headers: githubHeaders(this.env.GITHUB_TOKEN),
      timeout: 30000,
    });

    return {
      saved: true,
      origin: 'github',
      uploaded: true,
      commit: data.commit?.sha || null,
      htmlUrl: data.content?.html_url || null,
    };
  }

  /** Push local config/sources.json to GitHub (fixes empty remote editor). */
  async syncLocalSourcesToGithub({ message, actor } = {}) {
    const local = this.readLocalFile('sources.json');
    if (!hasSources(local?.content)) throw new Error('Local sources.json is missing or empty');
    return this.saveSourcesConfig(local.content, {
      message: message || `chore: sync local sources.json (${actor || 'admin'})`,
      actor,
    });
  }

  async getAdminMatchConfig() {
    if (this.enabled) {
      try {
        const remote = await this.getRemoteFile(this.adminMatchFile);
        if (remote) return remote;
        const seeded = await this.saveAdminMatchConfig(
          this.readLocalFile(this.adminMatchFile)?.content || { version: 1, matches: [] },
          { actor: 'system', message: 'chore: create config/admin-match.json' }
        );
        const created = await this.getRemoteFile(this.adminMatchFile);
        if (created) return { ...created, seeded };
      } catch (err) {
        const local = this.readLocalFile(this.adminMatchFile);
        if (local) return { ...local, remoteError: err.message };
        throw err;
      }
    }
    const local = this.readLocalFile(this.adminMatchFile);
    if (!local) {
      return {
        sha: null,
        content: { version: 1, matches: [] },
        path: path.join(this.localDir, this.adminMatchFile),
        origin: 'local',
      };
    }
    return local;
  }

  async saveAdminMatchConfig(content, { message, actor } = {}) {
    const doc = toAdminMatchDoc(content);
    const localPath = path.join(this.localDir, this.adminMatchFile);
    fs.writeFileSync(localPath, JSON.stringify(doc, null, 2), 'utf8');

    if (!this.enabled) {
      return { saved: true, origin: 'local', uploaded: false, reason: 'github_not_configured' };
    }

    const remote = await this.getRemoteFile(this.adminMatchFile);
    if (remote && !hasDataChanged(remote.content, doc)) {
      return { saved: true, origin: 'github', uploaded: false, reason: 'unchanged' };
    }

    const filePath = `${this.configPath}/${this.adminMatchFile}`.replace(/\/+/g, '/');
    const body = {
      message:
        message ||
        `chore: update admin-match.json via admin (${actor || 'admin'}) ${new Date().toISOString()}`,
      content: Buffer.from(JSON.stringify(doc, null, 2), 'utf8').toString('base64'),
      branch: this.env.GITHUB_BRANCH || 'main',
      ...(remote?.sha ? { sha: remote.sha } : {}),
    };

    const { data } = await axios.put(this.apiUrl(filePath), body, {
      headers: githubHeaders(this.env.GITHUB_TOKEN),
      timeout: 30000,
    });

    return {
      saved: true,
      origin: 'github',
      uploaded: true,
      commit: data.commit?.sha || null,
      htmlUrl: data.content?.html_url || null,
    };
  }

  /** Push local config/leagues.json to GitHub (ops recovery). */
  async syncLocalLeaguesToGithub({ message, actor } = {}) {
    const local = this.readLocalFile('leagues.json');
    if (!local?.content) throw new Error('Local leagues.json not found');
    return this.saveLeaguesConfig(local.content, {
      message: message || `chore: sync local leagues.json (${actor || 'admin'})`,
      actor,
    });
  }

  async updateFixtureSource(fixtureSource, meta = {}) {
    const value = String(fixtureSource || '').trim().toLowerCase();
    if (!['auto', 'fotmob', 'espn'].includes(value)) {
      throw new Error('fixtureSource must be auto, fotmob, or espn');
    }
    const current = await this.getSourcesConfig();
    const next = {
      ...current.content,
      fixtureSource: value,
      updatedAt: new Date().toISOString(),
    };
    const result = await this.saveSourcesConfig(next, meta);
    return { fixtureSource: value, ...result };
  }

  async updateMatchStreamDomains(domainsByName = {}, meta = {}) {
    const current = await this.getSourcesConfig();
    const next = setMatchStreamDomains(current.content, domainsByName);
    next.updatedAt = new Date().toISOString();
    const result = await this.saveSourcesConfig(next, meta);
    return { content: next, ...result };
  }

  async updateSourceEntry(sourceName, patch = {}, meta = {}) {
    const current = await this.getSourcesConfig();
    const sources = [...(current.content.sources || [])];
    const idx = sources.findIndex((s) => s.name === sourceName);
    const base = idx < 0 ? { name: sourceName, enabled: true } : sources[idx];
    const nextType = patch.type || base.type;
    if (nextType === 'streaming' && !isAllowedMatchStreamSource(sourceName)) {
      throw new Error('Only cakhia and socolive are used for match URLs and stream URLs');
    }
    const nextSource = deepMerge(base, patch);
    nextSource.name = sourceName;
    if (idx < 0) sources.push(nextSource);
    else sources[idx] = nextSource;
    const next = {
      ...current.content,
      updatedAt: new Date().toISOString(),
      sources,
    };

    const result = await this.saveSourcesConfig(next, meta);
    return { source: nextSource, ...result };
  }
}

function deepMerge(base, patch) {
  if (Array.isArray(patch)) return patch;
  if (patch && typeof patch === 'object') {
    const out = { ...(base || {}) };
    for (const [k, v] of Object.entries(patch)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = deepMerge(out[k], v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }
  return patch;
}

module.exports = { ConfigAdminService };
