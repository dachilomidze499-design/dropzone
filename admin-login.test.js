const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

test('completed PIN submits once through the standard login form handler', async () => {
  const formListeners = {};
  const inputListeners = {};
  const redirects = [];
  const message = { textContent: '' };
  const button = { disabled: false };
  const submittedPins = [];
  const pinInput = {
    value: '',
    maxLength: 4,
    addEventListener(type, listener) {
      inputListeners[type] = listener;
    },
    checkValidity() {
      return /^\d{4}$/.test(this.value);
    },
    focus() {},
    select() {}
  };
  const form = {
    elements: { pin: pinInput },
    addEventListener(type, listener) {
      formListeners[type] = listener;
    },
    querySelector() {
      return button;
    },
    requestSubmit() {
      this.lastSubmission = formListeners.submit({ preventDefault() {} });
    },
    reset() {
      pinInput.value = '';
    }
  };
  let resolveLogin;
  let rejectLogin;
  let loginCalls = 0;
  const api = {
    login(pin) {
      loginCalls += 1;
      submittedPins.push(pin);
      return new Promise((resolve, reject) => {
        resolveLogin = resolve;
        rejectLogin = reject;
      });
    },
    getSession() {
      return Promise.resolve({ authenticated: false });
    }
  };
  const document = {
    documentElement: {},
    addEventListener() {},
    getElementById(id) {
      return id === 'admin-login-form' ? form : message;
    },
    querySelectorAll() {
      return [];
    }
  };

  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'admin-login.js'), 'utf8'), {
    document,
    window: { DropZoneAdminApi: api },
    location: { search: '', replace: path => redirects.push(path) },
    localStorage: { getItem: () => '"ka"' },
    FormData: class {
      get(name) {
        return name === 'pin' ? pinInput.value : null;
      }
    },
    URLSearchParams
  });

  pinInput.value = '7983';
  inputListeners.input({ target: pinInput });
  await Promise.resolve();
  assert.equal(loginCalls, 1);
  assert.equal(submittedPins[0], '7983');
  assert.equal(button.disabled, true);

  await formListeners.submit({ preventDefault() {} });
  assert.equal(loginCalls, 1);

  rejectLogin(Object.assign(new Error('Incorrect PIN.'), { code: 'invalid_pin' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(message.textContent, /PIN არასწორია/);
  assert.equal(button.disabled, false);
  assert.deepEqual(redirects, []);

  inputListeners.input({ target: pinInput });
  await Promise.resolve();
  assert.equal(loginCalls, 2);
  assert.equal(button.disabled, true);
  resolveLogin({ authenticated: true, expiresAt: Date.now() + 60_000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(redirects, ['admin.html']);
  assert.equal(pinInput.value, '');
  assert.equal(button.disabled, false);
});

test('unconfigured admin API shows deployment configuration guidance', async () => {
  const message = { textContent: '' };
  const form = {
    elements: { pin: { addEventListener() {} } },
    addEventListener() {},
    querySelector() { return { disabled: false }; }
  };
  const document = {
    documentElement: {},
    addEventListener() {},
    getElementById(id) {
      return id === 'admin-login-form' ? form : message;
    },
    querySelectorAll() {
      return [];
    }
  };

  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'admin-login.js'), 'utf8'), {
    document,
    window: {
      DropZoneAdminApi: {
        getSession: () => Promise.resolve({ authenticated: false, localFallback: true })
      }
    },
    location: { search: '', replace() {} },
    localStorage: { getItem: () => '"ka"' },
    sessionStorage: { removeItem() {} },
    URLSearchParams
  });

  await Promise.resolve();
  assert.match(message.textContent, /ADMIN_PIN/);
  assert.match(message.textContent, /FIREBASE_PROJECT_ID/);
});
