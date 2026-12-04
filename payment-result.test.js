const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, 'payment-result.js'), 'utf8');

function renderResult(status, firebaseAvailable = true) {
  const elements = {
    '[data-status]': { textContent: '', hidden: false },
    '[data-breakdown]': { innerHTML: '', hidden: true },
    '[data-help]': { textContent: '' },
    '[data-success]': { hidden: true },
    '[data-order-reference]': { hidden: true },
    '[data-order-id]': { textContent: '' }
  };
  const requests = [];
  vm.runInNewContext(script, {
    document: { querySelector: selector => elements[selector] || null },
    location: { search: '?orderId=order_key_1234567890', pathname: '/payment/success' },
    URLSearchParams,
    window: {
      DropZoneFirebaseStatus: { ready: firebaseAvailable },
      firebase: firebaseAvailable ? {
        apps: [{}],
        auth: () => ({
          onAuthStateChanged(onChange) {
            onChange({ getIdToken: async () => 'fresh-id-token' });
            return () => {};
          }
        })
      } : { apps: [], auth: () => { throw new Error('No Firebase app'); } }
    },
    fetch: async (url, options) => {
      requests.push({ url, options });
      return {
        ok: true,
        json: async () => ({
          orderId: 'order_key_1234567890',
          status,
          itemPrice: 12,
          deliveryFee: 3,
          platformCommission: 1.44,
          sellerNetAmount: 10.56,
          totalChargedAmount: 15
        })
      };
    },
    setTimeout: callback => {
      callback();
      return 1;
    },
    console: { error() {}, warn() {} }
  });
  return { elements, requests };
}

test('payment result confirms success only from the verified status response', async () => {
  const { elements, requests } = renderResult('SUCCEEDED');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['[data-success]'].hidden, false);
  assert.equal(elements['[data-status]'].hidden, true);
  assert.equal(elements['[data-order-reference]'].hidden, false);
  assert.equal(elements['[data-order-id]'].textContent, 'order_key_1234567890');
  assert.match(elements['[data-breakdown]'].innerHTML, /სულ ჩამოჭრილი/);
  assert.equal(requests[0].options.headers.Authorization, 'Bearer fresh-id-token');
  for (const page of ['payment-success.html', 'payment-fail.html']) {
    const markup = fs.readFileSync(path.join(__dirname, page), 'utf8');
    assert.match(markup, /თქვენი შეკვეთა წარმატებით დასრულდა/);
  }
});

test('processing payment does not show the success confirmation', async () => {
  const { elements } = renderResult('PROCESSING');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['[data-success]'].hidden, true);
  assert.equal(elements['[data-status]'].hidden, false);
});

test('failed payment does not show the success confirmation', async () => {
  const { elements } = renderResult('FAILED');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['[data-success]'].hidden, true);
  assert.equal(elements['[data-status]'].hidden, false);
});

test('missing Firebase configuration shows a localized status error', async () => {
  const { elements } = renderResult('SUCCEEDED', false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['[data-success]'].hidden, true);
  assert.match(elements['[data-help]'].textContent, /Firebase ავტორიზაცია ვერ ჩაიტვირთა/);
});
