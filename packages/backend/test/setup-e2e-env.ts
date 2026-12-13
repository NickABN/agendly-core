// Runs before each e2e test file. The e2e suite talks to a REAL Postgres:
// DATABASE_URL must be provided by the caller (never defaulted here, so a
// misconfigured run cannot touch a dev database by accident).
if (!process.env.DATABASE_URL) {
  throw new Error(
    'DATABASE_URL is required for e2e tests (point it at a disposable test database)',
  );
}

const databaseName = new URL(process.env.DATABASE_URL).pathname.slice(1);
if (!/(?:_test|_e2e)$/.test(databaseName)) {
  throw new Error(
    'DATABASE_URL must target a dedicated test database ending in _test or _e2e',
  );
}

process.env.NODE_ENV = 'test';
// Dummy, non-secret values: only satisfy boot-time config validation.
process.env.JWT_SECRET = 'e2e-only-dummy-secret-0123456789abcdef0123456789';
process.env.LOG_LEVEL = 'silent';
