const assert = require('assert');
const {
  looksLikeM3u8,
  resolveSourceFromUrl,
  resolveMainLiveExtractSource,
  needsMainLiveExtract,
} = require('../src/admin/services/mainLiveExtractPolicy');
const { mapExtractedStream } = require('../src/admin/services/mainLiveExtract');
const { toPublicMatch } = require('../src/services/jsonGenerator');

function source(name, domains) {
  return { name, config: { name, domains } };
}

const sources = [
  source('cakhia', ['https://cakhiazcl.tv/']),
  source('socolive', ['https://socolivezbc.tv/']),
];

assert.strictEqual(looksLikeM3u8('https://cdn.example/live/index.m3u8'), true);
assert.strictEqual(looksLikeM3u8('https://cakhiazaa.tv/truc-tiep/abc'), false);

assert.strictEqual(
  resolveSourceFromUrl(sources, 'https://cakhiazcl.tv/truc-tiep/foo', '').name,
  'cakhia'
);
assert.strictEqual(
  resolveSourceFromUrl(sources, 'https://other.example/match', 'socolive').name,
  'socolive'
);
assert.strictEqual(
  resolveSourceFromUrl(sources, 'https://unknown.example/match', ''),
  null,
  'unknown host does not inherit the first source'
);
assert.strictEqual(
  resolveMainLiveExtractSource(sources, 'https://unknown.example/match', 'socolive'),
  null,
  'other-website host does not use the Socolive parser'
);
assert.strictEqual(
  resolveMainLiveExtractSource(sources, 'https://cakhiazcl.tv/truc-tiep/foo', 'other').name,
  'cakhia',
  'Cakhia host still uses the Cakhia source'
);

const kickoff = 1_700_000_000;
const page = {
  matchUrl: 'https://cakhiazaa.tv/truc-tiep/foo',
  status: 'Scheduled',
  kickoff: new Date(kickoff * 1000).toISOString(),
  streams: [],
  matchUrlExtractAttempts: 0,
};

assert.strictEqual(
  needsMainLiveExtract(page, { nowSec: kickoff - 46 * 60 }),
  false,
  'no search before kickoff−45'
);
assert.strictEqual(
  needsMainLiveExtract(page, { nowSec: kickoff - 45 * 60 }),
  true,
  'first search at kickoff−45'
);
assert.strictEqual(
  needsMainLiveExtract(
    {
      ...page,
      matchUrlExtractAttempts: 1,
      matchUrlExtractAt: new Date((kickoff - 30 * 60) * 1000).toISOString(),
    },
    { nowSec: kickoff - 16 * 60 }
  ),
  false,
  'second search waits 15 minutes'
);
assert.strictEqual(
  needsMainLiveExtract(
    {
      ...page,
      matchUrlExtractAttempts: 1,
      matchUrlExtractAt: new Date((kickoff - 30 * 60) * 1000).toISOString(),
    },
    { nowSec: kickoff - 15 * 60 }
  ),
  true,
  'second search 15 minutes after the first'
);
assert.strictEqual(
  needsMainLiveExtract(
    {
      ...page,
      matchUrlExtractAttempts: 2,
      matchUrlExtractAt: new Date((kickoff - 15 * 60) * 1000).toISOString(),
    },
    { nowSec: kickoff }
  ),
  true,
  'keep searching at kickoff after earlier misses'
);
assert.strictEqual(
  needsMainLiveExtract(
    {
      ...page,
      matchUrlExtractAttempts: 3,
      matchUrlExtractAt: new Date((kickoff + 15 * 60) * 1000).toISOString(),
    },
    { nowSec: kickoff + 30 * 60 }
  ),
  true,
  'last search at kickoff+30'
);
assert.strictEqual(
  needsMainLiveExtract(
    {
      ...page,
      matchUrlExtractAttempts: 4,
      matchUrlExtractAt: new Date((kickoff + 15 * 60) * 1000).toISOString(),
    },
    { nowSec: kickoff + 31 * 60 }
  ),
  false,
  'stop after kickoff+30 when no stream was found'
);
assert.strictEqual(
  needsMainLiveExtract({ ...page, status: 'END' }, { nowSec: kickoff - 30 * 60 }),
  false
);
assert.strictEqual(
  needsMainLiveExtract(
    {
      ...page,
      status: 'LIVE',
      streams: [{ source: 'cakhia', url: 'https://cdn.example/a.m3u8' }],
    },
    { nowSec: kickoff - 10 * 60 }
  ),
  false
);
assert.strictEqual(
  needsMainLiveExtract(
    {
      ...page,
      status: 'LIVE',
      streams: [{ source: 'cakhia', url: 'https://cdn.example/a.m3u8' }],
    },
    { force: true, nowSec: kickoff - 46 * 60 }
  ),
  false,
  'force still waits for kickoff−45'
);
assert.strictEqual(
  needsMainLiveExtract(
    {
      matchUrl: 'https://cdn.example/live/index.m3u8',
      status: 'Scheduled',
      kickoff: page.kickoff,
      streams: [],
    },
    { nowSec: kickoff - 120 * 60 }
  ),
  true,
  'a pasted m3u8 is stored without waiting'
);
assert.strictEqual(
  needsMainLiveExtract(
    {
      ...page,
      matchUrls: [
        { url: page.matchUrl, source: 'cakhia', status: 'AVAILABLE' },
        { url: 'https://socolivezbc.tv/truc-tiep/foo', source: 'socolive' },
      ],
      streams: [{ source: 'cakhia', url: 'https://cdn.example/a.m3u8' }],
    },
    { nowSec: kickoff - 10 * 60 }
  ),
  true,
  'a second admin Match URL still needs its own stream'
);
assert.strictEqual(
  needsMainLiveExtract(
    {
      ...page,
      matchUrls: [
        { url: page.matchUrl, source: 'cakhia', status: 'AVAILABLE' },
        { url: 'https://socolivezbc.tv/truc-tiep/foo', source: 'socolive', status: 'AVAILABLE' },
      ],
      streams: [
        { source: 'cakhia', url: 'https://cdn.example/a.m3u8', pageUrl: page.matchUrl },
        {
          source: 'socolive',
          url: 'https://cdn.example/b.m3u8',
          pageUrl: 'https://socolivezbc.tv/truc-tiep/foo',
        },
      ],
    },
    { force: true, nowSec: kickoff - 10 * 60 }
  ),
  false,
  'each admin Match URL stops after its own playable stream is saved'
);
assert.strictEqual(
  needsMainLiveExtract(
    {
      ...page,
      streams: [
        {
          source: 'cakhia',
          url: 'https://cdn.example/blocked.m3u8',
          validation: { ok: false, state: 'HTTP_403' },
          validationStatus: 'HTTP_403',
        },
      ],
    },
    { nowSec: kickoff - 10 * 60 }
  ),
  true,
  'HTTP 403 is not playable, so search continues'
);

// --- MainLive headers include Cookie like matches.json ---
{
  const withBrowserCookie = mapExtractedStream(
    {
      url: 'https://cdn.example/live/index.m3u8',
      quality: 'HD',
      keepPlaybackHeaders: true,
      headers: {
        'User-Agent': 'Mozilla/5.0 Browser',
        Referer: 'https://player.example/embed/',
        Origin: 'https://player.example',
        Cookie: 'session=abc; cf_clearance=xyz',
      },
    },
    {
      sourceName: 'cakhia',
      matchUrl: 'https://cakhiazaa.tv/truc-tiep/foo',
      sourceConfig: {
        playbackHeaders: {
          'User-Agent': 'Mozilla/5.0 Source',
          Referer: 'https://cakhiazaa.tv/',
          Cookie: 'source=only',
        },
      },
    }
  );
  assert.strictEqual(
    withBrowserCookie.headers.Cookie,
    'session=abc; cf_clearance=xyz',
    'browser Cookie wins for MainLive'
  );
  assert.strictEqual(
    withBrowserCookie.streamHeaders.Cookie,
    'session=abc; cf_clearance=xyz',
    'streamHeaders mirrors headers Cookie'
  );

  const fillFromSource = mapExtractedStream(
    {
      url: 'https://cdn.example/live/index.m3u8',
      quality: 'HD',
      keepPlaybackHeaders: true,
      headers: {
        'User-Agent': 'Mozilla/5.0 Browser',
        Referer: 'https://player.example/embed/',
      },
    },
    {
      sourceName: 'cakhia',
      matchUrl: 'https://cakhiazaa.tv/truc-tiep/foo',
      sourceConfig: {
        playbackHeaders: {
          Cookie: 'source=fallback',
          Referer: 'https://cakhiazaa.tv/',
        },
      },
    }
  );
  assert.strictEqual(
    fillFromSource.headers.Cookie,
    'source=fallback',
    'source Cookie fills gap when browser Cookie is missing'
  );

  const cookieOnlyOnStreamHeaders = mapExtractedStream(
    {
      url: 'https://cdn.example/live/index.m3u8',
      quality: 'HD',
      headers: {
        'User-Agent': 'Mozilla/5.0 Browser',
        Referer: 'https://player.example/embed/',
      },
      streamHeaders: {
        Cookie: 'sid=from-stream-headers',
      },
    },
    {
      sourceName: 'cakhia',
      matchUrl: 'https://cakhiazaa.tv/truc-tiep/foo',
      sourceConfig: {},
    }
  );
  assert.strictEqual(
    cookieOnlyOnStreamHeaders.headers.Cookie,
    'sid=from-stream-headers',
    'Cookie on streamHeaders is kept when headers omit it'
  );
  assert.strictEqual(
    cookieOnlyOnStreamHeaders.streamHeaders.Cookie,
    'sid=from-stream-headers',
    'saved streamHeaders keep the captured Cookie'
  );

  const published = toPublicMatch({
    matchId: 'test_cookie',
    homeTeam: 'A',
    awayTeam: 'B',
    league: 'L',
    status: 'LIVE',
    streams: [withBrowserCookie],
  });
  const pubStream = published.streams[0];
  assert.ok(pubStream.headers.Cookie, 'mainlive.json stream keeps Cookie');
  assert.ok(pubStream.streamHeaders.Cookie, 'mainlive.json streamHeaders keeps Cookie');
  assert.strictEqual(
    pubStream.headers.Cookie,
    'session=abc; cf_clearance=xyz',
    'published Cookie matches captured value'
  );
}

const { StreamValidator } = require('../src/services/streamValidator');
{
  const validator = new StreamValidator({ http: { async get() { throw new Error('unused'); } } });
  const merged = validator.headersWithResponseCookies(
    { Referer: 'https://player.example/embed/', Cookie: 'page=1' },
    'sid=from-playlist; Path=/; HttpOnly\ntoken=abc; Secure'
  );
  assert.ok(merged.Cookie.includes('page=1'), 'page cookie is kept');
  assert.ok(merged.Cookie.includes('sid=from-playlist'), 'playlist Set-Cookie is kept');
  assert.ok(merged.Cookie.includes('token=abc'), 'every Set-Cookie name is kept');
  assert.ok(!/Path=|HttpOnly|Secure/i.test(merged.Cookie), 'Set-Cookie attributes are not playback cookies');
}

console.log('testMainLiveExtract: ok');
