/**
 * Domain auto-update tests: rewrite sources.json only after a same-site check.
 * Run: node scripts/testDomainAutoUpdate.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  rewriteSourcesDoc,
  verifySameSiteHtml,
  replaceHostInText,
} = require('../src/monitor/domainAutoUpdate');
const { DomainMonitor } = require('../src/monitor/domain.monitor');

let passed = 0;
let failed = 0;
function assert(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'domain-auto-'));
}

const SAMPLE = {
  updatedAt: '2026-12-24T00:00:00.000Z',
  sources: [
    {
      name: 'socolive',
      type: 'streaming',
      enabled: true,
      domains: ['https://socoliveza.tv'],
      notes: 'https://socoliveza.tv/',
      playbackHeaders: { Referer: 'https://socoliveza.tv/' },
      selectors: { matchCard: ['.grid-matches__item'] },
    },
    {
      name: 'highlight2',
      type: 'highlights',
      enabled: true,
      domains: ['https://socoliveza.tv/'],
      selectors: { card: ['.highlight__item'] },
    },
    {
      name: 'results',
      type: 'results',
      enabled: true,
      domains: ['https://socoliveza.tv/kqbd/'],
      paths: { page: 'https://socoliveza.tv/kqbd/' },
      selectors: { card: ['.as-match'] },
    },
    {
      name: 'cakhia',
      type: 'streaming',
      enabled: true,
      domains: ['https://cakhiapp.io'],
      playbackHeaders: { Referer: 'https://cakhiapp.io/' },
      selectors: { matchCard: ['.grid-matches__item'] },
    },
  ],
};

function footballHtml(marker) {
  return `<html><body>${'match listing '.repeat(20)}<div class="${marker}">live</div></body></html>`;
}

async function run() {
  console.log('Rewrite helpers');
  assert(
    'referer host is replaced and path kept',
    replaceHostInText('https://socoliveza.tv/kqbd/', 'socoliveza.tv', 'https://socolivezbb.tv/') ===
      'https://socolivezbb.tv/kqbd/'
  );
  const rewritten = rewriteSourcesDoc(SAMPLE, {
    oldDomain: 'https://socoliveza.tv/',
    newDomain: 'https://socolivezbb.tv/',
  });
  assert('socolive family hosts are rewritten', rewritten.changed && rewritten.sources.includes('socolive') && rewritten.sources.includes('highlight2') && rewritten.sources.includes('results'));
  assert('unrelated cakhia host stays unchanged', rewritten.doc.sources.find((s) => s.name === 'cakhia').domains[0] === 'https://cakhiapp.io');
  assert('results path is preserved', rewritten.doc.sources.find((s) => s.name === 'results').paths.page === 'https://socolivezbb.tv/kqbd/');

  console.log('Same-site verification');
  assert('matching selector is accepted', verifySameSiteHtml(footballHtml('grid-matches__item'), SAMPLE.sources[0]).ok === true);
  assert('parking page is rejected', verifySameSiteHtml(`${'parked '.repeat(40)} buy this domain`, SAMPLE.sources[0]).ok === false);
  assert('page without source selectors is rejected', verifySameSiteHtml(footballHtml('unrelated-card'), SAMPLE.sources[0]).reason === 'selectors_missing');

  console.log('Domain monitor auto-update');
  const dir = tempDir();
  const sourcesPath = path.join(dir, 'sources.json');
  fs.writeFileSync(sourcesPath, JSON.stringify(SAMPLE, null, 2));
  const alerts = [];
  const monitor = new DomainMonitor({
    env: { DOMAIN_AUTO_UPDATE: 'true', DOMAIN_CHECK_FAIL_THRESHOLD: '1' },
    statePath: path.join(dir, 'state.json'),
    sourcesPath,
    telegram: {
      streamingDomainChanged: async (payload) => {
        alerts.push(payload);
      },
      websiteError: async () => {},
    },
    pipeline: {
      configLoader: {
        load: async () => ({ sources: JSON.parse(fs.readFileSync(sourcesPath, 'utf8')) }),
      },
    },
  });

  monitor._probeUrl = async (url) => {
    const host = String(url);
    if (host.includes('socoliveza.tv')) {
      return {
        reachable: true,
        status: 200,
        finalUrl: 'https://socolivezbb.tv/',
        body: footballHtml('grid-matches__item'),
      };
    }
    if (host.includes('socolivezbb.tv')) {
      return {
        reachable: true,
        status: 200,
        finalUrl: 'https://socolivezbb.tv/',
        body: footballHtml('grid-matches__item'),
      };
    }
    return { reachable: true, status: 200, finalUrl: url, body: footballHtml('grid-matches__item') };
  };

  const moved = await monitor._checkSource({
    name: 'socolive',
    primary: 'https://socoliveza.tv',
    domains: ['https://socoliveza.tv'],
    config: SAMPLE.sources[0],
  });
  const saved = JSON.parse(fs.readFileSync(sourcesPath, 'utf8'));
  assert('confirmed redirect auto-updates sources.json', moved.autoUpdated === true);
  assert('socolive domain is now the new host', saved.sources.find((s) => s.name === 'socolive').domains[0].includes('socolivezbb.tv'));
  assert('highlight2 follows the socolive host change', saved.sources.find((s) => s.name === 'highlight2').domains[0].includes('socolivezbb.tv'));
  assert('telegram reports automatic update', alerts[0]?.autoUpdated === true);

  const retryDir = tempDir();
  const retryPath = path.join(retryDir, 'sources.json');
  fs.writeFileSync(retryPath, JSON.stringify(SAMPLE, null, 2));
  const retryAlerts = [];
  let retrySends = 0;
  const retryMonitor = new DomainMonitor({
    env: { DOMAIN_AUTO_UPDATE: 'true', DOMAIN_CHECK_FAIL_THRESHOLD: '1' },
    statePath: path.join(retryDir, 'state.json'),
    sourcesPath: retryPath,
    telegram: {
      streamingDomainChanged: async (payload) => {
        retrySends += 1;
        retryAlerts.push(payload);
        if (retrySends === 1) return { ok: false, reason: 'send_failed' };
        return { ok: true };
      },
      websiteError: async () => {},
    },
    pipeline: {
      configLoader: {
        load: async () => ({ sources: JSON.parse(fs.readFileSync(retryPath, 'utf8')) }),
      },
    },
  });
  retryMonitor._probeUrl = monitor._probeUrl;
  await retryMonitor._checkSource({
    name: 'socolive',
    primary: 'https://socoliveza.tv',
    domains: ['https://socoliveza.tv'],
    config: SAMPLE.sources[0],
  });
  const retrySaved = JSON.parse(fs.readFileSync(retryPath, 'utf8'));
  assert(
    'failed telegram send still keeps the automatic domain update',
    retrySaved.sources.find((s) => s.name === 'socolive').domains[0].includes('socolivezbb.tv')
  );
  assert('failed telegram send stays pending', Boolean(retryMonitor.state.sources.socolive.pendingDomainAlert));
  await retryMonitor._checkSource({
    name: 'socolive',
    primary: 'https://socolivezbb.tv/',
    domains: ['https://socolivezbb.tv/'],
    config: {
      ...SAMPLE.sources[0],
      domains: ['https://socolivezbb.tv/'],
    },
  });
  assert('next domain check retries the automatic-update telegram alert', retrySends === 2 && retryAlerts[1]?.autoUpdated === true);
  assert('successful retry clears the pending telegram alert', !retryMonitor.state.sources.socolive.pendingDomainAlert);

  const highlightDir = tempDir();
  const highlightPath = path.join(highlightDir, 'sources.json');
  const highlightDoc = {
    sources: [
      {
        name: 'highlight2',
        type: 'highlights',
        enabled: true,
        domains: ['https://socolivezq.tv/'],
        paths: { list: '/video-highlight/' },
        selectors: { card: ['.highlight__item'] },
      },
    ],
  };
  fs.writeFileSync(highlightPath, JSON.stringify(highlightDoc, null, 2));
  const highlightAlerts = [];
  const highlightMonitor = new DomainMonitor({
    env: { DOMAIN_AUTO_UPDATE: 'true', DOMAIN_CHECK_FAIL_THRESHOLD: '1' },
    statePath: path.join(highlightDir, 'state.json'),
    sourcesPath: highlightPath,
    telegram: {
      streamingDomainChanged: async (payload) => {
        highlightAlerts.push(payload);
        return { ok: true };
      },
      websiteError: async () => {},
    },
  });
  highlightMonitor._probeUrl = async (url) => {
    if (String(url).includes('socolivezq.tv')) {
      return {
        reachable: true,
        status: 200,
        finalUrl: 'https://highlight-next.tv/',
        body: footballHtml('highlight__item'),
      };
    }
    return {
      reachable: true,
      status: 200,
      finalUrl: url,
      body: footballHtml('highlight__item'),
    };
  };
  const highlightMoved = await highlightMonitor._checkSource({
    name: 'highlight2',
    primary: 'https://socolivezq.tv/',
    domains: ['https://socolivezq.tv/'],
    config: highlightDoc.sources[0],
  });
  assert('highlight2 automatic domain update succeeds', highlightMoved.autoUpdated === true);
  assert(
    'highlight2 automatic domain update sends telegram',
    highlightAlerts[0]?.source === 'highlight2' && highlightAlerts[0]?.autoUpdated === true
  );

  const parkDir = tempDir();
  const parkPath = path.join(parkDir, 'sources.json');
  fs.writeFileSync(parkPath, JSON.stringify(SAMPLE, null, 2));
  const parkAlerts = [];
  const parkMonitor = new DomainMonitor({
    env: { DOMAIN_AUTO_UPDATE: 'true' },
    statePath: path.join(parkDir, 'state.json'),
    sourcesPath: parkPath,
    telegram: {
      streamingDomainChanged: async (payload) => {
        parkAlerts.push(payload);
      },
      websiteError: async () => {},
    },
  });
  parkMonitor._probeUrl = async (url) => {
    if (String(url).includes('socoliveza.tv')) {
      return {
        reachable: true,
        status: 200,
        finalUrl: 'https://parked-example.tv/',
        body: `${'x'.repeat(220)} buy this domain`,
      };
    }
    return {
      reachable: true,
      status: 200,
      finalUrl: url,
      body: `${'x'.repeat(220)} buy this domain`,
    };
  };
  const parked = await parkMonitor._checkSource({
    name: 'socolive',
    primary: 'https://socoliveza.tv',
    domains: ['https://socoliveza.tv'],
    config: SAMPLE.sources[0],
  });
  const parkSaved = JSON.parse(fs.readFileSync(parkPath, 'utf8'));
  assert('parking redirect does not rewrite sources.json', parked.autoUpdated === false && parkSaved.sources[0].domains[0] === 'https://socoliveza.tv');
  assert('parking redirect still alerts for a manual update', parkAlerts[0]?.autoUpdated === false);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
