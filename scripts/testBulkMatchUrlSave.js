/**
 * Individual + bulk manual Match URL save.
 * Run: node scripts/testBulkMatchUrlSave.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { logger } = require('../src/utils/logger');
logger.silent = true;
for (const transport of logger.transports || []) transport.silent = true;

const { OverrideService } = require('../src/admin/services/overrideService');
const { saveBulkManualMatchUrls } = require('../src/admin/services/manualMatchUrlSave');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function makeMatch(id, extra = {}) {
  return {
    matchId: id,
    homeTeam: `Home ${id}`,
    awayTeam: `Away ${id}`,
    league: 'Test League',
    kickoff: '2026-12-30T18:00:00.000+06:30',
    status: 'Scheduled',
    pinned: false,
    featured: false,
    streams: extra.streams || [],
    streamUrl: extra.streamUrl || null,
    matchUrl: extra.matchUrl || null,
    ...extra,
  };
}

function createCtx(dir, matches) {
  const currentPath = path.join(dir, 'current.json');
  let current = {
    version: 1,
    generatedAt: new Date().toISOString(),
    timezone: 'Asia/Yangon',
    matchCount: matches.length,
    matches,
  };
  fs.writeFileSync(currentPath, JSON.stringify(current, null, 2));
  const overrides = new OverrideService(path.join(dir, 'admin'));
  const adminDocs = { matches: matches.map((m) => ({ ...m })) };
  let republishCount = 0;
  let extractCount = 0;
  const ctx = {
    cache: {
      currentPath,
      getCurrent: () => current,
      writeJson: (file, data) => {
        current = data;
        fs.writeFileSync(file, JSON.stringify(data, null, 2));
      },
    },
    overrides,
    adminMatches: {
      load: async () => adminDocs,
      upsert: async (input) => {
        const idx = adminDocs.matches.findIndex((m) => m.matchId === input.matchId);
        if (idx >= 0) {
          adminDocs.matches[idx] = {
            ...adminDocs.matches[idx],
            adminManual: {
              ...(adminDocs.matches[idx].adminManual || {}),
              source: input.source,
              matchUrl: input.matchUrl,
            },
          };
        }
        return { entry: input };
      },
      applyToMatches: (rows) =>
        rows.map((row) => {
          const found = adminDocs.matches.find((m) => m.matchId === row.matchId);
          return found ? { ...row, adminManual: found.adminManual || row.adminManual } : row;
        }),
    },
    publish: {
      republishFromCache: async () => {
        republishCount += 1;
        return { ok: true };
      },
    },
    pipeline: {
      run: async () => {
        extractCount += 1;
        return { ok: true };
      },
    },
    logService: { add: () => {} },
  };
  return {
    ctx,
    overrides,
    adminDocs,
    getCurrent: () => current,
    counts: () => ({ republishCount, extractCount }),
  };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulk-match-url-'));
  fs.mkdirSync(path.join(dir, 'admin'), { recursive: true });
  const matches = Array.from({ length: 10 }, (_, i) =>
    makeMatch(`match_${String(i + 1).padStart(3, '0')}`, {
      streams: i === 0 ? [{ url: 'https://cdn.example/keep.m3u8', name: 'HD' }] : [],
      streamUrl: i === 0 ? 'https://cdn.example/keep.m3u8' : null,
    })
  );
  const env = createCtx(dir, matches);

  console.log('TEST 1 individual Add URL path');
  const one = env.overrides.addManualMatchUrl('match_001', {
    source: 'cakhia',
    url: 'https://cakhiazcl.tv/live/match-001',
    addedBy: 'admin',
  });
  check('individual save stores one URL', one.url === 'https://cakhiazcl.tv/live/match-001');
  check(
    'individual save does not write other matches',
    !env.overrides.get('match_002')
  );

  console.log('TEST 2 five of ten');
  const five = await saveBulkManualMatchUrls(
    env.ctx,
    {
      matches: [1, 2, 3, 4, 5].map((n) => ({
        matchId: `match_${String(n).padStart(3, '0')}`,
        source: 'cakhia',
        url: `https://cakhiazcl.tv/live/bulk-${n}`,
      })),
    },
    { actor: 'admin' }
  );
  check('five valid URLs saved', five.saved === 5 && five.failed === 0, JSON.stringify(five));
  check(
    'unsaved matches stay empty',
    [6, 7, 8, 9, 10].every((n) => !env.overrides.get(`match_${String(n).padStart(3, '0')}`))
  );
  check('bulk republishes once', env.counts().republishCount === 1);

  console.log('TEST 3 two of ten');
  const two = await saveBulkManualMatchUrls(
    env.ctx,
    {
      matches: [
        { matchId: 'match_006', source: 'socolive', url: 'https://socolivezbc.tv/live/6' },
        { matchId: 'match_007', source: 'socolive', url: 'https://socolivezbc.tv/live/7' },
        { matchId: 'match_008', source: 'cakhia', url: '   ' },
        { matchId: 'match_009', source: 'cakhia', url: '' },
      ],
    },
    { actor: 'admin' }
  );
  check('exactly two saved', two.saved === 2, JSON.stringify(two));
  check('empty rows skipped', two.skipped === 2);
  check('match 008 has no override', !env.overrides.get('match_008'));

  console.log('TEST 4 no URLs');
  const none = await saveBulkManualMatchUrls(env.ctx, { matches: [] }, { actor: 'admin' });
  check('empty bulk saves nothing', none.saved === 0 && none.failed === 0);

  console.log('TEST 5 mixed valid and invalid');
  const mixed = await saveBulkManualMatchUrls(
    env.ctx,
    {
      matches: [
        { matchId: 'match_008', source: 'cakhia', url: 'https://cakhiazcl.tv/live/8' },
        { matchId: 'match_009', source: 'cakhia', url: 'not-a-url' },
        { matchId: 'missing_match', source: 'cakhia', url: 'https://cakhiazcl.tv/live/missing' },
      ],
    },
    { actor: 'admin' }
  );
  check('valid mixed row saved', mixed.saved === 1, JSON.stringify(mixed));
  check('invalid rows failed', mixed.failed === 2);
  check(
    'invalid match 009 was not written',
    !env.overrides.get('match_009')
  );

  console.log('TEST 6 edited pending URL');
  const edited = await saveBulkManualMatchUrls(
    env.ctx,
    {
      matches: [
        {
          matchId: 'match_010',
          source: 'other',
          url: 'https://player.example/live/edited-10',
        },
      ],
    },
    { actor: 'admin' }
  );
  const saved10 = env.overrides.get('match_010')?.manualMatchUrls?.[0];
  check('edited URL saved', edited.saved === 1 && saved10?.url === 'https://player.example/live/edited-10');
  check('other website stored as other:host', saved10?.source === 'other:player.example');

  console.log('TEST 7 update existing URL without damaging unrelated data');
  const before = env.getCurrent().matches.find((m) => m.matchId === 'match_001');
  const updated = await saveBulkManualMatchUrls(
    env.ctx,
    {
      matches: [
        {
          matchId: 'match_001',
          source: 'cakhia',
          url: 'https://cakhiazcl.tv/live/match-001-updated',
        },
      ],
    },
    { actor: 'admin' }
  );
  const after = env.getCurrent().matches.find((m) => m.matchId === 'match_001');
  const override = env.overrides.get('match_001');
  check('existing URL updated', updated.saved === 1 && override.manualMatchUrls[0].url.includes('updated'));
  check('unrelated stream URL preserved', after.streamUrl === 'https://cdn.example/keep.m3u8');
  check('unrelated streams preserved', (after.streams || [])[0]?.url === 'https://cdn.example/keep.m3u8');
  check('match identity preserved', after.homeTeam === before.homeTeam && after.matchId === 'match_001');
  check(
    'other saved matches still present',
    Boolean(env.overrides.get('match_002')?.manualMatchUrls?.length)
  );

  console.log(`\n${passed} passed, ${failed} failed`);
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
