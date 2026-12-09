const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { after, beforeEach, test } = require('node:test');
const adminApi = require('./admin');

const testPin = '7983';
const originalEnvironment = {
  ADMIN_PIN: process.env.ADMIN_PIN,
  ADMIN_SESSION_SECRET: process.env.ADMIN_SESSION_SECRET,
  DROPZONE_ADMIN_MODE: process.env.DROPZONE_ADMIN_MODE,
  FIREBASE_CLIENT_EMAIL: process.env.FIREBASE_CLIENT_EMAIL,
  FIREBASE_PRIVATE_KEY: process.env.FIREBASE_PRIVATE_KEY,
  FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
  FIREBASE_STORAGE_BUCKET: process.env.FIREBASE_STORAGE_BUCKET,
  NODE_ENV: process.env.NODE_ENV,
  VERCEL_ENV: process.env.VERCEL_ENV
};

function restoreEnvironment() {
  Object.entries(originalEnvironment).forEach(([key, value]) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
}

beforeEach(() => {
  process.env.ADMIN_PIN = testPin;
  process.env.ADMIN_SESSION_SECRET = 'test-session-secret-with-at-least-32-characters';
  process.env.DROPZONE_ADMIN_MODE = 'test';
  process.env.NODE_ENV = 'test';
  delete process.env.VERCEL_ENV;
  delete process.env.FIREBASE_CLIENT_EMAIL;
  delete process.env.FIREBASE_PRIVATE_KEY;
  delete process.env.FIREBASE_PROJECT_ID;
  delete process.env.FIREBASE_STORAGE_BUCKET;
  delete globalThis.__dropzoneAdminTestSessionSecret;
  globalThis.__dropzoneAdminPinAttempts = new Map();
  delete globalThis.__dropzoneAdminTestStore;
});

after(restoreEnvironment);

async function dispatch(method, body, { cookie = '', origin = 'http://dropzone.test', ip = '192.0.2.1' } = {}) {
  const response = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    }
  };
  await adminApi({
    method,
    headers: {
      host: 'dropzone.test',
      origin,
      cookie,
      'x-forwarded-for': ip
    },
    body,
    socket: { remoteAddress: '127.0.0.1' }
  }, response);
  return response;
}

test('local test mode opens an isolated admin session without PIN configuration', async () => {
  delete process.env.ADMIN_PIN;
  delete process.env.ADMIN_SESSION_SECRET;

  const entry = await dispatch('GET');
  assert.equal(entry.statusCode, 200);
  assert.equal(entry.body.authenticated, true);
  assert.equal(entry.body.mode, 'test');
  assert.match(entry.headers['Set-Cookie'], /Max-Age=43200/);
  const cookie = entry.headers['Set-Cookie'].split(';')[0];

  const session = await dispatch('GET', undefined, { cookie });
  assert.equal(session.statusCode, 200);
  assert.equal(session.body.authenticated, true);
  assert.equal(session.body.mode, 'test');
  assert.ok(session.body.expiresAt > entry.body.expiresAt);
  assert.match(session.headers['Set-Cookie'], /Max-Age=43200/);
  const renewedCookie = session.headers['Set-Cookie'].split(';')[0];

  const snapshot = await dispatch('POST', { action: 'snapshot' }, { cookie: renewedCookie });
  assert.equal(snapshot.statusCode, 200);
  assert.equal(snapshot.body.expiresAt, undefined);
  assert.equal(snapshot.headers['Set-Cookie'], undefined);
  assert.equal(snapshot.body.result.products[0].id, 'test-product-pending');
  assert.equal(snapshot.body.result.users[0].id, 'test-seller');

  const keepAlive = await dispatch('POST', { action: 'renew-session' }, { cookie: renewedCookie });
  assert.equal(keepAlive.statusCode, 200);
  assert.ok(keepAlive.body.expiresAt > session.body.expiresAt);
  assert.match(keepAlive.headers['Set-Cookie'], /Max-Age=43200/);

  const deletion = await dispatch('POST', {
    action: 'delete-product',
    id: 'test-product-pending'
  }, { cookie });
  assert.equal(deletion.statusCode, 200);
  assert.equal(deletion.body.result.deleted, true);
  const afterDeletion = await dispatch('POST', { action: 'snapshot' }, { cookie });
  assert.equal(afterDeletion.body.result.products.some(product => product.id === 'test-product-pending'), false);

  const logout = await dispatch('DELETE', undefined, { cookie });
  assert.equal(logout.statusCode, 200);
  assert.match(logout.headers['Set-Cookie'], /Max-Age=0/);
});

test('PIN retry throttling allows ten mistakes before a short cooldown', async () => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const response = await dispatch('POST', { action: 'login', pin: '0000' });
    assert.equal(response.statusCode, 401);
    assert.equal(response.body.error, 'invalid_pin');
  }

  const throttled = await dispatch('POST', { action: 'login', pin: '0000' });
  assert.equal(throttled.statusCode, 429);
  assert.equal(throttled.body.error, 'pin_rate_limited');
});

test('configured PIN ignores surrounding environment whitespace', async () => {
  process.env.ADMIN_PIN = ` ${testPin}\n`;

  const login = await dispatch('POST', { action: 'login', pin: testPin });

  assert.equal(login.statusCode, 200);
  assert.equal(login.body.authenticated, true);
});

test('configured PIN must match the four-digit login field', async () => {
  process.env.ADMIN_PIN = '12ab';

  const status = await dispatch('POST', { action: 'login', pin: '1234' });

  assert.equal(status.statusCode, 503);
  assert.equal(status.body.error, 'admin_pin_not_configured');
  assert.match(status.body.message, /4 ციფრი/);
});

test('missing or invalid PIN session configuration is reported without exposing values', async () => {
  delete process.env.DROPZONE_ADMIN_MODE;
  process.env.FIREBASE_PROJECT_ID = 'dropzone-test';
  process.env.FIREBASE_CLIENT_EMAIL = 'admin@dropzone-test.iam.gserviceaccount.com';
  process.env.FIREBASE_PRIVATE_KEY = 'test-key';
  process.env.FIREBASE_STORAGE_BUCKET = 'dropzone-test.firebasestorage.app';
  delete process.env.ADMIN_PIN;
  const missingPin = await dispatch('GET');
  assert.equal(missingPin.statusCode, 200);
  assert.equal(missingPin.body.localFallback, true);

  process.env.ADMIN_PIN = testPin;
  process.env.ADMIN_SESSION_SECRET = 'short-secret';
  const shortSecret = await dispatch('GET');
  assert.equal(shortSecret.statusCode, 503);
  assert.equal(shortSecret.body.error, 'admin_session_secret_invalid');
  assert.match(shortSecret.body.message, /ADMIN_SESSION_SECRET/);
  assert.doesNotMatch(shortSecret.body.message, /short-secret/);
});

test('missing shared-server configuration exposes only a local fallback status', async () => {
  delete process.env.DROPZONE_ADMIN_MODE;
  delete process.env.ADMIN_PIN;
  delete process.env.ADMIN_SESSION_SECRET;

  const status = await dispatch('GET');
  assert.equal(status.statusCode, 200);
  assert.deepEqual(status.body, { authenticated: false, localFallback: true, mode: 'local' });

  const snapshot = await dispatch('POST', { action: 'snapshot' });
  assert.equal(snapshot.statusCode, 503);
  assert.equal(snapshot.body.error, 'admin_pin_not_configured');
});

test('admin commission changes persist in the shared settings snapshot', async () => {
  const login = await dispatch('POST', { action: 'login', pin: testPin });
  const cookie = login.headers['Set-Cookie'].split(';')[0];

  const saved = await dispatch('POST', { action: 'save-commission', rate: 17.5 }, { cookie });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.body.result, { saved: true });

  const snapshot = await dispatch('POST', { action: 'snapshot' }, { cookie });
  assert.equal(snapshot.body.result.settings.commissionRate, 17.5);
});

test('delivery pricing settings persist and seller caps stay within the configured range', async () => {
  const login = await dispatch('POST', { action: 'login', pin: testPin });
  const cookie = login.headers['Set-Cookie'].split(';')[0];
  const settings = { baseFee: 3, perKmRate: 0.75, fallbackRate: 6, sellerFeeCap: 15 };

  const saved = await dispatch('POST', { action: 'save-delivery-settings', settings }, { cookie });
  assert.equal(saved.statusCode, 200);
  const snapshot = await dispatch('POST', { action: 'snapshot' }, { cookie });
  assert.deepEqual(snapshot.body.result.settings.deliverySettings, settings);

  const invalid = await dispatch('POST', {
    action: 'save-delivery-settings',
    settings: { ...settings, sellerFeeCap: 16 }
  }, { cookie });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.body.error, 'invalid_delivery_settings');
});

test('production PIN throttling reports missing Firebase configuration', async () => {
  delete process.env.DROPZONE_ADMIN_MODE;
  const correctlyEntered = await dispatch('POST', { action: 'login', pin: testPin });
  assert.equal(correctlyEntered.statusCode, 503);
  assert.equal(correctlyEntered.body.error, 'firebase_admin_not_configured');
});

test('malformed Firebase credentials return a clear configuration error', async () => {
  delete process.env.DROPZONE_ADMIN_MODE;
  process.env.FIREBASE_PROJECT_ID = 'dropzone-test';
  process.env.FIREBASE_CLIENT_EMAIL = 'admin@dropzone-test.iam.gserviceaccount.com';
  process.env.FIREBASE_PRIVATE_KEY = 'not-a-private-key';
  process.env.FIREBASE_STORAGE_BUCKET = 'dropzone-test.firebasestorage.app';

  const response = await dispatch('POST', { action: 'login', pin: testPin });
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.error, 'firebase_admin_configuration_invalid');
  assert.match(response.body.message, /FIREBASE_PRIVATE_KEY/);
  assert.doesNotMatch(response.body.message, /not-a-private-key/);
});

test('Firebase private keys with escaped LF or CRLF validate on the session status endpoint', async () => {
  delete process.env.DROPZONE_ADMIN_MODE;
  process.env.FIREBASE_PROJECT_ID = 'dropzone-test';
  process.env.FIREBASE_CLIENT_EMAIL = 'admin@dropzone-test.iam.gserviceaccount.com';
  process.env.FIREBASE_STORAGE_BUCKET = 'dropzone-test.firebasestorage.app';
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' });

  for (const escapedNewline of ['\\n', '\\r\\n']) {
    process.env.FIREBASE_PRIVATE_KEY = privateKey.replace(/\n/g, escapedNewline);

    const response = await dispatch('GET');

    assert.equal(response.statusCode, 401);
    assert.equal(response.body.error, 'session_required');
  }

  process.env.FIREBASE_PRIVATE_KEY = privateKey.replace(/\n/g, '\r\n');
  const actualCrlf = await dispatch('GET');
  assert.equal(actualCrlf.statusCode, 401);
  assert.equal(actualCrlf.body.error, 'session_required');
});

test('session status reports present but invalid Firebase credentials as a configuration error', async () => {
  delete process.env.DROPZONE_ADMIN_MODE;
  process.env.FIREBASE_PROJECT_ID = 'dropzone-test';
  process.env.FIREBASE_CLIENT_EMAIL = 'admin@dropzone-test.iam.gserviceaccount.com';
  process.env.FIREBASE_PRIVATE_KEY = 'not-a-private-key';
  process.env.FIREBASE_STORAGE_BUCKET = 'dropzone-test.firebasestorage.app';

  const response = await dispatch('GET');

  assert.equal(response.statusCode, 503);
  assert.equal(response.body.error, 'firebase_admin_configuration_invalid');

  process.env.FIREBASE_PRIVATE_KEY = '\\n';
  const emptyEscapedKey = await dispatch('GET');
  assert.equal(emptyEscapedKey.statusCode, 503);
  assert.equal(emptyEscapedKey.body.error, 'firebase_admin_configuration_invalid');
});

test('admin mutations reject untrusted origins', async () => {
  const response = await dispatch('POST', { action: 'login', pin: testPin }, {
    origin: 'https://attacker.example'
  });
  assert.equal(response.statusCode, 403);
});

test('production mode exposes local fallback status but blocks admin data without a PIN session', async () => {
  delete process.env.DROPZONE_ADMIN_MODE;
  const session = await dispatch('GET');
  assert.equal(session.statusCode, 200);
  assert.equal(session.body.localFallback, true);

  const snapshot = await dispatch('POST', { action: 'snapshot' });
  assert.equal(snapshot.statusCode, 401);
  assert.equal(snapshot.body.error, 'session_expired');

  const renewal = await dispatch('POST', { action: 'renew-session' });
  assert.equal(renewal.statusCode, 401);
  assert.equal(renewal.body.error, 'session_expired');
});

test('local test mode is unavailable on Vercel Preview', async () => {
  process.env.VERCEL_ENV = 'preview';
  const loggedErrors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => loggedErrors.push(args);
  try {
    const response = await dispatch('GET');
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.localFallback, true);
    assert.equal(loggedErrors.length, 0);
  } finally {
    console.error = originalConsoleError;
  }
});

test('production never auto-issues a local test admin session', async () => {
  process.env.NODE_ENV = 'production';
  const response = await dispatch('GET');
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.authenticated, false);
  assert.equal(response.body.localFallback, true);
  assert.equal(response.body.mode, 'local');
  assert.equal(response.headers['Set-Cookie'], undefined);
});
