const assert = require('node:assert/strict');
const { test } = require('node:test');
const checkoutSession = require('./checkout-session');

async function dispatch(method, body) {
  const response = {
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
  await checkoutSession({ method, headers: {}, body, url: '/api/checkout-session' }, response);
  return response;
}

test('checkout session only accepts POST requests', async () => {
  const response = await dispatch('GET');
  assert.equal(response.statusCode, 405);
  assert.equal(response.headers.Allow, 'POST');
  assert.equal(response.body.error, 'method_not_allowed');
});

test('checkout session delegates TBC and BOG requests to the guarded payment flow', async () => {
  const unsupportedProvider = await dispatch('POST', { provider: 'other' });
  assert.equal(unsupportedProvider.statusCode, 404);
  assert.equal(unsupportedProvider.body.error, 'unknown_provider');

  const invalidRequest = await dispatch('POST', {
    provider: 'tbc',
    idempotencyKey: 'short'
  });
  assert.equal(invalidRequest.statusCode, 400);
  assert.equal(invalidRequest.body.error, 'invalid_idempotency_key');
});

test('checkout session rejects malformed JSON', async () => {
  const response = await dispatch('POST', '{invalid');
  assert.equal(response.statusCode, 400);
  assert.equal(response.body.error, 'invalid_json');
});
