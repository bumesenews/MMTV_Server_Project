const axios = require('axios');
const { load } = require('cheerio');
const { DateTime } = require('luxon');
const { logger, logEvent, events } = require('../utils/logger');
const { DEFAULT_UA, runExclusivePuppeteerTask } = require('../browser/puppeteerManager');
const { HighlightManager } = require('../services/highlightManager');
const {
  axiosGetHtml,
  axiosGetPage,
  findStreamPatterns,
  flvToM3u8,
  pickStreamUrl,
  isTransientHttpError,
} = require('./httpStreamExtractor');
const { isDirectMediaUrl, unwrapEmbedTarget, extractOkCdnUrl } = require('./highlightMedia');

const HOOFOOT_URL = 'https://hoofoot.com/';
const DASFOOTBALL_URL = 'https://dasfootball.com/';
const TIMESOCCER_URL = 'https://timesoccertv.com/';
const SOCOLIVE_LIST_URL = 'https://socolivepp.tv/video-highlight/';
const SOCOLIVE_HIGHLIGHT1_FALLBACK_BASE = 'https://socoliveza.tv/';
const SOCOLIVE_HIGHLIGHT1_FALLBACK_LIST = 'https://socoliveza.tv/video-highlight/';
const SOCOLIVE_HIGHLIGHT1_FALLBACK_PAGE = '/video-highlight/page/{page}/';

function isHighlightListDead(err) {
  const msg = `${err?.code || ''} ${err?.message || ''} ${err?.cause?.code || ''}`;
  return /ENOTFOUND|ERR_NAME_NOT_RESOLVED|EAI_AGAIN|getaddrinfo|ENODATA|ENEEDAUTH/i.test(msg);
}
const MATCH_DATE_RE = /_(\d{4})_(\d{2})_(\d{2})(?:[/?]|$)/;
const ISO_URL_DATE_RE = /-(\d{4})-(\d{2})-(\d{2})(?:-\d+)?(?:[/?#]|$)/;
const RECENT_DAYS = 7;
const TIMEZONE = 'Asia/Yangon';
/** 1GB host: never enrich more than this many videos per source per run. */
const MAX_ITEMS_CAP = Number(process.env.HIGHLIGHT_MAX_ITEMS_CAP || 8);

function asSelectorList(value, fallback = []) {
  if (Array.isArray(value) && value.length) return value.map(String);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return fallback;
}

function cssBackgroundUrl(style) {
  const m = String(style || '').match(/background-image:\s*url\(['"]?([^'")]+)['"]?\)/i);
  return m ? m[1] : '';
}

function parseDayMonthDate(day, month, yearHint) {
  const d = Number(day);
  const m = Number(month);
  if (!d || !m || d > 31 || m > 12) return null;
  const now = DateTime.now().setZone(TIMEZONE);
  let year = Number(yearHint) || now.year;
  let dt = DateTime.fromObject({ year, month: m, day: d }, { zone: TIMEZONE });
  if (!dt.isValid) return null;
  if (!yearHint && dt > now.plus({ days: 1 })) dt = dt.minus({ years: 1 });
  return dt.toFormat('yyyy-MM-dd');
}

/**
 * Hoofoot (highlight1) + config-driven Socolive (highlight2).
 * Axios first; Puppeteer only when HTML is blocked. One page at a time (1GB).
 */
class HighlightSource {
  constructor({ config, browserManager } = {}) {
    this.config = config || {};
    this.name = this.config.name || 'highlight1';
    const configuredParser = String(this.config.parser || '').toLowerCase();
    if (this.name === 'highlight2' || configuredParser === 'socolive') {
      this.parser = 'socolive';
    } else if (configuredParser === 'dasfootball') {
      this.parser = 'dasfootball';
    } else if (configuredParser === 'timesoccer' || configuredParser === 'timesoccertv') {
      this.parser = 'timesoccer';
    } else {
      this.parser = 'hoofoot';
    }
    this.browser = browserManager;
    this.baseUrl =
      (this.config.domains && this.config.domains[0]) ||
      (this.parser === 'socolive'
        ? 'https://socolivepp.tv/'
        : this.parser === 'dasfootball'
          ? DASFOOTBALL_URL
          : this.parser === 'timesoccer'
            ? TIMESOCCER_URL
            : HOOFOOT_URL);
    const listPath = this.config.paths?.list || this.config.paths?.home || '';
    this.listUrl = listPath ? this.absUrl(listPath, this.baseUrl) : this.baseUrl;
    if (this.parser === 'socolive' && !listPath) {
      this.listUrl = SOCOLIVE_LIST_URL;
    }
    this.recentDays = Number(this.config.recentDays ?? RECENT_DAYS);
    const defaultMax = this.parser === 'socolive' ? 40 : 8;
    const requested = Number(this.config.maxItems || process.env.HIGHLIGHT_LIMIT || defaultMax);
    const cap =
      this.parser === 'socolive'
        ? Number(this.config.maxItemsCap || process.env.HIGHLIGHT2_MAX_ITEMS_CAP || 40)
        : MAX_ITEMS_CAP;
    this.maxItems = Math.max(1, Math.min(requested, cap));
    this.maxPages = Math.max(
      1,
      Number(this.config.maxPages || (this.parser === 'socolive' ? 10 : 1))
    );
    this.pagePath = this.config.paths?.page || '';
    this.listFetchBase = '';
    this.dateHelper = new HighlightManager({ retentionDays: this.recentDays });
    this.selectors = this.config.selectors || {};
    this.attrs = {
      href: asSelectorList(this.config.attrs?.href, ['href', 'data-href', 'data-url']),
      src: asSelectorList(this.config.attrs?.src, ['src', 'data-src', 'data-lazy-src']),
    };
  }

  absUrl(url, base = this.baseUrl) {
    if (!url) return '';
    url = String(url).replace(/&amp;/g, '&').trim();
    if (url.startsWith('http')) return url;
    if (url.startsWith('//')) return `https:${url}`;
    const root = this.resolveBase(base);
    if (url.startsWith('./')) return `${root}${url.slice(2)}`;
    if (url.startsWith('/')) return `${root.replace(/\/$/, '')}${url}`;
    try {
      return new URL(url, root).href;
    } catch {
      return '';
    }
  }

  resolveBase(base) {
    if (this.listFetchBase && (base === this.baseUrl || base === this.listUrl)) {
      try {
        return `${new URL(this.listFetchBase).origin}/`;
      } catch {
        return base;
      }
    }
    return base;
  }

  getAllowedDates() {
    const today = DateTime.now().setZone(TIMEZONE).startOf('day');
    const dates = [];
    // Last N calendar days including today (highlight2: 5 → today .. today-4)
    for (let i = 0; i < this.recentDays; i += 1) {
      dates.push(today.minus({ days: i }).toFormat('yyyy-MM-dd'));
    }
    return new Set(dates);
  }

  listPageUrl(page) {
    const n = Number(page) || 1;
    if (n <= 1) return this.listUrl;
    if (this.pagePath && this.pagePath.includes('{page}')) {
      return this.absUrl(this.pagePath.replace('{page}', String(n)), this.baseUrl);
    }
    const base = this.listUrl.replace(/\/$/, '');
    return `${base}/page/${n}/`;
  }

  extractMatchDateKey(url) {
    const text = String(url || '');
    const match = text.match(MATCH_DATE_RE) || text.match(ISO_URL_DATE_RE);
    if (!match) return null;
    return `${match[1]}-${match[2]}-${match[3]}`;
  }

  parseHighlights(html) {
    if (this.parser === 'socolive') return this.parseConfigDrivenHighlights(html);
    if (this.parser === 'dasfootball') return this.parseDasfootballHighlights(html);
    if (this.parser === 'timesoccer') return this.parseTimesoccerHighlights(html);
    return this.parseHoofootHighlights(html);
  }

  /**
   * timesoccertv.com/video/ is a tagDiv archive. The match day is the post
   * <time datetime>. Playable files are resolved later from the article.
   */
  parseTimesoccerHighlights(html) {
    const $ = load(html);
    const items = [];
    const seen = new Set();
    $('.td-module-container').each((_, element) => {
      const card = $(element);
      const anchor = card.find('h3 a[href]').first();
      const href = anchor.attr('href') || '';
      const url = this.absUrl(href);
      if (!url || seen.has(url) || !/timesoccertv\.com/i.test(url)) return;
      if (/\/video\/?(?:page\/\d+\/?)?$/i.test(url)) return;
      seen.add(url);

      const datetime = String(card.find('time').first().attr('datetime') || '');
      const title = anchor.text().replace(/\s+/g, ' ').trim() || anchor.attr('title') || '';
      const style = card.find('[style*="background-image"]').first().attr('style') || '';
      const slug = dasfootballSlug(url);
      items.push({
        id: `${this.name}:${slug || url}`,
        title,
        img: this.absUrl(cssBackgroundUrl(style) || card.find('img').first().attr('src')) || '',
        url,
        matchDate: datetime.slice(0, 10) || this.extractMatchDateKey(url),
        embedUrl: null,
        m3u8: null,
      });
    });
    return items;
  }

  /**
   * Article player. OK.ru and a direct MP4/HLS file are usable.
   * Other embed hosts on this site often render a blank frame, so they are ignored.
   */
  extractTimesoccerEmbed(html, pageUrl) {
    const $ = load(html);
    const sources = [];
    $('.tdb-block-inner iframe, .td-post-content iframe, .td-post-content video, .td-post-content source').each(
      (_, element) => {
        const node = $(element);
        const src = node.attr('src') || node.attr('href') || '';
        const abs = this.absUrl(src, pageUrl);
        if (abs) sources.push(abs);
      }
    );
    const text = unescapeDasfootball(html);
    const ok = text.match(/(?:https?:)?\/\/ok\.ru\/videoembed\/\d+[^"'\\\s]*/i);
    if (ok) sources.unshift(this.absUrl(ok[0], pageUrl));
    const file = text.match(/https?:\/\/[^"'\\\s]+\.(?:mp4|m3u8)(?:\?[^"'\\\s]*)?/i);
    if (file) sources.unshift(file[0]);
    return (
      sources.find((url) => /ok\.ru\/videoembed\/\d+/i.test(url) || isDirectMediaUrl(url)) || null
    );
  }

  async collectTimesoccer(allowed) {
    const highlights = [];
    const seen = new Set();
    const candidateCap = Math.max(this.maxItems, Number(this.config.maxCandidates || 24));
    const oldest = [...allowed].sort()[0];

    for (let page = 1; page <= this.maxPages; page += 1) {
      const url = this.listPageUrl(page);
      let html = '';
      try {
        html = await this.fetchListHtml(url, { allowPuppeteer: false });
      } catch (err) {
        logger.warn('Timesoccer list page failed', { url, error: err.message });
        break;
      }
      const parsed = this.parseTimesoccerHighlights(html).map((item) => ({
        ...item,
        matchDate: this.dateHelper.normalizeDate(item.matchDate || item.url) || item.matchDate,
      }));
      if (!parsed.length) break;

      let older = 0;
      for (const item of parsed) {
        if (!item.url || seen.has(item.url)) continue;
        seen.add(item.url);
        if (item.matchDate && allowed.has(item.matchDate)) {
          highlights.push(item);
          if (highlights.length >= candidateCap) break;
        } else if (item.matchDate && oldest && item.matchDate < oldest) {
          older += 1;
        }
      }
      logger.info('Timesoccer list page', {
        page,
        parsed: parsed.length,
        kept: highlights.length,
      });
      if (highlights.length >= candidateCap) break;
      if (parsed.length && older === parsed.length) break;
    }

    logger.info('Timesoccer list complete', { count: highlights.length, recentDays: this.recentDays });
    return highlights;
  }

  /**
   * dasfootball.com homepage ships schema.org VideoObject rows (title, page URL,
   * thumbnail, and a signed Streamable MP4). Match day is the date in the slug.
   */
  parseDasfootballHighlights(html) {
    const logos = extractDasfootballTeamLogos(html, (url) => this.absUrl(url));
    const items = [];
    const seen = new Set();
    for (const node of extractDasfootballVideos(html)) {
      const url = this.absUrl(node.url);
      if (!url || seen.has(url) || !/dasfootball\.com/i.test(url)) continue;
      if (!/-highlights-\d{4}-\d{2}-\d{2}/i.test(url)) continue;
      seen.add(url);

      const media = mediaFileUrl(node.embedUrl);
      const thumb = Array.isArray(node.thumbnailUrl) ? node.thumbnailUrl[0] : node.thumbnailUrl;
      const slug = dasfootballSlug(url);
      const title = String(node.name || '').trim() || titleFromDasfootballSlug(slug);
      items.push({
        id: `${this.name}:${slug || url}`,
        title,
        img: this.absUrl(thumb) || '',
        url,
        matchDate: this.extractMatchDateKey(url),
        embedUrl: media ? url : this.absUrl(node.embedUrl) || null,
        m3u8: media || null,
        ...dasfootballTeamsFor(logos, slug, title),
      });
    }

    if (items.length) return items;

    const fixtures = this.parseDasfootballFixtureCards(html);
    if (fixtures.length) return fixtures;

    const $ = load(html);
    $('a[href*="-highlights-"]').each((_, element) => {
      const href = $(element).attr('href') || '';
      const url = this.absUrl(href);
      if (!url || seen.has(url) || !/-highlights-\d{4}-\d{2}-\d{2}/i.test(url)) return;
      seen.add(url);
      const slug = dasfootballSlug(url);
      const title =
        $(element).find('h1,h2,h3').first().text().replace(/\s+/g, ' ').trim() ||
        titleFromDasfootballSlug(slug);
      const thumb = $(element)
        .find('img')
        .filter((_, img) => !/\/api\/assets\/football\/teams\//.test($(img).attr('src') || ''))
        .first();
      items.push({
        id: `${this.name}:${slug || url}`,
        title,
        img: this.absUrl(thumb.attr('src')) || '',
        url,
        matchDate: this.extractMatchDateKey(url),
        embedUrl: null,
        m3u8: null,
        ...dasfootballTeamsFor(logos, slug, title),
      });
    });
    return items;
  }

  /**
   * Current dasfootball league pages list finished matches as /match/… cards.
   * Only the "Watch highlights" link is a real video; kickoff rows are not.
   */
  parseDasfootballFixtureCards(html) {
    const $ = load(html);
    const items = [];
    const seen = new Set();
    $('a.ls-video[href*="/match/"]').each((_, element) => {
      const anchor = $(element);
      const href = String(anchor.attr('href') || '').split('#')[0];
      const url = this.absUrl(href);
      if (!url || seen.has(url) || !/\/match\//i.test(url)) return;
      const slug = dasfootballSlug(url);
      const matchDate = this.extractMatchDateKey(url);
      if (!matchDate) return;
      seen.add(url);

      const row = anchor.closest('li');
      const teams = row
        .find('.ls-team')
        .map((__, team) => $(team).children('span').last().text().replace(/\s+/g, ' ').trim())
        .get()
        .filter(Boolean);
      const title =
        teams.length >= 2 ? `${teams[0]} vs ${teams[1]}` : titleFromDasfootballSlug(slug);
      const imgs = row.find('img');
      items.push({
        id: `${this.name}:${slug || url}`,
        title,
        img: '',
        url,
        matchDate,
        embedUrl: null,
        m3u8: null,
        homeTeam: teams[0] || null,
        awayTeam: teams[1] || null,
        homeLogo: this.absUrl(imgs.eq(0).attr('src')) || null,
        awayLogo: this.absUrl(imgs.eq(1).attr('src')) || null,
      });
    });

    // Some Watch-highlights links exist only in the Next.js flight payload.
    const flight = unescapeDasfootball(html);
    for (const match of flight.matchAll(/\/match\/([a-z0-9-]+)\/#highlights/gi)) {
      const slug = match[1];
      const url = this.absUrl(`/match/${slug}/`);
      const matchDate = this.extractMatchDateKey(url);
      if (!url || seen.has(url) || !matchDate) continue;
      seen.add(url);
      items.push({
        id: `${this.name}:${slug}`,
        title: titleFromDasfootballSlug(slug),
        img: '',
        url,
        matchDate,
        embedUrl: null,
        m3u8: null,
      });
    }
    return items;
  }

  dasfootballLeaguePaths() {
    const configured = this.config.paths?.leagues;
    if (Array.isArray(configured) && configured.length) return configured.map(String);
    return [
      '/premier-league-highlights/',
      '/la-liga-highlights/',
      '/serie-a-highlights/',
      '/bundesliga-highlights/',
      '/ligue-1-highlights/',
    ];
  }

  /**
   * Homepage VideoObject rows stopped on 2026-11-21. League date pages still
   * link finished matches, and each match page embeds a Streamable MP4.
   */
  async collectDasfootball(allowed) {
    const highlights = [];
    const seen = new Set();
    const pushAll = (items) => {
      for (const item of items) {
        const matchDate = this.dateHelper.normalizeDate(item.matchDate || item.url) || item.matchDate;
        if (!item.url || seen.has(item.url) || !matchDate || !allowed.has(matchDate)) continue;
        seen.add(item.url);
        highlights.push({ ...item, matchDate });
        if (this.maxItems > 0 && highlights.length >= this.maxItems) return true;
      }
      return false;
    };

    try {
      const html = await this.fetchListHtml(this.listUrl, { allowPuppeteer: false });
      if (pushAll(this.parseHighlights(html))) return highlights;
    } catch (err) {
      logger.warn('Dasfootball homepage fetch failed', {
        source: this.name,
        url: this.listUrl,
        error: err.message,
      });
    }

    const dates = [...allowed].sort().reverse();
    const leagues = this.dasfootballLeaguePaths();
    const fetchCap = Math.max(1, Number(this.config.maxListPages || 20));
    let fetches = 0;

    for (const date of dates) {
      for (const league of leagues) {
        if (this.maxItems > 0 && highlights.length >= this.maxItems) break;
        if (fetches >= fetchCap) break;
        const path = String(league).startsWith('/') ? league : `/${league}`;
        const url = this.absUrl(`${path.replace(/\/$/, '')}/?date=${date}`);
        fetches += 1;
        const previousBase = this.listFetchBase;
        let html = '';
        try {
          html = await this.fetchListHtml(url, { allowPuppeteer: false });
        } catch (err) {
          logger.warn('Dasfootball league page failed', { url, error: err.message });
          continue;
        } finally {
          this.listFetchBase = previousBase;
        }
        const before = highlights.length;
        pushAll(this.parseDasfootballFixtureCards(html));
        logger.info('Dasfootball league page', {
          url,
          added: highlights.length - before,
          kept: highlights.length,
        });
      }
    }

    logger.info('Dasfootball list complete', {
      fetches,
      count: highlights.length,
      recentDays: this.recentDays,
    });
    return highlights;
  }

  parseHoofootHighlights(html) {
    const $ = load(html);
    const items = [];
    const seen = new Set();

    $('#gallery > .box > #port').each((_, element) => {
      const anchor = $(element).find('a[id^="rut"]').first();
      if (!anchor.length) return;

      const rutId = anchor.attr('id') || '';
      const id = rutId.replace(/^rut/, '');
      const href = anchor.attr('href') || '';
      const url = this.absUrl(href);
      if (!url || seen.has(url)) return;
      seen.add(url);

      const img = this.absUrl(anchor.find('img').attr('src'));
      const title =
        $(element).find(`#d${id}`).text().trim() ||
        anchor.attr('title')?.trim() ||
        anchor.find('img').attr('alt')?.trim() ||
        '';

      const cardText = $(element).text().replace(/\s+/g, ' ').trim();
      const matchDate =
        this.extractMatchDateKey(url) ||
        this.dateHelper.normalizeDate(cardText) ||
        this.dateHelper.normalizeDate(title);

      items.push({
        id: id || url,
        title,
        img,
        url,
        matchDate,
      });
    });

    return items;
  }

  /**
   * hoofoot.com no longer resolves (EC2 ENOTFOUND). Keep highlight1.json moving
   * by listing Socolive video-highlight the same way highlight2 does.
   */
  applySocoliveHighlightFallback() {
    this.parser = 'socolive';
    this.baseUrl = SOCOLIVE_HIGHLIGHT1_FALLBACK_BASE;
    this.listUrl = SOCOLIVE_HIGHLIGHT1_FALLBACK_LIST;
    this.pagePath = SOCOLIVE_HIGHLIGHT1_FALLBACK_PAGE;
    this.maxPages = Math.max(1, Number(this.config.fallbackMaxPages || 2));
    const cap = Number(process.env.HIGHLIGHT2_MAX_ITEMS_CAP || 40);
    const requested = Number(this.config.fallbackMaxItems || 12);
    this.maxItems = Math.max(1, Math.min(requested, cap));
    this.recentDays = Number(this.config.fallbackRecentDays || 5);
    this.dateHelper = new HighlightManager({ retentionDays: this.recentDays });
    this.selectors = {
      card: ['.highlight__item', '.splide__slide'],
      link: ["a[href*='video-highlight']", 'a'],
      title: ['p', '.highlight__item__content p', 'img[alt]'],
      image: ['[style*="background-image"]', 'img'],
      player: ['#player iframe', "iframe[src*='embed']", 'iframe'],
      jwplayerFile: ['file'],
    };
    this.attrs = {
      href: ['href', 'data-href', 'data-url'],
      src: ['src', 'data-src', 'data-lazy-src'],
    };
    logger.warn('Hoofoot list unavailable — highlight1 using Socolive video-highlight', {
      source: this.name,
      listUrl: this.listUrl,
      recentDays: this.recentDays,
      maxPages: this.maxPages,
    });
  }

  attrFrom($el, names) {
    for (const name of names || []) {
      const v = $el.attr(name);
      if (v) return v;
    }
    return '';
  }

  parseSocoliveDate(title, url, img) {
    const yearFromImg = String(img || '').match(/\/(20\d{2})\//);
    const slug = String(url || '').match(/-(\d{2})-(\d{2})\/?$/);
    if (slug) return parseDayMonthDate(slug[1], slug[2], yearFromImg?.[1]);
    const titled = String(title || '').match(/(\d{1,2})\s*\/\s*(\d{1,2})/);
    if (titled) return parseDayMonthDate(titled[1], titled[2], yearFromImg?.[1]);
    return this.dateHelper.normalizeDate(title) || this.dateHelper.normalizeDate(url);
  }

  parseConfigDrivenHighlights(html) {
    const $ = load(html);
    const cardSels = asSelectorList(this.selectors.card, [
      '.highlight__item',
      '.splide__slide',
    ]);
    const linkSels = asSelectorList(this.selectors.link, [
      "a[href*='video-highlight']",
      'a',
    ]);
    const titleSels = asSelectorList(this.selectors.title, [
      'p',
      '.highlight__item__content p',
      'img[alt]',
    ]);
    const imageSels = asSelectorList(this.selectors.image, [
      'img',
      '[style*="background-image"]',
    ]);

    const items = [];
    const seen = new Set();
    const listNorm = this.listUrl.replace(/\/$/, '');

    const cards = $(cardSels.join(', '));
    cards.each((_, element) => {
      const card = $(element);
      let link = null;
      for (const sel of linkSels) {
        const n = card.is(sel) ? card : card.find(sel).first();
        if (n.length) {
          link = n;
          break;
        }
      }
      if (!link || !link.length) return;

      const href = this.attrFrom(link, this.attrs.href) || link.attr('href') || '';
      const url = this.absUrl(href, this.listUrl);
      if (!url || seen.has(url)) return;
      if (/\/page\/\d+\/?$/i.test(url) || /\/feed\/?$/i.test(url)) return;
      if (url.replace(/\/$/, '') === listNorm) return;

      let img = '';
      for (const sel of imageSels) {
        const node = card.is(sel) ? card : card.find(sel).first();
        if (!node.length) continue;
        img =
          this.absUrl(cssBackgroundUrl(node.attr('style')), this.listUrl) ||
          this.absUrl(this.attrFrom(node, this.attrs.src), this.listUrl);
        if (img) break;
      }
      if (!img) {
        img = this.absUrl(cssBackgroundUrl(card.attr('style')), this.listUrl);
      }

      let title = '';
      for (const sel of titleSels) {
        const node = card.find(sel).first();
        if (sel.includes('[alt]')) title = node.attr('alt') || '';
        else title = node.text().replace(/\s+/g, ' ').trim();
        if (title) break;
      }
      if (!title) {
        title = (link.attr('title') || link.find('img').attr('alt') || '')
          .replace(/\s+/g, ' ')
          .trim();
      }

      const matchDate = this.parseSocoliveDate(title, url, img);
      const slug = url.split('/').filter(Boolean).pop() || url;
      seen.add(url);
      items.push({
        id: `${this.name}:${slug}`,
        title,
        img,
        url,
        matchDate,
      });
    });

    return items;
  }

  async fetchListHtml(url = this.listUrl, { allowPuppeteer = true } = {}) {
    const tries = [
      { referer: url },
      { referer: this.listUrl },
      { referer: this.baseUrl },
      { referer: 'https://www.google.com/' },
    ];
    let lastListError = null;
    for (const attempt of tries) {
      try {
        const page = await axiosGetPage(url, {
          referer: attempt.referer,
          timeout: 20000,
          retries: 3,
        });
        if (page.finalUrl) this.listFetchBase = page.finalUrl;
        const html = page.html;
        if (html && html.length > 500 && !/just a moment|cf-browser-verification|access denied/i.test(html)) {
          logger.debug('Highlight list fetched via axios', { url, referer: attempt.referer });
          return html;
        }
      } catch (err) {
        lastListError = err;
        logger.warn('Highlight list axios failed — trying next strategy', {
          error: err.message,
          url,
          referer: attempt.referer,
        });
        if (isHighlightListDead(err) || isTransientHttpError(err)) break;
      }
    }

    if (isHighlightListDead(lastListError)) {
      throw lastListError;
    }

    if (!allowPuppeteer || !this.browser) {
      throw lastListError || new Error(`Failed to fetch highlight list ${url}`);
    }
    logger.warn('Highlight list axios failed — falling back to puppeteer', { url });
    return runExclusivePuppeteerTask(async () => {
      const listPage = await this.browser.newPage();
      try {
        await listPage.setUserAgent(process.env.USER_AGENT || DEFAULT_UA);
        await listPage.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: Math.min(Number(this.browser.timeout) || 45000, 25000),
        });
        await sleep(2000);
        const finalUrl = listPage.url();
        if (finalUrl && /^https?:/i.test(finalUrl)) this.listFetchBase = finalUrl;
        return await listPage.content();
      } finally {
        await this.browser.safeClosePage(listPage);
      }
    });
  }

  extractEmbedFromHtml(html, pageUrl) {
    const $ = load(html);
    const playerSels = asSelectorList(this.selectors.player, [
      '#player iframe',
      '#player a',
      "iframe[src*='embed']",
      'iframe',
    ]);
    const candidates = [];
    for (const sel of playerSels) {
      $(sel).each((_, el) => {
        const node = $(el);
        const src =
          this.attrFrom(node, this.attrs.src) ||
          node.attr('src') ||
          node.attr('href') ||
          '';
        const abs = this.absUrl(src, pageUrl);
        if (abs) candidates.push(abs);
      });
    }
    const preferred = candidates.find(
      (url) => /streamable\.com|dasfootball\.com/i.test(unwrapEmbedTarget(url))
    );
    if (preferred || candidates[0]) return preferred || candidates[0];
    const jq = String(html || '').match(
      /jQuery\(['"]#player['"]\)\.html\(['"]([\s\S]*?)['"]\)/i
    );
    if (jq) {
      const iframeSrc = jq[1].match(/src=["']([^"']+)["']/i)?.[1];
      if (iframeSrc) return this.absUrl(iframeSrc.replace(/\\+/g, ''), pageUrl);
    }
    return (
      this.absUrl($('#player a').attr('href'), pageUrl) ||
      this.absUrl($('#player iframe').attr('src'), pageUrl) ||
      this.absUrl($("iframe[src*='embed']").first().attr('src'), pageUrl) ||
      this.extractJwplayerFile(html, pageUrl) ||
      this.extractStreamableEmbed(html) ||
      null
    );
  }

  extractStreamableEmbed(html) {
    const text = String(html || '');
    const page = text.match(/https?:\/\/streamable\.com\/(?:e|o)\/[a-z0-9]+/i);
    if (page) return page[0];
    const file = text.match(
      /https?:\/\/[^"'\\\s]*streamable\.com\/video\/[^"'\\\s]+\.(?:mp4|m3u8)(?:\?[^"'\\\s]*)?/i
    );
    return file ? mediaFileUrl(file[0]) : null;
  }

  async resolveStreamableFile(embedUrl) {
    const direct = mediaFileUrl(embedUrl);
    if (direct) return direct;
    const id = String(embedUrl || '').match(/streamable\.com\/(?:e|o)\/([a-z0-9]+)/i)?.[1];
    if (!id) return null;
    try {
      const raw = await axiosGetHtml(`https://api.streamable.com/videos/${id}`, {
        referer: 'https://streamable.com/',
        timeout: 20000,
        retries: 2,
      });
      const data = JSON.parse(raw);
      return mediaFileUrl(data?.files?.mp4?.url) || mediaFileUrl(data?.files?.['mp4-mobile']?.url) || null;
    } catch (err) {
      logger.debug('Streamable file lookup failed', { id, error: err.message });
      return null;
    }
  }

  extractJwplayerFile(html, pageUrl) {
    const text = String(html || '');
    const match =
      text.match(/playerInstance\.setup\([\s\S]*?file\s*:\s*['"]([^'"]+)['"]/i) ||
      text.match(/jwplayer\([^)]*\)[\s\S]*?file\s*:\s*['"]([^'"]+)['"]/i) ||
      text.match(/file\s*:\s*['"](https?:[^'"]+\.m3u8[^'"]*)['"]/i);
    return match ? this.absUrl(match[1], pageUrl) : '';
  }

  extractPageM3u8(html, pageUrl) {
    const fromJw = this.extractJwplayerFile(html, pageUrl);
    const htmlUrls = findStreamPatterns(html, pageUrl).flatMap((url) => {
      const hls = flvToM3u8(url);
      return hls ? [hls, url] : [url];
    });
    if (fromJw) htmlUrls.unshift(fromJw);
    return pickBestM3u8(htmlUrls) || isDirectMediaUrl(fromJw) || extractOkCdnUrl(html) || null;
  }

  async collect({ extractM3u8 = true, skipEnrichIds = null, knownIds = null } = {}) {
    logEvent(events.SCRAPER_START, 'Highlight scrape start', { source: this.name });
    const skipIds = new Set(
      [...(skipEnrichIds instanceof Set ? skipEnrichIds : skipEnrichIds || [])].map(String)
    );
    void knownIds;

    let highlights = [];
    if (this.parser === 'dasfootball') {
      highlights = await this.collectDasfootball(this.getAllowedDates());
    }

    if (this.parser === 'timesoccer') {
      highlights = await this.collectTimesoccer(this.getAllowedDates());
    }

    if (this.parser === 'hoofoot') {
      try {
        const html = await this.fetchListHtml(this.listUrl, { allowPuppeteer: true });
        const allowedHoofoot = this.getAllowedDates();
        highlights = this.parseHighlights(html)
          .map((h) => ({
            ...h,
            matchDate: this.dateHelper.normalizeDate(h.matchDate || h.url) || h.matchDate,
          }))
          .filter((h) => h.matchDate && allowedHoofoot.has(h.matchDate));
        if (this.maxItems > 0) highlights = highlights.slice(0, this.maxItems);
      } catch (err) {
        logger.warn('Hoofoot list fetch failed', {
          source: this.name,
          url: this.listUrl,
          error: err.message,
          dns: isHighlightListDead(err),
        });
        highlights = [];
      }
      if (!highlights.length) this.applySocoliveHighlightFallback();
    }

    const allowed = this.getAllowedDates();
    if (this.parser === 'socolive' && this.maxPages > 1) {
      highlights = await this.collectPagedList(allowed);
    } else if (this.parser === 'socolive') {
      const html = await this.fetchListHtml(this.listUrl, { allowPuppeteer: true });
      highlights = this.parseHighlights(html)
        .map((h) => ({
          ...h,
          matchDate: this.dateHelper.normalizeDate(h.matchDate || h.url) || h.matchDate,
        }))
        .filter((h) => h.matchDate && allowed.has(h.matchDate));
      if (this.maxItems > 0) highlights = highlights.slice(0, this.maxItems);
    }

    if (extractM3u8) {
      let enriched = 0;
      let skipped = 0;
      let playable = 0;
      const stopAtPlayable =
        (this.parser === 'timesoccer' || this.parser === 'dasfootball') && this.maxItems > 0;
      for (let i = 0; i < highlights.length; i += 1) {
        const key = String(highlights[i].id || '');
        if (key && skipIds.has(key)) {
          skipped += 1;
          playable += 1;
          logger.debug('Highlight enrich skipped — m3u8 already cached', {
            id: key,
            title: highlights[i].title,
          });
          if (stopAtPlayable && playable >= this.maxItems) break;
          continue;
        }
        try {
          highlights[i] = await this.enrichHighlight(highlights[i]);
          enriched += 1;
        } catch (err) {
          logger.warn('Highlight enrich failed', {
            title: highlights[i].title,
            error: err.message,
          });
          highlights[i] = {
            ...highlights[i],
            embedUrl: null,
            m3u8: null,
            error: err.message,
          };
        }
        if (stopAtPlayable && isDirectMediaUrl(highlights[i].m3u8)) {
          playable += 1;
          if (playable >= this.maxItems) break;
        }
      }
      logger.info('Highlight enrich pass', {
        total: highlights.length,
        enriched,
        skippedCached: skipped,
      });
    }

    let result = highlights.map((h) => {
      const media = isDirectMediaUrl(h.m3u8);
      let referer = h.embedUrl || h.url || this.baseUrl;
      if (/okcdn\.ru|vkuser\.net/i.test(media || '')) referer = 'https://ok.ru/';
      else if (/streamable\.com/i.test(media || '')) referer = h.embedUrl || 'https://streamable.com/';
      else if (/wasabisys\.com|sportits\.com/i.test(media || '')) referer = h.url || this.baseUrl;
      return {
        id: h.id,
        title: h.title,
        img: h.img,
        url: h.url,
        matchDate: h.matchDate,
        embedUrl: h.embedUrl || null,
        m3u8: media || null,
        headers: media
          ? {
              'User-Agent': process.env.USER_AGENT || DEFAULT_UA,
              Referer: referer,
            }
          : null,
        source: this.name,
      };
    });

    // A finished-match card with no Streamable file is not a highlight.
    // Dropping it lets the pipeline keep the previous file instead of blanks.
    if (this.parser === 'dasfootball' || this.parser === 'timesoccer' || this.parser === 'socolive') {
      const withMedia = result.filter((item) => item.m3u8);
      if (withMedia.length !== result.length) {
        logger.info('Highlights without a video file dropped', {
          source: this.name,
          kept: withMedia.length,
          dropped: result.length - withMedia.length,
        });
      }
      const limit = this.maxItems > 0 ? this.maxItems : withMedia.length;
      result = withMedia.slice(0, limit);
    }

    logEvent(events.SCRAPER_SUCCESS, 'Highlight scrape success', {
      source: this.name,
      count: result.length,
      withM3u8: result.filter((r) => r.m3u8).length,
    });

    return result;
  }

  async collectPagedList(allowed) {
    const highlights = [];
    const seen = new Set();
    let pagesUsed = 0;

    for (let page = 1; page <= this.maxPages; page += 1) {
      const url = this.listPageUrl(page);
      let html;
      try {
        html = await this.fetchListHtml(url, { allowPuppeteer: page === 1 });
      } catch (err) {
        logger.warn('Highlight2 list page failed — stop paging', {
          page,
          url,
          error: err.message,
        });
        break;
      }
      pagesUsed += 1;
      const parsed = this.parseHighlights(html).map((h) => ({
        ...h,
        matchDate: this.dateHelper.normalizeDate(h.matchDate || h.url) || h.matchDate,
      }));
      if (!parsed.length) break;

      let inWindow = 0;
      let older = 0;
      for (const item of parsed) {
        if (!item.url || seen.has(item.url)) continue;
        seen.add(item.url);
        if (item.matchDate && allowed.has(item.matchDate)) {
          inWindow += 1;
          highlights.push(item);
          if (this.maxItems > 0 && highlights.length >= this.maxItems) break;
        } else if (item.matchDate && item.matchDate < [...allowed].sort()[0]) {
          older += 1;
        }
      }

      logger.info('Highlight2 list page', {
        page,
        parsed: parsed.length,
        inWindow,
        older,
        kept: highlights.length,
      });

      if (this.maxItems > 0 && highlights.length >= this.maxItems) break;
      // Newest-first listing: a full page older than the window means we are done.
      if (parsed.length && older === parsed.length) break;
    }

    logger.info('Highlight2 list complete', {
      pagesUsed,
      count: highlights.length,
      recentDays: this.recentDays,
    });
    return highlights;
  }

  async enrichHighlight(item) {
    const cached = isDirectMediaUrl(item.m3u8);
    if (cached) {
      return {
        ...item,
        embedUrl: item.embedUrl || item.url || null,
        m3u8: cached,
      };
    }

    let embedUrl = null;
    let m3u8 = null;
    let pageHtml = '';

    try {
      pageHtml = await axiosGetHtml(item.url, { referer: this.listUrl || this.baseUrl });
      if (this.parser === 'timesoccer') {
        embedUrl = this.extractTimesoccerEmbed(pageHtml, item.url);
        m3u8 = mediaFileUrl(embedUrl) || extractDasfootballContentUrl(pageHtml);
      } else {
        embedUrl = this.extractEmbedFromHtml(pageHtml, item.url);
        m3u8 = this.extractPageM3u8(pageHtml, item.url) || extractDasfootballContentUrl(pageHtml);
      }
    } catch (err) {
      logger.debug('Highlight match axios failed', {
        title: item.title,
        error: err.message,
      });
    }

    const streamable =
      this.extractStreamableEmbed(pageHtml) ||
      (/streamable\.com/i.test(unwrapEmbedTarget(embedUrl)) ? unwrapEmbedTarget(embedUrl) : '');
    if (streamable) {
      const file = isDirectMediaUrl(await this.resolveStreamableFile(streamable));
      if (file) {
        const id = String(streamable).match(/streamable\.com\/(?:e|o)\/([a-z0-9]+)/i)?.[1];
        return {
          ...item,
          embedUrl: id ? `https://streamable.com/e/${id}` : streamable,
          m3u8: file,
        };
      }
    }

    embedUrl = unwrapEmbedTarget(embedUrl) || embedUrl;
    if (/tinyurl\.com/i.test(embedUrl || '')) {
      const resolved = await resolveEmbedRedirect(embedUrl);
      if (resolved) embedUrl = unwrapEmbedTarget(resolved) || resolved;
    }
    m3u8 = isDirectMediaUrl(m3u8);
    const embedMedia = isDirectMediaUrl(embedUrl);
    if (!m3u8 && embedMedia) {
      m3u8 = (await remoteMediaPlayable(embedMedia, item.url || this.baseUrl)) ? embedMedia : null;
    }

    if (!embedUrl && this.browser && this.parser !== 'socolive' && this.parser !== 'timesoccer') {
      await runExclusivePuppeteerTask(async () => {
        const page = await this.browser.newPage();
        try {
          await page.goto(item.url, {
            waitUntil: 'domcontentloaded',
            timeout: this.browser.timeout,
          });
          await sleep(1200);
          const html = await page.content();
          embedUrl = unwrapEmbedTarget(this.extractEmbedFromHtml(html, item.url));
          if (!m3u8) m3u8 = this.extractPageM3u8(html, item.url);
          if (!pageHtml) pageHtml = html;
        } finally {
          await this.browser.safeClosePage(page);
        }
      });
    }

    if (!m3u8 && /ok\.ru/i.test(`${embedUrl || ''} ${pageHtml}`)) {
      let okHtml = pageHtml;
      if (!extractOkCdnUrl(okHtml) && embedUrl) {
        try {
          okHtml = await axiosGetHtml(embedUrl, { referer: item.url || this.baseUrl });
        } catch (err) {
          logger.debug('OK.ru embed fetch failed', { title: item.title, error: err.message });
        }
      }
      const okFile = extractOkCdnUrl(okHtml);
      if (okFile) {
        m3u8 = okFile;
        if (!embedUrl || !/ok\.ru/i.test(embedUrl)) {
          const found = String(pageHtml).match(/https?:\/\/ok\.ru\/videoembed\/\d+/i);
          if (found) embedUrl = found[0];
        }
      }
    }

    if (!m3u8 && embedUrl && /streamable\.com/i.test(embedUrl)) {
      m3u8 = isDirectMediaUrl(await this.resolveStreamableFile(embedUrl));
    }
    if (
      !m3u8 &&
      embedUrl &&
      embedUrl !== item.url &&
      !isDirectMediaUrl(embedUrl) &&
      !/ok\.ru|streamable\.com|dasfootball\.com/i.test(embedUrl)
    ) {
      m3u8 = isDirectMediaUrl(await this.findM3u8FromEmbed(embedUrl));
    }
    if (!m3u8 && mediaFileUrl(embedUrl)) {
      const file = mediaFileUrl(embedUrl);
      m3u8 = (await remoteMediaPlayable(file, item.url || this.baseUrl)) ? file : null;
    }
    if (m3u8 && !embedUrl) embedUrl = item.url;
    return { ...item, embedUrl: embedUrl || null, m3u8: m3u8 || null };
  }

  /**
   * Re-fetch playback for one stored highlight by visiting its original page.
   * Always ignores the cached m3u8 so a dead signed URL can be replaced.
   */
  async refreshPlayback(item) {
    const sourceItem = {
      ...(item || {}),
      url: item?.url || null,
      embedUrl: item?.embedUrl || item?.embed_url || null,
      m3u8: null,
    };
    if (!sourceItem.url) {
      return { ...sourceItem, m3u8: null, error: 'missing_source_url' };
    }
    const enriched = await this.enrichHighlight(sourceItem);
    const media = isDirectMediaUrl(enriched.m3u8);
    let referer = enriched.embedUrl || enriched.url || this.baseUrl;
    if (/okcdn\.ru|vkuser\.net/i.test(media || '')) referer = 'https://ok.ru/';
    else if (/streamable\.com/i.test(media || '')) referer = enriched.embedUrl || 'https://streamable.com/';
    else if (/wasabisys\.com|sportits\.com/i.test(media || '')) referer = enriched.url || this.baseUrl;
    return {
      ...enriched,
      embedUrl: enriched.embedUrl || null,
      embed_url: enriched.embedUrl || null,
      m3u8: media || null,
      headers: media
        ? {
            'User-Agent': process.env.USER_AGENT || DEFAULT_UA,
            Referer: referer,
          }
        : null,
    };
  }

  async findM3u8FromEmbed(embedUrl) {
    // 1) axios first
    try {
      const html = await axiosGetHtml(embedUrl, { referer: this.baseUrl });
      const htmlUrls = findStreamPatterns(html, embedUrl).flatMap((url) => {
        const hls = flvToM3u8(url);
        return hls ? [hls, url] : [url];
      });
      const picked = isDirectMediaUrl(pickBestM3u8(htmlUrls) || pickStreamUrl(htmlUrls));
      if (picked) {
        logger.debug('Highlight m3u8 found via axios', { embedUrl });
        return picked;
      }
    } catch (err) {
      logger.debug('Highlight embed axios failed — trying puppeteer', {
        embedUrl,
        error: err.message,
      });
    }

    // 2) puppeteer-core fallback (skip for highlight2 — too heavy on 1GB when paging 5 days)
    if (!this.browser || this.parser === 'socolive' || this.parser === 'timesoccer') return null;

    return runExclusivePuppeteerTask(async () => {
      const page = await this.browser.newInterceptPage([/\.m3u8/i]);
      try {
        await page.goto(embedUrl, {
          waitUntil: 'domcontentloaded',
          timeout: this.browser.timeout,
        });
        await sleep(3000);
        await page.click('video, .vjs-big-play-button, .play-button, button').catch(() => {});
        await sleep(3500);

        const network = (page.__streamCapture?.getUniqueStreams() || []).map((s) => s.url);
        const html = await page.content();
        const htmlUrls = findStreamPatterns(html, embedUrl).flatMap((url) => {
          const hls = flvToM3u8(url);
          return hls ? [hls, url] : [url];
        });
        return isDirectMediaUrl(pickBestM3u8([...network, ...htmlUrls]));
      } finally {
        await this.browser.safeClosePage(page);
      }
    });
  }
}

function dasfootballSlug(url) {
  const path = String(url || '').split('?')[0].replace(/\/+$/, '');
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function titleFromDasfootballSlug(slug) {
  const parts = String(slug || '')
    .replace(/-highlights-\d{4}-\d{2}-\d{2}$/i, '')
    .replace(/-\d{4}-\d{2}-\d{2}-\d+$/i, '')
    .split('-vs-');
  const cap = (value) =>
    String(value || '')
      .split('-')
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  if (parts.length === 2 && parts[0] && parts[1]) return `${cap(parts[0])} vs ${cap(parts[1])}`;
  return cap(parts.join('-'));
}

function mediaFileUrl(value) {
  return isDirectMediaUrl(value);
}

/** Match-page VideoObject contentUrl. Host is Streamable or a direct MP4 bucket. */
function extractDasfootballContentUrl(html) {
  const text = unescapeDasfootball(html);
  for (const match of text.matchAll(/"contentUrl"\s*:\s*"(https?:[^"]+\.(?:mp4|m3u8)(?:\?[^"]*)?)"/gi)) {
    const file = isDirectMediaUrl(match[1]);
    if (file) return file;
  }
  return '';
}

function normalizeHighlightTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s+v(?:s\.?)?\s+/g, ' vs ')
    .trim();
}

function unescapeDasfootball(html) {
  return String(html || '')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"');
}

function dasfootballTeamsFor(logos, slug, title) {
  const team =
    (slug && logos.bySlug.get(slug)) ||
    logos.byTitle.get(normalizeHighlightTitle(title)) ||
    null;
  if (!team) return {};
  return {
    homeTeam: team.homeTeam || null,
    awayTeam: team.awayTeam || null,
    homeLogo: team.homeLogo || null,
    awayLogo: team.awayLogo || null,
  };
}

function extractDasfootballTeamLogos(html, absUrl) {
  const bySlug = new Map();
  const byTitle = new Map();
  const remember = (slug, title, team) => {
    if (!team.homeLogo && !team.awayLogo) return;
    if (slug) bySlug.set(slug, team);
    const key = normalizeHighlightTitle(title);
    if (key) byTitle.set(key, team);
  };

  const $ = load(String(html || ''));
  $('a[href*="-highlights-"]').each((_, el) => {
    const anchor = $(el);
    const slug = dasfootballSlug(anchor.attr('href') || '');
    const imgs = anchor.find('img[src*="/api/assets/football/teams/"]');
    if (imgs.length < 2) return;
    const homeTeam = String(imgs.eq(0).attr('alt') || '').trim() || null;
    const awayTeam = String(imgs.eq(1).attr('alt') || '').trim() || null;
    remember(slug, homeTeam && awayTeam ? `${homeTeam} vs ${awayTeam}` : '', {
      homeTeam,
      awayTeam,
      homeLogo: absUrl(imgs.eq(0).attr('src')) || null,
      awayLogo: absUrl(imgs.eq(1).attr('src')) || null,
    });
  });

  const text = unescapeDasfootball(html);
  const re =
    /"title"\s*:\s*"([^"]+)"[\s\S]{0,600}?"homeTeam"\s*:\s*\{[\s\S]{0,600}?"name"\s*:\s*"([^"]*)"[\s\S]{0,400}?"logoUrl"\s*:\s*"([^"]+)"[\s\S]{0,700}?"awayTeam"\s*:\s*\{[\s\S]{0,600}?"name"\s*:\s*"([^"]*)"[\s\S]{0,400}?"logoUrl"\s*:\s*"([^"]+)"/g;
  let match;
  while ((match = re.exec(text))) {
    remember(null, match[1], {
      homeTeam: match[2] || null,
      awayTeam: match[4] || null,
      homeLogo: absUrl(match[3]) || null,
      awayLogo: absUrl(match[5]) || null,
    });
  }

  return { bySlug, byTitle };
}

function extractDasfootballVideos(html) {
  const text = String(html || '');
  const videos = [];
  const seen = new Set();
  const push = (node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const type = node['@type'];
    if (type === 'VideoObject' && node.url && !seen.has(node.url)) {
      seen.add(node.url);
      videos.push(node);
    }
    if (Array.isArray(node.itemListElement)) node.itemListElement.forEach(push);
    if (Array.isArray(node['@graph'])) node['@graph'].forEach(push);
  };

  const $ = load(text);
  $('script').each((_, el) => {
    const body = $(el).text();
    if (!body || !/VideoObject/.test(body)) return;
    const type = String($(el).attr('type') || '');
    if (!/ld\+json/i.test(type) && !body.trim().startsWith('{') && !body.trim().startsWith('[')) return;
    try {
      const parsed = JSON.parse(body);
      (Array.isArray(parsed) ? parsed : [parsed]).forEach(push);
    } catch {
      /* flight payload is not raw JSON */
    }
  });
  if (videos.length) return videos;

  let from = 0;
  const needle = '"@type":"VideoObject"';
  while (from < text.length) {
    const idx = text.indexOf(needle, from);
    if (idx < 0) break;
    const start = text.lastIndexOf('{', idx);
    if (start < 0) {
      from = idx + needle.length;
      continue;
    }
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    const raw = text.slice(start, end + 1);
    try {
      push(JSON.parse(raw));
    } catch {
      try {
        push(JSON.parse(raw.replace(/\\u0026/gi, '&').replace(/\\\//g, '/')));
      } catch {
        /* skip malformed object */
      }
    }
    from = end + 1;
  }
  return videos;
}

function pickBestM3u8(urls) {
  const cleaned = [...new Set(urls)].map((url) => isDirectMediaUrl(url)).filter(Boolean);
  if (!cleaned.length) return null;
  return cleaned.sort((a, b) => {
    const score = (url) => {
      let s = 0;
      if (/\/manifest\/0\.m3u8/i.test(url)) s += 50;
      if (/master/i.test(url)) s += 40;
      if (/index\.m3u8/i.test(url)) s += 30;
      if (/1080|720/i.test(url)) s += 20;
      return s;
    };
    return score(b) - score(a);
  })[0];
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function resolveEmbedRedirect(url) {
  const target = String(url || '').trim();
  if (!/^https?:\/\/(?:www\.)?tinyurl\.com\//i.test(target)) return target;
  try {
    const res = await axios.get(target, {
      timeout: 15000,
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 400,
      headers: {
        'User-Agent': process.env.USER_AGENT || DEFAULT_UA,
        Accept: '*/*',
      },
    });
    const location = res.headers?.location || res.headers?.Location;
    return location ? new URL(location, target).href : target;
  } catch (err) {
    const location = err.response?.headers?.location || err.response?.headers?.Location;
    if (location) {
      try {
        return new URL(location, target).href;
      } catch {
        return '';
      }
    }
    return '';
  }
}

async function remoteMediaPlayable(url, referer) {
  try {
    const res = await axios.get(url, {
      timeout: 12000,
      maxRedirects: 5,
      responseType: 'arraybuffer',
      validateStatus: () => true,
      headers: {
        'User-Agent': process.env.USER_AGENT || DEFAULT_UA,
        Range: 'bytes=0-1023',
        ...(referer ? { Referer: referer } : {}),
      },
      maxContentLength: 8 * 1024 * 1024,
      maxBodyLength: 8 * 1024 * 1024,
    });
    return res.status === 200 || res.status === 206;
  } catch (err) {
    return /maxContentLength|maxBodyLength/i.test(String(err.message || ''));
  }
}

module.exports = {
  HighlightSource,
  parseDayMonthDate,
  MAX_ITEMS_CAP,
  isHighlightListDead,
  isDirectMediaUrl,
  unwrapEmbedTarget,
  extractOkCdnUrl,
};
