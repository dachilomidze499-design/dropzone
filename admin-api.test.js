const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function createOfflineAdminApi(initialStorage, fetchImplementation = async () => ({
  ok: true,
  status: 200,
  headers: { get: () => 'application/json' },
  json: async () => ({
    authenticated: true,
    expiresAt: Date.now() + 60_000,
    mode: 'local'
  })
})) {
  const storage = new Map(Object.entries(initialStorage).map(([key, value]) => [key, JSON.stringify(value)]));
  const timeouts = new Set();
  const intervals = new Set();
  const events = { sessionExpired: 0, sessionRenewed: 0, expiresAt: 0 };
  let nextTimerId = 0;
  const window = {
    localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value))
    },
    setTimeout() {
      const id = ++nextTimerId;
      timeouts.add(id);
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    setInterval() {
      const id = ++nextTimerId;
      intervals.add(id);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    addEventListener() {}
  };
  const source = fs.readFileSync(path.join(__dirname, 'admin-api.js'), 'utf8');
  vm.runInNewContext(source, {
    window,
    document: {
      dispatchEvent(event) {
        if (event.type === 'dropzone-admin-session-expired') events.sessionExpired += 1;
        if (event.type === 'dropzone-admin-session-renewed') {
          events.sessionRenewed += 1;
          events.expiresAt = event.detail.expiresAt;
        }
      }
    },
    CustomEvent: class {
      constructor(type, options) {
        this.type = type;
        this.detail = options.detail;
      }
    },
    Event: class {
      constructor(type) {
        this.type = type;
      }
    },
    fetch: fetchImplementation
  });
  return {
    api: window.DropZoneAdminApi,
    events,
    timers: { timeouts, intervals },
    read(key) {
      const value = storage.get(key);
      return value === undefined ? null : JSON.parse(value);
    }
  };
}

test('offline admin moderates the storefront product localStorage records', async () => {
  const { api, read } = createOfflineAdminApi({
    'dz-user-products': [{
      id: 'local-product',
      name: 'Local product',
      price: 20,
      approvalStatus: 'Pending'
    }]
  });

  const session = await api.getSession();
  assert.equal(session.authenticated, true);
  assert.equal(session.mode, 'local');

  let products = [];
  api.subscribeAdminProducts(items => { products = items; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(products[0].id, 'local-product');

  await api.updateProduct('local-product', {
    approvalStatus: 'Approved',
    name: 'Updated product',
    price: 24
  });
  assert.equal(read('dz-user-products')[0].approvalStatus, 'Approved');
  assert.equal(read('dz-user-products')[0].name, 'Updated product');
  assert.equal(read('dz-user-products')[0].price, 24);
  assert.equal(read('dz_listings')[0].approvalStatus, 'Approved');

  await api.saveCommissionRate(17.5);
  assert.equal(read('dz-commission-rate'), 17.5);

  await api.deleteProduct('local-product');
  assert.deepEqual(read('dz-user-products'), []);
  assert.deepEqual(read('dz_listings'), []);
});

test('offline admin saves delivery pricing settings for the storefront', async () => {
  const { api, read } = createOfflineAdminApi({});
  await api.getSession();
  const settings = { baseFee: 3, perKmRate: 0.75, fallbackRate: 6, sellerFeeCap: 15 };
  await api.saveDeliverySettings(settings);
  assert.deepEqual(read('dz-delivery-settings'), settings);
});

test('offline admin loads and advances local storefront orders', async () => {
  const { api, read } = createOfflineAdminApi({
    'dz-user-products': [{ id: 'local-item', name: 'Local item', price: 25 }],
    'dz-payment-requests': [{
      id: 'local-payment',
      orderId: 'local-order',
      type: 'order',
      amount: 25,
      date: '2026-01-01T00:00:00.000Z',
      details: {
        productIds: ['local-item'],
        sellerId: 'local-seller',
        buyer: { name: 'Buyer', email: 'buyer@example.test' }
      }
    }]
  });

  await api.getSession();
  let orders = [];
  await api.subscribeAdminOrders(items => { orders = items; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(orders[0].id, 'local-order');

  await api.updateOrderStatus('local-order', 'shipped');
  assert.equal(read('dz-orders')[0].status, 'shipped');
  assert.ok(read('dz-orders')[0].shippedAt);
});

test('offline admin identifies and updates locally registered customer profiles', async () => {
  const { api, read } = createOfflineAdminApi({
    'dz-users': [{
      email: 'buyer@example.test',
      name: 'Local buyer',
      role: 'private',
      address: 'Tbilisi',
      socials: { phone: '+995555000000' }
    }]
  });

  await api.getSession();
  let users = [];
  api.subscribeAdminUsers(items => { users = items; });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(users.length, 1);
  assert.equal(users[0].id, 'buyer@example.test');
  assert.equal(users[0].profileCollection, 'users');
  assert.equal(users[0].name, 'Local buyer');

  await api.updateAdminUser(users[0].id, users[0].profileCollection, { verified: true });
  assert.equal(read('dz-users')[0].verified, true);
});

test('admin requires the API session when a static host does not provide the API route', async () => {
  const { api } = createOfflineAdminApi({
    'dz-user-products': [{ id: 'local-product', approvalStatus: 'Pending' }]
  }, async () => ({
    ok: false,
    status: 404,
    headers: { get: () => 'text/html; charset=utf-8' },
    json: async () => ({})
  }));

  await assert.rejects(api.getSession(), { code: 'admin_api_unavailable' });
  await assert.rejects(api.login('7983'), { code: 'admin_api_unavailable' });
});

test('admin does not treat an unconfigured server as an authenticated local session', async () => {
  const { api } = createOfflineAdminApi({}, async (_url, options) => ({
    ok: options.method === 'GET',
    status: options.method === 'GET' ? 200 : 503,
    headers: { get: () => 'application/json' },
    json: async () => options.method === 'GET'
      ? { authenticated: false, localFallback: true, mode: 'local' }
      : { error: 'admin_pin_not_configured', message: 'ADMIN_PIN is not configured.' }
  }));

  const session = await api.getSession();
  assert.equal(session.authenticated, false);
  assert.equal(session.localFallback, true);
  await assert.rejects(api.login('7983'), { code: 'admin_pin_not_configured' });
});

test('remote admin shows and moderates only products from the shared backend', async () => {
  const actions = [];
  const response = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => body
  });
  const { api, read } = createOfflineAdminApi({
    'dz-user-products': [{
      id: 'browser-product',
      name: 'Browser product',
      approvalStatus: 'Pending'
    }]
  }, async (_url, options) => {
    if (options.method === 'GET') {
      return response({
        authenticated: true,
        expiresAt: Date.now() + 60_000,
        mode: 'production'
      });
    }
    const body = JSON.parse(options.body);
    actions.push(body.action);
    if (body.action === 'snapshot') {
      return response({ ok: true, result: { products: [{ id: 'cloud-product', approvalStatus: 'Pending' }] } });
    }
    return response({ ok: false, error: 'product_not_found' }, 404);
  });

  await api.getSession();
  let products = [];
  api.subscribeAdminProducts(items => { products = items; });
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(products.map(product => product.id), ['cloud-product']);
  await assert.rejects(
    api.updateProduct('browser-product', { approvalStatus: 'Approved' }),
    { code: 'product_not_found' }
  );
  assert.equal(read('dz-user-products')[0].approvalStatus, 'Pending');
  assert.equal(actions.includes('update-product'), true);
});

test('session 401 clears active polling timers and emits one expiration event', async () => {
  const response = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => body
  });
  const { api, events, timers } = createOfflineAdminApi({}, async (_url, options) => {
    if (options.method === 'GET') {
      return response({ authenticated: true, expiresAt: Date.now() + 60_000, mode: 'production' });
    }
    const body = JSON.parse(options.body);
    if (body.action === 'snapshot') return response({ result: { products: [] } });
    return response({ error: 'session_expired', message: 'Session expired.' }, 401);
  });

  await api.getSession();
  const unsubscribe = api.subscribeAdminProducts(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.intervals.size, 1);

  await assert.rejects(api.updateProduct('item-1', { approvalStatus: 'Approved' }), {
    code: 'session_expired',
    status: 401
  });

  assert.equal(timers.intervals.size, 0);
  assert.equal(timers.timeouts.size, 0);
  assert.equal(events.sessionExpired, 1);
  unsubscribe();
});

test('invalid PIN 401 does not expire the session or emit a session-expired event', async () => {
  const { api, events } = createOfflineAdminApi({}, async () => ({
    ok: false,
    status: 401,
    headers: { get: () => 'application/json' },
    json: async () => ({ error: 'invalid_pin', message: 'Invalid PIN.' })
  }));

  await assert.rejects(api.login('0000'), { code: 'invalid_pin', status: 401 });

  assert.equal(events.sessionExpired, 0);
});

test('authenticated API responses notify the dashboard of the renewed expiry', async () => {
  const expiresAt = Date.now() + 12 * 60 * 60 * 1000;
  const { api, events } = createOfflineAdminApi({}, async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({ authenticated: true, mode: 'production', expiresAt })
  }));

  await api.getSession();
  assert.equal(events.sessionRenewed, 1);
  assert.equal(events.expiresAt, expiresAt);
});

test('active session renewal uses the protected admin endpoint', async () => {
  const requestedActions = [];
  const expiresAt = Date.now() + 12 * 60 * 60 * 1000;
  const { api, events } = createOfflineAdminApi({}, async (_url, options) => {
    if (options.method === 'GET') {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ authenticated: true, mode: 'production', expiresAt })
      };
    }
    requestedActions.push(JSON.parse(options.body).action);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ ok: true, expiresAt })
    };
  });

  await api.getSession();
  const result = await api.keepSessionAlive();

  assert.deepEqual(requestedActions, ['renew-session']);
  assert.equal(result.expiresAt, expiresAt);
  assert.equal(events.expiresAt, expiresAt);
});

test('switching from local to production mode does not replay the cached local snapshot', async () => {
  const response = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => body
  });
  let mode = 'local';
  const { api } = createOfflineAdminApi({
    'dz-user-products': [{ id: 'local-product', approvalStatus: 'Pending' }]
  }, async (_url, options) => {
    if (options.method === 'GET') {
      return response({ authenticated: true, expiresAt: Date.now() + 60_000, mode });
    }
    const body = JSON.parse(options.body);
    if (body.action === 'login') {
      return response({ authenticated: true, expiresAt: Date.now() + 60_000, mode: 'local' });
    }
    if (body.action === 'snapshot') {
      return response({ result: { products: [{ id: 'remote-product', approvalStatus: 'Pending' }] } });
    }
    return response({ result: {} });
  });

  await api.login('7983');
  let localProducts = [];
  const unsubscribeLocal = api.subscribeAdminProducts(items => { localProducts = items; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(Array.from(localProducts, product => product.id), ['local-product']);

  mode = 'production';
  await api.getSession();
  let productionProducts = [];
  const unsubscribeProduction = api.subscribeAdminProducts(items => { productionProducts = items; });
  assert.deepEqual(productionProducts, []);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(Array.from(productionProducts, product => product.id), ['remote-product']);

  unsubscribeProduction();
  unsubscribeLocal();
});
