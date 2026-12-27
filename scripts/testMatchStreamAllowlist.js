/**
 * Match/stream discovery stays on Cakhia and Socolive only.
 * Run: node scripts/testMatchStreamAllowlist.js
 */
const assert = require('assert');
const {
  applyMatchStreamAllowlist,
  setMatchStreamDomains,
  isAllowedMatchStreamSource,
  assertAllowedMatchStreamSource,
  resolveManualMatchUrlSource,
  isOtherMatchUrlSource,
} = require('../src/sources/matchStreamSites');
const {
  buildEngineStreamingSources,
  isEngineStreamingSource,
  listManageableSourceNames,
} = require('../src/sources/registry');
const { preferLocalSources } = require('../src/services/configLoader');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const mixed = {
  fixtureSource: 'auto',
  sources: [
    { name: 'fotmob', type: 'fixtures', enabled: true },
    {
      name: 'cakhia',
      type: 'streaming',
      enabled: true,
      domains: ['https://cakhiapp.io'],
      playbackHeaders: { Referer: 'https://cakhiapp.io/' },
    },
    {
      name: 'xoilac',
      type: 'streaming',
      enabled: true,
      domains: ['https://xoilacxyc.io'],
    },
    {
      name: 'phut',
      type: 'streaming',
      enabled: true,
      domains: ['https://90phutgg.io'],
    },
    {
      name: 'socolive',
      type: 'streaming',
      enabled: true,
      domains: ['https://socoliveza.tv'],
      playbackHeaders: { Referer: 'https://socoliveza.tv/' },
    },
    { name: 'highlight2', type: 'highlights', enabled: true, domains: ['https://socolivezq.tv/'] },
    { name: 'results', type: 'results', enabled: true, domains: ['https://socolivezcq.tv/kqbd/'] },
  ],
};

console.log('Match stream allowlist');
const cleaned = applyMatchStreamAllowlist(mixed);
const names = cleaned.sources.map((s) => s.name);
check('drops xoilac and phut', !names.includes('xoilac') && !names.includes('phut'));
check('keeps fixtures, highlights, and results', names.includes('fotmob') && names.includes('highlight2') && names.includes('results'));
check(
  'moves stale Cakhia host to cakhiazcl.tv',
  cleaned.sources.find((s) => s.name === 'cakhia').domains[0] === 'https://cakhiazcl.tv' &&
    cleaned.sources.find((s) => s.name === 'cakhia').playbackHeaders.Referer === 'https://cakhiazcl.tv/'
);
check(
  'moves stale Socolive host to socolivezbc.tv',
  cleaned.sources.find((s) => s.name === 'socolive').domains[0] === 'https://socolivezbc.tv' &&
    cleaned.sources.find((s) => s.name === 'socolive').playbackHeaders.Referer === 'https://socolivezbc.tv/'
);

const custom = applyMatchStreamAllowlist({
  sources: [
    {
      name: 'cakhia',
      type: 'streaming',
      enabled: true,
      domains: ['https://cakhia-next.tv'],
      playbackHeaders: { Referer: 'https://old.example/' },
    },
  ],
});
check(
  'keeps a later admin domain and syncs Referer',
  custom.sources[0].domains[0] === 'https://cakhia-next.tv' &&
    custom.sources[0].playbackHeaders.Referer === 'https://cakhia-next.tv/'
);

const saved = setMatchStreamDomains(cleaned, {
  cakhia: 'https://cakhiazcl.tv/',
  socolive: 'https://socolivezbc.tv/',
});
check(
  'remote config can set the two websites',
  saved.sources.find((s) => s.name === 'cakhia').domains[0] === 'https://cakhiazcl.tv' &&
    saved.sources.find((s) => s.name === 'socolive').domains[0] === 'https://socolivezbc.tv'
);

const feedSaved = setMatchStreamDomains(
  {
    sources: [
      {
        name: 'cakhia',
        type: 'streaming',
        enabled: true,
        domains: ['https://cakhiazcl.tv'],
      },
      {
        name: 'socolive',
        type: 'streaming',
        enabled: true,
        domains: ['https://socolivezbc.tv'],
      },
      {
        name: 'highlight2',
        type: 'highlights',
        enabled: true,
        domains: ['https://socolivezq.tv/'],
        paths: { list: '/video-highlight/', page: '/video-highlight/page/{page}/' },
        notes: 'List host https://socolivezq.tv/.',
      },
      {
        name: 'results',
        type: 'results',
        enabled: true,
        domains: ['https://socolivezcq.tv/kqbd/'],
        paths: {
          page: 'https://socolivezcq.tv/kqbd/',
          api: 'https://fb-api.apiscoreflow.com/football/match/recent/',
        },
      },
    ],
  },
  {
    cakhia: 'https://cakhiazcl.tv/',
    socolive: 'https://socolivezbc.tv/',
    highlight2: 'https://highlight-next.tv/',
    results: 'https://results-next.tv/',
  }
);
const highlight2 = feedSaved.sources.find((s) => s.name === 'highlight2');
const results = feedSaved.sources.find((s) => s.name === 'results');
check(
  'highlight2 website change keeps relative highlight paths',
  highlight2.domains[0] === 'https://highlight-next.tv/' &&
    highlight2.paths.list === '/video-highlight/' &&
    highlight2.notes.includes('highlight-next.tv')
);
check(
  'results host change keeps /kqbd/ and the score API',
  results.domains[0] === 'https://results-next.tv/kqbd/' &&
    results.paths.page === 'https://results-next.tv/kqbd/' &&
    results.paths.api === 'https://fb-api.apiscoreflow.com/football/match/recent/'
);
check(
  'socolive stream domain stays separate from highlight2 and results',
  feedSaved.sources.find((s) => s.name === 'socolive').domains[0] === 'https://socolivezbc.tv'
);

check('xoilac is not an allowed match stream source', isAllowedMatchStreamSource('xoilac') === false);
check('cakhia is allowed', isAllowedMatchStreamSource('cakhia') === true);
assert.throws(() => assertAllowedMatchStreamSource('xoilac'), /cakhia or socolive/);
passed += 1;
console.log('  PASS  rejects a retired match URL source');

check(
  'manual other-website URL is stored as other:<host>',
  resolveManualMatchUrlSource('other', 'https://player.example/live/match') ===
    'other:player.example'
);
check(
  'manual Cakhia URL stays cakhia even if Other website is selected',
  resolveManualMatchUrlSource('other', 'https://cakhiazcl.tv/truc-tiep/foo') === 'cakhia'
);
check('other:player.example is an other Match URL source', isOtherMatchUrlSource('other:player.example'));

check(
  'engine ignores enabled xoilac config',
  isEngineStreamingSource({ name: 'xoilac', type: 'streaming', enabled: true }) === false
);
check(
  'engine keeps enabled cakhia',
  isEngineStreamingSource({ name: 'cakhia', type: 'streaming', enabled: true }) === true
);

const built = buildEngineStreamingSources(mixed, {});
check(
  'stream engine builds only the two allowed sources',
  built.map((s) => s.name).sort().join(',') === 'cakhia,socolive'
);

const manageable = listManageableSourceNames(mixed);
check(
  'admin source list omits retired streaming sites',
  !manageable.includes('xoilac') &&
    !manageable.includes('phut') &&
    manageable.includes('cakhia') &&
    manageable.includes('socolive')
);

const preferred = applyMatchStreamAllowlist(
  preferLocalSources(mixed, { sources: mixed.sources }, true)
);
check(
  'local config allowlist still drops extra streaming sites',
  preferred.sources.filter((s) => s.type === 'streaming').map((s) => s.name).join(',') ===
    'cakhia,socolive'
);

console.log(`\n${passed} passed`);
