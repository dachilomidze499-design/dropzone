const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function createFirebaseApi(auth, { profileGet } = {}) {
  const db = {
    collection() {
      return {
        doc(id) {
          return {
            id,
            get: profileGet || (async () => ({ exists: true, data: () => ({ name: 'Existing customer' }) })),
            set: async () => {}
          };
        }
      };
    }
  };
  const app = {
    firestore: () => db,
    storage: () => ({ ref() {} })
  };
  const firebase = {
    apps: [],
    initializeApp() {
      this.apps.push(app);
      return app;
    },
    firestore() {},
    storage() {}
  };
  const authFactory = () => auth;
  authFactory.Auth = { Persistence: { LOCAL: 'local', NONE: 'none' } };
  firebase.auth = authFactory;
  firebase.firestore.FieldValue = { serverTimestamp: () => null };
  firebase.firestore.Timestamp = { fromDate: value => value };
  const window = {
    DROPZONE_FIREBASE_CONFIG: {
      apiKey: 'test-key',
      authDomain: 'dropzone.test',
      projectId: 'dropzone-test',
      storageBucket: 'dropzone-test.firebasestorage.app',
      appId: 'test-app'
    },
    firebase
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'firebase-init.js'), 'utf8'), {
    window,
    firebase,
    console
  });
  return window.DropZoneFirebase;
}

test('email/password sign-in proceeds when local browser persistence is unavailable', async () => {
  const persistenceCalls = [];
  const auth = {
    async setPersistence(persistence) {
      persistenceCalls.push(persistence);
      if (persistence === 'local') {
        throw Object.assign(new Error('Browser storage is unavailable.'), {
          code: 'auth/web-storage-unsupported'
        });
      }
    },
    async signInWithEmailAndPassword(email, password) {
      assert.equal(email, 'buyer@example.ge');
      assert.equal(password, 'valid-password');
      return { user: { uid: 'buyer-1', email, displayName: 'Buyer' } };
    }
  };
  const api = createFirebaseApi(auth);

  const user = await api.signInUser('buyer@example.ge', 'valid-password');

  assert.deepEqual(persistenceCalls, ['local', 'none']);
  assert.equal(user.uid, 'buyer-1');
  assert.equal(user.name, 'Existing customer');
});

test('email/password sign-in preserves real Firebase authentication errors', async () => {
  const authError = Object.assign(new Error('Network request failed.'), {
    code: 'auth/network-request-failed'
  });
  const api = createFirebaseApi({
    async setPersistence() {},
    async signInWithEmailAndPassword() {
      throw authError;
    }
  });

  await assert.rejects(api.signInUser('buyer@example.ge', 'password'), error => error === authError);
});

test('Firebase current-user lookup waits for restored authentication state', async () => {
  const restoredUser = { uid: 'buyer-2', email: 'buyer@example.ge' };
  const auth = {
    currentUser: null,
    onAuthStateChanged(onChange) {
      queueMicrotask(() => {
        this.currentUser = restoredUser;
        onChange(restoredUser);
      });
      return () => {};
    }
  };
  const api = createFirebaseApi(auth);

  assert.equal(await api.getCurrentUserAsync(), restoredUser);
});

test('profile lookup failure does not turn a successful sign-in into an auth failure', async () => {
  const authUser = { uid: 'buyer-3', email: 'buyer@example.ge', displayName: 'Buyer' };
  const api = createFirebaseApi({
    async setPersistence() {},
    async signInWithEmailAndPassword() {
      return { user: authUser };
    }
  }, {
    async profileGet() {
      throw Object.assign(new Error('Profile access denied.'), { code: 'permission-denied' });
    }
  });

  const user = await api.signInUser('buyer@example.ge', 'valid-password');

  assert.equal(user.uid, authUser.uid);
  assert.equal(user.profileLoadFailed, true);
});
