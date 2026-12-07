const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PaymentError,
  applyVerifiedPayment,
  bankAmountCents,
  bankCurrency,
  bankEndpoints,
  calculateCommission,
  calculateDeliveryFee,
  createPaymentQuoteToken,
  guestPaymentIdentity,
  isAvailableProduct,
  normalizeBankStatus,
  paymentCredentialState,
  paymentMode,
  paymentQuoteSecret,
  paymentRequestHash,
  sendError,
  toCents,
  transitionStatus,
  verifyPaymentQuoteToken
} = require('./payment-core');

test('payment API errors preserve the server message for client diagnostics', () => {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(statusCode) { this.statusCode = statusCode; return this; },
    json(body) { this.body = body; return body; }
  };
  sendError(response, new PaymentError(503, 'firebase_admin_not_configured', 'Firebase Admin credentials are not configured.'));
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.body, {
    ok: false,
    error: 'firebase_admin_not_configured',
    detail: 'Firebase Admin credentials are not configured.',
    message: 'Firebase Admin credentials are not configured.'
  });
});

test('unexpected payment errors are normalized and retain structured diagnostics', () => {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(statusCode) { this.statusCode = statusCode; return this; },
    json(body) { this.body = body; return this; }
  };
  const originalConsoleError = console.error;
  const logs = [];
  console.error = (...args) => { logs.push(args); };
  try {
    sendError(response, {
      code: 'firestore/unavailable',
      message: 'Firestore initialization failed.',
      response: { status: 503, data: { reason: 'database unavailable' } }
    }, { provider: 'tbc', route: '/api/payments/tbc/create' });
    const emptyErrorResponse = {
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      status(statusCode) { this.statusCode = statusCode; return this; },
      json(body) { this.body = body; return this; }
    };
    sendError(emptyErrorResponse, new Error());
    assert.equal(emptyErrorResponse.body.detail, 'Error was thrown without a message.');
  } finally {
    console.error = originalConsoleError;
  }
  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.body, {
    ok: false,
    error: 'payment_request_failed',
    detail: 'Firestore initialization failed.'
  });
  assert.equal(logs[0][1].provider, 'tbc');
  assert.equal(logs[0][1].code, 'firestore/unavailable');
  assert.deepEqual(logs[0][1].responseData, { reason: 'database unavailable' });
  assert.match(logs[0][1].stack, /Firestore initialization failed/);
  assert.equal(logs[1][1].message, 'Error was thrown without a message.');
});

test('Firebase service outages return an actionable response without exposing provider details', () => {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(statusCode) { this.statusCode = statusCode; return this; },
    json(body) { this.body = body; return body; }
  };
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    sendError(response, Object.assign(new Error('Firestore connection failed.'), {
      code: 'firestore/unavailable'
    }));
  } finally {
    console.error = originalConsoleError;
  }
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.error, 'firebase_admin_unavailable');
  assert.match(response.body.detail, /Firestore database availability/);
  assert.doesNotMatch(response.body.detail, /private.key|secret/i);
});

test('invalid Firebase service-account JSON is reported as a configuration error', async () => {
  const keys = [
    'FIREBASE_SERVICE_ACCOUNT_JSON',
    'FIREBASE_SERVICE_ACCOUNT',
    'FIREBASE_PROJECT_ID',
    'FIREBASE_CLIENT_EMAIL',
    'FIREBASE_PRIVATE_KEY'
  ];
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(statusCode) { this.statusCode = statusCode; return this; },
    json(body) { this.body = body; return this; }
  };
  const originalConsoleError = console.error;
  try {
    keys.forEach(key => { delete process.env[key]; });
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '{invalid';
    console.error = () => {};
    const handler = require('./payments/tbc/create');
    await handler({
      method: 'POST',
      headers: {},
      body: {
        guestCheckout: true,
        type: 'PRODUCT_PURCHASE',
        idempotencyKey: 'a4'.repeat(16),
        buyer: { email: 'buyer@example.ge' },
        intent: 'quote'
      }
    }, response);
  } finally {
    console.error = originalConsoleError;
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.error, 'firebase_admin_configuration_invalid');
  assert.match(response.body.detail, /valid service-account JSON/);
});

test('malformed Firebase Admin private keys are reported without exposing their value', async () => {
  const keys = [
    'FIREBASE_SERVICE_ACCOUNT_JSON',
    'FIREBASE_SERVICE_ACCOUNT',
    'FIREBASE_PROJECT_ID',
    'FIREBASE_CLIENT_EMAIL',
    'FIREBASE_PRIVATE_KEY'
  ];
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(statusCode) { this.statusCode = statusCode; return this; },
    json(body) { this.body = body; return this; }
  };
  try {
    keys.forEach(key => { delete process.env[key]; });
    process.env.FIREBASE_PROJECT_ID = 'dropzone-test';
    process.env.FIREBASE_CLIENT_EMAIL = 'admin@dropzone-test.iam.gserviceaccount.com';
    process.env.FIREBASE_PRIVATE_KEY = 'not-a-private-key';
    const handler = require('./payments/tbc/create');
    await handler({
      method: 'POST',
      headers: {},
      body: {
        guestCheckout: true,
        type: 'PRODUCT_PURCHASE',
        idempotencyKey: 'a4'.repeat(16),
        buyer: { email: 'buyer@example.ge' },
        intent: 'quote'
      }
    }, response);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.error, 'firebase_admin_configuration_invalid');
  assert.match(response.body.detail, /FIREBASE_PRIVATE_KEY/);
  assert.doesNotMatch(response.body.detail, /not-a-private-key/);
});

test('payment money uses integer tetri and commission conserves item price', () => {
  assert.equal(toCents(12.345), 1235);
  const amounts = calculateCommission(1001, 12.5);
  assert.equal(amounts.platformCommissionCents + amounts.sellerNetCents, 1001);
  assert.deepEqual(amounts, { platformCommissionCents: 125, sellerNetCents: 876 });
  assert.throws(() => calculateCommission(100, 101), { code: 'invalid_commission_rate' });
});

test('delivery fees use server rates and enforce the seller delivery cap', () => {
  assert.deepEqual(
    calculateDeliveryFee('courier', { originLocation: { lat: 41.7, lng: 44.8 } }, { lat: 41.7, lng: 44.8 }, {
      baseFee: 2, perKmRate: 0.5, fallbackRate: 5, sellerFeeCap: 10
    }),
    { deliveryFeeCents: 200, distanceKm: 0 }
  );
  assert.deepEqual(
    calculateDeliveryFee('seller', { sellerDeliveryEnabled: true, sellerDeliveryFee: 0 }, {}, {
      baseFee: 2, perKmRate: 0.5, fallbackRate: 5, sellerFeeCap: 10
    }),
    { deliveryFeeCents: 0, distanceKm: null }
  );
  assert.throws(
    () => calculateDeliveryFee('seller', { sellerDeliveryEnabled: true, sellerDeliveryFee: 11 }, {}, {
      baseFee: 2, perKmRate: 0.5, fallbackRate: 5, sellerFeeCap: 10
    }),
    { code: 'invalid_seller_delivery_fee' }
  );
});

test('payment state machine rejects processing regressions and finalized retries', () => {
  assert.equal(transitionStatus('PENDING', 'PROCESSING'), true);
  assert.equal(transitionStatus('PROCESSING', 'CANCELLED'), true);
  assert.equal(transitionStatus('SUCCEEDED', 'SUCCEEDED'), false);
  assert.throws(() => transitionStatus('SUCCEEDED', 'PROCESSING'), { code: 'invalid_payment_transition' });
  assert.throws(() => transitionStatus('FAILED', 'SUCCEEDED'), { code: 'invalid_payment_transition' });
  assert.throws(() => transitionStatus('CANCELLED', 'SUCCEEDED'), { code: 'invalid_payment_transition' });
});

test('guest checkout identity is limited to order-specific, high-entropy product requests', () => {
  const idempotencyKey = 'a4'.repeat(16);
  const identity = guestPaymentIdentity({
    guestCheckout: true,
    type: 'PRODUCT_PURCHASE',
    idempotencyKey,
    buyer: { email: 'Buyer@Example.ge' }
  });
  assert.deepEqual(identity, {
    uid: `guest_${idempotencyKey}`,
    email: 'buyer@example.ge',
    isGuest: true,
    isAnonymous: true
  });
  assert.throws(() => guestPaymentIdentity({
    guestCheckout: true,
    type: 'BALANCE_TOPUP',
    idempotencyKey,
    buyer: { email: 'buyer@example.ge' }
  }), { code: 'invalid_guest_checkout' });
  assert.throws(() => guestPaymentIdentity({
    guestCheckout: true,
    type: 'PRODUCT_PURCHASE',
    idempotencyKey: 'short',
    buyer: { email: 'buyer@example.ge' }
  }), { code: 'invalid_guest_checkout' });
});

test('payment mode and sandbox endpoints must be explicit, while production uses bank production endpoints', () => {
  const original = Object.fromEntries([
    'VERCEL_ENV', 'NODE_ENV', 'PAYMENT_MODE',
    'TBC_SANDBOX_API_BASE_URL', 'TBC_PRODUCTION_API_BASE_URL',
    'BOG_SANDBOX_API_BASE_URL', 'BOG_SANDBOX_TOKEN_URL',
    'BOG_PRODUCTION_API_BASE_URL', 'BOG_PRODUCTION_TOKEN_URL',
    'TBC_CLIENT_ID', 'TBC_CLIENT_SECRET', 'TBC_API_KEY',
    'TBC_PAY_CLIENT_ID', 'TBC_PAY_CLIENT_SECRET',
    'BOG_CLIENT_ID', 'BOG_CLIENT_SECRET', 'BOG_PAY_CLIENT_ID', 'BOG_PAY_CLIENT_SECRET'
  ].map(key => [key, process.env[key]]));
  try {
    delete process.env.VERCEL_ENV;
    process.env.NODE_ENV = 'test';
    delete process.env.PAYMENT_MODE;
    delete process.env.TBC_SANDBOX_API_BASE_URL;
    delete process.env.TBC_PRODUCTION_API_BASE_URL;
    delete process.env.BOG_SANDBOX_API_BASE_URL;
    delete process.env.BOG_SANDBOX_TOKEN_URL;
    delete process.env.BOG_PRODUCTION_API_BASE_URL;
    delete process.env.BOG_PRODUCTION_TOKEN_URL;
    delete process.env.TBC_CLIENT_ID;
    delete process.env.TBC_CLIENT_SECRET;
    delete process.env.TBC_API_KEY;
    delete process.env.TBC_PAY_CLIENT_ID;
    delete process.env.TBC_PAY_CLIENT_SECRET;
    delete process.env.BOG_CLIENT_ID;
    delete process.env.BOG_CLIENT_SECRET;
    delete process.env.BOG_PAY_CLIENT_ID;
    delete process.env.BOG_PAY_CLIENT_SECRET;
    assert.throws(() => paymentMode(), { code: 'payment_mode_not_configured' });
    process.env.PAYMENT_MODE = 'sandbox';
    process.env.NODE_ENV = 'production';
    process.env.VERCEL_ENV = 'preview';
    assert.equal(paymentMode(), 'sandbox');
    delete process.env.VERCEL_ENV;
    process.env.NODE_ENV = 'test';
    assert.throws(() => bankEndpoints('tbc'), { code: 'payment_endpoint_not_configured' });
    process.env.TBC_SANDBOX_API_BASE_URL = 'https://sandbox.example.test/tpay';
    process.env.BOG_SANDBOX_API_BASE_URL = 'https://sandbox.example.test/payments/v1';
    process.env.BOG_SANDBOX_TOKEN_URL = 'https://sandbox.example.test/oauth/token';
    assert.deepEqual(bankEndpoints('tbc'), { api: 'https://sandbox.example.test/tpay' });
    assert.deepEqual(bankEndpoints('bog'), {
      api: 'https://sandbox.example.test/payments/v1',
      token: 'https://sandbox.example.test/oauth/token'
    });
    process.env.TBC_SANDBOX_API_BASE_URL = 'http://insecure.example.test/tpay';
    assert.throws(() => bankEndpoints('tbc'), { code: 'payment_endpoint_invalid' });
    process.env.PAYMENT_MODE = 'production';
    assert.deepEqual(bankEndpoints('tbc'), { api: 'https://api.tbcbank.ge/v1/tpay' });
    assert.deepEqual(bankEndpoints('bog'), {
      api: 'https://api.bog.ge/payments/v1',
      token: 'https://oauth2.bog.ge/auth/realms/bog/protocol/openid-connect/token'
    });
    assert.equal(paymentCredentialState('tbc'), 'missing');
    process.env.TBC_PAY_CLIENT_ID = 'configured';
    assert.equal(paymentCredentialState('tbc'), 'partial');
    process.env.TBC_PAY_CLIENT_SECRET = 'configured';
    process.env.TBC_API_KEY = 'configured';
    assert.equal(paymentCredentialState('tbc'), 'configured');
    process.env.BOG_PAY_CLIENT_ID = 'configured';
    process.env.BOG_PAY_CLIENT_SECRET = 'configured';
    assert.equal(paymentCredentialState('bog'), 'configured');
    process.env.VERCEL_ENV = 'production';
    process.env.PAYMENT_MODE = 'sandbox';
    assert.throws(() => paymentMode(), { code: 'payment_mode_invalid' });
    delete process.env.VERCEL_ENV;
    process.env.NODE_ENV = 'production';
    assert.throws(() => paymentMode(), { code: 'payment_mode_invalid' });
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('redacted provider diagnostics retain useful response detail without logging secrets or card fields', () => {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(statusCode) { this.statusCode = statusCode; return this; },
    json(body) { this.body = body; return body; }
  };
  const originalConsoleError = console.error;
  const logs = [];
  console.error = (...args) => { logs.push(args); };
  try {
    sendError(response, Object.assign(new Error('Payment failed.'), {
      code: 'provider_request_failed',
      responseData: {
        reason: 'insufficient funds',
        access_token: 'token-value',
        card: { number: '4111111111111111', cvv: '123' }
      }
    }));
  } finally {
    console.error = originalConsoleError;
  }
  assert.equal(response.body.detail, 'Payment failed.');
  assert.deepEqual(logs[0][1].responseData, {
    reason: 'insufficient funds',
    access_token: '[REDACTED]',
    card: '[REDACTED]'
  });
  assert.equal(JSON.stringify(logs[0]).includes('4111111111111111'), false);
  assert.equal(JSON.stringify(logs[0]).includes('token-value'), false);
});

test('payment quote signing requires the configured callback secret', () => {
  const original = Object.fromEntries([
    'PAYMENT_CALLBACK_SECRET'
  ].map(key => [key, process.env[key]]));
  try {
    delete process.env.PAYMENT_CALLBACK_SECRET;
    assert.throws(() => paymentQuoteSecret(), { code: 'payment_provider_not_configured' });
    process.env.PAYMENT_CALLBACK_SECRET = 'short-secret';
    assert.throws(() => paymentQuoteSecret(), { code: 'payment_callback_secret_invalid' });
    process.env.PAYMENT_CALLBACK_SECRET = 'unit-test-secret-with-at-least-32-characters';
    assert.equal(paymentQuoteSecret(), 'unit-test-secret-with-at-least-32-characters');
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('bank statuses map only final provider confirmation to success', () => {
  assert.equal(normalizeBankStatus('tbc', { status: 'Succeeded' }), 'SUCCEEDED');
  assert.equal(normalizeBankStatus('tbc', { status: 'Created' }), 'PROCESSING');
  assert.equal(normalizeBankStatus('tbc', { status: 'InsufficientFunds' }), 'FAILED');
  assert.equal(normalizeBankStatus('bog', { order_status: { key: 'declined' } }), 'FAILED');
  assert.equal(normalizeBankStatus('bog', { order_status: { key: 'completed' } }), 'SUCCEEDED');
  assert.equal(normalizeBankStatus('bog', { order_status: { key: 'rejected' } }), 'FAILED');
  assert.equal(normalizeBankStatus('bog', { order_status: { key: 'refunded' } }), 'REFUNDED');
  assert.equal(normalizeBankStatus('tbc', { status: 'UserCancelled' }), 'CANCELLED');
  assert.equal(bankAmountCents('tbc', { amount: { currency: 'GEL', total: 12.34 } }), 1234);
  assert.equal(bankAmountCents('bog', { purchase_units: { request_amount: 12.34, transfer_amount: 11.5 } }), 1234);
  assert.equal(bankCurrency('tbc', { amount: { currency: 'gel' } }), 'GEL');
  assert.equal(bankCurrency('bog', { purchase_units: { currency: 'GEL' } }), 'GEL');
});

test('a successful bank status in a non-GEL currency cannot settle a payment', async () => {
  await assert.rejects(applyVerifiedPayment(null, null, 'tbc', {
    status: 'Succeeded',
    payId: 'provider-payment-1',
    amount: { currency: 'USD', total: 12.34 }
  }), { code: 'payment_currency_mismatch' });
});

test('a verified product payment marks the shared product sold in the payment transaction', async () => {
  const records = new Map();
  const document = (collection, id) => ({ id, path: `${collection}/${id}` });
  const readSnapshot = ref => {
    const data = records.get(ref.path);
    return { exists: data !== undefined, ref, data: () => data };
  };
  const db = {
    collection(name) {
      return {
        doc(id) {
          return document(name, id);
        }
      };
    },
    runTransaction(callback) {
      const transaction = {
        get: async ref => readSnapshot(ref),
        create(ref, data) {
          records.set(ref.path, { ...data });
        },
        set(ref, data) {
          records.set(ref.path, { ...(records.get(ref.path) || {}), ...data });
        },
        update(ref, updates) {
          records.set(ref.path, { ...records.get(ref.path), ...updates });
        }
      };
      return callback(transaction);
    }
  };
  const payment = {
    id: 'order-1',
    type: 'PRODUCT_PURCHASE',
    status: 'PROCESSING',
    provider: 'tbc',
    providerPaymentId: 'provider-payment-1',
    reservationId: 'reservation-1',
    userUid: 'buyer-1',
    sellerUid: 'seller-1',
    sellerId: 'seller@example.ge',
    buyerName: 'Buyer',
    buyerEmail: 'buyer@example.ge',
    buyerPhone: '',
    deliveryLocation: { city: 'Tbilisi', district: '', address: '' },
    deliveryMethod: 'courier',
    deliveryDistanceKm: null,
    items: [{ productId: 'product-1', name: 'Test item', priceCents: 1000 }],
    itemPriceCents: 1000,
    deliveryFeeCents: 0,
    totalChargedCents: 1000,
    platformCommissionCents: 100,
    commissionRate: 10,
    sellerNetCents: 900
  };
  const paymentRef = document('payments', payment.id);
  records.set(paymentRef.path, payment);
  records.set('products/product-1', {
    approvalStatus: 'Approved',
    itemStatus: 'Available',
    checkoutReservationId: payment.reservationId
  });
  records.set('users/buyer-1', { cart: ['product-1'] });
  records.set('sellerBalances/seller-1', { pendingBalance: 0, availableBalance: 0 });

  await applyVerifiedPayment(db, paymentRef, 'tbc', {
    status: 'Succeeded',
    payId: payment.providerPaymentId,
    amount: { currency: 'GEL', total: 10 }
  });

  assert.equal(records.get('products/product-1').itemStatus, 'Sold');
  assert.ok(records.get('products/product-1').soldAt);
  assert.equal(records.get('orders/order-1').paymentStatus, 'SUCCEEDED');
  assert.equal(records.get('payments/order-1').status, 'SUCCEEDED');
});

test('verified settlement rejects sold, deleted, or no-longer-reserved products', async () => {
  const cases = [
    { approvalStatus: 'Approved', itemStatus: 'Sold', checkoutReservationId: 'reservation-1' },
    { approvalStatus: 'Deleted', itemStatus: 'Available', checkoutReservationId: 'reservation-1' },
    { approvalStatus: 'Approved', itemStatus: 'Available', checkoutReservationId: 'reservation-2' }
  ];

  for (const product of cases) {
    const records = new Map();
    const document = (collection, id) => ({ id, path: `${collection}/${id}` });
    const readSnapshot = ref => {
      const data = records.get(ref.path);
      return { exists: data !== undefined, ref, data: () => data };
    };
    const db = {
      collection(name) {
        return { doc: id => document(name, id) };
      },
      runTransaction(callback) {
        return callback({
          get: async ref => readSnapshot(ref),
          set(ref, data) {
            records.set(ref.path, { ...(records.get(ref.path) || {}), ...data });
          },
          update(ref, updates) {
            records.set(ref.path, { ...records.get(ref.path), ...updates });
          }
        });
      }
    };
    const payment = {
      id: 'order-1',
      type: 'PRODUCT_PURCHASE',
      status: 'PROCESSING',
      provider: 'tbc',
      providerPaymentId: 'provider-payment-1',
      reservationId: 'reservation-1',
      userUid: 'buyer-1',
      sellerUid: 'seller-1',
      totalChargedCents: 1000,
      items: [{ productId: 'product-1', name: 'Test item', priceCents: 1000 }]
    };
    const paymentRef = document('payments', payment.id);
    records.set(paymentRef.path, payment);
    records.set('products/product-1', product);

    await assert.rejects(applyVerifiedPayment(db, paymentRef, 'tbc', {
      status: 'Succeeded',
      payId: payment.providerPaymentId,
      amount: { currency: 'GEL', total: 10 }
    }), { code: 'product_unavailable' });
    assert.equal(records.get(paymentRef.path).status, 'PROCESSING');
  }
});

test('checkout rejects canonical and legacy sold or deleted product states', () => {
  assert.equal(isAvailableProduct({ approvalStatus: 'Approved' }), true);
  assert.equal(isAvailableProduct({ approvalStatus: 'Approved', itemStatus: 'Available' }), true);
  assert.equal(isAvailableProduct({ approvalStatus: 'Approved', itemStatus: 'Sold' }), false);
  assert.equal(isAvailableProduct({ approvalStatus: 'Approved', sold: true }), false);
  assert.equal(isAvailableProduct({ approvalStatus: 'Approved', deleted: true }), false);
  assert.equal(isAvailableProduct({ approvalStatus: 'Hidden' }), false);
});

test('checkout quotes are signed, request-bound, and reject changed server totals', () => {
  const body = {
    type: 'PRODUCT_PURCHASE',
    productIds: ['item-1'],
    deliveryMethod: 'courier',
    destination: { city: 'თბილისი', address: 'რუსთაველის გამზირი' },
    idempotencyKey: 'checkout-key-1234567890'
  };
  const requestHash = paymentRequestHash({ ...body, intent: 'quote' });
  assert.equal(paymentRequestHash({ ...body, intent: 'create', quoteToken: 'ignored' }), requestHash);
  const payment = {
    itemPriceCents: 1200,
    deliveryFeeCents: 500,
    platformCommissionCents: 144,
    sellerNetCents: 1056,
    totalChargedCents: 1700,
    commissionRate: 12
  };
  const expected = { provider: 'tbc', userUid: 'buyer-1', requestHash, payment };
  const token = createPaymentQuoteToken(expected, 'unit-test-secret');
  assert.doesNotThrow(() => verifyPaymentQuoteToken(token, expected, 'unit-test-secret'));
  assert.throws(() => verifyPaymentQuoteToken(token, { ...expected, provider: 'bog' }, 'unit-test-secret'), {
    code: 'payment_quote_changed'
  });
  assert.throws(() => verifyPaymentQuoteToken(token, {
    ...expected,
    payment: { ...payment, deliveryFeeCents: 501 }
  }, 'unit-test-secret'), { code: 'payment_quote_changed' });
  const [payload, signature] = token.split('.');
  const alteredToken = `${payload}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
  assert.throws(() => verifyPaymentQuoteToken(alteredToken, expected, 'unit-test-secret'), {
    code: 'invalid_payment_quote'
  });
});
