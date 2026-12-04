const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PaymentError,
  calculateCommission,
  calculateDeliveryFee,
  canSandboxComplete,
  createPaymentQuoteToken,
  guestPaymentIdentity,
  normalizeBankStatus,
  paymentCredentialState,
  paymentQuoteSecret,
  paymentRequestHash,
  sandboxFallbackEnabled,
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
  assert.equal(transitionStatus('PROCESSING', 'SIMULATED'), true);
  assert.equal(transitionStatus('SUCCEEDED', 'SUCCEEDED'), false);
  assert.throws(() => transitionStatus('SUCCEEDED', 'PROCESSING'), { code: 'invalid_payment_transition' });
  assert.throws(() => transitionStatus('FAILED', 'SUCCEEDED'), { code: 'invalid_payment_transition' });
  assert.throws(() => transitionStatus('SIMULATED', 'SUCCEEDED'), { code: 'invalid_payment_transition' });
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

test('sandbox fallback is unavailable in production and distinguishes missing from partial bank credentials', () => {
  const original = Object.fromEntries([
    'NODE_ENV', 'VERCEL_ENV', 'PAYMENT_SANDBOX_MODE',
    'TBC_CLIENT_ID', 'TBC_CLIENT_SECRET', 'TBC_API_KEY',
    'TBC_PAY_CLIENT_ID', 'TBC_PAY_CLIENT_SECRET',
    'BOG_CLIENT_ID', 'BOG_CLIENT_SECRET', 'BOG_PAY_CLIENT_ID', 'BOG_PAY_CLIENT_SECRET'
  ].map(key => [key, process.env[key]]));
  try {
    delete process.env.NODE_ENV;
    delete process.env.VERCEL_ENV;
    delete process.env.PAYMENT_SANDBOX_MODE;
    delete process.env.TBC_CLIENT_ID;
    delete process.env.TBC_CLIENT_SECRET;
    delete process.env.TBC_API_KEY;
    delete process.env.TBC_PAY_CLIENT_ID;
    delete process.env.TBC_PAY_CLIENT_SECRET;
    delete process.env.BOG_CLIENT_ID;
    delete process.env.BOG_CLIENT_SECRET;
    delete process.env.BOG_PAY_CLIENT_ID;
    delete process.env.BOG_PAY_CLIENT_SECRET;
    assert.equal(sandboxFallbackEnabled(), true);
    assert.equal(canSandboxComplete('PRODUCT_PURCHASE'), true);
    assert.equal(canSandboxComplete('STATUS_UPGRADE'), false);
    assert.equal(paymentCredentialState('tbc'), 'missing');
    process.env.TBC_PAY_CLIENT_ID = 'configured';
    assert.equal(paymentCredentialState('tbc'), 'partial');
    process.env.TBC_PAY_CLIENT_SECRET = 'configured';
    process.env.TBC_API_KEY = 'configured';
    assert.equal(paymentCredentialState('tbc'), 'configured');
    process.env.BOG_PAY_CLIENT_ID = 'configured';
    process.env.BOG_PAY_CLIENT_SECRET = 'configured';
    assert.equal(paymentCredentialState('bog'), 'configured');
    delete process.env.TBC_PAY_CLIENT_ID;
    delete process.env.TBC_PAY_CLIENT_SECRET;
    process.env.NODE_ENV = 'production';
    assert.equal(sandboxFallbackEnabled(), false);
    assert.equal(canSandboxComplete('PRODUCT_PURCHASE'), false);
    process.env.NODE_ENV = 'test';
    process.env.VERCEL_ENV = 'production';
    assert.equal(sandboxFallbackEnabled(), false);
    delete process.env.VERCEL_ENV;
    process.env.PAYMENT_SANDBOX_MODE = 'FALSE';
    assert.equal(sandboxFallbackEnabled(), false);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('sandbox quotes use a stable server-derived key when the callback secret is absent', () => {
  const original = Object.fromEntries([
    'NODE_ENV', 'VERCEL_ENV', 'PAYMENT_SANDBOX_MODE', 'PAYMENT_CALLBACK_SECRET',
    'FIREBASE_PROJECT_ID', 'FIREBASE_PRIVATE_KEY'
  ].map(key => [key, process.env[key]]));
  try {
    process.env.NODE_ENV = 'test';
    delete process.env.VERCEL_ENV;
    delete process.env.PAYMENT_SANDBOX_MODE;
    delete process.env.PAYMENT_CALLBACK_SECRET;
    process.env.FIREBASE_PROJECT_ID = 'dropzone-test';
    process.env.FIREBASE_PRIVATE_KEY = 'test-service-private-key';
    assert.equal(paymentQuoteSecret(), paymentQuoteSecret());
    process.env.NODE_ENV = 'production';
    assert.throws(() => paymentQuoteSecret(), { code: 'payment_provider_not_configured' });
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
  assert.equal(normalizeBankStatus('bog', { order_status: { key: 'completed' } }), 'SUCCEEDED');
  assert.equal(normalizeBankStatus('bog', { order_status: { key: 'rejected' } }), 'FAILED');
  assert.equal(normalizeBankStatus('bog', { order_status: { key: 'refunded' } }), 'REFUNDED');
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
