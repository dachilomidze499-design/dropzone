const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateCommission,
  calculateDeliveryFee,
  createPaymentQuoteToken,
  normalizeBankStatus,
  paymentRequestHash,
  toCents,
  transitionStatus,
  verifyPaymentQuoteToken
} = require('./payment-core');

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
  assert.equal(transitionStatus('SUCCEEDED', 'SUCCEEDED'), false);
  assert.throws(() => transitionStatus('SUCCEEDED', 'PROCESSING'), { code: 'invalid_payment_transition' });
  assert.throws(() => transitionStatus('FAILED', 'SUCCEEDED'), { code: 'invalid_payment_transition' });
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
