(() => {
  const API = '/api/admin';
  const state = {
    token: localStorage.getItem('adminToken') || '',
    user: null,
    page: 'dashboard',
    matches: [],
    matchUrlPending: {},
    matchUrlSavingAll: false,
    sourcesConfig: null,
    serverAlerts: [],
    alertsPrimed: false,
  };

  const $ = (sel) => document.querySelector(sel);
  const pageEl = $('#page');

  async function api(path, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    const res = await fetch(`${API}${path}`, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      logout(false);
      throw new Error(data.error || 'Unauthorized');
    }
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || data.reason || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function toastMainLive(res, okMessage) {
    const gh = res?.published?.github || res?.github;
    const warning = res?.published?.warning || res?.warning;
    if (warning || gh?.reason === 'github_error' || gh?.reason === 'not_configured') {
      toast(
        `Saved on the server. GitHub was not updated: ${warning || gh?.error || gh?.reason}`,
        'error'
      );
      return;
    }
    toast(okMessage);
  }

  function toast(message, type = 'ok') {
    const el = $('#toast');
    el.textContent = message;
    el.className = `toast ${type}`;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  /** datetime-local value → { date, time } as Asia/Yangon wall clock (do not use Date/UTC). */
  function yangonDateTimeLocalParts(value) {
    const raw = String(value || '').trim();
    const m = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2})?/);
    if (!m) return null;
    return { date: m[1], time: m[2] };
  }

  function parseClockTo12(timeStr) {
    const raw = String(timeStr || '').trim();
    const withPeriod = raw.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])$/);
    if (withPeriod) {
      let hour = Number(withPeriod[1]);
      const period = withPeriod[3].toUpperCase();
      if (hour === 0) hour = 12;
      if (hour > 12) hour -= 12;
      return { hour, minute: withPeriod[2].padStart(2, '0'), period };
    }
    const hhmm = raw.match(/^(\d{1,2}):(\d{2})/);
    if (!hhmm) return { hour: 7, minute: '00', period: 'PM' };
    const hour24 = Number(hhmm[1]);
    const minute = hhmm[2].padStart(2, '0');
    const period = hour24 >= 12 ? 'PM' : 'AM';
    const hour = hour24 % 12 === 0 ? 12 : hour24 % 12;
    return { hour, minute, period };
  }

  function formatClock12(timeStr) {
    const p = parseClockTo12(timeStr);
    return `${p.hour}:${p.minute} ${p.period}`;
  }

  function clock12SelectsHtml(prefix, timeStr, extra = '') {
    const p = parseClockTo12(timeStr);
    const hours = Array.from({ length: 12 }, (_, i) => i + 1);
    const minutes = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));
    return `
      <label>Hour
        <select name="${prefix}Hour" ${extra} required>
          ${hours.map((h) => `<option value="${h}" ${h === p.hour ? 'selected' : ''}>${h}</option>`).join('')}
        </select>
      </label>
      <label>Minute
        <select name="${prefix}Minute" ${extra} required>
          ${minutes.map((m) => `<option value="${m}" ${m === p.minute ? 'selected' : ''}>${m}</option>`).join('')}
        </select>
      </label>
      <label>AM / PM
        <select name="${prefix}Period" ${extra} required>
          <option value="AM" ${p.period === 'AM' ? 'selected' : ''}>AM</option>
          <option value="PM" ${p.period === 'PM' ? 'selected' : ''}>PM</option>
        </select>
      </label>
    `;
  }

  function time12FromFields(hour, minute, period) {
    const h = String(hour || '').trim();
    const m = String(minute || '00').padStart(2, '0');
    const p = String(period || '').trim().toUpperCase();
    if (!h || (p !== 'AM' && p !== 'PM')) return '';
    return `${h}:${m} ${p}`;
  }

  function logout(clear = true) {
    if (clear) localStorage.removeItem('adminToken');
    state.token = '';
    state.user = null;
    $('#app-view').classList.add('hidden');
    $('#login-view').classList.remove('hidden');
  }

  function showApp() {
    $('#login-view').classList.add('hidden');
    $('#app-view').classList.remove('hidden');
    $('#whoami').textContent = `${state.user.displayName || state.user.username} · ${state.user.role}`;
    startAlertPoll();
  }

  function startAlertPoll() {
    if (startAlertPoll.timer) return;
    pollServerAlerts().catch(() => {});
    startAlertPoll.timer = setInterval(() => {
      if (!state.token) return;
      pollServerAlerts().catch(() => {});
    }, 60000);
  }

  async function pollServerAlerts() {
    const res = await api('/notifications/server-alerts?limit=30');
    const alerts = res.alerts || [];
    const previousId = state.serverAlerts[0]?.id || '';
    const newest = alerts[0];
    state.serverAlerts = alerts;
    if (state.page === 'notifications') {
      markAlertsSeen(newest?.id || '');
      paintServerAlerts(alerts);
    }
    updateAlertBadge(alerts);
    if (state.alertsPrimed && newest && newest.id !== previousId && state.page !== 'notifications') {
      toast(newest.title || 'Server alert', 'error');
    }
    state.alertsPrimed = true;
  }

  function markAlertsSeen(id) {
    if (id) localStorage.setItem('adminServerAlertSeenId', id);
  }

  function unseenAlertCount(alerts) {
    const seen = localStorage.getItem('adminServerAlertSeenId') || '';
    let count = 0;
    for (const alert of alerts) {
      if (alert.id === seen) break;
      count += 1;
    }
    return count;
  }

  function updateAlertBadge(alerts) {
    const badge = $('#alert-badge');
    if (!badge) return;
    const count = unseenAlertCount(alerts);
    badge.textContent = count > 9 ? '9+' : String(count);
    badge.classList.toggle('hidden', count === 0);
  }

  function serverAlertRows(alerts) {
    if (!alerts.length) {
      return '<tr><td colspan="3" class="muted">No server alerts yet</td></tr>';
    }
    return alerts.map((alert) => `
      <tr>
        <td class="muted">${esc(alert.at)}</td>
        <td>${esc(alert.title)}</td>
        <td><pre class="alert-body">${esc(alert.body)}</pre></td>
      </tr>`).join('');
  }

  function paintServerAlerts(alerts) {
    const body = $('#server-alert-body');
    if (body) body.innerHTML = serverAlertRows(alerts);
  }

  async function boot() {
    $('#login-form').addEventListener('submit', onLogin);
    $('#btn-logout').addEventListener('click', () => logout(true));
    $('#btn-change-password').addEventListener('click', () => {
      $('#pw-error').textContent = '';
      $('#change-pw-form').reset();
      $('#pw-modal').classList.remove('hidden');
    });
    $('#pw-cancel').addEventListener('click', () => $('#pw-modal').classList.add('hidden'));
    $('#change-pw-form').addEventListener('submit', onChangePassword);
    $('#btn-refresh').addEventListener('click', () => renderPage(true));
    $('#btn-run-pipeline').addEventListener('click', runPipeline);
    $('#btn-restore-matches')?.addEventListener('click', restoreMatchesFromGithub);
    $('#btn-menu').addEventListener('click', () => $('.sidebar').classList.toggle('open'));
    $('#nav').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-page]');
      if (!btn) return;
      state.page = btn.dataset.page;
      [...$('#nav').querySelectorAll('button')].forEach((b) => b.classList.toggle('active', b === btn));
      $('.sidebar').classList.remove('open');
      renderPage();
    });

    if (!state.token) return;
    try {
      const me = await api('/auth/me');
      state.user = me.user;
      showApp();
      renderPage();
    } catch {
      logout(true);
    }
  }

  async function onLogin(e) {
    e.preventDefault();
    const fd = new FormData(e.target);
    $('#login-error').textContent = '';
    try {
      const data = await api('/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          username: fd.get('username'),
          password: fd.get('password'),
        }),
      });
      state.token = data.token;
      state.user = data.user;
      localStorage.setItem('adminToken', data.token);
      showApp();
      renderPage();
    } catch (err) {
      $('#login-error').textContent = err.message;
    }
  }

  async function onChangePassword(e) {
    e.preventDefault();
    const fd = new FormData(e.target);
    const next = String(fd.get('newPassword') || '');
    $('#pw-error').textContent = '';
    if (next !== String(fd.get('confirmPassword') || '')) {
      $('#pw-error').textContent = 'New passwords do not match';
      return;
    }
    try {
      await api('/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: fd.get('currentPassword'),
          newPassword: next,
        }),
      });
      $('#pw-modal').classList.add('hidden');
      toast('Password changed');
    } catch (err) {
      $('#pw-error').textContent = err.message;
    }
  }

  async function restoreMatchesFromGithub() {
    const btn = $('#btn-restore-matches');
    try {
      if (btn) btn.disabled = true;
      toast('Restoring matches.json from GitHub…');
      const result = await api('/matches/restore-from-github', { method: 'POST', body: '{}' });
      toast(`Restored ${result.restored || result.matchCount || 0} matches from GitHub`);
      renderPage(true);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function runPipeline() {
    const btn = $('#btn-run-pipeline');
    try {
      if (btn) btn.disabled = true;
      toast('Scraper started… wait (can take several minutes)');
      const result = await api('/pipeline/run', {
        method: 'POST',
        body: JSON.stringify({ force: true }),
      });
      const h = result.payload?.highlightCount ?? result.payload?.highlights?.length ?? 0;
      toast(
        `Scraper OK · ${result.payload?.matches?.length || 0} matches · ${h} highlights`
      );
      renderPage(true);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function setTitle(title) {
    $('#page-title').textContent = title;
  }

  async function renderPage(force) {
    const map = {
      dashboard: renderDashboard,
      mainlive: renderMainLive,
      matches: renderMatches,
      streams: renderStreams,
      feeds: renderFeeds,
      news: renderNews,
      leagues: renderLeagues,
      teams: renderTeams,
      sources: renderSources,
      config: renderConfig,
      appversion: renderAppVersion,
      notifications: renderNotifications,
      logs: renderLogs,
      users: renderUsers,
    };
    const fn = map[state.page] || renderDashboard;
    try {
      await fn(force);
    } catch (err) {
      pageEl.innerHTML = `<div class="panel error">${esc(err.message)}</div>`;
    }
  }

  function resultsStat(label, value, kind) {
    const cls = kind === 'ok' ? 'ok' : kind === 'bad' ? 'error' : 'muted';
    return `<p>${esc(label)}: <span class="${cls}">${esc(value ?? '—')}</span></p>`;
  }

  function resultsPanel(results) {
    if (!results) return '<p class="muted">Results status is not available.</p>';
    const err = results.lastError;
    const sourceBad = results.sourceStatus === 'error';
    return `
      <div>
        ${resultsStat('Matches', results.count, 'ok')}
        ${resultsStat('Source', results.sourceStatus, sourceBad ? 'bad' : 'ok')}
        ${resultsStat('Latest scrape', results.lastScrapeAt)}
        ${resultsStat('Latest GitHub delivery', results.lastGithubDeliveryAt)}
        ${resultsStat('GitHub result', results.lastGithubStatus)}
        ${resultsStat('Last run', results.lastRunAt)}
        ${resultsStat('Last run result', results.lastRunStatus, results.lastRunStatus === 'error' ? 'bad' : results.lastRunStatus === 'ok' ? 'ok' : '')}
        <p class="muted">Latest error: ${err ? `${esc(err.stage)} — ${esc(err.message)} (${esc(err.at)})` : 'none'}</p>
        <p class="muted">${esc(results.source || '')}</p>
      </div>`;
  }

  async function renderDashboard() {
    setTitle('Dashboard');
    const [{ dashboard: d }, resultsResult] = await Promise.all([
      api('/dashboard'),
      api('/results/status').catch((err) => ({ results: null, error: err.message })),
    ]);
    const results = resultsResult.results || null;
    const resultsError = resultsResult.error || null;
    const fixtureCounts = d.fixtureCounts || {};
    const fixtureLabel = {
      auto: 'Auto: FotMob, then ESPN, then Socolive',
      fotmob: 'FotMob first, then ESPN, then Socolive',
      espn: 'ESPN first, then FotMob, then Socolive',
    };
    const fixtureHelp = {
      auto: 'FotMob is first. If its API is blocked, league pages are scraped. ESPN is the official backup, with scoreboard pages if that API is unavailable. Socolive is used only when both official sources list no today/tomorrow matches.',
      fotmob: 'FotMob is tried first, with league-page scraping if the API is blocked. ESPN is next. Socolive is used only when both official sources list no today/tomorrow matches.',
      espn: 'ESPN is tried first, with scoreboard scraping if the API is unavailable. FotMob is next. Socolive is used only when both official sources list no today/tomorrow matches.',
    };
    const fixtureChain =
      d.fixtureSource === 'espn'
        ? ['espn', 'fotmob', 'socolive']
        : ['fotmob', 'espn', 'socolive'];
    const fixtureChainLabel = { fotmob: 'FotMob', espn: 'ESPN', socolive: 'Socolive' };
    pageEl.innerHTML = `
      <div class="cards">
        ${card('Total Matches', d.totalMatches)}
        ${card('Live', d.liveMatches)}
        ${card('Total Streams', d.totalStreams)}
        ${card('Manual Streams', d.manualStreams)}
        ${card('Active Sources', d.activeSources)}
        ${card('Failed Sources', d.failedSources)}
      </div>
      <div class="panel">
        <h3>Fixtures</h3>
        <p>Mode: <strong>${esc(fixtureLabel[d.fixtureSource] || d.fixtureSource || 'auto')}</strong></p>
        <p>Current feed: ${d.activeFixtureSource
          ? `<span class="badge ${esc(d.activeFixtureSource)}">${esc(d.activeFixtureSource)}</span>`
          : '<span class="muted">No fixtures in the current feed</span>'}</p>
        <div class="fixture-chain">
          ${fixtureChain.map((name, index) => `${index ? '<span class="arrow">→</span>' : ''}<span class="badge ${esc(name)}">${esc(fixtureChainLabel[name])} ${esc(String(fixtureCounts[name] || 0))}</span>`).join('')}
        </div>
        <p class="muted">${esc(fixtureHelp[d.fixtureSource] || fixtureHelp.auto)}</p>
      </div>
      <div class="grid-2">
        <div class="panel">
          <h3>AWS Server</h3>
          <p>Status: <span class="ok">Online</span></p>
          <p class="muted">Uptime: ${d.awsServerStatus.uptimeSec}s · RSS ${d.awsServerStatus.memoryMb} MB · ${d.awsServerStatus.node}</p>
          <p class="muted">Timezone: ${d.awsServerStatus.timezone}</p>
        </div>
        <div class="panel">
          <h3>Last Scraper Run</h3>
          <pre class="muted" style="white-space:pre-wrap;margin:0">${esc(JSON.stringify(d.lastScraperRun || {}, null, 2))}</pre>
          <h3 style="margin-top:1rem">Last GitHub Upload</h3>
          <pre class="muted" style="white-space:pre-wrap;margin:0">${esc(JSON.stringify(d.lastGithubUpload || {}, null, 2))}</pre>
        </div>
      </div>
      <div class="panel" id="manual-stream-panel">
        <div class="row" style="justify-content:space-between;align-items:center">
          <h3 style="margin:0">Manual streams</h3>
          <button id="btn-delete-all-manual" class="danger" type="button">Delete all</button>
        </div>
        <p class="muted">These are the streams counted on the Manual Streams card.</p>
        <div id="manual-stream-list" class="muted">Loading…</div>
      </div>
      <div class="panel" id="results-status">
        <h3>Football Results</h3>
        ${resultsError ? `<p class="error">${esc(resultsError)}</p>` : ''}
        ${resultsPanel(results)}
      </div>
      <div class="panel">
        <h3>Sources</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Source</th><th>Enabled</th><th>Last Success</th><th>Last Error</th><th>Streams</th></tr></thead>
            <tbody>
              ${(d.sources || []).map((s) => `
                <tr>
                  <td>${esc(s.name)}</td>
                  <td>${s.enabled ? 'Yes' : 'No'}</td>
                  <td class="muted">${esc(s.lastSuccessAt || '—')}</td>
                  <td class="muted">${esc(s.lastError || '—')}</td>
                  <td>${s.totalStreamsCollected || 0}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>`;
    loadManualStreamPanel();
  }

  async function loadManualStreamPanel() {
    const box = $('#manual-stream-list');
    const deleteAll = $('#btn-delete-all-manual');
    if (!box) return;
    try {
      const res = await api('/manual-streams');
      const streams = res.streams || [];
      if (deleteAll) deleteAll.disabled = streams.length === 0;
      box.innerHTML = streams.length
        ? `<div class="table-wrap"><table>
            <thead><tr><th>Match</th><th>Quality</th><th>URL</th><th></th></tr></thead>
            <tbody>
              ${streams.map((stream) => {
                const title = [stream.homeTeam, stream.awayTeam].filter(Boolean).join(' vs ') || stream.matchId;
                return `<tr>
                  <td>${esc(title)}</td>
                  <td>${esc(stream.quality || 'HD')}</td>
                  <td class="muted">${esc(stream.url || '')}</td>
                  <td><button type="button" class="danger" data-delete-manual="${esc(stream.matchId)}" data-stream-id="${esc(stream.streamId || '')}" data-stream-url="${esc(stream.url || '')}">Delete</button></td>
                </tr>`;
              }).join('')}
            </tbody>
          </table></div>`
        : 'No manual streams.';
      box.querySelectorAll('[data-delete-manual]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const matchId = btn.getAttribute('data-delete-manual');
          const streamId = btn.getAttribute('data-stream-id') || '';
          const url = btn.getAttribute('data-stream-url') || '';
          const params = new URLSearchParams();
          if (streamId) params.set('streamId', streamId);
          if (url) params.set('url', url);
          btn.disabled = true;
          try {
            await api(`/manual-streams/${encodeURIComponent(matchId)}?${params.toString()}`, { method: 'DELETE' });
            toast('Manual stream deleted');
            renderDashboard();
          } catch (err) {
            toast(err.message, 'error');
            btn.disabled = false;
          }
        });
      });
      if (deleteAll) {
        deleteAll.onclick = async () => {
          if (!window.confirm(`Delete all ${streams.length} manual streams?`)) return;
          deleteAll.disabled = true;
          try {
            await api('/manual-streams', { method: 'DELETE' });
            toast('All manual streams deleted');
            renderDashboard();
          } catch (err) {
            toast(err.message, 'error');
            deleteAll.disabled = false;
          }
        };
      }
    } catch (err) {
      box.textContent = err.message;
    }
  }

  function mainLivePageUrls(match) {
    if (Array.isArray(match?.matchUrls) && match.matchUrls.length) {
      return match.matchUrls
        .map((row) => ({
          url: String(row?.url || row?.matchUrl || '').trim(),
          source: String(row?.source || row?.matchUrlSource || '').trim(),
        }))
        .filter((row) => row.url);
    }
    if (match?.matchUrl) {
      return [{ url: String(match.matchUrl), source: String(match.matchUrlSource || '') }];
    }
    return [];
  }

  const MATCH_STREAM_SOURCES = ['cakhia', 'socolive'];
  const OTHER_MATCH_URL_SOURCE = 'other';
  const MATCH_STREAM_DEFAULTS = {
    cakhia: 'https://cakhiazcl.tv/',
    socolive: 'https://socolivezbc.tv/',
  };

  function matchStreamSourceNames(config) {
    const fromConfig = (config?.sources || [])
      .filter((s) => s.type === 'streaming' && MATCH_STREAM_SOURCES.includes(s.name) && s.enabled !== false)
      .map((s) => s.name)
      .filter(Boolean);
    return fromConfig.length ? fromConfig : MATCH_STREAM_SOURCES.slice();
  }

  function matchStreamDomain(config, name) {
    const row = (config?.sources || []).find((s) => s.name === name);
    return (row?.domains || [])[0] || MATCH_STREAM_DEFAULTS[name] || '';
  }

  function matchUrlSourceValue(selected) {
    const value = String(selected || '').trim().toLowerCase();
    if (value === OTHER_MATCH_URL_SOURCE || value.startsWith(`${OTHER_MATCH_URL_SOURCE}:`)) {
      return OTHER_MATCH_URL_SOURCE;
    }
    return value;
  }

  function matchUrlSourceLabel(name) {
    if (!name) return 'Auto';
    if (name === OTHER_MATCH_URL_SOURCE) return 'Other website';
    return name;
  }

  function matchUrlSourceOptions(selected) {
    const current = matchUrlSourceValue(selected);
    return ['', ...MATCH_STREAM_SOURCES, OTHER_MATCH_URL_SOURCE]
      .map((s) => `<option value="${s}" ${current === s ? 'selected' : ''}>${matchUrlSourceLabel(s)}</option>`)
      .join('');
  }

  function mountMatchUrlEditor(box, rows) {
    const list = rows?.length ? rows : [{ url: '', source: '' }];
    const addRow = (url = '', source = '') => {
      const wrap = document.createElement('div');
      wrap.className = 'ml-url-row';
      wrap.innerHTML = `
        <label>Source
          <select data-ml-source>${matchUrlSourceOptions(source)}</select>
        </label>
        <label>Match page URL
          <input data-ml-url type="text" value="${esc(url)}" placeholder="https://… match page URL" />
        </label>
        <button type="button" class="danger" data-remove-url>Remove</button>`;
      wrap.querySelector('[data-remove-url]').addEventListener('click', () => {
        if (box.querySelectorAll('.ml-url-row').length <= 1) {
          wrap.querySelector('[data-ml-url]').value = '';
          wrap.querySelector('[data-ml-source]').value = '';
          return;
        }
        wrap.remove();
      });
      box.insertBefore(wrap, box.querySelector('[data-add-url]'));
    };
    box.innerHTML = '<button type="button" class="secondary" data-add-url>+ Add URL</button>';
    box.querySelector('[data-add-url]').addEventListener('click', () => addRow());
    list.forEach((row) => addRow(row.url, row.source));
  }

  function isHttpMatchUrl(url) {
    try {
      return /^https?:$/i.test(new URL(url).protocol);
    } catch {
      return false;
    }
  }

  function savedManualMatchUrl(match, source, url) {
    const wanted = String(url || '').trim();
    const wantedSource = String(source || '').trim().toLowerCase();
    return (match?.override?.manualMatchUrls || []).some((row) => {
      const rowSource = String(row.source || '').trim().toLowerCase();
      const sameSource =
        rowSource === wantedSource ||
        (wantedSource === OTHER_MATCH_URL_SOURCE && rowSource.startsWith('other:'));
      return sameSource && String(row.url || '').trim() === wanted;
    });
  }

  function collectPendingMatchUrls() {
    const pending = state.matchUrlPending || {};
    const valid = [];
    const invalid = [];
    for (const [matchId, row] of Object.entries(pending)) {
      const source = String(row?.source || '').trim();
      const url = normalizePageUrl(row?.url || '');
      if (!url) continue;
      if (!source) {
        invalid.push({ matchId, source, url, error: 'Select a source' });
        continue;
      }
      if (!isHttpMatchUrl(url)) {
        invalid.push({ matchId, source, url, error: 'Invalid Match URL' });
        continue;
      }
      const match = (state.matches || []).find((item) => item.matchId === matchId);
      if (savedManualMatchUrl(match, source, url)) continue;
      valid.push({ matchId, source, url });
    }
    return { valid, invalid };
  }

  function syncMatchUrlPendingFromDom() {
    pageEl.querySelectorAll('tr[data-id]').forEach((tr) => {
      const matchId = tr.dataset.id;
      const source = tr.querySelector('[data-act="match-url-source"]')?.value || '';
      const url = tr.querySelector('[data-act="match-url"]')?.value || '';
      if (!String(url).trim()) {
        delete state.matchUrlPending[matchId];
        return;
      }
      state.matchUrlPending[matchId] = { source, url };
    });
  }

  function updateSaveAllUrlsButton() {
    const btn = $('#btn-save-all-urls');
    const status = $('#save-all-urls-status');
    if (!btn) return;
    const { valid, invalid } = collectPendingMatchUrls();
    const count = valid.length;
    btn.textContent = `Save All URLs (${count})`;
    btn.disabled = state.matchUrlSavingAll || count === 0;
    if (status) {
      if (state.matchUrlSavingAll) status.textContent = 'Saving pending Match URLs…';
      else if (count === 0 && invalid.length) status.textContent = `${invalid.length} pending URL${invalid.length === 1 ? ' needs' : 's need'} correction`;
      else if (count === 0) status.textContent = 'No pending Match URLs';
      else status.textContent = `${count} pending Match URL${count === 1 ? '' : 's'}`;
    }
    pageEl.querySelectorAll('tr[data-id]').forEach((tr) => {
      const badge = tr.querySelector('[data-pending-url]');
      if (!badge) return;
      const row = state.matchUrlPending[tr.dataset.id];
      const url = normalizePageUrl(row?.url || '');
      if (!url) {
        badge.hidden = true;
        badge.textContent = '';
        return;
      }
      badge.hidden = false;
      badge.textContent = isHttpMatchUrl(url) ? 'Pending' : 'Invalid URL';
    });
  }

  function normalizePageUrl(raw) {
    let url = String(raw || '').trim();
    if (!url) return '';
    if (/^\/\//.test(url)) return `https:${url}`;
    if (!/^https?:\/\//i.test(url) && /^[\w.-]+\.[a-z]{2,}([/:?#]|$)/i.test(url)) {
      return `https://${url}`;
    }
    return url;
  }

  function readMatchUrls(box) {
    if (!box) return [];
    return [...box.querySelectorAll('.ml-url-row')]
      .map((row) => ({
        url: normalizePageUrl(row.querySelector('[data-ml-url]')?.value || ''),
        source: row.querySelector('[data-ml-source]')?.value || '',
      }))
      .filter((row) => row.url);
  }

  function matchUrlSaveBody(matchUrls) {
    const first = matchUrls[0] || {};
    return {
      matchUrls,
      matchUrl: first.url || '',
      source: first.source || '',
    };
  }

  function mainLiveExtractToast(result, { saved = true } = {}) {
    const extraction = result?.extraction;
    const prefix = saved ? 'Match URL saved · ' : '';
    if (extraction?.queued) return 'Match URL saved — extract queued behind the scraper';
    if (extraction?.skipped && extraction.reason === 'before_lead') {
      return `${prefix}m3u8 search runs from 45 minutes before kickoff until 30 minutes after`;
    }
    if (extraction?.skipped && extraction.reason === 'ended') {
      return `${prefix}m3u8 search stopped 30 minutes after kickoff`;
    }
    if (extraction?.skipped && extraction.reason === 'retry_wait') {
      return `${prefix}next m3u8 search is 15 minutes after the last attempt`;
    }
    if (extraction?.ok) {
      const n = extraction.streams?.length || 0;
      return saved ? `Match URL saved · found ${n} stream(s)` : `Found ${n} stream(s)`;
    }
    return `${prefix}${result?.match?.matchUrlStatus || extraction?.error || 'searching'}`;
  }

  async function renderMainLive() {
    setTitle('MainLive (mainlive.json)');
    const [matchData, leagueData, teamData] = await Promise.all([
      api('/mainlive'),
      api('/leagues'),
      api('/teams'),
    ]);
    state.mainlive = matchData.matches || [];
    const streamCookieText = (stream, match) =>
      stream?.headers?.Cookie ||
      stream?.headers?.cookie ||
      stream?.streamHeaders?.Cookie ||
      stream?.streamHeaders?.cookie ||
      match?.streamHeaders?.Cookie ||
      match?.streamHeaders?.cookie ||
      '';
    const leagues = (leagueData.leagues || []).filter((l) => l.enabled !== false);
    const teams = (teamData.teams || []).filter((t) => t.enabled !== false);
    const leagueOpts = leagues
      .map((l) => `<option value="${esc(l.standardName)}" data-icon="${esc(l.iconUrl || '')}"></option>`)
      .join('');
    const teamOpts = teams
      .map((t) => `<option value="${esc(t.standardName)}" data-logo="${esc(t.logo || '')}">${esc(t.standardName)}</option>`)
      .join('');
    const leagueIconByName = Object.fromEntries(
      leagues.map((l) => [String(l.standardName || '').toLowerCase(), l.iconUrl || ''])
    );

    const headerOf = (stream, match, names) => {
      for (const name of names) {
        const value =
          stream?.headers?.[name] ||
          stream?.streamHeaders?.[name] ||
          match?.streamHeaders?.[name] ||
          '';
        if (value) return String(value);
      }
      return '';
    };
    const streamViews = (m) =>
      (m.streams || [])
        .map((s) => {
          const rows = [
            ['m3u8', s.url || ''],
            ['User-Agent', headerOf(s, m, ['User-Agent', 'user-agent'])],
            ['Referer', headerOf(s, m, ['Referer', 'referer'])],
            ['Origin', headerOf(s, m, ['Origin', 'origin'])],
            ['Cookie', headerOf(s, m, ['Cookie', 'cookie']) || streamCookieText(s, m)],
          ].filter(([, value]) => value);
          return `
            <div class="ml-stream-view">
              <strong>${esc(s.name || s.quality || 'HD')}</strong>
              ${rows
                .map(
                  ([label, value]) =>
                    `<div class="ml-kv"><span>${esc(label)}</span><code title="${esc(value)}">${esc(value)}</code></div>`
                )
                .join('')}
            </div>`;
        })
        .join('');

    pageEl.innerHTML = `
      <div class="panel">
        <p class="muted">Admin-only feed published to <code>mainlive.json</code> on GitHub. Separate from scraped <code>matches.json</code>.</p>
        <p class="muted"><strong>Kickoff date/time = Asia/Yangon wall clock</strong> (not UTC, not your browser timezone). Pick hour + <strong>AM or PM</strong>. Example: <code>7:30 PM</code> → <code>19:30 +06:30</code>.</p>
        <h3>Add MainLive Match</h3>
        <form id="mainlive-create-form" class="ml-form">
          <div class="ml-block">
            <h4>Match</h4>
            <div class="grid-2">
              <label>League
                <input name="league" list="mainlive-league-list" required placeholder="Type any league name" autocomplete="off" />
                <datalist id="mainlive-league-list">${leagueOpts}</datalist>
              </label>
              <label>League logo URL<input name="leagueIcon" placeholder="https://.../league.png" /></label>
              <label>Home team name
                <input name="homeTeam" list="mainlive-team-list" required placeholder="Home team" />
              </label>
              <label>Home team logo URL<input name="homeLogo" placeholder="https://.../home.png" /></label>
              <label>Away team name
                <input name="awayTeam" list="mainlive-team-list" required placeholder="Away team" />
              </label>
              <label>Away team logo URL<input name="awayLogo" placeholder="https://.../away.png" /></label>
              <datalist id="mainlive-team-list">${teamOpts}</datalist>
            </div>
            <div class="ml-when">
              <label>Date (Asia/Yangon)<input name="date" type="date" required /></label>
              ${clock12SelectsHtml('time', '7:00 PM')}
              <label>Status
                <select name="status">
                  <option>Scheduled</option>
                  <option>LIVE</option>
                  <option>END</option>
                </select>
              </label>
            </div>
          </div>
          <div class="ml-block">
            <div class="ml-block-head">
              <h4>Match page URLs</h4>
            </div>
            <p class="muted" style="margin:0">Cakhia, Socolive, or any other match page. Each page URL must be unique across MainLive.</p>
            <div id="mainlive-match-urls"></div>
          </div>
          <div class="ml-block">
            <div class="ml-block-head">
              <h4>Streams</h4>
              <button type="button" class="secondary" id="mainlive-add-stream">+ Add stream</button>
            </div>
            <p class="muted" style="margin:0">Optional. Each stream stores an m3u8 plus User-Agent, Referer, Origin, and Cookie. Leave a row blank to skip it.</p>
            <div id="mainlive-streams"></div>
          </div>
          <div class="ml-block">
            <div class="ml-block-head">
              <h4>Embed</h4>
            </div>
            <label>Embed URL
              <input name="embed" placeholder="https://.../embed/..." />
            </label>
          </div>
          <div><button type="submit">Create MainLive Match</button></div>
        </form>
      </div>
      <div class="ml-list">
        ${state.mainlive.map((m) => `
          <article class="ml-card" data-id="${esc(m.matchId)}">
            <div class="ml-card-head">
              <div>
                <h3>${esc(m.homeTeam)} vs ${esc(m.awayTeam)}</h3>
                <div class="muted" style="font-size:0.75rem">${esc(m.matchId)}</div>
              </div>
              <span class="badge ${m.status === 'LIVE' ? 'live' : ''}">${esc(m.status || '')}</span>
            </div>
            <div class="ml-meta">
              <span>${esc(m.league || '—')}${m.leagueIcon ? ` <img src="${esc(m.leagueIcon)}" alt="" style="height:16px;vertical-align:middle" />` : ''}</span>
              <span>${esc(m.date || '')} ${esc(formatClock12(m.time || m.kickoff))} <span class="muted">Yangon</span></span>
              ${m.pinned ? '<span class="badge">PIN</span>' : ''}
              ${m.featured ? '<span class="badge">FEAT</span>' : ''}
              ${m.matchUrlStatus ? `<span class="badge">${esc(m.matchUrlStatus)}</span>` : ''}
            </div>
            <div class="ml-block">
              <div class="ml-block-head">
                <h4>Match page URLs</h4>
                <span class="muted">${mainLivePageUrls(m).length} saved</span>
              </div>
              <div class="ml-url-box"></div>
              <div><button type="button" class="secondary" data-act="save-match-url" title="Save page URLs. m3u8 search runs from 45 minutes before kickoff until 30 minutes after">Save URLs</button></div>
            </div>
            <div class="ml-block">
              <div class="ml-block-head">
                <h4>m3u8, headers</h4>
                <button type="button" class="secondary" data-act="streams">Edit streams</button>
              </div>
              ${streamViews(m) || '<p class="muted" style="margin:0">No m3u8 yet. Add a stream by hand.</p>'}
              ${m.streamUrl || (m.streams || []).length
                ? '<div><button type="button" class="danger" data-act="clear-stream-url">Delete stream URL</button></div>'
                : ''}
            </div>
            <div class="ml-block">
              <div class="ml-block-head">
                <h4>Embed</h4>
              </div>
              <label>Embed URL
                <input data-act="embed" value="${esc(m.embed || '')}" placeholder="https://.../embed/..." />
              </label>
              <div><button type="button" class="secondary" data-act="save-embed">Save embed</button></div>
            </div>
            <div class="ml-actions">
              <div class="ml-action-group">
                <button class="secondary" data-act="toggle" data-field="pinned">${m.pinned ? 'Unpin' : 'Pin'}</button>
                <button class="secondary" data-act="toggle" data-field="featured">${m.featured ? 'Unfeature' : 'Feature'}</button>
                <label class="ml-switch" title="Auto: Live at 5 minutes before kickoff only when a stream URL is saved. No stream stays Preparing, then End 30 minutes after kickoff. Manual: the status you pick stays locked.">
                  <span class="badge">${m.statusLocked ? 'MANUAL' : 'AUTO'}</span>
                  <span>Manual</span>
                  <input type="checkbox" data-act="auto-status" ${m.statusLocked ? '' : 'checked'} />
                  <span>Auto</span>
                </label>
                <select data-act="status" title="Status">
                  ${['Scheduled', 'LIVE', 'END', 'PREPARING_STREAM'].map((s) => `<option ${m.status === s ? 'selected' : ''}>${s}</option>`).join('')}
                </select>
                <button class="danger" data-act="delete">Delete</button>
              </div>
              <div class="ml-action-group">
                <input data-act="kickoff-date" type="date" value="${esc(m.date || '')}" title="Asia/Yangon date" />
                <select data-act="kickoff-hour" title="Hour">
                  ${Array.from({ length: 12 }, (_, i) => i + 1).map((h) => {
                    const cur = parseClockTo12(m.time || m.kickoff);
                    return `<option value="${h}" ${h === cur.hour ? 'selected' : ''}>${h}</option>`;
                  }).join('')}
                </select>
                <select data-act="kickoff-minute" title="Minute">
                  ${Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0')).map((min) => {
                    const cur = parseClockTo12(m.time || m.kickoff);
                    return `<option value="${min}" ${min === cur.minute ? 'selected' : ''}>${min}</option>`;
                  }).join('')}
                </select>
                <select data-act="kickoff-period" title="AM or PM">
                  ${['AM', 'PM'].map((p) => {
                    const cur = parseClockTo12(m.time || m.kickoff);
                    return `<option value="${p}" ${p === cur.period ? 'selected' : ''}>${p}</option>`;
                  }).join('')}
                </select>
                <button class="secondary" data-act="save-kickoff" title="Saved as Asia/Yangon">Set Time (Yangon)</button>
              </div>
            </div>
          </article>`).join('') || '<div class="panel"><p class="muted">No MainLive matches yet. Add one above.</p></div>'}
      </div>`;

    const form = $('#mainlive-create-form');
    const streamsBox = $('#mainlive-streams');
    const defaultQualities = ['HD', 'SD', 'Full HD'];
    const addStreamRow = (name = 'HD', url = '', headers = {}) => {
      const row = document.createElement('div');
      row.className = 'ml-stream-edit';
      const ua = headers['User-Agent'] || headers.userAgent || '';
      const referer = headers.Referer || headers.referer || '';
      const cookie = headers.Cookie || headers.cookie || '';
      const origin = headers.Origin || headers.origin || '';
      row.innerHTML = `
        <div class="ml-stream-top">
          <label>Name
            <input name="streamName[]" value="${esc(name)}" placeholder="HD / SD" list="mainlive-quality-list" />
          </label>
          <label>m3u8
            <input name="streamUrl[]" value="${esc(url)}" placeholder="https://.../index.m3u8" />
          </label>
          <button type="button" class="danger" data-remove-stream>Remove</button>
        </div>
        <div class="grid-2">
          <label>User-Agent
            <input name="streamUa[]" value="${esc(ua)}" placeholder="Mozilla/5.0 ..." />
          </label>
          <label>Referer
            <input name="streamReferer[]" value="${esc(referer)}" placeholder="https://source.example/" />
          </label>
          <label>Origin
            <input name="streamOrigin[]" value="${esc(origin)}" placeholder="https://source.example" />
          </label>
          <label>Cookie
            <input name="streamCookie[]" value="${esc(cookie)}" placeholder="name=value; name2=value2" autocomplete="off" />
          </label>
        </div>
      `;
      row.querySelector('[data-remove-stream]').addEventListener('click', () => {
        row.remove();
      });
      streamsBox.appendChild(row);
    };
    if (!$('#mainlive-quality-list')) {
      const dl = document.createElement('datalist');
      dl.id = 'mainlive-quality-list';
      dl.innerHTML = defaultQualities.map((q) => `<option value="${q}"></option>`).join('');
      document.body.appendChild(dl);
    }
    addStreamRow('HD');
    $('#mainlive-add-stream').addEventListener('click', () => addStreamRow('SD'));
    mountMatchUrlEditor($('#mainlive-match-urls'), []);
    pageEl.querySelectorAll('.ml-card .ml-url-box').forEach((box) => {
      const id = box.closest('.ml-card')?.dataset.id;
      const match = state.mainlive.find((item) => item.matchId === id);
      mountMatchUrlEditor(box, mainLivePageUrls(match));
    });

    const fillLeagueIcon = () => {
      const name = String(form.league.value || '').trim().toLowerCase();
      const icon = leagueIconByName[name];
      if (icon) form.leagueIcon.value = icon;
    };
    form.league.addEventListener('change', fillLeagueIcon);
    form.league.addEventListener('blur', fillLeagueIcon);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const names = fd.getAll('streamName[]');
      const urls = fd.getAll('streamUrl[]');
      const uas = fd.getAll('streamUa[]');
      const referers = fd.getAll('streamReferer[]');
      const cookies = fd.getAll('streamCookie[]');
      const origins = fd.getAll('streamOrigin[]');
      const streams = [];
      for (let i = 0; i < Math.max(names.length, urls.length); i += 1) {
        const url = String(urls[i] || '').trim();
        if (!url) continue;
        const headers = {
          'User-Agent': String(uas[i] || '').trim(),
          Referer: String(referers[i] || '').trim(),
        };
        const cookie = String(cookies[i] || '').trim();
        if (cookie) headers.Cookie = cookie;
        const origin = String(origins[i] || '').trim();
        if (origin) headers.Origin = origin;
        streams.push({
          name: String(names[i] || 'HD').trim() || 'HD',
          url,
          headers,
        });
      }
      try {
        const created = await api('/mainlive', {
          method: 'POST',
          body: JSON.stringify({
            league: fd.get('league'),
            leagueIcon: fd.get('leagueIcon'),
            homeTeam: fd.get('homeTeam'),
            awayTeam: fd.get('awayTeam'),
            homeLogo: fd.get('homeLogo'),
            awayLogo: fd.get('awayLogo'),
            date: fd.get('date'),
            time: time12FromFields(fd.get('timeHour'), fd.get('timeMinute'), fd.get('timePeriod')),
            status: fd.get('status'),
            matchUrls: readMatchUrls($('#mainlive-match-urls')),
            embed: fd.get('embed'),
            streams,
          }),
        });
        const t = formatClock12(
          created?.match?.time ||
            time12FromFields(fd.get('timeHour'), fd.get('timeMinute'), fd.get('timePeriod'))
        );
        toastMainLive(
          created,
          `MainLive created · kickoff ${t} Asia/Yangon · ${streams.length} stream(s)`
        );
        renderMainLive();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    pageEl.querySelectorAll('.ml-card').forEach((tr) => {
      const id = tr.dataset.id;
      tr.querySelectorAll('[data-act="toggle"]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const field = btn.dataset.field;
          const m = state.mainlive.find((x) => x.matchId === id);
          try {
            await api(`/mainlive/${encodeURIComponent(id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ [field]: !Boolean(m[field]) }),
            });
            toast(`Updated ${field}`);
            renderMainLive();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      });
      tr.querySelector('[data-act="streams"]')?.addEventListener('click', async () => {
        await manageMainLiveStreams(id);
      });
      tr.querySelector('[data-act="clear-stream-url"]')?.addEventListener('click', async () => {
        if (!confirm('Delete all stream URL(s) for this MainLive match?')) return;
        try {
          const cleared = await api(`/mainlive/${encodeURIComponent(id)}/stream-url`, { method: 'DELETE' });
          toastMainLive(cleared, 'Stream URL deleted · mainlive.json published');
          renderMainLive();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      tr.querySelector('[data-act="save-match-url"]')?.addEventListener('click', async () => {
        const matchUrls = readMatchUrls(tr.querySelector('.ml-url-box'));
        if (!matchUrls.length) return toast('Enter a match page URL', 'error');
        try {
          toast('Saving match URLs…');
          const result = await api(`/mainlive/${encodeURIComponent(id)}/match-url`, {
            method: 'POST',
            body: JSON.stringify(matchUrlSaveBody(matchUrls)),
          });
          toastMainLive(result, mainLiveExtractToast(result));
          renderMainLive();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      tr.querySelector('[data-act="save-embed"]')?.addEventListener('click', async () => {
        try {
          const embed = tr.querySelector('[data-act="embed"]')?.value || '';
          const saved = await api(`/mainlive/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ embed }),
          });
          toastMainLive(saved, 'Embed saved · mainlive.json published');
          renderMainLive();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      tr.querySelector('[data-act="status"]')?.addEventListener('change', async (e) => {
        try {
          const result = await api(`/mainlive/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ status: e.target.value }),
          });
          toast(result?.removed ? 'Match ended and removed from MainLive' : 'Status updated · manual');
          renderMainLive();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      tr.querySelector('[data-act="auto-status"]')?.addEventListener('change', async (e) => {
        const autoOn = Boolean(e.target.checked);
        try {
          await api(`/mainlive/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ statusLocked: !autoOn }),
          });
          toast(autoOn ? 'Auto status on' : 'Manual status on');
          renderMainLive();
        } catch (err) {
          e.target.checked = !autoOn;
          toast(err.message, 'error');
        }
      });
      tr.querySelector('[data-act="save-kickoff"]')?.addEventListener('click', async () => {
        const date = tr.querySelector('[data-act="kickoff-date"]')?.value;
        const time = time12FromFields(
          tr.querySelector('[data-act="kickoff-hour"]')?.value,
          tr.querySelector('[data-act="kickoff-minute"]')?.value,
          tr.querySelector('[data-act="kickoff-period"]')?.value
        );
        if (!date || !time) return toast('Pick date, time, and AM/PM', 'error');
        try {
          await api(`/mainlive/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ date, time }),
          });
          toast('Kickoff updated (Asia/Yangon)');
          renderMainLive();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      tr.querySelector('[data-act="delete"]')?.addEventListener('click', async () => {
        if (!confirm('Delete this MainLive match from mainlive.json?')) return;
        try {
          await api(`/mainlive/${encodeURIComponent(id)}`, { method: 'DELETE' });
          toast('MainLive match deleted');
          renderMainLive();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });
  }

  async function manageMainLiveStreams(matchId) {
    const m = state.mainlive.find((x) => x.matchId === matchId);
    if (!m) return;
    const cookieOf = (s) =>
      s?.headers?.Cookie ||
      s?.headers?.cookie ||
      s?.streamHeaders?.Cookie ||
      s?.streamHeaders?.cookie ||
      '';
    let streams = (m.streams || []).map((s) => ({
      id: s.id,
      name: s.name || s.quality || 'HD',
      url: s.url || '',
      headers: {
        'User-Agent': s.headers?.['User-Agent'] || s.streamHeaders?.['User-Agent'] || '',
        Referer: s.headers?.Referer || s.streamHeaders?.Referer || '',
        ...(cookieOf(s) ? { Cookie: cookieOf(s) } : {}),
        ...(s.headers?.Origin || s.streamHeaders?.Origin
          ? { Origin: s.headers?.Origin || s.streamHeaders?.Origin }
          : {}),
      },
      active: s.active !== false,
      type: s.type || 'm3u8',
    }));
    const overlay = document.createElement('div');
    overlay.className = 'modal-wrap';
    const card = document.createElement('div');
    card.className = 'panel ml-dialog';

    const syncFromDom = () => {
      const rows = [...card.querySelectorAll('#ml-stream-list [data-i]')];
      streams = rows.map((row) => {
        const i = Number(row.dataset.i);
        const prev = streams[i] || {};
        const headers = {
          'User-Agent': row.querySelector('[data-ua]')?.value.trim() || '',
          Referer: row.querySelector('[data-referer]')?.value.trim() || '',
        };
        const cookie = row.querySelector('[data-cookie]')?.value.trim() || '';
        if (cookie) headers.Cookie = cookie;
        const origin = row.querySelector('[data-origin]')?.value.trim() || '';
        if (origin) headers.Origin = origin;
        return {
          id: prev.id,
          name: row.querySelector('[data-name]').value.trim() || 'HD',
          url: row.querySelector('[data-url]').value.trim(),
          headers,
          active: prev.active !== false,
          type: prev.type || 'm3u8',
        };
      });
    };

    const renderList = () => {
      card.innerHTML = `
        <h3>Streams · ${esc(m.homeTeam)} vs ${esc(m.awayTeam)}</h3>
        <p class="muted" style="margin-top:0">Each stream saves m3u8, User-Agent, Referer, Origin, and Cookie.</p>
        <div id="ml-stream-list">
          ${streams.map((s, i) => `
            <div class="ml-stream-edit" data-i="${i}">
              <div class="ml-stream-top">
                <label>Name<input data-name value="${esc(s.name || 'HD')}" list="mainlive-quality-list" /></label>
                <label>m3u8<input data-url value="${esc(s.url || '')}" placeholder="https://.../index.m3u8" /></label>
                <button type="button" class="danger" data-del>Remove</button>
              </div>
              <div class="grid-2">
                <label>User-Agent<input data-ua value="${esc(s.headers?.['User-Agent'] || '')}" placeholder="Mozilla/5.0 ..." /></label>
                <label>Referer<input data-referer value="${esc(s.headers?.Referer || '')}" placeholder="https://source.example/" /></label>
                <label>Origin<input data-origin value="${esc(s.headers?.Origin || '')}" placeholder="https://source.example" /></label>
                <label>Cookie<input data-cookie value="${esc(s.headers?.Cookie || '')}" placeholder="name=value; name2=value2" autocomplete="off" /></label>
              </div>
            </div>
          `).join('') || '<p class="muted">No streams yet.</p>'}
        </div>
        <div class="row" style="gap:8px;margin-top:12px">
          <button type="button" class="secondary" id="ml-add">+ Add</button>
          <button type="button" id="ml-save">Save & publish</button>
          <button type="button" class="ghost" id="ml-close">Close</button>
        </div>
      `;
      card.querySelectorAll('[data-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          syncFromDom();
          const i = Number(btn.closest('[data-i]').dataset.i);
          streams.splice(i, 1);
          renderList();
        });
      });
      card.querySelector('#ml-add')?.addEventListener('click', () => {
        syncFromDom();
        streams.push({
          name: 'SD',
          url: '',
          headers: { 'User-Agent': '', Referer: '' },
        });
        renderList();
      });
      card.querySelector('#ml-close')?.addEventListener('click', () => overlay.remove());
      card.querySelector('#ml-save')?.addEventListener('click', async () => {
        syncFromDom();
        const next = streams.filter((s) => s.url);
        try {
          await api(`/mainlive/${encodeURIComponent(matchId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ streams: next }),
          });
          toast(`Saved ${next.length} stream(s)`);
          overlay.remove();
          renderMainLive();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    };
    renderList();
    overlay.appendChild(card);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) overlay.remove();
    });
    document.body.appendChild(overlay);
  }

  async function renderMatches(arg) {
    const focusId = arg && typeof arg === 'object' ? arg.focusId || null : null;
    const alreadyHere =
      ($('#page-title')?.textContent || '') === 'Match (admin-match.json)';
    const keepScroll = alreadyHere && Boolean(pageEl.querySelector('table'));
    const scrollY = keepScroll ? window.scrollY : 0;
    const tableScroll = keepScroll
      ? pageEl.querySelector('.table-wrap')?.scrollTop || 0
      : 0;
    if (alreadyHere) syncMatchUrlPendingFromDom();
    setTitle('Match (admin-match.json)');
    const [matchData, sourceData] = await Promise.all([
      api('/matches'),
      api('/sources').catch(() => ({ sources: [], config: null })),
    ]);
    state.matches = matchData.matches || [];
    const sourceNames = matchStreamSourceNames(sourceData.config);

    pageEl.innerHTML = `
      <div class="panel">
        <p class="muted">Live <code>admin-match.json</code> feed (${esc(String(matchData.matchCount ?? state.matches.length))} matches) · generated ${esc(matchData.generatedAt || '—')} · ${esc(matchData.timezone || 'Asia/Yangon')}</p>
        <p class="muted">Fixtures come from FotMob, then ESPN, then Socolive only when both official sources list none. Each row shows that source. Add a Match URL on a row, or use Manual Streams for m3u8.</p>
        <div class="row" style="margin-top:8px;flex-wrap:wrap;gap:8px">
          <button type="button" id="btn-save-all-urls" disabled>Save All URLs (0)</button>
          <span class="muted" id="save-all-urls-status">No pending Match URLs</span>
        </div>
      </div>
      <div class="panel">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Match</th><th>League</th><th>Kickoff</th><th>Status</th><th>Match URL</th><th>Stream</th><th>Streams</th><th>Flags</th><th>Actions</th>
              </tr>
            </thead>
            <tbody>
              ${state.matches.map((m) => {
                const pending = state.matchUrlPending[m.matchId] || null;
                const pendingSource = pending?.source || '';
                const pendingUrl = pending?.url || '';
                const rowSourceOpts = [...sourceNames, OTHER_MATCH_URL_SOURCE]
                  .map((name) => `<option value="${esc(name)}" ${pendingSource === name ? 'selected' : ''}>${esc(matchUrlSourceLabel(name))}</option>`)
                  .join('');
                return `
                <tr data-id="${esc(m.matchId)}">
                  <td>
                    <strong>${esc(m.homeTeam)} vs ${esc(m.awayTeam)}</strong>
                    <div class="muted" style="font-size:0.75rem">${esc(m.matchId)}${m.isManual || m.manual ? ' · manual' : ''}${m.source ? ` · <span class="badge ${esc(String(m.source).toLowerCase())}">${esc(m.source)}</span>` : ''}</div>
                  </td>
                  <td>${esc(m.league || '')}${m.leagueIcon ? `<div><img src="${esc(m.leagueIcon)}" alt="" style="height:18px;margin-top:4px" /></div>` : ''}</td>
                  <td>${esc(m.date || '')} ${esc(m.time || '')}</td>
                  <td><span class="badge ${m.status === 'LIVE' ? 'live' : m.status === 'PREPARING_STREAM' ? 'preparing' : ''}">${esc(m.status || '')}</span></td>
                  <td>
                    <div>${esc(m.matchUrlStatus || '—')}
                      ${m.adminManual?.matchUrl
                        ? ' <span class="badge manual">MANUAL Match URL</span>'
                        : m.matchUrl
                          ? ' <span class="badge">AUTO Match URL</span>'
                          : ''}
                      ${m.adminManual?.streamUrl ? ' <span class="badge manual">MANUAL Stream</span>' : ''}
                      <span class="badge preparing" data-pending-url hidden></span>
                    </div>
                    ${m.matchUrl ? `<div class="muted" style="font-size:0.75rem;word-break:break-all">${esc(m.matchUrl)}</div>` : ''}
                    ${(m.override?.manualMatchUrls || []).map((u) => `
                      <div class="muted" style="font-size:0.72rem;margin-top:4px">
                        <span class="badge manual">${esc(u.source)}</span>
                        <span style="word-break:break-all">${esc(u.url)}</span>
                        <button class="secondary" style="padding:2px 6px;font-size:0.7rem;margin-left:4px" data-act="del-match-url" data-source="${esc(u.source)}">×</button>
                      </div>`).join('')}
                    <div class="row" style="margin-top:6px;flex-wrap:wrap;gap:4px">
                      <select data-act="match-url-source" style="width:auto;min-width:88px">
                        ${rowSourceOpts}
                      </select>
                      <input data-act="match-url" type="text" placeholder="https://... match page URL" value="${esc(pendingUrl)}" style="flex:1;min-width:140px" />
                      <button class="secondary" data-act="save-match-url" title="Save page URL — scraper will extract m3u8">Add URL</button>
                    </div>
                  </td>
                  <td>
                    <div>${esc(m.streamStatus || '—')}</div>
                    ${m.streamUrl || (m.streams || []).length
                      ? `<div class="muted" style="font-size:0.72rem;word-break:break-all;max-width:220px">${esc(m.streamUrl || (m.streams[0] && m.streams[0].url) || '')}</div>
                         <button type="button" class="danger" style="padding:2px 6px;font-size:0.7rem;margin-top:4px" data-act="clear-stream-url">Delete stream URL</button>`
                      : ''}
                  </td>
                  <td>${(m.streams || []).length}</td>
                  <td>
                    ${m.pinned ? '<span class="badge">PIN</span>' : ''}
                    ${m.featured ? '<span class="badge">FEAT</span>' : ''}
                    ${m.hidden || m.override?.hidden ? '<span class="badge off">HIDDEN</span>' : ''}
                  </td>
                  <td>
                    <div class="row">
                      <button class="secondary" data-act="toggle" data-field="pinned">${m.pinned ? 'Unpin' : 'Pin'}</button>
                      <button class="secondary" data-act="toggle" data-field="featured">${m.featured ? 'Unfeature' : 'Feature'}</button>
                      <button class="secondary" data-act="toggle" data-field="hidden">${m.override?.hidden || m.hidden ? 'Show' : 'Hide'}</button>
                      <select data-act="status">
                        ${['Scheduled', 'LIVE', 'END', 'PREPARING_STREAM'].map((s) => `<option ${m.status === s ? 'selected' : ''}>${s}</option>`).join('')}
                      </select>
                      <input data-act="kickoff" type="datetime-local" style="width:auto" title="Asia/Yangon wall clock" />
                      <button class="secondary" data-act="save-kickoff" title="Saved as Asia/Yangon">Set Time (Yangon)</button>
                      <button class="danger" data-act="delete">${m.isManual || m.manual ? 'Delete' : 'Hide'}</button>
                    </div>
                  </td>
                </tr>`;
              }).join('') || '<tr><td colspan="9" class="muted">No matches yet. Run the scraper.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>`;

    if (keepScroll) {
      const restore = () => {
        window.scrollTo(0, scrollY);
        const wrap = pageEl.querySelector('.table-wrap');
        if (wrap) wrap.scrollTop = tableScroll;
        if (focusId) {
          const row = pageEl.querySelector(
            `tr[data-id="${CSS.escape(focusId)}"]`
          );
          row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      };
      requestAnimationFrame(() => requestAnimationFrame(restore));
    }

    pageEl.querySelectorAll('tr[data-id]').forEach((tr) => {
      const id = tr.dataset.id;
      tr.querySelectorAll('[data-act="toggle"]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const field = btn.dataset.field;
          const m = state.matches.find((x) => x.matchId === id);
          const current = field === 'hidden' ? Boolean(m.override?.hidden || m.hidden) : Boolean(m[field]);
          try {
            await api(`/matches/${encodeURIComponent(id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ [field]: !current }),
            });
            toast(`Updated ${field}`);
            renderMatches();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      });
      tr.querySelector('[data-act="status"]')?.addEventListener('change', async (e) => {
        try {
          await api(`/matches/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ status: e.target.value }),
          });
          toast('Status updated');
          renderMatches();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      tr.querySelector('[data-act="save-kickoff"]')?.addEventListener('click', async () => {
        const val = tr.querySelector('[data-act="kickoff"]').value;
        if (!val) return toast('Pick a kickoff time', 'error');
        const parts = yangonDateTimeLocalParts(val);
        if (!parts) return toast('Invalid date/time', 'error');
        try {
          await api(`/matches/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ date: parts.date, time: parts.time }),
          });
          toast('Kickoff updated (Asia/Yangon)');
          renderMatches();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      tr.querySelector('[data-act="delete"]')?.addEventListener('click', async () => {
        if (!confirm('Remove this match from the public feed?')) return;
        try {
          await api(`/matches/${encodeURIComponent(id)}`, { method: 'DELETE' });
          toast('Match removed');
          renderMatches();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      const syncPending = () => {
        const source = tr.querySelector('[data-act="match-url-source"]')?.value || '';
        const url = tr.querySelector('[data-act="match-url"]')?.value || '';
        if (!String(url).trim()) delete state.matchUrlPending[id];
        else state.matchUrlPending[id] = { source, url };
        updateSaveAllUrlsButton();
      };
      tr.querySelector('[data-act="match-url"]')?.addEventListener('input', syncPending);
      tr.querySelector('[data-act="match-url-source"]')?.addEventListener('change', syncPending);
      tr.querySelector('[data-act="save-match-url"]')?.addEventListener('click', async () => {
        const source = tr.querySelector('[data-act="match-url-source"]')?.value;
        const matchUrl = normalizePageUrl(tr.querySelector('[data-act="match-url"]')?.value);
        if (!source) return toast('Select a source', 'error');
        if (!matchUrl) return toast('Enter a match page URL', 'error');
        try {
          const result = await api(`/matches/${encodeURIComponent(id)}/match-url`, {
            method: 'POST',
            body: JSON.stringify({ source, matchUrl }),
          });
          delete state.matchUrlPending[id];
          const savedInput = tr.querySelector('[data-act="match-url"]');
          if (savedInput) savedInput.value = '';
          if (result?.extractionQueued) {
            toast('Match URL saved · extracting m3u8 from this page');
          } else if (result?.extractionEligible === false) {
            toast(`Match URL saved · m3u8 extract waits until −${result?.extractLeadMinutes || 45} min`);
          } else {
            toast('Match URL saved');
          }
          renderMatches({ focusId: id });
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      tr.querySelectorAll('[data-act="del-match-url"]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const source = btn.dataset.source;
          if (!confirm(`Remove manual match URL for ${source}?`)) return;
          try {
            await api(
              `/matches/${encodeURIComponent(id)}/match-url/${encodeURIComponent(source)}`,
              { method: 'DELETE' }
            );
            toast('Manual match URL removed');
            renderMatches();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      });
      tr.querySelector('[data-act="clear-stream-url"]')?.addEventListener('click', async () => {
        if (!confirm('Delete stream URL(s) for this match (SecondLive / matches.json)?')) return;
        try {
          await api(`/matches/${encodeURIComponent(id)}/stream-url`, { method: 'DELETE' });
          toast('Stream URL deleted · matches.json published');
          renderMatches({ focusId: id });
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });

    $('#btn-save-all-urls')?.addEventListener('click', async () => {
      syncMatchUrlPendingFromDom();
      const { valid, invalid } = collectPendingMatchUrls();
      if (!valid.length) {
        updateSaveAllUrlsButton();
        return toast(
          invalid.length
            ? 'No valid pending Match URLs to save'
            : 'No pending Match URLs to save',
          'error'
        );
      }
      if (state.matchUrlSavingAll) return;
      state.matchUrlSavingAll = true;
      updateSaveAllUrlsButton();
      try {
        const result = await api('/matches/match-urls', {
          method: 'POST',
          body: JSON.stringify({ matches: valid }),
        });
        const savedIds = new Set(
          (result.results || []).filter((row) => row.ok).map((row) => row.matchId)
        );
        for (const matchId of savedIds) {
          delete state.matchUrlPending[matchId];
          const savedInput = pageEl.querySelector(
            `tr[data-id="${CSS.escape(matchId)}"] [data-act="match-url"]`
          );
          if (savedInput) savedInput.value = '';
        }
        const failed = Number(result.failed || 0);
        const saved = Number(result.saved || 0);
        const skipped = Number(result.skipped || 0);
        if (saved && !failed) {
          toast(`Saved ${saved} Match URL${saved === 1 ? '' : 's'}${skipped ? ` · skipped ${skipped}` : ''}`);
        } else if (saved) {
          toast(`Saved ${saved} · failed ${failed}. Failed URLs are still pending.`, 'error');
        } else {
          toast(result.error || 'No Match URLs were saved', 'error');
        }
        await renderMatches();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        state.matchUrlSavingAll = false;
        updateSaveAllUrlsButton();
      }
    });
    updateSaveAllUrlsButton();
  }


  async function renderStreams() {
    setTitle('Manual Streams');
    const data = await api('/matches');
    state.matches = data.matches || [];
    const options = state.matches
      .map((m) => `<option value="${esc(m.matchId)}">${esc(m.homeTeam)} vs ${esc(m.awayTeam)} · ${esc(m.league || '')}</option>`)
      .join('');

    pageEl.innerHTML = `
      <div class="panel">
        <h3>Add Manual Stream (highest priority)</h3>
        <form id="manual-form" class="grid-2">
          <label>Match<select name="matchId" required>${options || '<option value="">No matches</option>'}</select></label>
          <label>Stream name / Quality<input name="quality" value="HD" placeholder="HD / Link 1 / Full HD" /></label>
          <label style="grid-column:1/-1">m3u8 URL<input name="url" required placeholder="https://.../index.m3u8" /></label>
          <label>User-Agent<input name="userAgent" placeholder="Mozilla/5.0 ..." /></label>
          <label>Referer<input name="referer" placeholder="https://source.example/" /></label>
          <label>Origin (optional)<input name="playbackOrigin" data-playback-origin placeholder="https://source.example" /></label>
          <label style="grid-column:1/-1">Cookie<input name="cookie" placeholder="name=value; name2=value2" autocomplete="off" /></label>
          <label>Active<select name="active"><option value="true">Enabled</option><option value="false">Disabled</option></select></label>
          <div style="grid-column:1/-1"><button type="submit">Save Manual Stream</button></div>
        </form>
      </div>
      <div class="panel" id="manual-list"><p class="muted">Select a match to view its manual streams…</p></div>`;

    const form = $('#manual-form');
    const matchSelect = form.matchId;
    const loadList = async () => {
      const id = matchSelect.value;
      if (!id) return;
      const res = await api(`/matches/${encodeURIComponent(id)}/streams`);
      const list = res.manualStreams || [];
      $('#manual-list').innerHTML = `
        <h3>Manual streams for selected match</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Quality</th><th>URL</th><th>Active</th><th></th></tr></thead>
            <tbody>
              ${list.map((s) => `
                <tr>
                  <td><span class="badge manual">${esc(s.name || s.quality)}</span></td>
                  <td style="max-width:360px;word-break:break-all">${esc(s.url)}</td>
                  <td>${s.active !== false ? 'Yes' : 'No'}</td>
                  <td class="row">
                    <button class="secondary" data-toggle="${esc(s.id)}" data-active="${s.active !== false}">${s.active !== false ? 'Disable' : 'Enable'}</button>
                    <button class="danger" data-del="${esc(s.id)}">Delete</button>
                  </td>
                </tr>`).join('') || '<tr><td colspan="4" class="muted">No manual streams</td></tr>'}
            </tbody>
          </table>
        </div>`;

      $('#manual-list').querySelectorAll('[data-del]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await api(`/matches/${encodeURIComponent(id)}/streams/${btn.dataset.del}`, { method: 'DELETE' });
          toast('Stream removed');
          loadList();
        });
      });
      $('#manual-list').querySelectorAll('[data-toggle]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const active = btn.dataset.active === 'true';
          await api(`/matches/${encodeURIComponent(id)}/streams/${btn.dataset.toggle}`, {
            method: 'PATCH',
            body: JSON.stringify({ active: !active }),
          });
          toast('Stream updated');
          loadList();
        });
      });
    };

    matchSelect.addEventListener('change', () => loadList().catch((e) => toast(e.message, 'error')));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      try {
        await api(`/matches/${encodeURIComponent(fd.get('matchId'))}/streams`, {
          method: 'POST',
          body: JSON.stringify({
            url: fd.get('url'),
            quality: fd.get('quality'),
            name: fd.get('quality'),
            userAgent: fd.get('userAgent'),
            referer: fd.get('referer'),
            cookie: fd.get('cookie'),
            origin: String(
              form.querySelector('[data-playback-origin]')?.value || fd.get('playbackOrigin') || ''
            ).trim(),
            active: fd.get('active') === 'true',
          }),
        }).then((res) => {
          const gh = res.published?.github;
          if (gh?.uploaded) {
            toast('Manual stream saved · uploaded to GitHub');
          } else if (gh?.reason === 'github_error' || res.published?.warning) {
            toast(
              `Saved locally, but GitHub upload failed: ${gh?.error || res.published?.warning}. Fix GITHUB_TOKEN Contents: Read and write`,
              'error'
            );
          } else {
            toast(`Manual stream saved locally · GitHub: ${gh?.reason || 'skipped'}`);
          }
        });
        form.url.value = '';
        loadList();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    if (matchSelect.value) loadList().catch(() => {});
  }

  const FEED_TABS = [
    { key: 'highlight1', label: 'Highlight 1', file: 'highlight1.json', scraper: '/pipeline/highlights' },
    { key: 'highlight2', label: 'Highlight 2', file: 'highlight2.json', scraper: '/pipeline/highlights' },
    { key: 'news', label: 'News', file: 'news.json', scraper: '/pipeline/news' },
    { key: 'results', label: 'Results', file: 'results.json', scraper: '/pipeline/results' },
  ];

  function resultsSourceForm(source) {
    const page = source?.paths?.page || (source?.domains || [])[0] || 'https://socolivezcq.tv/kqbd/';
    const apiUrl = source?.paths?.api || 'https://fb-api.apiscoreflow.com/football/match/recent/';
    const card = (source?.selectors?.card || ['.as-match']).join(', ');
    const href = (source?.attrs?.href || ['href', 'data-href']).join(', ');
    const attributes = (source?.attrs?.src || ['src', 'data-src']).join(', ');
    const logoUrl = source?.logoUrl || 'https://imgts.sportpulseapiz.com/football/team/{id}/image/small';
    return `
      <form id="results-source-form" class="grid-2" style="margin-bottom:16px">
        <label style="grid-column:1/-1">Website URL
          <input name="website" value="${esc(page)}" required />
        </label>
        <label style="grid-column:1/-1">Class name
          <input name="className" value="${esc(card)}" placeholder=".as-match, .score-row" />
        </label>
        <label>Href
          <input name="href" value="${esc(href)}" placeholder="href, data-href" />
        </label>
        <label>Attributes
          <input name="attributes" value="${esc(attributes)}" placeholder="src, data-src" />
        </label>
        <label style="grid-column:1/-1">Data API
          <input name="api" value="${esc(apiUrl)}" required />
        </label>
        <label style="grid-column:1/-1">Logo URL
          <input name="logoUrl" value="${esc(logoUrl)}" placeholder="https://cdn.example/team/{id}.png" />
        </label>
        <div style="grid-column:1/-1" class="row">
          <button type="submit">Save results source</button>
        </div>
        <p class="muted" style="grid-column:1/-1">Separate class names, href names, and attributes with commas. <code>{id}</code> in the logo URL is the team id from the score feed. The next results run uses these settings.</p>
      </form>`;
  }

  async function renderFeeds() {
    setTitle('Delivery Feeds');
    const active = state.feedTab || 'highlight1';
    const [res, sourcesRes] = await Promise.all([
      api(`/feeds/${encodeURIComponent(active)}`),
      active === 'results' ? api('/sources') : Promise.resolve(null),
    ]);
    const tab = FEED_TABS.find((t) => t.key === active) || FEED_TABS[0];
    const jsonText = res.data != null ? JSON.stringify(res.data, null, 2) : '{\n}';
    const summary = res.summary || {};

    pageEl.innerHTML = `
      <div class="panel">
        <p class="muted">Edit and publish <code>${esc(tab.file)}</code> when scraping fails. Changes are saved locally and uploaded to GitHub.</p>
        ${active === 'results' ? `
          <h3>Results source</h3>
          ${resultsSourceForm((sourcesRes?.config?.sources || []).find((s) => s.name === 'results'))}
        ` : ''}
        <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:12px">
          ${FEED_TABS.map((t) => `
            <button class="${t.key === active ? '' : 'secondary'}" data-feed-tab="${esc(t.key)}">${esc(t.label)}</button>
          `).join('')}
        </div>
        <div class="row" style="justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:8px">
          <div class="muted">
            Items: <strong>${esc(String(summary.count ?? 0))}</strong>
            ${summary.scraped_at ? ` · scraped ${esc(summary.scraped_at)}` : ''}
          </div>
          <div class="row" style="flex-wrap:wrap;gap:6px">
            <button type="button" class="secondary" id="feed-select-all">Select all</button>
            <button type="button" class="secondary" id="feed-copy">Copy</button>
            <button type="button" class="secondary" id="feed-paste-all">Paste all</button>
            <button type="button" class="secondary" id="feed-clear">Clear</button>
            <button type="button" class="secondary" id="feed-reload">Reload</button>
            <button type="button" class="secondary" id="feed-run-scraper">Run Scraper</button>
            <button type="button" id="feed-save">Save & Publish</button>
          </div>
        </div>
        <textarea id="feed-json" spellcheck="false" style="width:100%;min-height:420px;font-family:ui-monospace,monospace;font-size:0.82rem;line-height:1.4;padding:12px;border-radius:8px;border:1px solid var(--border);background:var(--panel);color:inherit"></textarea>
        <p class="muted" style="margin-top:8px">
          ${active === 'results'
            ? 'Paste the full results object with a <code>results</code> array.'
            : active === 'news'
              ? 'Paste the full news object with an <code>articles</code> array, or just the articles array.'
              : 'Paste the full highlight object with a <code>highlights</code> array, or just the highlights array.'}
        </p>
      </div>`;

    $('#feed-json').value = jsonText;

    const resultsForm = $('#results-source-form');
    if (resultsForm) {
      resultsForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const fd = new FormData(resultsForm);
        const split = (name) => String(fd.get(name) || '').split(',').map((item) => item.trim()).filter(Boolean);
        const website = String(fd.get('website') || '').trim();
        const apiUrl = String(fd.get('api') || '').trim();
        try {
          await api('/sources/results/config', {
            method: 'PATCH',
            body: JSON.stringify({
              name: 'results',
              type: 'results',
              enabled: true,
              domains: [website],
              paths: { page: website, api: apiUrl },
              selectors: { card: split('className') },
              attrs: { href: split('href'), src: split('attributes') },
              logoUrl: String(fd.get('logoUrl') || '').trim(),
            }),
          });
          toast('Results source saved');
          renderFeeds();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    }

    const feedEditor = $('#feed-json');
    const emptyTemplate = '{\n}';

    $('#feed-select-all').addEventListener('click', () => {
      feedEditor.focus();
      feedEditor.select();
    });
    $('#feed-copy').addEventListener('click', async () => {
      try {
        const text = feedEditor.value;
        if (!text) return toast('Nothing to copy', 'error');
        await navigator.clipboard.writeText(text);
        toast('Copied to clipboard');
      } catch {
        feedEditor.select();
        document.execCommand('copy');
        toast('Copied');
      }
    });
    $('#feed-paste-all').addEventListener('click', async () => {
      try {
        const text = await navigator.clipboard.readText();
        if (!text?.trim()) return toast('Clipboard is empty', 'error');
        feedEditor.value = text.trim();
        toast('Replaced all JSON from clipboard');
      } catch {
        toast('Allow clipboard access to paste', 'error');
      }
    });
    $('#feed-clear').addEventListener('click', () => {
      if (feedEditor.value.trim() && !confirm('Clear all JSON? Paste new data then Save & Publish.')) return;
      feedEditor.value = emptyTemplate;
      feedEditor.focus();
      toast('Editor cleared — paste new JSON');
    });

    pageEl.querySelectorAll('[data-feed-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.feedTab = btn.dataset.feedTab;
        renderFeeds();
      });
    });

    $('#feed-reload').addEventListener('click', () => renderFeeds());

    $('#feed-run-scraper').addEventListener('click', async () => {
      const btn = $('#feed-run-scraper');
      try {
        btn.disabled = true;
        toast(`${tab.label} scraper started…`);
        const result = await api(tab.scraper, {
          method: 'POST',
          body: JSON.stringify({ force: true }),
        });
        if (result.github?.uploaded) {
          toast(`${tab.label} scraper OK · uploaded to GitHub`);
        } else {
          toast(`${tab.label} scraper finished · ${result.reason || 'done'}`);
        }
        renderFeeds();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    $('#feed-save').addEventListener('click', async () => {
      const btn = $('#feed-save');
      let payload;
      try {
        payload = JSON.parse($('#feed-json').value);
      } catch {
        return toast('Invalid JSON — fix syntax errors first', 'error');
      }
      try {
        btn.disabled = true;
        const result = await api(`/feeds/${encodeURIComponent(active)}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        const gh = result.github;
        if (gh?.uploaded) {
          toast(`${tab.label} saved · uploaded to GitHub`);
        } else if (gh?.reason === 'github_error' || result.warning) {
          toast(`Saved locally, GitHub failed: ${gh?.error || result.warning}`, 'error');
        } else {
          toast(`${tab.label} saved · GitHub: ${gh?.reason || 'unchanged'}`);
        }
        renderFeeds();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  }

  function openNewsNotificationDialog(article) {
    const existing = document.getElementById('news-notify-modal');
    if (existing) existing.remove();
    const overlay = document.createElement('div');
    overlay.id = 'news-notify-modal';
    overlay.className = 'modal-wrap';
    const duplicateWarning = article.autoSent || article.manualSent
      ? `<p class="error">This article already has a notification. Auto: ${esc(article.autoStatus)}. Manual: ${esc(article.manualStatus)}. Confirm before sending again.</p>
         <label><input id="news-notify-confirm-dup" type="checkbox" /> I confirm sending another notification for this article</label>`
      : '';
    overlay.innerHTML = `
      <form id="news-notify-form" class="login-card">
        <h2>Send Notification</h2>
        <p class="muted">Published article ${esc(article.id)}</p>
        ${duplicateWarning}
        <label>Title<input name="title" maxlength="120" value="${esc(article.defaultTitle || article.title || '')}" required /></label>
        <label>Message<textarea name="message" rows="4" maxlength="180" required>${esc(article.defaultMessage || article.summary || '')}</textarea></label>
        <button type="submit" id="news-notify-send">Send Notification</button>
        <button type="button" id="news-notify-cancel" class="ghost">Cancel</button>
        <p id="news-notify-error" class="error"></p>
      </form>`;
    document.body.appendChild(overlay);

    const close = () => overlay.remove();
    overlay.querySelector('#news-notify-cancel').addEventListener('click', close);
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) close();
    });

    overlay.querySelector('#news-notify-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const sendBtn = overlay.querySelector('#news-notify-send');
      const errorEl = overlay.querySelector('#news-notify-error');
      const confirmDup = overlay.querySelector('#news-notify-confirm-dup');
      if ((article.autoSent || article.manualSent) && !confirmDup?.checked) {
        errorEl.textContent = 'Confirm the duplicate warning before sending.';
        return;
      }
      if (!window.confirm('Send this news notification now?')) return;
      const fd = new FormData(event.target);
      sendBtn.disabled = true;
      sendBtn.textContent = 'Sending…';
      errorEl.textContent = '';
      const idempotencyKey = overlay.dataset.idempotencyKey || (overlay.dataset.idempotencyKey = crypto.randomUUID());
      try {
        await api(`/news/${encodeURIComponent(article.id)}/notify`, {
          method: 'POST',
          headers: { 'Idempotency-Key': idempotencyKey },
          body: JSON.stringify({
            title: fd.get('title'),
            message: fd.get('message'),
            confirmDuplicate: Boolean(article.autoSent || article.manualSent),
            idempotencyKey,
          }),
        });
        toast('News notification sent');
        close();
        renderNews();
      } catch (err) {
        errorEl.textContent = err.message;
        toast(err.message, 'error');
        sendBtn.disabled = false;
        sendBtn.textContent = 'Send Notification';
      }
    });
  }

  async function renderNews() {
    setTitle('News');
    const data = await api('/news');
    const openai = data.openai || {};
    const feed = data.feed || {};
    const collected = data.collected || [];
    const manuals = data.manual || [];
    const published = data.published || [];
    const notificationHistory = data.notificationHistory || [];
    const openaiLabel = openai.usable
      ? 'OpenAI rewrite is available'
      : openai.configured
        ? 'OpenAI key is set, rewrite is off'
        : 'OpenAI key is missing';

    pageEl.innerHTML = `
      <div class="panel">
        <h3>Manual news fallback</h3>
        <p class="muted">Use this page when the OpenAI key is missing, rewrite fails, or you need to publish Burmese news by hand. Saved items are written to local <code>news.json</code> and kept when the News Agent runs.</p>
        <div class="cards">
          ${card('OpenAI', openaiLabel)}
          ${card('Rewrite', openai.rewriteEnabled ? 'on' : 'off')}
          ${card('Feed count', feed.count ?? 0)}
          ${card('Source', feed.sourceUsed || '—')}
        </div>
        <p class="muted">Last local publish: ${esc(feed.generatedAt || 'never')}</p>
      </div>
      <div class="panel">
        <h3>Published news notifications</h3>
        <p class="muted">Automatic Breaking News alerts stay on their own path. Use Send Notification to push any published article, including standard news.</p>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Published</th><th>Status</th><th></th></tr></thead>
            <tbody>
              ${published.map((article) => `
                <tr>
                  <td>
                    <strong>${esc(article.title)}</strong>
                    <div class="muted">${esc(article.sourceName || '')} · ${esc(article.category || 'standard')} · ${esc(article.publishedAt || '')}</div>
                    <div class="muted">${esc(article.summary || '')}</div>
                  </td>
                  <td>
                    <div>Auto: ${esc(article.autoStatus || 'Not Sent')}</div>
                    <div>Manual: ${esc(article.manualStatus || 'Not Sent')}</div>
                  </td>
                  <td><button class="secondary" data-send-news="${esc(article.id)}">Send Notification</button></td>
                </tr>`).join('') || '<tr><td colspan="3" class="muted">No published news yet</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
      <div class="panel">
        <h3>News notification history</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Time</th><th>Type</th><th>News</th><th>Title</th><th>Status</th></tr></thead>
            <tbody>
              ${notificationHistory.map((item) => `
                <tr>
                  <td class="muted">${esc(item.sentAt || '')}</td>
                  <td>${esc(item.notificationType || '')}</td>
                  <td class="muted">${esc(item.newsId || '')}</td>
                  <td>${esc(item.title || '')}<div class="muted">${esc(item.message || '')}</div></td>
                  <td>${item.status === 'success' ? 'success' : esc(item.errorMessage || item.status || 'failed')}</td>
                </tr>`).join('') || '<tr><td colspan="5" class="muted">No news notifications yet</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
      <div class="panel">
        <h3>Add manual news</h3>
        <form id="news-manual-form" class="grid-2">
          <label style="grid-column:1/-1">English title<input name="title" placeholder="Optional if Myanmar title is filled" /></label>
          <label style="grid-column:1/-1">Myanmar title<input name="myanmarTitle" placeholder="မြန်မာ ခေါင်းစဉ်" /></label>
          <label style="grid-column:1/-1">English summary<textarea name="summary" rows="3" placeholder="Optional short summary"></textarea></label>
          <label style="grid-column:1/-1">Myanmar summary<textarea name="myanmarSummary" rows="3" placeholder="မြန်မာ အကျဉ်း"></textarea></label>
          <label>Source name<input name="sourceName" value="MMTV" /></label>
          <label>Category
            <select name="category">
              <option value="standard">Standard</option>
              <option value="breaking">Breaking</option>
            </select>
          </label>
          <label>Published date<input name="publishedAt" type="date" /></label>
          <label>Article URL<input name="url" placeholder="https:// optional" /></label>
          <div style="grid-column:1/-1"><button type="submit">Save manual news</button></div>
        </form>
      </div>
      <div class="panel">
        <h3>Manual articles</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Title</th><th>Myanmar</th><th>Published</th><th></th></tr></thead>
            <tbody>
              ${manuals.map((article) => `
                <tr>
                  <td>
                    <strong>${esc(article.title)}</strong>
                    <div class="muted">${esc(article.summary || '')}</div>
                  </td>
                  <td>${esc(article.myanmarTitle || '—')}</td>
                  <td class="muted">${esc(article.publishedAt || '')}</td>
                  <td><button class="danger" data-del-manual="${esc(article.id)}">Delete</button></td>
                </tr>`).join('') || '<tr><td colspan="4" class="muted">No manual news yet</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
      <div class="panel">
        <h3>Collected articles</h3>
        <p class="muted">If OpenAI cannot translate a collected article, add the Myanmar title and summary here. The original source title stays unchanged.</p>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Collected</th><th>Translation</th><th></th></tr></thead>
            <tbody>
              ${collected.map((article) => `
                <tr>
                  <td>
                    <strong>${esc(article.title)}</strong>
                    <div class="muted">${esc(article.sourceName || article.source || '')} · ${esc(article.publishedAt || '')}</div>
                    <div class="muted">${esc(article.summary || '')}</div>
                  </td>
                  <td>
                    ${article.myanmarTitle
                      ? `<div>${esc(article.myanmarTitle)}</div><div class="muted">${esc(article.translationStatus || '')}</div>`
                      : `<span class="muted">${esc(article.translationStatus || 'not translated')}</span>`}
                  </td>
                  <td>
                    <button class="secondary" data-translate="${esc(article.id)}">${article.manualTranslation ? 'Edit Myanmar' : 'Add Myanmar'}</button>
                    ${article.manualTranslation ? `<button class="ghost" data-clear-translate="${esc(article.id)}">Clear</button>` : ''}
                  </td>
                </tr>
                <tr class="hidden" data-translate-row="${esc(article.id)}">
                  <td colspan="3">
                    <form class="grid-2" data-translate-form="${esc(article.id)}">
                      <label style="grid-column:1/-1">Myanmar title<input name="myanmarTitle" value="${esc(article.myanmarTitle || '')}" required /></label>
                      <label style="grid-column:1/-1">Myanmar summary<textarea name="myanmarSummary" rows="3" required>${esc(article.myanmarSummary || '')}</textarea></label>
                      <div style="grid-column:1/-1"><button type="submit">Save Myanmar translation</button></div>
                    </form>
                  </td>
                </tr>`).join('') || '<tr><td colspan="3" class="muted">No collected news yet</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>`;

    $('#news-manual-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api('/news/manual', {
          method: 'POST',
          body: JSON.stringify({
            title: fd.get('title'),
            summary: fd.get('summary'),
            myanmarTitle: fd.get('myanmarTitle'),
            myanmarSummary: fd.get('myanmarSummary'),
            sourceName: fd.get('sourceName'),
            category: fd.get('category'),
            publishedAt: fd.get('publishedAt'),
            url: fd.get('url'),
          }),
        });
        toast('Manual news saved to local news.json');
        renderNews();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    pageEl.querySelectorAll('[data-del-manual]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/news/manual/${encodeURIComponent(btn.dataset.delManual)}`, { method: 'DELETE' });
          toast('Manual news deleted');
          renderNews();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });

    pageEl.querySelectorAll('[data-translate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = pageEl.querySelector(`[data-translate-row="${btn.dataset.translate}"]`);
        if (row) row.classList.toggle('hidden');
      });
    });

    pageEl.querySelectorAll('[data-clear-translate]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/news/collected/${encodeURIComponent(btn.dataset.clearTranslate)}/translation`, {
            method: 'DELETE',
          });
          toast('Manual translation cleared');
          renderNews();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });

    pageEl.querySelectorAll('[data-send-news]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const article = published.find((item) => item.id === btn.dataset.sendNews);
        if (!article) return toast('Published news article not found', 'error');
        openNewsNotificationDialog(article);
      });
    });

    pageEl.querySelectorAll('[data-translate-form]').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        try {
          await api(`/news/collected/${encodeURIComponent(form.dataset.translateForm)}/translation`, {
            method: 'PUT',
            body: JSON.stringify({
              myanmarTitle: fd.get('myanmarTitle'),
              myanmarSummary: fd.get('myanmarSummary'),
            }),
          });
          toast('Myanmar translation saved');
          renderNews();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });
  }

  async function renderLeagues() {
    setTitle('League Management');
    const { leagues } = await api('/leagues');
    pageEl.innerHTML = `
      <div class="panel">
        <h3>Add league</h3>
        <form id="league-form" class="grid-2">
          <label>League name<input name="standardName" required placeholder="Premier League" /></label>
          <label>Icon URL<input name="iconUrl" placeholder="https://.../icon.png" /></label>
          <div style="grid-column:1/-1"><button type="submit">Add League</button></div>
        </form>
      </div>
      <div class="panel">
        <h3>Leagues</h3>
        <p class="muted">Disabled leagues are removed from the published fixture feed. Championship, EFL Cup, and Liga Portugal are included in the allow-list.</p>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Icon</th><th>League</th><th>Status</th><th></th></tr></thead>
            <tbody>
              ${leagues.map((l) => `
                <tr data-name="${esc(l.standardName)}">
                  <td>${l.iconUrl ? `<img src="${esc(l.iconUrl)}" alt="" style="height:24px" />` : '—'}</td>
                  <td>${esc(l.standardName)}${l.custom ? ' <span class="badge manual">custom</span>' : ''}</td>
                  <td>${l.enabled ? '<span class="ok">Enabled</span>' : '<span class="error">Disabled</span>'}</td>
                  <td class="row">
                    <input data-act="icon" placeholder="Icon URL" value="${esc(l.iconUrl || '')}" style="min-width:180px" />
                    <button class="secondary" data-act="save-icon">Save Icon</button>
                    <button class="secondary" data-act="toggle" data-enabled="${l.enabled}">${l.enabled ? 'Disable' : 'Enable'}</button>
                    <button class="danger" data-act="delete">Delete</button>
                  </td>
                </tr>`).join('') || '<tr><td colspan="4" class="muted">No leagues</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>`;

    $('#league-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api('/leagues', {
          method: 'POST',
          body: JSON.stringify({
            standardName: fd.get('standardName'),
            iconUrl: fd.get('iconUrl'),
          }),
        });
        toast('League added');
        renderLeagues();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    pageEl.querySelectorAll('tr[data-name]').forEach((tr) => {
      const name = tr.dataset.name;
      tr.querySelector('[data-act="toggle"]')?.addEventListener('click', async (btn) => {
        const enabled = tr.querySelector('[data-act="toggle"]').dataset.enabled === 'true';
        try {
          await api(`/leagues/${encodeURIComponent(name)}`, {
            method: 'PATCH',
            body: JSON.stringify({ enabled: !enabled }),
          });
          toast('League updated · JSON republished');
          renderLeagues();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      tr.querySelector('[data-act="save-icon"]')?.addEventListener('click', async () => {
        const iconUrl = tr.querySelector('[data-act="icon"]').value;
        try {
          await api(`/leagues/${encodeURIComponent(name)}`, {
            method: 'PATCH',
            body: JSON.stringify({ iconUrl }),
          });
          toast('League icon saved');
          renderLeagues();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      tr.querySelector('[data-act="delete"]')?.addEventListener('click', async () => {
        if (!confirm(`Delete league "${name}"?`)) return;
        try {
          await api(`/leagues/${encodeURIComponent(name)}`, { method: 'DELETE' });
          toast('League deleted');
          renderLeagues();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });
  }

  async function renderTeams() {
    setTitle('Team Management');
    const { teams } = await api('/teams');
    pageEl.innerHTML = `
      <div class="panel">
        <h3>Add team</h3>
        <form id="team-form" class="grid-2">
          <label>Team name<input name="standardName" required placeholder="Manchester United" /></label>
          <label>Logo URL<input name="logo" placeholder="https://.../logo.png" /></label>
          <label style="grid-column:1/-1">Aliases (comma-separated)<input name="aliases" placeholder="Man Utd, MU" /></label>
          <div style="grid-column:1/-1"><button type="submit">Add Team</button></div>
        </form>
      </div>
      <div class="panel">
        <h3>Teams</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Logo</th><th>Team</th><th>Aliases</th><th></th></tr></thead>
            <tbody>
              ${(teams || []).map((t) => `
                <tr>
                  <td>${t.logo ? `<img src="${esc(t.logo)}" alt="" style="height:24px" />` : '—'}</td>
                  <td>${esc(t.standardName)}</td>
                  <td class="muted">${esc((t.aliases || []).join(', '))}</td>
                  <td><button class="danger" data-del="${esc(t.standardName)}">Delete</button></td>
                </tr>`).join('') || '<tr><td colspan="4" class="muted">No teams</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>`;

    $('#team-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api('/teams', {
          method: 'POST',
          body: JSON.stringify({
            standardName: fd.get('standardName'),
            logo: fd.get('logo'),
            aliases: fd.get('aliases'),
          }),
        });
        toast('Team added');
        renderTeams();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    pageEl.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(`Delete team "${btn.dataset.del}"?`)) return;
        try {
          await api(`/teams/${encodeURIComponent(btn.dataset.del)}`, { method: 'DELETE' });
          toast('Team deleted');
          renderTeams();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });
  }

  async function renderSources() {
    setTitle('Source Management');
    const data = await api('/sources');
    state.sourcesConfig = data.config;
    const fixtureSource = data.config?.fixtureSource || 'auto';
    const fixtureRows = [
      { name: 'fotmob', role: 'Primary fixtures. API first, league pages if the API is blocked.' },
      { name: 'espn', role: 'Official backup. Site API first, scoreboard pages if the API is unavailable.' },
      { name: 'socolive', role: 'Streaming source. Also used for fixtures only when FotMob and ESPN list none.' },
    ];
    pageEl.innerHTML = `
      <div class="panel">
        <h3>Fixture sources</h3>
        <p class="muted">Choose which official source is tried first. Socolive stays a last fallback when both official sources list no today/tomorrow matches.</p>
        <form id="fixture-source-form" class="row" style="align-items:end;gap:0.6rem;flex-wrap:wrap">
          <label style="min-width:220px">Fixture mode
            <select name="fixtureSource">
              <option value="auto"${fixtureSource === 'auto' ? ' selected' : ''}>Auto — FotMob, then ESPN</option>
              <option value="fotmob"${fixtureSource === 'fotmob' ? ' selected' : ''}>FotMob first</option>
              <option value="espn"${fixtureSource === 'espn' ? ' selected' : ''}>ESPN first</option>
            </select>
          </label>
          <button type="submit">Save fixture mode</button>
        </form>
        <div class="table-wrap" style="margin-top:1rem">
          <table>
            <thead><tr><th>Source</th><th>Role</th></tr></thead>
            <tbody>
              ${fixtureRows.map((row) => `
                <tr>
                  <td><span class="badge ${esc(row.name)}">${esc(row.name)}</span></td>
                  <td class="muted">${esc(row.role)}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>
      <div class="panel">
        <h3>Sources</h3>
        <p class="muted">Match pages and m3u8 streams are searched only on Cakhia and Socolive. Highlight and results feeds stay on the Feeds page.</p>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Source</th><th>Website</th><th>Enabled</th><th>Last Success</th><th>Last Error</th><th>Total Streams</th><th></th></tr></thead>
            <tbody>
              ${(data.sources || []).map((s) => `
                <tr>
                  <td>${esc(s.name)}</td>
                  <td class="muted">${esc(
                    MATCH_STREAM_SOURCES.includes(s.name)
                      ? matchStreamDomain(data.config, s.name)
                      : s.name === 'highlight2' || s.name === 'results'
                        ? feedWebsite(data.config, s.name, '—')
                        : '—'
                  )}</td>
                  <td>${s.enabled ? 'Yes' : 'No'}</td>
                  <td class="muted">${esc(s.lastSuccessAt || '—')}</td>
                  <td class="muted">${esc(s.lastError || '—')}</td>
                  <td>${s.totalStreamsCollected || 0}</td>
                  <td><button class="secondary" data-src="${esc(s.name)}" data-enabled="${s.enabled}">${s.enabled ? 'Disable' : 'Enable'}</button></td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <p class="muted">Config origin: ${esc(data.configOrigin || 'n/a')}</p>
      </div>`;
    $('#fixture-source-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fixtureSource = new FormData(e.target).get('fixtureSource');
      try {
        await api('/sources/fixture-source', {
          method: 'PATCH',
          body: JSON.stringify({ fixtureSource }),
        });
        toast('Fixture mode saved');
        renderSources();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    pageEl.querySelectorAll('button[data-src]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/sources/${btn.dataset.src}/enabled`, {
            method: 'PATCH',
            body: JSON.stringify({ enabled: btn.dataset.enabled !== 'true' }),
          });
          toast('Source updated');
          renderSources();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });
  }

  function feedWebsite(config, name, fallback) {
    const row = (config?.sources || []).find((s) => s.name === name);
    if (name === 'results') {
      return row?.paths?.page || (row?.domains || [])[0] || fallback;
    }
    return (row?.domains || [])[0] || fallback;
  }

  function applyFeedDomainToSource(source, requested) {
    const raw = String(requested || '').trim();
    if (!source || !raw) return source;
    let parsed;
    try {
      parsed = new URL(raw.includes('://') ? raw : `https://${raw}`);
    } catch {
      return source;
    }
    if (!/^https?:$/i.test(parsed.protocol)) return source;
    const origin = `${parsed.protocol}//${parsed.host}/`;
    const oldDomain = (source.domains || [])[0] || source.paths?.page || '';
    let oldHost = '';
    try {
      oldHost = new URL(oldDomain.includes('://') ? oldDomain : `https://${oldDomain}`).hostname.replace(/^www\./i, '');
    } catch {
      oldHost = '';
    }
    const rewrite = (value) => {
      if (typeof value !== 'string' || !oldHost) return value;
      return value.replace(new RegExp(oldHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), parsed.host);
    };
    const next = JSON.parse(JSON.stringify(source), (_key, value) => rewrite(value));
    if (source.name === 'results') {
      let path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
      if (!path) {
        try {
          path = new URL(oldDomain.includes('://') ? oldDomain : `https://${oldDomain}`).pathname || '/kqbd/';
        } catch {
          path = '/kqbd/';
        }
      }
      if (!path.endsWith('/')) path += '/';
      const page = `${parsed.protocol}//${parsed.host}${path}`;
      next.domains = [page];
      next.paths = { ...(next.paths || {}), page };
      return next;
    }
    next.domains = [origin];
    return next;
  }

  function applyMatchStreamDomainsToConfig(content, domains) {
    const next = content && typeof content === 'object' ? content : { sources: [] };
    const sources = Array.isArray(next.sources) ? next.sources : [];
    next.sources = sources
      .filter((source) => source?.type !== 'streaming' || MATCH_STREAM_SOURCES.includes(source.name))
      .map((source) => {
        if (source?.name === 'highlight2' || source?.name === 'results') {
          return applyFeedDomainToSource(source, domains[source.name]);
        }
        if (source?.type !== 'streaming') return source;
        const domain = String(domains[source.name] || '').trim();
        if (!domain) return source;
        const origin = domain.endsWith('/') ? domain : `${domain}/`;
        const stored = origin.replace(/\/$/, '');
        return {
          ...source,
          domains: [stored],
          notes: origin,
          playbackHeaders: {
            ...(source.playbackHeaders || {}),
            Referer: origin,
          },
        };
      });
    return next;
  }

  async function renderConfig() {
    setTitle('Remote Configuration');
    const data = await api('/sources');
    const sourceCount = Array.isArray(data.config?.sources) ? data.config.sources.length : 0;
    const json = JSON.stringify(data.config || { sources: [] }, null, 2);
    const emptyRemote = Boolean(data.remoteEmpty) || (data.configOrigin === 'github' && sourceCount === 0);
    const cakhiaDomain = matchStreamDomain(data.config, 'cakhia');
    const socoliveDomain = matchStreamDomain(data.config, 'socolive');
    const highlight2Domain = feedWebsite(data.config, 'highlight2', 'https://socolivezq.tv/');
    const resultsDomain = feedWebsite(data.config, 'results', 'https://socolivezcq.tv/kqbd/');
    pageEl.innerHTML = `
      <div class="panel">
        <h3>Match URL and stream URL websites</h3>
        <p class="muted">The scraper finds match pages and m3u8 streams only on Cakhia and Socolive. Highlight 2 and Results use their own websites. Saving updates sources.json locally and on GitHub when configured.</p>
        <form id="match-stream-sites-form" class="grid-2">
          <label>Cakhia website
            <input name="cakhia" type="url" value="${esc(cakhiaDomain)}" placeholder="https://cakhiazcl.tv/" required />
          </label>
          <label>Socolive website
            <input name="socolive" type="url" value="${esc(socoliveDomain)}" placeholder="https://socolivezbc.tv/" required />
          </label>
          <label>Highlight 2 website
            <input name="highlight2" type="url" value="${esc(highlight2Domain)}" placeholder="https://socolivezq.tv/" required />
          </label>
          <label>Results website
            <input name="results" type="url" value="${esc(resultsDomain)}" placeholder="https://socolivezcq.tv/kqbd/" required />
          </label>
          <div class="row" style="grid-column:1/-1">
            <button type="submit">Save websites</button>
          </div>
        </form>
      </div>
      <div class="panel">
        <h3>Edit sources.json (selectors, mirrors, feeds)</h3>
        <p class="muted">Only Cakhia and Socolive are kept as streaming sources. Other streaming sites are removed on save. Fixture mode is <code>fixtureSource</code>: <code>auto</code>, <code>fotmob</code>, or <code>espn</code>. If both official sources list no matches, Socolive can fill the feed.</p>
        ${emptyRemote || data.remoteError ? `<p class="error">GitHub sources.json is empty${data.remoteError ? ` (${esc(data.remoteError)})` : ''}. Showing local config — push it to GitHub to repair the remote file.</p>` : ''}
        <textarea id="config-json" rows="22" style="width:100%;font-family:ui-monospace,monospace;font-size:0.82rem">${esc(json)}</textarea>
        <div class="row" style="margin-top:0.8rem">
          <button id="btn-save-config">Save Configuration</button>
          <button id="btn-sync-sources" class="secondary" type="button">Push local to GitHub</button>
          <span class="muted">Origin: ${esc(data.configOrigin || 'local')} · ${sourceCount} source${sourceCount === 1 ? '' : 's'}</span>
        </div>
      </div>`;
    $('#match-stream-sites-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = new FormData(e.target);
      const domains = {
        cakhia: String(form.get('cakhia') || '').trim(),
        socolive: String(form.get('socolive') || '').trim(),
        highlight2: String(form.get('highlight2') || '').trim(),
        results: String(form.get('results') || '').trim(),
      };
      try {
        await api('/sources/match-stream-sites', {
          method: 'PATCH',
          body: JSON.stringify(domains),
        });
        toast('Websites saved');
        renderConfig();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    const syncJsonFromFields = () => {
      try {
        const content = applyMatchStreamDomainsToConfig(JSON.parse($('#config-json').value), {
          cakhia: $('#match-stream-sites-form [name="cakhia"]')?.value,
          socolive: $('#match-stream-sites-form [name="socolive"]')?.value,
          highlight2: $('#match-stream-sites-form [name="highlight2"]')?.value,
          results: $('#match-stream-sites-form [name="results"]')?.value,
        });
        $('#config-json').value = JSON.stringify(content, null, 2);
      } catch {
        /* keep the JSON editor as typed until it is valid */
      }
    };
    $('#match-stream-sites-form [name="cakhia"]')?.addEventListener('change', syncJsonFromFields);
    $('#match-stream-sites-form [name="socolive"]')?.addEventListener('change', syncJsonFromFields);
    $('#match-stream-sites-form [name="highlight2"]')?.addEventListener('change', syncJsonFromFields);
    $('#match-stream-sites-form [name="results"]')?.addEventListener('change', syncJsonFromFields);
    $('#btn-save-config').addEventListener('click', async () => {
      try {
        const content = applyMatchStreamDomainsToConfig(JSON.parse($('#config-json').value), {
          cakhia: $('#match-stream-sites-form [name="cakhia"]')?.value,
          socolive: $('#match-stream-sites-form [name="socolive"]')?.value,
          highlight2: $('#match-stream-sites-form [name="highlight2"]')?.value,
          results: $('#match-stream-sites-form [name="results"]')?.value,
        });
        await api('/sources/config', {
          method: 'PUT',
          body: JSON.stringify({ content }),
        });
        toast('Configuration saved');
        renderConfig();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    $('#btn-sync-sources').addEventListener('click', async () => {
      try {
        await api('/sources/config/sync', { method: 'POST', body: JSON.stringify({}) });
        toast('Local sources.json pushed to GitHub');
        renderConfig();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  async function renderAppVersion() {
    setTitle('App Version Control');
    const data = await api('/app-version');
    const c = data.content || {};
    pageEl.innerHTML = `
      <div class="panel">
        <h3>Mobile app version / maintenance JSON</h3>
        <p class="muted">Saves locally and publishes to GitHub raw JSON for the Burmese Stream Player app.</p>
        <p class="muted">Raw URL: <a href="${esc(data.rawUrl)}" target="_blank" rel="noopener">${esc(data.rawUrl)}</a></p>
        <p class="muted">Origin: ${esc(data.origin || 'local')} · GitHub: ${data.githubEnabled ? 'configured' : 'not configured (local only)'}</p>
        ${data.remoteError ? `<p class="error">GitHub fetch failed (${esc(data.remoteError)}). Showing local copy.</p>` : ''}
        <form id="app-version-form" class="grid-2">
          <label><input type="checkbox" name="change" ${c.change ? 'checked' : ''} /> Force update prompt (change)</label>
          <label><input type="checkbox" name="con" ${c.con ? 'checked' : ''} /> Maintenance mode (con)</label>
          <label>Title<input name="title" value="${esc(c.title || '')}" required /></label>
          <label>Subtitle<input name="subtitle" value="${esc(c.subtitle || '')}" required /></label>
          <label style="grid-column:1/-1">Play Store link<input name="link" value="${esc(c.link || '')}" required /></label>
          <label>Minimum version<input name="uriversion" value="${esc(c.uriversion || '')}" placeholder="1.0.0" required /></label>
          <label>Version details<input name="uriversionDetails" value="${esc(c.uriversionDetails || '')}" required /></label>
          <label style="grid-column:1/-1">Facebook URL<input name="facebook" value="${esc(c.facebook || '')}" /></label>
          <label style="grid-column:1/-1">Telegram URL<input name="telegram" value="${esc(c.telegram || '')}" /></label>
          <label style="grid-column:1/-1">Stream URL encryption key<input name="key" type="password" autocomplete="off" value="${esc(c.key || '')}" placeholder="Same as STREAM_URL_ENCRYPTION_KEY" /></label>
          <p class="muted" style="grid-column:1/-1">Flutter reads <code>key</code> from this GitHub JSON and decrypts ENC:v1 stream URLs. Use the same value as the server <code>STREAM_URL_ENCRYPTION_KEY</code>. Leave blank to keep the current key. After changing it, update the server env and republish matches/mainlive.</p>
          <div style="grid-column:1/-1" class="row">
            <button type="submit">Save &amp; Publish</button>
            <button type="button" id="btn-sync-app-version" class="secondary">Push local to GitHub</button>
          </div>
        </form>
      </div>`;

    $('#app-version-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api('/app-version', {
          method: 'PUT',
          body: JSON.stringify({
            content: {
              change: fd.get('change') === 'on',
              con: fd.get('con') === 'on',
              title: fd.get('title'),
              subtitle: fd.get('subtitle'),
              link: fd.get('link'),
              uriversion: fd.get('uriversion'),
              uriversionDetails: fd.get('uriversionDetails'),
              facebook: fd.get('facebook'),
              telegram: fd.get('telegram'),
              key: fd.get('key'),
            },
          }),
        });
        toast('App version JSON saved');
        renderAppVersion();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('#btn-sync-app-version').addEventListener('click', async () => {
      try {
        await api('/app-version/sync', { method: 'POST', body: JSON.stringify({}) });
        toast('Local app version JSON pushed to GitHub');
        renderAppVersion();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  async function renderNotifications() {
    setTitle('Notifications');
    const [tpl, hist, server] = await Promise.all([
      api('/notifications/templates'),
      api('/notifications/history'),
      api('/notifications/server-alerts?limit=50'),
    ]);
    const alerts = server.alerts || [];
    state.serverAlerts = alerts;
    markAlertsSeen(alerts[0]?.id || '');
    updateAlertBadge(alerts);
    pageEl.innerHTML = `
      <div class="panel">
        <h3>Server alerts</h3>
        <p class="muted">Same messages the server sends to Telegram, including high memory.</p>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Saved</th><th>Alert</th><th>Message</th></tr></thead>
            <tbody id="server-alert-body">${serverAlertRows(alerts)}</tbody>
          </table>
        </div>
      </div>
      <div class="panel">
        <h3>Send FCM notification</h3>
        <p class="muted">FCM: ${hist.fcmReady ? '<span class="ok">Ready</span>' : `<span class="error">Dry-run (${esc(hist.fcmError || 'not configured')})</span>`}</p>
        <form id="notif-form" class="grid-2">
          <label>Type
            <select name="type">
              ${tpl.templates.map((t) => `<option value="${esc(t.type)}">${esc(t.title)}</option>`).join('')}
            </select>
          </label>
          <label>Target
            <select name="target">
              <option value="all">All users</option>
              <option value="league">By league</option>
              <option value="match">By match</option>
            </select>
          </label>
          <label>Title<input name="title" placeholder="Live Match Started" /></label>
          <label>League (if target=league)<input name="league" /></label>
          <label style="grid-column:1/-1">Body<textarea name="body" rows="3" placeholder="Message body"></textarea></label>
          <label>Match ID (if target=match)<input name="matchId" /></label>
          <div style="grid-column:1/-1"><button type="submit">Send Notification</button></div>
        </form>
      </div>
      <div class="panel">
        <h3>History</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Time</th><th>Type</th><th>Title</th><th>Target</th><th>Result</th></tr></thead>
            <tbody>
              ${(hist.history || []).map((h) => `
                <tr>
                  <td class="muted">${esc(h.at)}</td>
                  <td>${esc(h.type)}</td>
                  <td>${esc(h.title)}</td>
                  <td>${esc(h.target)}${h.league ? ' / ' + esc(h.league) : ''}${h.matchId ? ' / ' + esc(h.matchId) : ''}</td>
                  <td>${h.result?.dryRun ? 'dry-run' : h.result?.ok ? 'sent' : esc(h.result?.error || 'fail')}</td>
                </tr>`).join('') || '<tr><td colspan="5" class="muted">No notifications yet</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>`;

    $('#notif-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api('/notifications/send', {
          method: 'POST',
          body: JSON.stringify({
            type: fd.get('type'),
            title: fd.get('title'),
            body: fd.get('body'),
            target: fd.get('target'),
            league: fd.get('league') || null,
            matchId: fd.get('matchId') || null,
          }),
        });
        toast('Notification queued/sent');
        renderNotifications();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  async function renderLogs() {
    setTitle('System Logs');
    const { logs } = await api('/logs?limit=300');
    pageEl.innerHTML = `
      <div class="panel">
        <div class="row" style="margin-bottom:0.8rem">
          <select id="log-filter">
            <option value="">All categories</option>
            ${['scraper','stream validation','github','notification','manual_stream','admin'].map((c) => `<option>${c}</option>`).join('')}
          </select>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Time</th><th>Category</th><th>Action</th><th>Message</th><th>Actor</th></tr></thead>
            <tbody id="log-body">
              ${logs.map(logRow).join('') || '<tr><td colspan="5" class="muted">No logs</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>`;
    $('#log-filter').addEventListener('change', async (e) => {
      const cat = e.target.value;
      const q = cat ? `?limit=300&category=${encodeURIComponent(cat)}` : '?limit=300';
      const res = await api(`/logs${q}`);
      $('#log-body').innerHTML = (res.logs || []).map(logRow).join('') || '<tr><td colspan="5" class="muted">No logs</td></tr>';
    });
  }

  function logRow(l) {
    return `<tr>
      <td class="muted">${esc(l.at)}</td>
      <td>${esc(l.category)}</td>
      <td>${esc(l.action)}</td>
      <td>${esc(l.message)}</td>
      <td>${esc(l.actor || '')}</td>
    </tr>`;
  }

  async function renderUsers() {
    setTitle('Admin Users');
    if (!['admin', 'super_admin'].includes(state.user?.role)) {
      pageEl.innerHTML = `<div class="panel error">Admin role required</div>`;
      return;
    }
    let users = [];
    try {
      const res = await api('/users');
      users = res.users || [];
    } catch (err) {
      pageEl.innerHTML = `<div class="panel error">${esc(err.message)}</div>`;
      return;
    }

    const canManage = state.user?.role === 'super_admin';
    pageEl.innerHTML = `
      ${canManage ? `<div class="panel">
        <h3>Create user</h3>
        <form id="user-form" class="grid-2">
          <label>Username<input name="username" required /></label>
          <label>Password<input name="password" type="password" required /></label>
          <label>Display name<input name="displayName" /></label>
          <label>Role
            <select name="role">
              <option value="viewer">viewer</option>
              <option value="editor" selected>editor</option>
              <option value="admin">admin</option>
              <option value="super_admin">super_admin</option>
            </select>
          </label>
          <div style="grid-column:1/-1"><button type="submit">Create</button></div>
        </form>
      </div>` : ''}
      <div class="panel">
        <div class="table-wrap">
          <table>
            <thead><tr><th>User</th><th>Role</th><th>Active</th>${canManage ? '<th></th>' : ''}</tr></thead>
            <tbody>
              ${users.map((u) => `
                <tr>
                  <td>${esc(u.displayName || u.username)} <span class="muted">@${esc(u.username)}</span></td>
                  <td>${esc(u.role)}</td>
                  <td>${u.active ? 'Yes' : 'No'}</td>
                  ${canManage ? `<td><button type="button" class="ghost" data-reset="${esc(u.id)}">Reset password</button></td>` : ''}
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>`;

    $('#user-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api('/users', {
          method: 'POST',
          body: JSON.stringify({
            username: fd.get('username'),
            password: fd.get('password'),
            displayName: fd.get('displayName'),
            role: fd.get('role'),
          }),
        });
        toast('User created');
        renderUsers();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    pageEl.querySelectorAll('[data-reset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const password = window.prompt('New password (min 6 characters)');
        if (!password) return;
        try {
          await api(`/users/${encodeURIComponent(btn.dataset.reset)}/password`, {
            method: 'POST',
            body: JSON.stringify({ password }),
          });
          toast('Password reset');
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });
  }

  function card(label, value) {
    return `<div class="card"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div></div>`;
  }

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  boot();
})();
