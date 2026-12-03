/**
 * GitHub upload retries a dropped socket before alerting.
 * Run: node scripts/testGithubRetry.js
 */
const { isTransientGithubError, withTransientRetries } = require('../src/services/githubService');

function assert(name, cond) {
  if (!cond) {
    console.error(`FAIL ${name}`);
    process.exitCode = 1;
    return;
  }
  console.log(`ok ${name}`);
}

assert(
  'socket hang up is retried',
  isTransientGithubError({ message: 'socket hang up', code: 'ECONNRESET' })
);
assert(
  'nested cause hang up is retried',
  isTransientGithubError({
    message: 'request failed',
    cause: { code: 'ECONNRESET', message: 'socket hang up' },
  })
);
assert(
  'GitHub 503 is retried',
  isTransientGithubError({ message: 'GitHub HTTP 503', status: 503 })
);
assert(
  '401 is not retried',
  !isTransientGithubError({
    message: 'Bad credentials',
    response: { status: 401 },
  })
);

(async () => {
  let attempts = 0;
  const result = await withTransientRetries(
    async () => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error('socket hang up');
        err.code = 'ECONNRESET';
        throw err;
      }
      return { uploaded: true };
    },
    { retries: 4, sleepFn: async () => {} }
  );
  assert('recovers after two hang-ups', result.uploaded === true && attempts === 3);

  let authAttempts = 0;
  let authThrew = false;
  try {
    await withTransientRetries(
      async () => {
        authAttempts += 1;
        const err = new Error('Bad credentials');
        err.response = { status: 401 };
        throw err;
      },
      { retries: 4, sleepFn: async () => {} }
    );
  } catch (err) {
    authThrew = err.message === 'Bad credentials';
  }
  assert('auth failure is not retried', authThrew && authAttempts === 1);

  if (process.exitCode) process.exit(process.exitCode);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
