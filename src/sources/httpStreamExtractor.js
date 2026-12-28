const dns = require('dns');
const http = require('http');
const https = require('https');
const axios = require('axios');
const { load } = require('cheerio');
const { logger, logEvent, events } = require('../utils/logger');
const {
  DEFAULT_UA,
  runExclusivePuppeteerTask,
  recoverHungExclusiveTask,
  gotoMatchPage,
} = require('../browser/puppeteerManager');
const {
  mergePlaybackHeaders,
  playbackHeadersForClient,
  originReferer,
  inferPlayerReferer,
  mergeCookieHeaders,
  normalizeCookieHeader,
  streamsReadyWithoutBrowserCapture,
  reuseSavedPlaybackHeaders,
} = require('../utils/streamHeaders');
const {
  headerCaptureTimeoutMs,
  streamExtractTimeoutMs,
  readAvailableMemoryMb,
  chromeMemoryDecision,
  withTimeout,
  settleTimedOutWork,
} = require('../utils/chromeGuard');
const {
  extractStreamsFromPage,
  finalizeBrowserPlayback,
  harvestPlaybackCookie,
  dedupeStreams,
  IFRAME_SRC_ATTRS,
} = require('./streamExtractor');
const { playlistIdentity } = require('../utils/streamHeaders');
const { sleep, DEFAULT_M3U8_PATTERNS, resolvePlayerWait } = require('./baseStreamingSource');
const { cleanText } = require('../utils/normalize');
const {
  isBrowserProtocolError,
  isValidatedStream,
  isHttp403BlockedStream,
  isKeptAfterValidation,
} = require('../utils/streamExtractPolicy');
const { maxPlayerStreams } = require('../utils/scraperConfig');
const {
  normalizeServerName,
  sortServerCandidates,
} = require('../utils/streamServerName');

const AXIOS_TIMEOUT_MS = Number(process.env.HTTP_STREAM_TIMEOUT_MS || 25000);
const HTML_FETCH_RETRIES = Math.max(1, Number(process.env.HTTP_HTML_RETRIES || 5));
const MAX_HTML_CHARS = Math.max(200000, Number(process.env.HTTP_HTML_MAX_CHARS || 1200000));

// Dead keep-alive on EC2 → "socket hang up". Do not set family:4.
// On Windows that flag picks a different Cloudflare address than the default
// lookup, and that address never connects, so highlight pages time out.
function createScraperAgents() {
  const opts = {
    keepAlive: false,
    maxSockets: 8,
    timeout: AXIOS_TIMEOUT_MS,
  };
  return {
    httpAgent: new http.Agent(opts),
    httpsAgent: new https.Agent(opts),
  };
}

/**
 * IPv4 only, in normal DNS order, with every A record available.
 * family:4 on the request itself changes which address Node returns and can
 * stick the highlight fetch to an unreachable Cloudflare IP.
 */
function lookupPreferIpv4(hostname, options, callback) {
  dns.lookup(hostname, { all: true }, (err, addresses) => {
    if (err) {
      callback(err);
      return;
    }
    const rows = Array.isArray(addresses) ? addresses : [];
    const v4 = rows.filter((row) => row.family === 4);
    const chosen = v4.length ? v4 : rows;
    if (!chosen.length) {
      const error = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
      error.code = 'ENOTFOUND';
      callback(error);
      return;
    }
    if (options && options.all) {
      callback(
        null,
        chosen.map((row) => ({ address: row.address, family: row.family }))
      );
      return;
    }
    callback(null, chosen[0].address, chosen[0].family);
  });
}

const { httpAgent: scraperHttpAgent, httpsAgent: scraperHttpsAgent } = createScraperAgents();

function isTransientHttpError(err) {
  const code = String(err?.code || err?.cause?.code || err?.cause?.cause?.code || '');
  const msg = String(err?.message || err?.cause?.message || err || '');
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EPIPE|ECONNABORTED|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|socket hang up|soket hang up|socket closed|network socket disconnected|aborted|timeout|502|503|504/i.test(
    `${code} ${msg}`
  );
}

function isDnsLookupError(err) {
  const code = String(err?.code || err?.cause?.code || err?.cause?.cause?.code || '').toUpperCase();
  const msg = String(err?.message || err?.cause?.message || err || '');
  return code === 'ENOTFOUND' || /enotfound|getaddrinfo/i.test(`${code} ${msg}`);
}

/** Retry socket blips — not NXDOMAIN (dead mirror). */
function isRetryableHttpError(err) {
  return isTransientHttpError(err) && !isDnsLookupError(err);
}

/**
 * Shared axios HTML client for stream discovery.
 */
function responseFinalUrl(res, fallback) {
  const raw =
    res?.request?.res?.responseUrl ||
    res?.request?.responseURL ||
    res?.request?._redirectable?._currentUrl ||
    '';
  const value = String(raw || '').trim();
  if (!value) return fallback;
  try {
    return new URL(value).href;
  } catch {
    return fallback;
  }
}

/**
 * Fetch HTML and the URL after redirects. Match links must be resolved
 * against this final host, not the configured domain that 301s away.
 */
async function axiosGetPage(url, { referer, timeout = AXIOS_TIMEOUT_MS, retries = HTML_FETCH_RETRIES } = {}) {
  const origin = (() => {
    try {
      return new URL(url).origin;
    } catch {
      return referer || '';
    }
  })();
  const maxTries = Math.max(1, Number(retries) || 1);
  let lastErr;
  for (let attempt = 1; attempt <= maxTries; attempt += 1) {
    try {
      const res = await axios.get(url, {
        timeout,
        maxRedirects: 5,
        lookup: lookupPreferIpv4,
        responseType: 'text',
        validateStatus: (s) => s >= 200 && s < 400,
        httpAgent: scraperHttpAgent,
        httpsAgent: scraperHttpsAgent,
        maxContentLength: MAX_HTML_CHARS * 2,
        maxBodyLength: MAX_HTML_CHARS * 2,
        headers: {
          'User-Agent': process.env.USER_AGENT || DEFAULT_UA,
          Accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9,vi;q=0.8,my;q=0.7',
          'Cache-Control': 'no-cache',
          Pragma: 'no-cache',
          Connection: 'close',
          'Upgrade-Insecure-Requests': '1',
          'Sec-Ch-Ua': '"Chromium";v="131", "Not_A Brand";v="24"',
          'Sec-Ch-Ua-Mobile': '?0',
          'Sec-Ch-Ua-Platform': '"Windows"',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': referer ? 'cross-site' : 'none',
          'Sec-Fetch-User': '?1',
          ...(referer ? { Referer: referer } : {}),
          ...(origin ? { Origin: origin } : {}),
        },
      });
      const htmlRaw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
      const html = htmlRaw.length > MAX_HTML_CHARS ? htmlRaw.slice(0, MAX_HTML_CHARS) : htmlRaw;
      return {
        html,
        finalUrl: responseFinalUrl(res, url),
        status: res.status,
        cookie: normalizeCookieHeader(res.headers?.['set-cookie'] || res.headers?.['Set-Cookie']),
      };
    } catch (err) {
      lastErr = err;
      if (!isRetryableHttpError(err) || attempt >= maxTries) throw err;
      logger.warn('HTML fetch retry after transient error', {
        url,
        attempt,
        error: err.message,
        code: err.code || err.cause?.code,
      });
      await sleep(700 * attempt);
    }
  }
  throw lastErr;
}

async function axiosGetHtml(url, options) {
  const page = await axiosGetPage(url, options);
  return page.html;
}

function parseListStreamGroups(html) {
  const text = String(html || '');
  const marker = text.match(/var\s+list_stream\s*=\s*/);
  if (!marker) return [];
  const start = text.indexOf('[', marker.index + marker[0].length - 1);
  if (start < 0) return [];
  const literal = extractJsArrayLiteral(text, start);
  if (!literal) return [];
  try {
    try {
      const parsed = JSON.parse(literal);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      const parsed = Function(`"use strict"; return (${literal});`)();
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch {
    return [];
  }
}

function extractJsArrayLiteral(text, startIdx) {
  if (text[startIdx] !== '[') return null;
  let depth = 0;
  let inStr = false;
  let quote = '';
  let esc = false;
  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return text.slice(startIdx, i + 1);
    }
  }
  return null;
}

function findStreamPatterns(text, baseUrl) {
  const found = new Set();
  const regexes = [
    /https?:\/\/[^\s"'<>]+?\.m3u8(?:\?[^\s"'<>]*)?/gi,
    /https?:\/\/[^\s"'<>]+?\/hls\/[^\s"'<>]*/gi,
    /https?:\/\/[^\s"'<>]+?\.flv(?:\?[^\s"'<>]*)?/gi,
    /https?:\/\/[^\s"'<>]+?(?:livecdn|hlscdn|liveplay)[^\s"'<>]*\.m3u8[^\s"'<>]*/gi,
    /streamingurl\s*[:=]\s*["']([^"']+)["']/gi,
    /urlStream\s*=\s*["']([^"']+)["']/gi,
    /playurl\s*[:=]\s*["']([^"']+)["']/gi,
    /getM3u8\s*[:=]\s*["']([^"']+)["']/gi,
    /["']file["']\s*:\s*["']([^"']+\.(?:m3u8|flv)[^"']*)["']/gi,
    /["'](?:source|src|file_url|hls)["']\s*:\s*["'](https?:[^"']+\.m3u8[^"']*)["']/gi,
  ];
  for (const regex of regexes) {
    for (const patternMatch of String(text || '').matchAll(regex)) {
      const value = patternMatch[1] || patternMatch[0];
      if (!value || /localhost|tvc-wc-2026/i.test(value)) continue;
      try {
        found.add(new URL(value, baseUrl).href);
      } catch {
        if (value.startsWith('http')) found.add(value);
      }
    }
  }
  return [...found];
}

function flvToM3u8(url) {
  if (!/\.flv(?:\?|$)/i.test(url)) return null;
  return url.replace(/\.flv(\?.*)?$/i, '.m3u8$1');
}

function isAdStream(url) {
  return /vd\.apisportpulse\.com|tvc-wc-2026/i.test(url || '');
}

function normalizeStreamUrl(url) {
  if (!url || isAdStream(url)) return '';
  if (/\.m3u8(?:\?|$)/i.test(url)) return url;
  return flvToM3u8(url) || '';
}

function pickStreamUrl(urls) {
  const cleaned = [...new Set((urls || []).map(normalizeStreamUrl).filter(Boolean))];
  if (!cleaned.length) return '';
  return cleaned.sort((a, b) => {
    const score = (url) => {
      let s = /\.m3u8(?:\?|$)/i.test(url) ? 10 : 0;
      if (/master|index\.m3u8|manifest/i.test(url)) s += 5;
      if (/livefeedtextbox/i.test(url)) s += 8;
      if (/buzzscorelinez|apisportpulse/i.test(url)) s -= 4;
      if (/1080|720/i.test(url)) s += 2;
      return s;
    };
    return score(b) - score(a);
  })[0];
}

const PLAYER_TAB_SELECTORS =
  '#tv_links a.player-link, #tv_links a, a.player-link[data-link], a.player-link, a[href*="/link/"]';

function parseStreamButtons(html, config = {}) {
  const $ = load(html);
  const buttons = [];
  const seen = new Set();
  const attrs = config.attrs || {};
  const buttonSelector =
    asList(config.selectors?.streamButtons).join(', ') || PLAYER_TAB_SELECTORS;
  const indexAttr = attrs.streamIndex || 'data-link';

  $(buttonSelector).each((_, el) => {
    const anchor = $(el);
    const rawIndex = anchor.attr(indexAttr);
    const href = String(anchor.attr('href') || '');
    const linkNum = href.match(/\/link\/(\d+)/i);
    let index = rawIndex != null && rawIndex !== '' ? Number(rawIndex) : NaN;
    if (!Number.isFinite(index) && linkNum) index = Number(linkNum[1]) - 1;
    if (!Number.isFinite(index)) return;
    const name = cleanText(anchor.text()) || `Link ${index + 1}`;
    const key = `${index}::${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    buttons.push({ index, name, href: href || null });
  });
  return buttons;
}

function collectServerCandidates(html, matchPageUrl, config = {}) {
  const tabs = parsePlayerTabs(html, matchPageUrl, config);
  const buttons = parseStreamButtons(html, config);
  const byName = new Map();
  const add = (name, pageUrl, index) => {
    const key = normalizeServerName(name);
    if (!key || byName.has(key)) return;
    byName.set(key, {
      name: String(name || '').replace(/\s+/g, ' ').trim() || key,
      pageUrl: pageUrl || matchPageUrl,
      index: Number.isFinite(index) ? index : null,
    });
  };
  for (const tab of tabs) add(tab.name, tab.url, null);
  for (const button of buttons) {
    let pageUrl = matchPageUrl;
    if (button.href) {
      try {
        pageUrl = new URL(button.href, matchPageUrl).href;
      } catch {
        pageUrl = matchPageUrl;
      }
    }
    add(button.name, pageUrl, button.index);
  }
  return sortServerCandidates([...byName.values()]);
}

function parsePlayerTabs(html, matchPageUrl, config = {}) {
  const $ = load(html);
  const tabs = [];
  const seen = new Set();
  const add = (rawUrl, name) => {
    if (!rawUrl) return;
    const raw = String(rawUrl).trim();
    if (!raw || /^\d+$/.test(raw)) return;
    let href;
    try {
      href = new URL(rawUrl, matchPageUrl).href.split('#')[0];
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(href)) return;
    const key = href.replace(/\/$/, '').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tabs.push({ url: href, name: cleanText(name) || 'HD' });
  };

  const extra = [PLAYER_TAB_SELECTORS, ...asList(config.selectors?.streamButtons)]
    .filter(Boolean)
    .join(', ');
  $(extra).each((_, el) => {
    const anchor = $(el);
    const href = anchor.attr('href') || anchor.attr('data-href') || anchor.attr('data-url');
    add(href, anchor.text());
  });
  if (!tabs.length) add(matchPageUrl, 'HD');
  return tabs;
}

function extractIframeSrcs(html, baseUrl) {
  const $ = load(html);
  const out = [];
  $('iframe, embed, object').each((_, el) => {
    const node = $(el);
    for (const attr of IFRAME_SRC_ATTRS) {
      const src = node.attr(attr) || '';
      if (!src || src.includes('${') || /about:blank|chatboxn\.com|javascript:/i.test(src)) {
        continue;
      }
      try {
        out.push(new URL(src, baseUrl).href);
      } catch {
        // ignore
      }
    }
  });
  return [...new Set(out)];
}

function isJsShellHtml(html) {
  const text = String(html || '');
  if (/list_stream|urlStream|\.m3u8/i.test(text)) return false;
  return /<div id="root"><\/div>/i.test(text) || /type="module" crossorigin src="\/assets\//i.test(text);
}

async function extractUrlFromEmbed(embedUrl, referer) {
  const page = await axiosGetPage(embedUrl, { referer });
  const html = page.html;
  const candidates = findStreamPatterns(html, embedUrl);
  const urlStream = html.match(/urlStream\s*=\s*["']([^"']+)["']/)?.[1];
  if (urlStream) candidates.push(urlStream);
  const streamingUrl = html.match(/streamingurl\s*[:=]\s*["']([^"']+)["']/i)?.[1];
  if (streamingUrl) candidates.push(streamingUrl);
  return {
    url: pickStreamUrl(candidates),
    cookie: page.cookie || '',
  };
}

/**
 * Axios-only stream discovery for Vietnamese-style match pages:
 * match HTML → list_stream / iframes / patterns → embed pages → m3u8 (incl. flv→m3u8).
 */
async function extractStreamsViaAxios({
  matchPageUrl: requestedMatchPageUrl,
  sourceName,
  config = {},
  skipServerNames = [],
  nameFirst = false,
  validateStreams,
}) {
  const maxEmbeds = nameFirst ? 1 : maxPlayerStreams();
  const loaded = await axiosGetPage(requestedMatchPageUrl, { referer: requestedMatchPageUrl });
  const firstHtml = loaded.html;
  // Relative player/embed URLs belong to the host that actually served the page.
  const matchPageUrl = loaded.finalUrl || requestedMatchPageUrl;
  if (isJsShellHtml(firstHtml)) {
    logger.info(`${sourceName} match page is a JS shell — skip axios extract`, {
      source: sourceName,
      url: matchPageUrl,
    });
    return [];
  }
  const takenNames = new Set(
    [...(skipServerNames || [])].map((n) => normalizeServerName(n)).filter(Boolean)
  );
  const streams = [];
  const blockedKeep = [];
  const sourcePriority = Number(config.priority || 0);
  const htmlByUrl = new Map([[matchPageUrl, firstHtml]]);
  const cookieByUrl = new Map();
  const rememberCookie = (pageUrl, cookie) => {
    const value = normalizeCookieHeader(cookie);
    if (!pageUrl || !value) return;
    cookieByUrl.set(pageUrl, mergeCookieHeaders(cookieByUrl.get(pageUrl), value));
  };
  rememberCookie(matchPageUrl, loaded.cookie);
  rememberCookie(requestedMatchPageUrl, loaded.cookie);

  const push = (url, quality = 'HD', via = 'axios', pageUrl = matchPageUrl, embedUrl = '', embedCookie = '') => {
    const normalized = normalizeStreamUrl(url);
    if (!normalized) return;
    const playerReferer = originReferer(embedUrl) || inferPlayerReferer(normalized) || pageUrl;
    const cookie = mergeCookieHeaders(
      mergeCookieHeaders(cookieByUrl.get(pageUrl), cookieByUrl.get(matchPageUrl)),
      embedCookie
    );
    streams.push({
      source: sourceName,
      type: 'm3u8',
      quality: cleanText(quality) || 'HD',
      url: normalized,
      headers: playbackHeadersForClient(
        mergePlaybackHeaders({
          streamHeaders: {
            Referer: playerReferer,
            ...(cookie ? { Cookie: cookie } : {}),
          },
          sourceConfig: config,
          matchPageUrl: pageUrl,
          streamUrl: normalized,
        })
      ),
      matchPageUrl: pageUrl,
      embedUrl: embedUrl || undefined,
      active: true,
      priority: sourcePriority,
      checkedAt: new Date().toISOString(),
      via,
      ...(cookie ? { keepPlaybackHeaders: true } : {}),
    });
  };

  const extractFromHtml = async (html, pageUrl, tabName, { onlyName = null } = {}) => {
    const before = streams.length;
    const streamGroups = parseListStreamGroups(html);
    const buttons = parseStreamButtons(html, config);
    const want = onlyName ? normalizeServerName(onlyName) : null;

    const tryEmbed = async (embedUrl, name, via = 'axios-list_stream') => {
      if (!embedUrl || !/^https?:\/\//i.test(embedUrl)) return;
      if (want && name && normalizeServerName(name) !== want && normalizeServerName(tabName) !== want) {
        return;
      }
      try {
        const found = await extractUrlFromEmbed(embedUrl, pageUrl);
        const url = found && typeof found === 'object' ? found.url : found;
        const embedCookie = found && typeof found === 'object' ? found.cookie : '';
        if (embedCookie) rememberCookie(embedUrl, embedCookie);
        if (url) push(url, name || tabName || 'HD', via, pageUrl, embedUrl, embedCookie);
      } catch (err) {
        logger.debug('axios embed failed', {
          source: sourceName,
          embedUrl,
          error: err.message,
        });
      }
    };

    const groupCount = Array.isArray(streamGroups) ? streamGroups.length : 0;
    const indexes = [];
    if (want) {
      for (const button of buttons) {
        if (normalizeServerName(button.name) === want) indexes.push(button.index);
      }
    }
    if (want && indexes.length) {
      for (const i of indexes) {
        if (streams.length > before) return;
        const group = Array.isArray(streamGroups[i]) ? streamGroups[i] : [];
        const embed = group.find((u) => typeof u === 'string' && /^https?:\/\//i.test(u));
        const button = buttons.find((b) => b.index === i);
        await tryEmbed(embed, button?.name || tabName || `Link ${i + 1}`);
      }
    } else {
      for (let i = 0; i < Math.min(groupCount, maxEmbeds); i += 1) {
        if (streams.length > before) return;
        const group = Array.isArray(streamGroups[i]) ? streamGroups[i] : [];
        const embed = group.find((u) => typeof u === 'string' && /^https?:\/\//i.test(u));
        const button = buttons.find((b) => b.index === i);
        const label = button?.name || tabName || `Link ${i + 1}`;
        if (want && normalizeServerName(label) !== want && normalizeServerName(tabName) !== want) {
          continue;
        }
        await tryEmbed(embed, label);
      }
    }

    if (streams.length === before && streamGroups.length && !want) {
      const embeds = [
        ...new Set(
          streamGroups.flat().filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u))
        ),
      ].slice(0, maxEmbeds);
      for (const [i, embedUrl] of embeds.entries()) {
        if (streams.length > before) return;
        await tryEmbed(embedUrl, buttons[i]?.name || tabName || `Link ${i + 1}`);
      }
    }

    if (streams.length === before) {
      const iframes = extractIframeSrcs(html, pageUrl).slice(0, maxEmbeds);
      for (const embedUrl of iframes) {
        if (streams.length > before) return;
        await tryEmbed(embedUrl, tabName, 'axios-iframe');
      }
    }

    if (streams.length === before) {
      const direct = pickStreamUrl(findStreamPatterns(html, pageUrl));
      if (direct) push(direct, tabName || 'HD', 'axios-direct', pageUrl);
    }
  };

  const acceptResolved = async (batch) => {
    const unique = dedupeStreams(batch);
    if (!unique.length) return [];
    if (typeof validateStreams !== 'function') return unique.slice(0, 1);
    const checked = await validateStreams(unique);
    return (checked || []).filter((s) => isKeptAfterValidation(s));
  };

  if (nameFirst) {
    const candidates = collectServerCandidates(firstHtml, matchPageUrl, config);
    if (!candidates.length) {
      const tabs = parsePlayerTabs(firstHtml, matchPageUrl, config);
      const fallbackName = tabs[0]?.name || 'HD';
      await extractFromHtml(firstHtml, matchPageUrl, fallbackName);
      return acceptResolved(streams);
    }
    for (const candidate of candidates) {
      const key = normalizeServerName(candidate.name);
      if (takenNames.has(key)) {
        logger.info(`${sourceName} skip duplicate server name`, {
          source: sourceName,
          name: candidate.name,
        });
        continue;
      }
      let html = htmlByUrl.get(candidate.pageUrl);
      if (!html) {
        try {
          const tabPage = await axiosGetPage(candidate.pageUrl, { referer: matchPageUrl });
          html = tabPage.html;
          rememberCookie(candidate.pageUrl, tabPage.cookie);
          htmlByUrl.set(candidate.pageUrl, html);
        } catch (err) {
          logger.debug('player tab fetch failed', {
            source: sourceName,
            url: candidate.pageUrl,
            error: err.message,
          });
          continue;
        }
      }
      const before = streams.length;
      await extractFromHtml(html, candidate.pageUrl, candidate.name, {
        onlyName: candidate.name,
      });
      const newest = streams.slice(before);
      if (!newest.length) continue;
      const kept = await acceptResolved(newest);
      const playable = kept.filter((s) => isValidatedStream(s));
      if (playable.length) return playable.slice(0, 1);
      for (const blocked of kept) {
        if (isHttp403BlockedStream(blocked) && !blockedKeep.length) blockedKeep.push(blocked);
      }
      streams.length = before;
      logger.info(`${sourceName} skip server after HTTP/auth deny`, {
        source: sourceName,
        name: candidate.name,
      });
    }
    if (blockedKeep.length) return blockedKeep.slice(0, 1);
    return acceptResolved(streams);
  }

  const tabs = parsePlayerTabs(firstHtml, matchPageUrl, config);
  const firstTabName =
    tabs.find(
      (t) =>
        String(t.url).replace(/\/$/, '').toLowerCase() ===
        String(matchPageUrl).replace(/\/$/, '').toLowerCase()
    )?.name ||
    tabs[0]?.name ||
    'HD';
  const matchKey = String(matchPageUrl).replace(/\/$/, '').toLowerCase();
  const extraTabs = tabs.filter(
    (t) => String(t.url).replace(/\/$/, '').toLowerCase() !== matchKey
  );

  await extractFromHtml(firstHtml, matchPageUrl, firstTabName);

  for (const tab of extraTabs.slice(0, maxEmbeds)) {
    const unique = new Set(streams.map((s) => s.url)).size;
    if (unique >= maxEmbeds) break;
    let html = htmlByUrl.get(tab.url);
    if (!html) {
      try {
        const tabPage = await axiosGetPage(tab.url, { referer: matchPageUrl });
        html = tabPage.html;
        rememberCookie(tab.url, tabPage.cookie);
        htmlByUrl.set(tab.url, html);
      } catch (err) {
        logger.debug('player tab fetch failed', {
          source: sourceName,
          url: tab.url,
          error: err.message,
        });
        continue;
      }
    }
    await extractFromHtml(html, tab.url, tab.name);
  }

  return dedupeStreams(streams);
}

function tagExtractionMethod(streams, method) {
  return (streams || []).map((s) => ({
    ...s,
    extractionMethod: method,
  }));
}

/**
 * Axios first, Puppeteer only if Axios produced no *validated* stream.
 * Do not launch Puppeteer when Axios already succeeded.
 */
async function runAxiosThenPuppeteer({
  axiosExtract,
  puppeteerExtract,
  validate,
  shouldAbort,
} = {}) {
  const applyValidate = async (batch) => {
    if (!batch?.length) return { playable: [], blocked: [] };
    const classified = [];
    const pending = [];
    for (const item of batch) {
      if (item?.validation && typeof item.validation.ok === 'boolean') classified.push(item);
      else pending.push(item);
    }
    let checked = classified;
    if (pending.length) {
      if (typeof validate !== 'function') {
        checked = checked.concat(pending.filter((s) => s && s.url && s.active !== false));
      } else {
        checked = checked.concat(await validate(pending));
      }
    }
    const kept = checked.filter((s) => isKeptAfterValidation(s));
    return {
      playable: kept.filter((s) => isValidatedStream(s)),
      blocked: kept.filter((s) => isHttp403BlockedStream(s)),
    };
  };

  const withBlockedFallback = (pup, axiosBlocked) => {
    if (pup?.aborted) return pup;
    if (pup?.streams?.length) return pup;
    const blocked = pup?.blocked?.length ? pup.blocked : axiosBlocked;
    if (!blocked?.length) return pup;
    return {
      streams: tagExtractionMethod(blocked, pup?.puppeteerLaunched ? 'puppeteer' : 'axios'),
      method: pup?.puppeteerLaunched ? 'puppeteer' : 'axios',
      puppeteerLaunched: Boolean(pup?.puppeteerLaunched),
      aborted: false,
    };
  };

  if (typeof shouldAbort === 'function' && shouldAbort()) {
    return {
      streams: [],
      method: null,
      puppeteerLaunched: false,
      aborted: true,
    };
  }

  try {
    const raw = await axiosExtract();
    const split = await applyValidate(raw);
    if (split.playable.length) {
      return {
        streams: tagExtractionMethod(split.playable, 'axios'),
        method: 'axios',
        puppeteerLaunched: false,
        aborted: false,
      };
    }
    const pup = await puppeteerFallback({
      puppeteerExtract,
      applyValidate,
      shouldAbort,
      axiosError: null,
    });
    return withBlockedFallback(pup, split.blocked);
  } catch (err) {
    return puppeteerFallback({
      puppeteerExtract,
      applyValidate,
      shouldAbort,
      axiosError: err,
    });
  }
}

async function puppeteerFallback({
  puppeteerExtract,
  applyValidate,
  shouldAbort,
  axiosError,
}) {
  if (typeof shouldAbort === 'function' && shouldAbort()) {
    return {
      streams: [],
      method: 'axios',
      puppeteerLaunched: false,
      aborted: true,
      axiosError,
    };
  }
  if (typeof puppeteerExtract !== 'function') {
    return {
      streams: [],
      blocked: [],
      method: 'axios',
      puppeteerLaunched: false,
      aborted: false,
      axiosError,
    };
  }
  const raw = await puppeteerExtract();
  const split = await applyValidate(raw);
  return {
    streams: tagExtractionMethod(split.playable, 'puppeteer'),
    blocked: split.blocked,
    method: 'puppeteer',
    puppeteerLaunched: true,
    aborted: false,
    axiosError,
  };
}

/**
 * Prefer axios HTML scrape; fall back to puppeteer-core network interception.
 * If axios returns candidates that fail validateStreams, Puppeteer is used next.
 * MainLive sets capturePlaybackHeaders so a validated axios playlist still
 * opens the page and copies Referer, User-Agent, Origin, and Cookie.
 */
async function extractStreamsAxiosThenPuppeteer({
  matchPageUrl,
  sourceName,
  config,
  browser,
  waitUntil,
  puppeteerSettleMs = 0,
  getM3u8Patterns,
  validateStreams,
  shouldAbort,
  skipServerNames = [],
  nameFirst = false,
  capturePlaybackHeaders = false,
  savedStreams = [],
  axiosExtract = null,
}) {
  logEvent(events.SCRAPER_START, `${sourceName} stream extract start`, {
    source: sourceName,
    url: matchPageUrl,
  });

  const playerWait = resolvePlayerWait(config, browser?.timeout);
  const navWaitUntil = waitUntil || playerWait.waitUntil;

  const puppeteerExtract = browser
    ? async () =>
        runExclusivePuppeteerTask(async () => {
          const navStarted = Date.now();
          logger.info(`${sourceName} opening match page for m3u8 headers`, {
            source: sourceName,
            url: matchPageUrl,
            freeMb: readAvailableMemoryMb(),
            reason: capturePlaybackHeaders ? 'header_capture' : 'stream_missing',
          });
          const extraPatterns =
            typeof getM3u8Patterns === 'function'
              ? getM3u8Patterns()
              : (config.streamDetection?.m3u8Patterns || []).map((p) => new RegExp(p, 'i'));
          const patterns = [
            ...DEFAULT_M3U8_PATTERNS.map((p) => new RegExp(p, 'i')),
            ...extraPatterns,
          ];
          const extractConfig = {
            ...config,
            streamDetection: {
              ...(config.streamDetection || {}),
              waitAfterLoadMs: playerWait.waitAfterLoadMs,
              waitAfterClickMs: playerWait.waitAfterClickMs,
              iframeRetries: playerWait.iframeRetries,
              iframeRetryDelayMs: playerWait.iframeRetryDelayMs,
            },
          };
          let page = null;
          try {
            page = await browser.newInterceptPage(patterns);
            if (page.isClosed()) return [];
            await page.setDefaultNavigationTimeout(playerWait.navigationTimeoutMs);
            await gotoMatchPage(page, matchPageUrl, {
              waitUntil: navWaitUntil,
              timeout: playerWait.navigationTimeoutMs,
              playerWaitUntil: playerWait.playerWaitUntil,
              playerWaitTimeoutMs: playerWait.playerWaitTimeoutMs,
            });
            logger.info(`${sourceName} match page navigation finished`, {
              source: sourceName,
              durationMs: Date.now() - navStarted,
            });
            if (puppeteerSettleMs > 0) await sleep(puppeteerSettleMs);
            const liveMatchUrl = (typeof page.url === 'function' && page.url()) || matchPageUrl;
            const found = await extractStreamsFromPage({
              page,
              sourceName,
              config: extractConfig,
              matchPageUrl: liveMatchUrl,
              browserManager: browser,
              capturePlaybackHeaders,
              nameFirst,
            });
            // Playlist Cookie often arrives on requestWillBeSentExtraInfo
            // just after the extractor returns.
            await sleep(400);
            if (!found.playbackCookie) {
              const cookie = await harvestPlaybackCookie(page, found, liveMatchUrl);
              if (cookie) found.playbackCookie = cookie;
            }
            const stamped = applyPlaybackCookie(found, found.playbackCookie);
            if (found.playbackCookie) stamped.playbackCookie = found.playbackCookie;
            return stamped;
          } catch (err) {
            const capturedPage = (page && typeof page.url === 'function' && page.url()) || matchPageUrl;
            let captured = streamsFromCapture(page, sourceName, config, capturedPage);
            if (capturePlaybackHeaders && captured.length) {
              captured = await finalizeBrowserPlayback(page, captured, capturedPage);
            }
            if (isBrowserProtocolError(err)) {
              logger.warn(`${sourceName} puppeteer frame detached — using captured streams`, {
                source: sourceName,
                error: err.message,
              });
              if (captured.length) return captured;
              const retryErr = new Error('BROWSER_ERROR');
              retryErr.cause = err;
              throw retryErr;
            }
            if (captured.length) return captured;
            throw err;
          } finally {
            await browser.safeClosePage(page);
            logger.info(`${sourceName} Chrome page closed`, {
              source: sourceName,
              openPages: browser.openPages,
            });
          }
        }, browser, 'extract')
    : null;

  const closePagesAfterTimeout = async () => {
    if (!browser || typeof browser.closeOpenPages !== 'function') return;
    await withTimeout(
      browser.closeOpenPages({ owner: 'extract' }),
      4000,
      'CHROME_PAGE_CLOSE_TIMEOUT'
    ).catch(() => {});
  };

  const canRetireBrowserNow = () => {
    if (!browser) return false;
    if (typeof browser.canRetireBrowser === 'function') return browser.canRetireBrowser();
    if (typeof browser.canCloseBrowser === 'function') return browser.canCloseBrowser();
    return true;
  };

  const closeChromeAfterTimeout = async (reason) => {
    if (!browser || typeof browser.close !== 'function') return false;
    if (!canRetireBrowserNow()) {
      logger.warn(`${sourceName} skip Chrome close — another owner still holds the browser`, {
        source: sourceName,
        reason,
      });
      await closePagesAfterTimeout();
      return false;
    }
    logger.warn(`${sourceName} closing Chrome after extraction timeout`, {
      source: sourceName,
      reason,
    });
    await withTimeout(
      browser.close({ force: true, retire: true }),
      5000,
      'CHROME_BROWSER_CLOSE_TIMEOUT'
    ).catch(() => {});
    if (typeof browser.forceKillPid === 'function') {
      const pid = browser.browserPid || browser._lastBrowserPid;
      if (pid && typeof browser.isBrowserProcessAlive === 'function' && browser.isBrowserProcessAlive()) {
        browser.forceKillPid(pid);
      }
    }
    return true;
  };

  const timeoutOptions = { playerWait, settleMs: puppeteerSettleMs };
  const boundedPuppeteerExtract =
    typeof puppeteerExtract === 'function'
      ? async (timeoutMs, code) => {
          const task = puppeteerExtract();
          try {
            return await withTimeout(task, timeoutMs, code);
          } catch (err) {
            logger.warn(`${sourceName} Chrome extraction stopped`, {
              source: sourceName,
              reason: err.code || err.message,
              timeoutMs,
            });
            const timedOut =
              err.code === 'HEADER_CAPTURE_TIMEOUT' || err.code === 'STREAM_EXTRACT_TIMEOUT';
            if (timedOut) {
              await closeChromeAfterTimeout(err.code);
            } else {
              await closePagesAfterTimeout();
            }
            const released = await settleTimedOutWork(task, {
              cleanup: closePagesAfterTimeout,
              settleMs: timedOut ? 3000 : 10000,
              onStuck: async () => {
                await closeChromeAfterTimeout(err.code || 'stuck_cleanup');
              },
            });
            let recovered = released;
            if (!released) {
              const recovery = await recoverHungExclusiveTask(browser, task, { settleMs: 10000 });
              recovered = Boolean(recovery.recovered);
              logger.warn(`${sourceName} Chrome queue recovery after hung extraction`, {
                source: sourceName,
                recovered,
                retired: recovery.retired,
                abandoned: recovery.abandoned,
                blocked: recovery.blocked,
              });
            }
            logger.info(`${sourceName} Chrome extraction cleanup finished`, {
              source: sourceName,
              released: recovered,
              openPages: browser?.openPages,
            });
            throw err;
          }
        }
      : null;

  const result = await runAxiosThenPuppeteer({
    shouldAbort,
    validate: validateStreams,
    axiosExtract: async () => {
      const axiosStreams =
        typeof axiosExtract === 'function'
          ? await axiosExtract()
          : await extractStreamsViaAxios({
              matchPageUrl,
              sourceName,
              config,
              skipServerNames,
              nameFirst,
              validateStreams,
            });
      if (!axiosStreams.length) {
        logger.info(`${sourceName} axios found no streams — falling back to puppeteer`, {
          source: sourceName,
          url: matchPageUrl,
        });
      } else {
        logger.info(`${sourceName} axios stream candidates found`, {
          source: sourceName,
          count: axiosStreams.length,
        });
      }
      return axiosStreams;
    },
    puppeteerExtract: boundedPuppeteerExtract
      ? async () => {
          const memory = chromeMemoryDecision({ optional: false });
          logger.info(`${sourceName} Chrome extract memory check`, {
            source: sourceName,
            freeMb: memory.freeMb,
            minFreeMb: memory.minFreeMb,
          });
          if (!memory.ok) {
            const err = new Error('CHROME_DEFERRED_LOW_MEMORY');
            err.code = 'CHROME_DEFERRED_LOW_MEMORY';
            logger.warn(`${sourceName} Chrome extract deferred`, {
              source: sourceName,
              reason: 'low_memory',
              freeMb: memory.freeMb,
              minFreeMb: memory.minFreeMb,
            });
            throw err;
          }
          return boundedPuppeteerExtract(
            streamExtractTimeoutMs(timeoutOptions),
            'STREAM_EXTRACT_TIMEOUT'
          );
        }
      : null,
  });

  if (result.aborted) {
    logger.info(`${sourceName} stream extract aborted (stop window)`, {
      source: sourceName,
      url: matchPageUrl,
    });
    return [];
  }

  if (
    capturePlaybackHeaders &&
    browser &&
    result.method === 'axios' &&
    result.streams.length &&
    typeof boundedPuppeteerExtract === 'function'
  ) {
    logger.info(`${sourceName} axios validation success`, {
      source: sourceName,
      count: result.streams.length,
      method: 'axios',
    });
    const prepared = reuseSavedPlaybackHeaders(result.streams, savedStreams);
    if (streamsReadyWithoutBrowserCapture(prepared, config)) {
      logger.info(`${sourceName} Chrome header capture skipped`, {
        source: sourceName,
        reason: 'validated_stream_headers_ready',
        freeMb: readAvailableMemoryMb(),
      });
      return prepared.map((stream) => ({
        ...stream,
        keepPlaybackHeaders: true,
        headersPending: false,
      }));
    }
    const markPending = (rows) => {
      const deferred = (rows || []).map((stream) => ({ ...stream, headersPending: true }));
      deferred.headersPending = true;
      return deferred;
    };
    if (typeof shouldAbort === 'function' && shouldAbort()) {
      logger.info(`${sourceName} Chrome header capture skipped`, {
        source: sourceName,
        reason: 'extract_aborted',
      });
      return markPending(prepared);
    }
    const memory = chromeMemoryDecision({ optional: true });
    if (!memory.ok) {
      logger.warn(`${sourceName} Chrome header capture deferred`, {
        source: sourceName,
        reason: 'low_memory',
        freeMb: memory.freeMb,
        minFreeMb: memory.minFreeMb,
      });
      return markPending(prepared);
    }
    logger.info(`${sourceName} Chrome header capture started`, {
      source: sourceName,
      reason: 'required_headers_missing',
      freeMb: memory.freeMb,
    });
    try {
      const headerTimeoutMs = headerCaptureTimeoutMs(timeoutOptions);
      logger.info(`${sourceName} Chrome header capture budget`, {
        source: sourceName,
        timeoutMs: headerTimeoutMs,
      });
      const browserStreams = await boundedPuppeteerExtract(
        headerTimeoutMs,
        'HEADER_CAPTURE_TIMEOUT'
      );
      const merged = applyPlaybackCookie(
        mergeBrowserPlaybackStreams(prepared, browserStreams),
        browserStreams?.playbackCookie
      );
      if (merged.length && streamsReadyWithoutBrowserCapture(merged, config)) {
        logger.info(`${sourceName} Chrome header capture completed`, {
          source: sourceName,
          count: merged.length,
        });
        return merged;
      }
      if (merged.length) {
        logger.warn(`${sourceName} Chrome header capture completed without required headers`, {
          source: sourceName,
          count: merged.length,
        });
        return markPending(merged);
      }
    } catch (err) {
      logger.warn(`${sourceName} playback header capture failed`, {
        source: sourceName,
        url: matchPageUrl,
        error: err.code || err.message,
      });
    }
    return markPending(prepared);
  }

  if (result.method === 'axios' && result.streams.length) {
    logEvent(events.SCRAPER_SUCCESS, `${sourceName} stream extract success (axios)`, {
      source: sourceName,
      count: result.streams.length,
      method: 'axios',
      puppeteerLaunched: false,
    });
    return result.streams;
  }

  if (result.method !== 'axios' && !result.streams.length) {
    logger.info(`${sourceName} axios validation failure`, {
      source: sourceName,
      method: result.method || 'none',
    });
  }

  if (!browser && !result.puppeteerLaunched) {
    logEvent(events.SCRAPER_SUCCESS, `${sourceName} stream extract success`, {
      source: sourceName,
      count: 0,
      method: 'axios-empty-no-browser',
    });
    return result.streams || [];
  }

  if (result.puppeteerLaunched) {
    logEvent(events.SCRAPER_SUCCESS, `${sourceName} stream extract success (puppeteer)`, {
      source: sourceName,
      count: result.streams.length,
      method: 'puppeteer',
    });
  }

  return result.streams || [];
}

function asList(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function applyPlaybackCookie(streams, cookie) {
  const value = String(cookie || '').trim();
  if (!value) return streams || [];
  return (streams || []).map((stream) => {
    const headers = { ...(stream.headers || {}) };
    const merged = mergeCookieHeaders(headers.Cookie || headers.cookie, value);
    if (!merged) return stream;
    headers.Cookie = merged;
    delete headers.cookie;
    const streamHeaders = { ...(stream.streamHeaders || {}), ...headers, Cookie: merged };
    return {
      ...stream,
      headers,
      streamHeaders,
      keepPlaybackHeaders: true,
    };
  });
}

function mergeBrowserPlaybackStreams(primary, browserStreams) {
  const extra = (browserStreams || []).filter((stream) => stream?.keepPlaybackHeaders && stream.headers);
  if (!extra.length) return primary || [];
  const sample = extra[0];
  const merged = (primary || []).map((stream) => {
    const hit =
      extra.find((item) => playlistIdentity(item.url) === playlistIdentity(stream.url)) || sample;
    const same = playlistIdentity(hit.url) === playlistIdentity(stream.url);
    const headers = { ...(stream.headers || {}), ...hit.headers };
    const cookie = mergeCookieHeaders(
      stream.headers?.Cookie || stream.headers?.cookie,
      hit.headers?.Cookie || hit.headers?.cookie
    );
    if (cookie) {
      headers.Cookie = cookie;
      delete headers.cookie;
    }
    return {
      ...stream,
      url: same ? hit.url : stream.url,
      headers,
      streamHeaders: headers,
      keepPlaybackHeaders: true,
    };
  });
  for (const item of extra) {
    if (merged.some((stream) => playlistIdentity(stream.url) === playlistIdentity(item.url))) continue;
    merged.push(item);
  }
  return merged;
}

function streamsFromCapture(page, sourceName, config, matchPageUrl) {
  const captured = page?.__streamCapture?.getUniqueStreams?.() || [];
  return captured
    .filter((item) => item?.url && (/\.m3u8/i.test(item.url) || /\/hls\//i.test(item.url)))
    .map((item) => ({
      source: sourceName,
      type: 'm3u8',
      quality: 'HD',
      url: item.url,
      headers: playbackHeadersForClient(
        mergePlaybackHeaders({
          streamHeaders: {
            Referer: matchPageUrl,
            ...(item.headers || {}),
          },
          sourceConfig: config,
          matchPageUrl,
          streamUrl: item.url,
        })
      ),
      matchPageUrl,
      active: true,
      via: 'puppeteer-capture',
      keepPlaybackHeaders: true,
    }));
}

module.exports = {
  axiosGetHtml,
  axiosGetPage,
  lookupPreferIpv4,
  isJsShellHtml,
  isTransientHttpError,
  isRetryableHttpError,
  scraperHttpAgent,
  scraperHttpsAgent,
  createScraperAgents,
  parseListStreamGroups,
  findStreamPatterns,
  flvToM3u8,
  normalizeStreamUrl,
  pickStreamUrl,
  extractUrlFromEmbed,
  extractStreamsViaAxios,
  extractStreamsAxiosThenPuppeteer,
  runAxiosThenPuppeteer,
  extractIframeSrcs,
  parsePlayerTabs,
  parseStreamButtons,
  collectServerCandidates,
};
