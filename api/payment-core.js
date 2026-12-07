const {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  timingSafeEqual,
  verify: verifySignature
} = require('node:crypto');
const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { FieldValue, getFirestore, Timestamp } = require('firebase-admin/firestore');

const PRODUCTION_ENDPOINTS = {
  tbcApi: 'https://api.tbcbank.ge/v1/tpay',
  bogApi: 'https://api.bog.ge/payments/v1',
  bogToken: 'https://oauth2.bog.ge/auth/realms/bog/protocol/openid-connect/token'
};
const DEFAULT_DELIVERY = { baseFee: 2, perKmRate: 0.5, fallbackRate: 5, sellerFeeCap: 10 };
const DEFAULT_STATUS_PRICES = { vip: 3, vipplus: 7, premium: 15 };
const DEFAULT_PLAN_PRICES = { five: 5, unlimited: 30, business: 100 };
const DEFAULT_BOOST_DURATIONS = { vip: 3, vipplus: 7, premium: 14 };
const DEFAULT_STATUS_DURATIONS = { vip: 30, vipplus: 30, premium: 30 };
const FINAL_STATUSES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'REFUNDED']);
const STATUS_TRANSITIONS = {
  PENDING: new Set(['PROCESSING', 'FAILED']),
  PROCESSING: new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'REFUNDED']),
  SUCCEEDED: new Set(['REFUNDED']),
  FAILED: new Set(),
  REFUNDED: new Set()
};

class PaymentError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'PaymentError';
    this.status = status;
    this.code = code;
    Object.assign(this, details);
  }
}

function validDuration(value, fallback) {
  const duration = Number(value ?? fallback);
  if (!Number.isInteger(duration) || duration < 1 || duration > 3650) {
    throw new PaymentError(503, 'invalid_payment_duration', 'Paid status duration configuration is invalid.');
  }
  return duration;
}

function publicBreakdown(payment) {
  return {
    itemPrice: centsToGel(payment.itemPriceCents),
    deliveryFee: centsToGel(payment.deliveryFeeCents),
    platformCommission: centsToGel(payment.platformCommissionCents),
    sellerNetAmount: centsToGel(payment.sellerNetCents),
    totalChargedAmount: centsToGel(payment.totalChargedCents),
    commissionRate: payment.commissionRate
  };
}

function paymentRequestHash(body) {
  const { intent, quoteToken, ...request } = body;
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

function createPaymentQuoteToken({ provider, userUid, requestHash, payment }, secret) {
  const expiresAt = Date.now() + 5 * 60 * 1000;
  const payload = Buffer.from(JSON.stringify({
    provider,
    userUid,
    requestHash,
    breakdown: publicBreakdown(payment),
    expiresAt
  })).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyPaymentQuoteToken(token, { provider, userUid, requestHash, payment }, secret) {
  const [payload, signature, extra] = String(token || '').split('.');
  if (!payload || !signature || extra) {
    throw new PaymentError(400, 'invalid_payment_quote', 'A valid payment quote is required.');
  }
  const expectedSignature = createHmac('sha256', secret).update(payload).digest();
  const suppliedSignature = Buffer.from(signature, 'base64url');
  if (expectedSignature.length !== suppliedSignature.length || !timingSafeEqual(expectedSignature, suppliedSignature)) {
    throw new PaymentError(400, 'invalid_payment_quote', 'A valid payment quote is required.');
  }
  let quote;
  try {
    quote = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new PaymentError(400, 'invalid_payment_quote', 'A valid payment quote is required.');
  }
  if (quote.expiresAt < Date.now()) {
    throw new PaymentError(409, 'payment_quote_expired', 'The payment quote has expired. Review the updated total.');
  }
  const currentBreakdown = publicBreakdown(payment);
  const sameAmounts = ['itemPrice', 'deliveryFee', 'platformCommission', 'sellerNetAmount', 'totalChargedAmount']
    .every(key => Number.isFinite(Number(quote.breakdown?.[key]))
      && toCents(quote.breakdown[key]) === toCents(currentBreakdown[key]));
  if (quote.provider !== provider || quote.userUid !== userUid || quote.requestHash !== requestHash
    || !sameAmounts || Number(quote.breakdown?.commissionRate) !== Number(currentBreakdown.commissionRate)) {
    throw new PaymentError(409, 'payment_quote_changed', 'The payment details changed. Review the updated total.');
  }
}

function toCents(value, label = 'amount') {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || amount > 10000000) {
    throw new PaymentError(400, 'invalid_amount', `Invalid ${label}.`);
  }
  return Math.round(amount * 100);
}

function centsToGel(cents) {
  return Math.round(cents) / 100;
}

function calculateCommission(itemCents, rate) {
  const commissionRate = Number(rate);
  if (!Number.isFinite(commissionRate) || commissionRate < 0 || commissionRate > 100) {
    throw new PaymentError(503, 'invalid_commission_rate', 'Payment commission configuration is invalid.');
  }
  const platformCommissionCents = Math.round(itemCents * commissionRate / 100);
  return {
    platformCommissionCents,
    sellerNetCents: itemCents - platformCommissionCents
  };
}

function transitionStatus(current, next) {
  if (current === next) return false;
  if (!STATUS_TRANSITIONS[current]?.has(next)) {
    throw new PaymentError(409, 'invalid_payment_transition', `Cannot transition payment from ${current} to ${next}.`);
  }
  return true;
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new PaymentError(503, 'payment_provider_not_configured', `${name} is not configured.`);
  return value;
}

function paymentQuoteSecret() {
  const secret = requiredEnv('PAYMENT_CALLBACK_SECRET');
  if (Buffer.byteLength(secret, 'utf8') < 32) {
    throw new PaymentError(503, 'payment_callback_secret_invalid',
      'PAYMENT_CALLBACK_SECRET must contain at least 32 bytes of secret material.');
  }
  return secret;
}

const PAYMENT_CREDENTIAL_ALIASES = {
  tbc: {
    clientId: ['TBC_CLIENT_ID', 'TBC_PAY_CLIENT_ID'],
    clientSecret: ['TBC_CLIENT_SECRET', 'TBC_PAY_CLIENT_SECRET'],
    apiKey: ['TBC_API_KEY']
  },
  bog: {
    clientId: ['BOG_CLIENT_ID', 'BOG_PAY_CLIENT_ID'],
    clientSecret: ['BOG_CLIENT_SECRET', 'BOG_PAY_CLIENT_SECRET']
  }
};
const SENSITIVE_FIELD = /authorization|access.?token|client.?secret|api.?key|password|secret|card|pan|cvv|cvc|security.?code|private.?key/i;

function redactSensitiveData(value) {
  if (Array.isArray(value)) return value.map(redactSensitiveData);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      SENSITIVE_FIELD.test(key) ? '[REDACTED]' : redactSensitiveData(item)
    ]));
  }
  if (typeof value === 'string') return redactSensitiveText(value);
  return value;
}

function redactSensitiveText(value) {
  return String(value || '').replace(
    /((?:authorization|access[_ -]?token|client[_ -]?secret|api[_ -]?key|password|secret|card(?:[_ -]?(?:number|holder))?|pan|cvv|cvc|security[_ -]?code|private[_ -]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1[REDACTED]'
  ).replace(/((?:["']?card["']?)\s*:\s*)\{[^}]*\}/gi, '$1[REDACTED]');
}

function providerCredential(provider, name) {
  const aliases = PAYMENT_CREDENTIAL_ALIASES[provider]?.[name] || [];
  return aliases.map(alias => process.env[alias]?.trim()).find(Boolean) || '';
}

function requiredProviderCredential(provider, name) {
  const value = providerCredential(provider, name);
  if (!value) {
    const alias = PAYMENT_CREDENTIAL_ALIASES[provider]?.[name]?.[0] || `${provider}_${name}`;
    throw new PaymentError(503, 'payment_provider_not_configured', `${alias} is not configured.`);
  }
  return value;
}

function paymentCredentialState(provider) {
  const names = provider === 'tbc'
    ? ['clientId', 'clientSecret', 'apiKey']
    : ['clientId', 'clientSecret'];
  const configured = names.map(name => Boolean(providerCredential(provider, name)));
  return configured.every(Boolean) ? 'configured' : configured.some(Boolean) ? 'partial' : 'missing';
}

function paymentMode() {
  const mode = process.env.PAYMENT_MODE?.trim().toLowerCase();
  if (!['sandbox', 'production'].includes(mode)) {
    throw new PaymentError(503, 'payment_mode_not_configured', 'PAYMENT_MODE must be explicitly set to sandbox or production.');
  }
  const productionDeployment = process.env.VERCEL_ENV
    ? process.env.VERCEL_ENV === 'production'
    : process.env.NODE_ENV === 'production';
  if (productionDeployment && mode !== 'production') {
    throw new PaymentError(503, 'payment_mode_invalid', 'Production deployments must use production payment mode.');
  }
  return mode;
}

function paymentEndpoint(name, productionValue, mode) {
  const configured = process.env[name]?.trim();
  if (!configured && mode === 'sandbox') {
    throw new PaymentError(503, 'payment_endpoint_not_configured', `${name} is required in sandbox mode.`);
  }
  let endpoint;
  try {
    endpoint = new URL(configured || productionValue);
  } catch {
    throw new PaymentError(503, 'payment_endpoint_invalid', `${name} is invalid.`);
  }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new PaymentError(503, 'payment_endpoint_invalid', `${name} must be an HTTPS URL without credentials, query, or fragment.`);
  }
  return endpoint.toString().replace(/\/$/, '');
}

function bankEndpoints(provider) {
  const mode = paymentMode();
  if (provider === 'tbc') {
    const apiVariable = mode === 'sandbox' ? 'TBC_SANDBOX_API_BASE_URL' : 'TBC_PRODUCTION_API_BASE_URL';
    return {
      api: paymentEndpoint(apiVariable, mode === 'production' ? PRODUCTION_ENDPOINTS.tbcApi : '', mode)
    };
  }
  const apiVariable = mode === 'sandbox' ? 'BOG_SANDBOX_API_BASE_URL' : 'BOG_PRODUCTION_API_BASE_URL';
  const tokenVariable = mode === 'sandbox' ? 'BOG_SANDBOX_TOKEN_URL' : 'BOG_PRODUCTION_TOKEN_URL';
  return {
    api: paymentEndpoint(apiVariable, mode === 'production' ? PRODUCTION_ENDPOINTS.bogApi : '', mode),
    token: paymentEndpoint(tokenVariable, mode === 'production' ? PRODUCTION_ENDPOINTS.bogToken : '', mode)
  };
}

function firebaseServiceAccountFromEnv() {
  const rawAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()
    || process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
  if (!rawAccount) return {};
  let account;
  try {
    account = JSON.parse(rawAccount);
  } catch {
    throw new PaymentError(503, 'firebase_admin_configuration_invalid',
      'FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT must contain valid service-account JSON.');
  }
  if (!account || typeof account !== 'object' || Array.isArray(account)
    || (account.type && account.type !== 'service_account')) {
    throw new PaymentError(503, 'firebase_admin_configuration_invalid',
      'FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT must contain a service-account credential.');
  }
  return account;
}

function getServices() {
  const serviceAccount = firebaseServiceAccountFromEnv();
  const projectId = process.env.FIREBASE_PROJECT_ID?.trim() || serviceAccount.project_id || serviceAccount.projectId;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim() || serviceAccount.client_email || serviceAccount.clientEmail;
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY || serviceAccount.private_key || serviceAccount.privateKey)
    ?.replace(/\\n/g, '\n').trim();
  if (!projectId || !clientEmail || !privateKey) {
    throw new PaymentError(503, 'firebase_admin_not_configured',
      'Payment persistence requires FIREBASE_SERVICE_ACCOUNT_JSON, FIREBASE_SERVICE_ACCOUNT, or FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY.');
  }
  try {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) throw new Error();
    createPrivateKey({ key: privateKey, format: 'pem' });
  } catch {
    throw new PaymentError(503, 'firebase_admin_configuration_invalid',
      'Firebase Admin credentials are invalid. Check FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY or the service-account JSON.');
  }
  let app = getApps().find(item => item.name === '[DEFAULT]');
  if (!app) {
    try {
      app = initializeApp({ credential: cert({ projectId, clientEmail, privateKey }) });
    } catch {
      throw new PaymentError(503, 'firebase_admin_configuration_invalid',
        'Firebase Admin could not initialize. Check FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY.');
    }
  }
  return { app, db: getFirestore(app) };
}

function guestPaymentIdentity(body, guestOrderId) {
  const idempotencyKey = String(body?.idempotencyKey || guestOrderId || '');
  if (!/^[a-f0-9]{32}$/i.test(idempotencyKey)) {
    throw new PaymentError(400, 'invalid_guest_checkout', 'Guest checkout token is invalid.');
  }
  if (body && (body.guestCheckout !== true || body.type !== 'PRODUCT_PURCHASE')) {
    throw new PaymentError(400, 'invalid_guest_checkout', 'Guest checkout is only available for product purchases.');
  }
  const email = String(body?.buyer?.email || '').trim().toLowerCase();
  if (body && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    throw new PaymentError(400, 'guest_email_required', 'A valid email is required for guest checkout.');
  }
  return { uid: `guest_${idempotencyKey}`, email, isGuest: true, isAnonymous: true };
}

async function verifyUser(req, { body, guestOrderId } = {}) {
  const authorization = String(req.headers?.authorization || '');
  if (!authorization && body?.guestCheckout === true) return guestPaymentIdentity(body);
  if (!authorization && guestOrderId) return guestPaymentIdentity(null, guestOrderId);
  const match = authorization.match(/^Bearer ([\w.-]+)$/);
  if (!match) throw new PaymentError(401, 'authentication_required', 'Sign in to continue.');
  const { app } = getServices();
  try {
    const decoded = await require('firebase-admin/auth').getAuth(app).verifyIdToken(match[1], true);
    if (!decoded.uid) throw new Error('A Firebase user is required.');
    return {
      ...decoded,
      isAnonymous: decoded.firebase?.sign_in_provider === 'anonymous'
    };
  } catch {
    throw new PaymentError(401, 'invalid_authentication', 'A valid Firebase account is required.');
  }
}

function parseLocation(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PaymentError(400, 'invalid_location', `${label} is required.`);
  }
  const city = String(value.city || '').trim().slice(0, 100);
  const address = String(value.address || '').trim().slice(0, 300);
  const location = { city, district: String(value.district || '').trim().slice(0, 100), address };
  if (!city || !address) throw new PaymentError(400, 'invalid_location', `${label} is incomplete.`);
  if (value.lat !== undefined && value.lng !== undefined && value.lat !== '' && value.lng !== '') {
    const lat = Number(value.lat);
    const lng = Number(value.lng);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      throw new PaymentError(400, 'invalid_coordinates', 'Delivery coordinates are invalid.');
    }
    location.lat = lat;
    location.lng = lng;
  }
  return location;
}

function haversineKm(from, to) {
  const radians = value => value * Math.PI / 180;
  const latDelta = radians(to.lat - from.lat);
  const lngDelta = radians(to.lng - from.lng);
  const value = Math.sin(latDelta / 2) ** 2
    + Math.cos(radians(from.lat)) * Math.cos(radians(to.lat)) * Math.sin(lngDelta / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function calculateDeliveryFee(method, product, destination, settings) {
  if (method === 'seller') {
    if (product.sellerDeliveryEnabled !== true) {
      throw new PaymentError(400, 'seller_delivery_unavailable', 'Seller delivery is unavailable for this listing.');
    }
    const cap = Number(settings.sellerFeeCap ?? DEFAULT_DELIVERY.sellerFeeCap);
    const fee = Number(product.sellerDeliveryFee);
    if (!Number.isFinite(cap) || cap < 5 || cap > 15 || !Number.isFinite(fee) || fee < 0 || fee > cap) {
      throw new PaymentError(409, 'invalid_seller_delivery_fee', 'Seller delivery fee is invalid.');
    }
    return { deliveryFeeCents: toCents(fee, 'delivery fee'), distanceKm: null };
  }
  if (method !== 'courier') throw new PaymentError(400, 'invalid_delivery_method', 'Delivery method is invalid.');
  const rates = { ...DEFAULT_DELIVERY, ...(settings || {}) };
  for (const key of ['baseFee', 'perKmRate', 'fallbackRate']) {
    if (!Number.isFinite(Number(rates[key])) || Number(rates[key]) < 0) {
      throw new PaymentError(503, 'invalid_delivery_settings', 'Courier pricing configuration is invalid.');
    }
  }
  const origin = product.originLocation || {};
  const hasCoordinates = Number.isFinite(Number(origin.lat)) && Number.isFinite(Number(origin.lng))
    && Number.isFinite(Number(destination.lat)) && Number.isFinite(Number(destination.lng));
  if (!hasCoordinates) return { deliveryFeeCents: toCents(rates.fallbackRate, 'delivery fee'), distanceKm: null };
  const distanceKm = Math.round(haversineKm(
    { lat: Number(origin.lat), lng: Number(origin.lng) },
    { lat: Number(destination.lat), lng: Number(destination.lng) }
  ) * 10) / 10;
  const fee = Number(rates.baseFee) + distanceKm * Number(rates.perKmRate);
  return { deliveryFeeCents: toCents(fee, 'delivery fee'), distanceKm };
}

function baseUrl(req) {
  const configured = process.env.APP_BASE_URL?.trim();
  if (!configured) throw new PaymentError(503, 'app_base_url_not_configured', 'APP_BASE_URL is not configured.');
  let parsed;
  try {
    parsed = new URL(configured);
  } catch {
    throw new PaymentError(503, 'app_base_url_invalid', 'APP_BASE_URL is invalid.');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new PaymentError(503, 'app_base_url_invalid', 'APP_BASE_URL must be an HTTPS origin without credentials, query, or fragment.');
  }
  return parsed.origin;
}

async function jsonRequest(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) });
  const text = await response.text();
  let data;
  let invalidJson = false;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text.slice(0, 4000) };
    invalidJson = true;
  }
  if (!response.ok) {
    throw new PaymentError(502, 'provider_request_failed', 'The payment provider could not process the request.', {
      responseStatus: response.status,
      responseData: redactSensitiveData(data)
    });
  }
  if (invalidJson) {
    throw new PaymentError(502, 'provider_invalid_response', 'The payment provider returned an invalid response.', {
      responseStatus: response.status,
      responseData: redactSensitiveData(data)
    });
  }
  return data;
}

function secureBankRedirect(value, provider) {
  let redirect;
  try {
    redirect = new URL(value);
  } catch {
    throw new PaymentError(502, 'provider_invalid_response', `${provider.toUpperCase()} returned an invalid payment URL.`);
  }
  if (redirect.protocol !== 'https:' || redirect.username || redirect.password) {
    throw new PaymentError(502, 'provider_invalid_response', `${provider.toUpperCase()} returned an unsafe payment URL.`);
  }
  return redirect.toString();
}

async function tbcToken() {
  const { api } = bankEndpoints('tbc');
  const clientId = requiredProviderCredential('tbc', 'clientId');
  const clientSecret = requiredProviderCredential('tbc', 'clientSecret');
  const apiKey = requiredProviderCredential('tbc', 'apiKey');
  const form = new URLSearchParams({ client_id: clientId, client_secret: clientSecret });
  const token = await jsonRequest(`${api}/access-token`, {
    method: 'POST',
    headers: { apikey: apiKey, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form
  });
  if (!token.access_token) throw new PaymentError(502, 'provider_auth_failed', 'TBC authentication failed.');
  return { accessToken: token.access_token, apiKey };
}

async function bogToken() {
  const { token: tokenUrl } = bankEndpoints('bog');
  const clientId = requiredProviderCredential('bog', 'clientId');
  const clientSecret = requiredProviderCredential('bog', 'clientSecret');
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const token = await jsonRequest(tokenUrl, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials' })
  });
  if (!token.access_token) throw new PaymentError(502, 'provider_auth_failed', 'BOG authentication failed.');
  return token.access_token;
}

async function bankCreate(provider, payment, req) {
  const endpoints = bankEndpoints(provider);
  const origin = baseUrl(req);
  const callbackSecret = encodeURIComponent(paymentQuoteSecret());
  const callbackUrl = `${origin}/api/payments/${provider}/callback?secret=${callbackSecret}`;
  const successUrl = `${origin}/payment/success?orderId=${encodeURIComponent(payment.id)}`;
  const failUrl = `${origin}/payment/fail?orderId=${encodeURIComponent(payment.id)}`;
  const total = centsToGel(payment.totalChargedCents);
  if (provider === 'tbc') {
    const { accessToken, apiKey } = await tbcToken();
    const response = await jsonRequest(`${endpoints.api}/payments`, {
      method: 'POST',
      headers: { apikey: apiKey, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: { currency: 'GEL', total, subTotal: centsToGel(payment.itemPriceCents), shipping: centsToGel(payment.deliveryFeeCents) },
        returnurl: successUrl,
        callbackUrl,
        preAuth: false,
        language: 'KA',
        merchantPaymentId: payment.id,
        description: payment.type === 'STATUS_UPGRADE' ? 'DropZone status' : 'DropZone order'
      })
    });
    const rawRedirect = response.links?.find(link => link.rel === 'approve' || link.rel === 'pay')?.uri;
    const redirect = rawRedirect ? secureBankRedirect(rawRedirect, provider) : '';
    if (!response.payId || !redirect) throw new PaymentError(502, 'provider_invalid_response', 'TBC did not return a payment URL.');
    return { providerPaymentId: String(response.payId), redirectUrl: redirect };
  }

  const accessToken = await bogToken();
  const response = await jsonRequest(`${endpoints.api}/ecommerce/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', 'Accept-Language': 'ka' },
    body: JSON.stringify({
      callback_url: callbackUrl,
      external_order_id: payment.id,
      capture: 'automatic',
      purchase_units: {
        currency: 'GEL',
        total_amount: total,
        basket: payment.items.map(item => ({
          product_id: item.productId,
          description: String(item.name || 'DropZone product').slice(0, 100),
          quantity: 1,
          unit_price: centsToGel(item.priceCents),
          total_price: centsToGel(item.priceCents)
        })),
        delivery: { amount: centsToGel(payment.deliveryFeeCents) }
      },
      redirect_urls: { success: successUrl, fail: failUrl },
      ttl: 15
    })
  });
  const rawRedirectUrl = response._links?.redirect?.href;
  const redirectUrl = rawRedirectUrl ? secureBankRedirect(rawRedirectUrl, provider) : '';
  const providerPaymentId = response.id || response.order_id;
  if (!providerPaymentId || !redirectUrl) throw new PaymentError(502, 'provider_invalid_response', 'BOG did not return a payment URL.');
  return { providerPaymentId: String(providerPaymentId), redirectUrl };
}

async function persistPayment(db, paymentRef, payment) {
  const productRefs = payment.type === 'PRODUCT_PURCHASE'
    ? payment.items.map(item => db.collection('products').doc(item.productId))
    : [];
  await db.runTransaction(async transaction => {
    const [paymentSnapshot, ...productSnapshots] = await Promise.all([
      transaction.get(paymentRef),
      ...productRefs.map(ref => transaction.get(ref))
    ]);
    if (paymentSnapshot.exists) {
      throw new PaymentError(409, 'payment_in_progress', 'This payment request is already being processed.');
    }
    if (productSnapshots.some(snapshot => !snapshot.exists
      || !isAvailableProduct(snapshot.data())
      || snapshot.data().checkoutReservationId)) {
      throw new PaymentError(409, 'product_unavailable', 'A selected product is no longer available.');
    }
    transaction.create(paymentRef, { ...payment, status: 'PROCESSING' });
    productSnapshots.forEach((snapshot, index) => transaction.update(productRefs[index], {
      checkoutReservationId: payment.reservationId,
      checkoutReservedAt: FieldValue.serverTimestamp()
    }));
  });
}

function isAvailableProduct(product) {
  return product?.approvalStatus === 'Approved'
    && (product.itemStatus || 'Available') === 'Available'
    && product.sold !== true
    && product.deleted !== true;
}

async function releaseProductReservation(transaction, db, payment) {
  if (payment.type !== 'PRODUCT_PURCHASE') return;
  const refs = payment.items.map(item => db.collection('products').doc(item.productId));
  const snapshots = await Promise.all(refs.map(ref => transaction.get(ref)));
  snapshots.forEach((snapshot, index) => {
    if (snapshot.exists && snapshot.data().checkoutReservationId === payment.reservationId) {
      transaction.update(refs[index], {
        checkoutReservationId: FieldValue.delete(),
        checkoutReservedAt: FieldValue.delete()
      });
    }
  });
}

async function reconcileProductReservations(db, productRefs) {
  const snapshots = await Promise.all(productRefs.map(ref => ref.get()));
  for (const snapshot of snapshots) {
    const reservationId = snapshot.data()?.checkoutReservationId;
    if (!reservationId) continue;
    const matches = await db.collection('payments').where('reservationId', '==', reservationId).limit(1).get();
    if (matches.empty) {
      await db.runTransaction(async transaction => {
        const current = await transaction.get(snapshot.ref);
        if (current.exists && current.data().checkoutReservationId === reservationId) {
          transaction.update(snapshot.ref, {
            checkoutReservationId: FieldValue.delete(),
            checkoutReservedAt: FieldValue.delete()
          });
        }
      });
      continue;
    }
    const paymentRef = matches.docs[0].ref;
    const paymentSnapshot = matches.docs[0];
    const payment = paymentSnapshot.data();
    if (payment.status !== 'PROCESSING' || !payment.providerPaymentId) continue;
    const bankRecord = await bankStatus(payment.provider, payment.providerPaymentId);
    await applyVerifiedPayment(db, paymentRef, payment.provider, bankRecord);
  }
}

async function createPayment(provider, req, body) {
  if (!['tbc', 'bog'].includes(provider)) throw new PaymentError(404, 'unknown_provider', 'Payment provider not found.');
  const intent = String(body.intent || 'create');
  if (!['quote', 'create'].includes(intent)) throw new PaymentError(400, 'invalid_payment_intent', 'Payment intent is invalid.');
  const idempotencyKey = String(body.idempotencyKey || '');
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(idempotencyKey)) {
    throw new PaymentError(400, 'invalid_idempotency_key', 'An idempotency key is required.');
  }
  const user = await verifyUser(req, { body });
  const db = getServices().db;
  const requestHash = paymentRequestHash(body);
  const id = idempotencyKey;
  const paymentRef = db.collection('payments').doc(id);
  if (intent === 'create') {
    const existing = await paymentRef.get();
    if (existing.exists) {
      const payment = existing.data();
      if (payment.userUid !== user.uid || payment.provider !== provider || payment.requestHash !== requestHash) {
        throw new PaymentError(409, 'idempotency_conflict', 'This payment request has already been used.');
      }
      if (FINAL_STATUSES.has(payment.status)) {
        throw new PaymentError(409, 'payment_request_finalized', 'This checkout is finalized. Start a new checkout to retry.');
      }
      if (payment.redirectUrl) {
        return { orderId: id, redirectUrl: payment.redirectUrl, status: payment.status, breakdown: publicBreakdown(payment) };
      }
      throw new PaymentError(409, 'payment_in_progress', 'This payment request is already being processed.');
    }
  }

  const type = String(body.type || '');
  const now = FieldValue.serverTimestamp();
  let payment;
  if (type === 'PRODUCT_PURCHASE') {
    const productIds = [...new Set(Array.isArray(body.productIds) ? body.productIds.map(String) : [])];
    if (!productIds.length || productIds.length > 20) throw new PaymentError(400, 'invalid_products', 'Select one to twenty products.');
    const destination = parseLocation(body.destination, 'Delivery destination');
    const refs = productIds.map(productId => db.collection('products').doc(productId));
    await reconcileProductReservations(db, refs);
    const [productSnapshots, settingsSnapshot] = await Promise.all([
      Promise.all(refs.map(ref => ref.get())),
      db.collection('settings').doc('platform').get()
    ]);
    const products = productSnapshots.map(snapshot => {
      if (!snapshot.exists) throw new PaymentError(404, 'product_not_found', 'A selected product is no longer available.');
      const data = snapshot.data();
      if (!isAvailableProduct(data) || data.checkoutReservationId) {
        throw new PaymentError(409, 'product_unavailable', 'A selected product is no longer available.');
      }
      return { id: snapshot.id, ...data };
    });
    const sellerUid = String(products[0].sellerUid || '');
    if (!sellerUid || products.some(product => String(product.sellerUid || '') !== sellerUid)) {
      throw new PaymentError(400, 'mixed_sellers', 'Checkout must contain products from one seller.');
    }
    const itemPriceCents = products.reduce((sum, product) => sum + toCents(product.price), 0);
    const settings = settingsSnapshot.exists ? settingsSnapshot.data() : {};
    const deliveryMethod = String(body.deliveryMethod || 'courier');
    if (deliveryMethod === 'seller') {
      const sellerFeeCap = Number(settings.deliverySettings?.sellerFeeCap ?? DEFAULT_DELIVERY.sellerFeeCap);
      const sellerFees = products.map(product => Number(product.sellerDeliveryFee));
      if (!Number.isFinite(sellerFeeCap) || sellerFeeCap < 5 || sellerFeeCap > 15
        || products.some((product, index) => product.sellerDeliveryEnabled !== true
          || !Number.isFinite(sellerFees[index]) || sellerFees[index] < 0 || sellerFees[index] > sellerFeeCap)) {
        throw new PaymentError(409, 'invalid_seller_delivery_fee', 'Seller delivery is unavailable or its fee is invalid.');
      }
      const sellerFeeCents = toCents(sellerFees[0], 'delivery fee');
      if (sellerFees.some(fee => toCents(fee, 'delivery fee') !== sellerFeeCents)) {
        throw new PaymentError(409, 'invalid_seller_delivery_fee', 'Seller delivery must be enabled with the same fee for every item.');
      }
    }
    const delivery = calculateDeliveryFee(deliveryMethod, products[0], destination, settings.deliverySettings);
    const profileSnapshot = await db.collection('users').doc(sellerUid).get();
    const sellerProfile = profileSnapshot.exists ? profileSnapshot.data() : {};
    const rate = sellerProfile.foundingArtist === true ? 0
      : Number(settings.commissionRate ?? 12) * (1 - Number(sellerProfile.commissionDiscount || 0) / 100);
    const { platformCommissionCents, sellerNetCents } = calculateCommission(itemPriceCents, rate);
    const totalChargedCents = itemPriceCents + delivery.deliveryFeeCents;
    payment = {
      id, requestHash, userUid: user.uid, provider, type, status: 'PENDING', reservationId: randomUUID().replace(/-/g, ''),
      itemPriceCents, deliveryFeeCents: delivery.deliveryFeeCents,
      platformCommissionCents, sellerNetCents, totalChargedCents, commissionRate: rate,
      sellerUid, sellerId: String(products[0].sellerId || ''),
      deliveryMethod,
      deliveryLocation: destination,
      deliveryDistanceKm: delivery.distanceKm,
      buyerName: String(body.buyer?.name || '').trim().slice(0, 160),
      buyerEmail: String(body.buyer?.email || user.email || '').trim().slice(0, 254),
      buyerPhone: String(body.buyer?.phone || '').trim().slice(0, 64),
      items: products.map(product => ({
        productId: product.id,
        name: String(product.name || product.title || 'Product').slice(0, 120),
        priceCents: toCents(product.price)
      })),
      createdAt: now,
      updatedAt: now
    };
  } else if (type === 'LISTING_BOOST') {
    const productId = String(body.productId || '');
    const tier = String(body.tier || '').toLowerCase();
    if (!productId || productId.includes('/') || !Object.hasOwn(DEFAULT_STATUS_PRICES, tier)) {
      throw new PaymentError(400, 'invalid_boost', 'Listing promotion is invalid.');
    }
    const [productSnapshot, settingsSnapshot] = await Promise.all([
      db.collection('products').doc(productId).get(),
      db.collection('settings').doc('platform').get()
    ]);
    if (!productSnapshot.exists || productSnapshot.data().sellerUid !== user.uid) {
      throw new PaymentError(404, 'product_not_found', 'The listing was not found for this account.');
    }
    const settings = settingsSnapshot.exists ? settingsSnapshot.data() : {};
    const priceCents = toCents(settings.paymentSettings?.statusPrices?.[tier] ?? DEFAULT_STATUS_PRICES[tier], 'status price');
    if (!priceCents) throw new PaymentError(409, 'status_not_purchasable', 'This listing promotion is not currently purchasable.');
    payment = {
      id, requestHash, userUid: user.uid, provider, type, productId, tier, status: 'PENDING',
      itemPriceCents: priceCents, deliveryFeeCents: 0, platformCommissionCents: priceCents,
      sellerNetCents: 0, totalChargedCents: priceCents, commissionRate: 100,
      durationDays: validDuration(settings.paymentSettings?.boostDurationsDays?.[tier], DEFAULT_BOOST_DURATIONS[tier]),
      items: [{ productId, name: `DropZone ${tier} listing promotion`, priceCents }],
      createdAt: now, updatedAt: now
    };
  } else if (type === 'STATUS_UPGRADE') {
    const tier = String(body.tier || '').toLowerCase();
    if (!Object.hasOwn(DEFAULT_STATUS_PRICES, tier)) throw new PaymentError(400, 'invalid_status_tier', 'Status tier is invalid.');
    const settingsSnapshot = await db.collection('settings').doc('platform').get();
    const settings = settingsSnapshot.exists ? settingsSnapshot.data() : {};
    const configuredPrice = settings.paymentSettings?.statusPrices?.[tier] ?? DEFAULT_STATUS_PRICES[tier];
    const priceCents = toCents(configuredPrice, 'status price');
    if (!priceCents) throw new PaymentError(409, 'status_not_purchasable', 'This status tier is not currently purchasable.');
    payment = {
      id, requestHash, userUid: user.uid, provider, type, tier, status: 'PENDING',
      itemPriceCents: priceCents, deliveryFeeCents: 0, platformCommissionCents: priceCents,
      sellerNetCents: 0, totalChargedCents: priceCents, commissionRate: 100,
      durationDays: validDuration(settings.paymentSettings?.statusDurationsDays?.[tier], DEFAULT_STATUS_DURATIONS[tier]),
      items: [{ productId: tier, name: `DropZone ${tier}`, priceCents }],
      createdAt: now, updatedAt: now
    };
  } else if (type === 'PLAN_UPGRADE') {
    const plan = String(body.plan || '').toLowerCase();
    if (!Object.hasOwn(DEFAULT_PLAN_PRICES, plan)) throw new PaymentError(400, 'invalid_plan', 'The selected plan is invalid.');
    const settingsSnapshot = await db.collection('settings').doc('platform').get();
    const settings = settingsSnapshot.exists ? settingsSnapshot.data() : {};
    const priceCents = toCents(settings.paymentSettings?.planPrices?.[plan] ?? DEFAULT_PLAN_PRICES[plan], 'plan price');
    if (!priceCents) throw new PaymentError(409, 'plan_not_purchasable', 'This plan is not currently purchasable.');
    payment = {
      id, requestHash, userUid: user.uid, provider, type, plan, status: 'PENDING',
      itemPriceCents: priceCents, deliveryFeeCents: 0, platformCommissionCents: priceCents,
      sellerNetCents: 0, totalChargedCents: priceCents, commissionRate: 100,
      durationDays: plan === 'business' || plan === 'unlimited' ? 30 : 0,
      items: [{ productId: plan, name: `DropZone ${plan} plan`, priceCents }],
      createdAt: now, updatedAt: now
    };
  } else if (type === 'BALANCE_TOPUP') {
    const priceCents = toCents(body.amount, 'top-up amount');
    if (!priceCents || priceCents > 100000000) throw new PaymentError(400, 'invalid_amount', 'Top-up amount is outside the allowed range.');
    payment = {
      id, requestHash, userUid: user.uid, provider, type, status: 'PENDING',
      itemPriceCents: priceCents, deliveryFeeCents: 0, platformCommissionCents: priceCents,
      sellerNetCents: 0, totalChargedCents: priceCents, commissionRate: 100,
      items: [{ productId: 'balance', name: 'DropZone account balance', priceCents }],
      createdAt: now, updatedAt: now
    };
  } else {
    throw new PaymentError(400, 'unsupported_payment_type', 'This payment type is not available.');
  }

  if (intent === 'quote') {
    if (type !== 'PRODUCT_PURCHASE') {
      throw new PaymentError(400, 'quote_not_supported', 'Quotes are only available for product purchases.');
    }
    return {
      orderId: id,
      quoteToken: createPaymentQuoteToken({
        provider,
        userUid: user.uid,
        requestHash,
        payment
      }, paymentQuoteSecret()),
      status: 'QUOTED',
      breakdown: publicBreakdown(payment)
    };
  }
  if (type === 'PRODUCT_PURCHASE') {
    verifyPaymentQuoteToken(body.quoteToken, {
      provider,
      userUid: user.uid,
      requestHash,
      payment
    }, paymentQuoteSecret());
  }
  bankEndpoints(provider);
  const credentialState = paymentCredentialState(provider);
  if (credentialState !== 'configured') {
    throw new PaymentError(503, 'payment_provider_not_configured',
      credentialState === 'partial' ? 'Payment provider credentials are incomplete.' : 'Payment provider credentials are not configured.');
  }
  await persistPayment(db, paymentRef, payment);
  let providerSession;
  try {
    providerSession = await bankCreate(provider, payment, req);
  } catch (thrown) {
    const error = normalizeThrownValue(thrown);
    await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(paymentRef);
      if (!snapshot.exists || snapshot.data().status !== 'PROCESSING') return;
      await releaseProductReservation(transaction, db, snapshot.data());
      transaction.update(paymentRef, {
        status: 'FAILED',
        failureCode: error.code || 'provider_error',
        updatedAt: FieldValue.serverTimestamp()
      });
    });
    throw error;
  }
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(paymentRef);
    if (!snapshot.exists) throw new PaymentError(404, 'payment_not_found', 'Payment was not found.');
    const storedPayment = snapshot.data();
    if (storedPayment.providerPaymentId
      && storedPayment.providerPaymentId !== providerSession.providerPaymentId) {
      throw new PaymentError(409, 'provider_payment_mismatch', 'Bank payment identifier does not match.');
    }
    transaction.update(paymentRef, {
      providerPaymentId: providerSession.providerPaymentId,
      redirectUrl: providerSession.redirectUrl,
      updatedAt: FieldValue.serverTimestamp()
    });
  });
  const savedPayment = await paymentRef.get();
  return {
    orderId: id,
    redirectUrl: providerSession.redirectUrl,
    status: savedPayment.data().status,
    breakdown: publicBreakdown(payment)
  };
}

async function bankStatus(provider, providerPaymentId) {
  if (provider === 'tbc') {
    const { api } = bankEndpoints(provider);
    const { accessToken, apiKey } = await tbcToken();
    return jsonRequest(`${api}/payments/${encodeURIComponent(providerPaymentId)}`, {
      method: 'GET',
      headers: { apikey: apiKey, Authorization: `Bearer ${accessToken}` }
    });
  }
  const { api } = bankEndpoints(provider);
  const accessToken = await bogToken();
  return jsonRequest(`${api}/receipt/${encodeURIComponent(providerPaymentId)}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` }
  });
}

function normalizeBankStatus(provider, record) {
  const rawStatus = provider === 'tbc' ? record.status : record.order_status?.key;
  const value = String(rawStatus || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['succeeded', 'completed'].includes(value)) return 'SUCCEEDED';
  if (['cancelled', 'canceled', 'user_cancelled', 'user_canceled', 'usercancelled', 'usercanceled'].includes(value)) return 'CANCELLED';
  if (['failed', 'rejected', 'declined', 'expired', 'insufficient_funds', 'insufficientfunds',
    'insufficient_balance', 'insufficientbalance', 'not_authorized', 'notauthorized'].includes(value)) return 'FAILED';
  if (['returned', 'refunded', 'refunded_partially', 'partialreturned'].includes(value)) return 'REFUNDED';
  return 'PROCESSING';
}

function bankCurrency(provider, record) {
  if (provider === 'tbc') {
    return String(record.confirmedAmount?.currency || record.amount?.currency || record.currency || '').toUpperCase();
  }
  return String(record.purchase_units?.currency || record.currency || '').toUpperCase();
}

function bankAmountCents(provider, record) {
  const rawAmount = provider === 'tbc'
    ? record.confirmedAmount ?? record.amount
    : record.purchase_units?.request_amount
      ?? record.purchase_units?.total_amount
      ?? record.purchase_units?.transfer_amount;
  const amount = rawAmount && typeof rawAmount === 'object'
    ? rawAmount.total ?? rawAmount.amount
    : rawAmount;
  return toCents(amount ?? 0, 'bank amount');
}

async function applyVerifiedPayment(db, paymentRef, provider, providerRecord) {
  const nextStatus = normalizeBankStatus(provider, providerRecord);
  const bankAmount = bankAmountCents(provider, providerRecord);
  const bankPaymentId = String(providerRecord.payId || providerRecord.order_id || providerRecord.id || '');
  if (!bankPaymentId) throw new PaymentError(502, 'provider_invalid_response', 'Bank payment identifier is missing.');
  if (nextStatus === 'SUCCEEDED' && bankCurrency(provider, providerRecord) !== 'GEL') {
    throw new PaymentError(409, 'payment_currency_mismatch', 'Confirmed payment currency does not match GEL.');
  }
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(paymentRef);
    if (!snapshot.exists) throw new PaymentError(404, 'payment_not_found', 'Payment was not found.');
    const payment = snapshot.data();
    if (payment.provider !== provider) throw new PaymentError(409, 'provider_mismatch', 'Payment provider does not match.');
    if (payment.providerPaymentId && payment.providerPaymentId !== bankPaymentId) {
      throw new PaymentError(409, 'provider_payment_mismatch', 'Bank payment identifier does not match.');
    }
    const externalId = provider === 'tbc' ? String(providerRecord.merchantPaymentId || '') : String(providerRecord.external_order_id || '');
    if (externalId && externalId !== payment.id) throw new PaymentError(409, 'provider_order_mismatch', 'Bank order identifier does not match.');
    if (nextStatus === 'SUCCEEDED' && bankAmount !== payment.totalChargedCents) {
      throw new PaymentError(409, 'payment_amount_mismatch', 'Confirmed payment amount does not match the order.');
    }
    if (payment.status === nextStatus || (FINAL_STATUSES.has(payment.status) && payment.status !== 'SUCCEEDED')) return;
    if (FINAL_STATUSES.has(payment.status)) {
      if (payment.status === 'SUCCEEDED' && nextStatus === 'REFUNDED') {
        transitionStatus(payment.status, nextStatus);
      } else {
        return;
      }
    } else {
      transitionStatus(payment.status, nextStatus);
    }

    const transactionRef = db.collection('transactions').doc(payment.id);
    const ledgerSnapshot = await transaction.get(transactionRef);
    let orderRef;
    let productSnapshots = [];
    let balanceRef;
    let balanceSnapshot;
    let buyerRef;
    let buyerSnapshot;
    let userRef;
    let userSnapshot;
    if (nextStatus === 'SUCCEEDED' && payment.type === 'PRODUCT_PURCHASE') {
      orderRef = db.collection('orders').doc(payment.id);
      const productRefs = payment.items.map(item => db.collection('products').doc(item.productId));
      buyerRef = db.collection('users').doc(payment.userUid);
      const [products, buyer] = await Promise.all([
        Promise.all(productRefs.map(ref => transaction.get(ref))),
        transaction.get(buyerRef)
      ]);
      productSnapshots = products;
      buyerSnapshot = buyer;
      balanceRef = db.collection('sellerBalances').doc(payment.sellerUid);
      balanceSnapshot = await transaction.get(balanceRef);
      if (productSnapshots.some(product => !product.exists
        || !isAvailableProduct(product.data())
        || (payment.reservationId
          ? product.data().checkoutReservationId !== payment.reservationId
          : Boolean(product.data().checkoutReservationId)))) {
        throw new PaymentError(409, 'product_unavailable', 'A product is no longer available for payment settlement.');
      }
    }
    if (nextStatus === 'SUCCEEDED'
      && ['STATUS_UPGRADE', 'PLAN_UPGRADE', 'BALANCE_TOPUP'].includes(payment.type)) {
      userRef = db.collection('users').doc(payment.userUid);
      userSnapshot = await transaction.get(userRef);
    }
    if (nextStatus === 'SUCCEEDED' && payment.type === 'LISTING_BOOST') {
      productSnapshots = [await transaction.get(db.collection('products').doc(payment.productId))];
      if (!productSnapshots[0].exists || productSnapshots[0].data().sellerUid !== payment.userUid) {
        throw new PaymentError(409, 'product_unavailable', 'Listing is no longer available for promotion.');
      }
    }
    if (payment.type === 'PRODUCT_PURCHASE' && nextStatus !== 'SUCCEEDED') {
      await releaseProductReservation(transaction, db, payment);
    }

    transaction.update(paymentRef, {
      status: nextStatus,
      providerPaymentId: bankPaymentId,
      bankStatus: providerRecord.status || providerRecord.order_status?.key || '',
      confirmedAt: nextStatus === 'SUCCEEDED' ? FieldValue.serverTimestamp() : null,
      updatedAt: FieldValue.serverTimestamp()
    });
    if (nextStatus === 'SUCCEEDED' && !ledgerSnapshot.exists) {
      transaction.set(transactionRef, {
        type: payment.type,
        paymentId: payment.id,
        orderId: payment.id,
        provider,
        bankChannel: provider,
        status: 'SUCCEEDED',
        paymentStatus: 'SUCCEEDED',
        itemPrice: centsToGel(payment.itemPriceCents),
        deliveryFee: centsToGel(payment.deliveryFeeCents),
        platformCommission: centsToGel(payment.platformCommissionCents),
        sellerNetAmount: centsToGel(payment.sellerNetCents),
        totalChargedAmount: centsToGel(payment.totalChargedCents),
        commissionRate: payment.commissionRate,
        gmv: centsToGel(payment.totalChargedCents),
        netRevenue: centsToGel(payment.platformCommissionCents),
        artistPayout: centsToGel(payment.sellerNetCents),
        sellerUid: payment.sellerUid || '',
        vendorId: payment.sellerId || payment.sellerUid || '',
        deliveryMethod: payment.deliveryMethod || '',
        createdAt: FieldValue.serverTimestamp(),
        paymentDate: FieldValue.serverTimestamp()
      });
      if (payment.type === 'PRODUCT_PURCHASE') {
        const orderItems = payment.items.map(item => ({ productId: item.productId, name: item.name, price: centsToGel(item.priceCents) }));
        transaction.set(orderRef, {
          buyerUid: payment.userUid,
          buyerName: payment.buyerName,
          buyerEmail: payment.buyerEmail,
          buyerPhone: payment.buyerPhone,
          deliveryAddress: [payment.deliveryLocation.city, payment.deliveryLocation.district, payment.deliveryLocation.address].filter(Boolean).join(', '),
          items: orderItems,
          itemSubtotal: centsToGel(payment.itemPriceCents),
          deliveryFee: centsToGel(payment.deliveryFeeCents),
          total: centsToGel(payment.totalChargedCents),
          commission: centsToGel(payment.platformCommissionCents),
          commissionRate: payment.commissionRate,
          sellerNetAmount: centsToGel(payment.sellerNetCents),
          sellerId: payment.sellerId,
          sellerUid: payment.sellerUid,
          deliveryMethod: payment.deliveryMethod,
          deliveryLocation: payment.deliveryLocation,
          deliveryDistanceKm: payment.deliveryDistanceKm,
          paymentStatus: 'SUCCEEDED',
          status: 'pending',
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
        productSnapshots.forEach(product => transaction.update(product.ref, {
          itemStatus: 'Sold',
          soldAt: FieldValue.serverTimestamp(),
          checkoutReservationId: FieldValue.delete(),
          checkoutReservedAt: FieldValue.delete()
        }));
        if (buyerSnapshot.exists) transaction.update(buyerRef, { cart: [], updatedAt: FieldValue.serverTimestamp() });
        const currentBalance = balanceSnapshot.exists ? balanceSnapshot.data() : {};
        transaction.set(balanceRef, {
          pendingBalance: centsToGel(toCents(currentBalance.pendingBalance || 0) + payment.sellerNetCents),
          availableBalance: centsToGel(toCents(currentBalance.availableBalance || 0)),
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      } else if (payment.type === 'STATUS_UPGRADE') {
        const current = userSnapshot.exists ? userSnapshot.data() : {};
        const startsAt = Date.now() > (current.statusExpiresAt?.toMillis?.() || 0)
          ? Timestamp.now()
          : current.statusStartsAt || Timestamp.now();
        const base = Math.max(Date.now(), current.statusExpiresAt?.toMillis?.() || 0);
        const expiresAt = Timestamp.fromMillis(base + payment.durationDays * 86400000);
        transaction.set(userRef, {
          statusTier: payment.tier,
          statusStartsAt: startsAt,
          statusExpiresAt: expiresAt,
          vip: payment.tier === 'vip' || payment.tier === 'vipplus',
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      } else if (payment.type === 'LISTING_BOOST') {
        transaction.update(productSnapshots[0].ref, {
          promotion: payment.tier,
          promotionStartsAt: FieldValue.serverTimestamp(),
          promotionExpiresAt: Timestamp.fromMillis(Date.now() + payment.durationDays * 86400000)
        });
      } else if (payment.type === 'PLAN_UPGRADE') {
        const current = userSnapshot.exists ? userSnapshot.data() : {};
        const base = Math.max(Date.now(), current.planExpiresAt?.toMillis?.() || 0);
        const updates = { plan: payment.plan, updatedAt: FieldValue.serverTimestamp() };
        if (payment.durationDays) {
          updates.planStartsAt = current.planExpiresAt?.toMillis?.() > Date.now()
            ? current.planStartsAt || Timestamp.now()
            : Timestamp.now();
          updates.planExpiresAt = Timestamp.fromMillis(base + payment.durationDays * 86400000);
        }
        if (payment.plan === 'five') updates.extraListings = Number(current.extraListings || 0) + 5;
        transaction.set(userRef, updates, { merge: true });
      } else if (payment.type === 'BALANCE_TOPUP') {
        const current = userSnapshot.exists ? userSnapshot.data() : {};
        transaction.set(userRef, {
          balance: centsToGel(toCents(current.balance || 0) + payment.totalChargedCents),
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      }
    }
    if (nextStatus === 'REFUNDED' && !ledgerSnapshot.exists) {
      throw new PaymentError(409, 'refund_requires_ledger', 'Refund cannot be recorded without the original ledger entry.');
    }
    if (nextStatus === 'REFUNDED' && ledgerSnapshot.exists) {
      transaction.update(transactionRef, { status: 'REFUNDED', paymentStatus: 'REFUNDED', refundedAt: FieldValue.serverTimestamp() });
    }
  });
  return nextStatus;
}

function rawRequestBody(req) {
  if (Buffer.isBuffer(req.rawBody)) return Promise.resolve(req.rawBody);
  if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
  if (typeof req.body === 'string') return Promise.resolve(Buffer.from(req.body));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 65536) {
        reject(new PaymentError(413, 'payload_too_large', 'Callback body is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function verifyBogSignature(rawBody, signature) {
  const pem = requiredEnv('BOG_CALLBACK_PUBLIC_KEY').replace(/\\n/g, '\n');
  let key;
  try {
    key = createPublicKey(pem);
  } catch {
    throw new PaymentError(503, 'bog_callback_key_invalid', 'BOG callback public key is invalid.');
  }
  if (!signature || !verifySignature('RSA-SHA256', rawBody, key, Buffer.from(signature, 'base64'))) {
    throw new PaymentError(401, 'invalid_callback_signature', 'Callback signature is invalid.');
  }
}

async function callback(provider, req) {
  const secret = paymentQuoteSecret();
  const supplied = String(new URL(req.url, 'https://dropzone.invalid').searchParams.get('secret') || '');
  const expectedBuffer = Buffer.from(secret);
  const suppliedBuffer = Buffer.from(supplied);
  if (expectedBuffer.length !== suppliedBuffer.length || !timingSafeEqual(expectedBuffer, suppliedBuffer)) {
    throw new PaymentError(401, 'invalid_callback_secret', 'Callback authentication failed.');
  }
  const rawBody = await rawRequestBody(req);
  if (provider === 'bog') verifyBogSignature(rawBody, req.headers['callback-signature']);
  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new PaymentError(400, 'invalid_callback_body', 'Callback body is invalid.');
  }
  const providerPaymentId = provider === 'tbc'
    ? String(payload.PaymentId || payload.paymentId || '')
    : String(payload.body?.order_id || payload.order_id || '');
  if (!providerPaymentId) throw new PaymentError(400, 'invalid_callback_body', 'Bank payment identifier is missing.');
  const db = getServices().db;
  const orderId = provider === 'tbc'
    ? String(payload.MerchantPaymentId || payload.merchantPaymentId || '')
    : String(payload.body?.external_order_id || payload.external_order_id || '');
  let paymentRef;
  if (/^[A-Za-z0-9_-]{16,80}$/.test(orderId)) {
    const orderPaymentRef = db.collection('payments').doc(orderId);
    const orderPayment = await orderPaymentRef.get();
    if (orderPayment.exists && orderPayment.data().provider === provider) paymentRef = orderPaymentRef;
  }
  if (!paymentRef) {
    const matches = await db.collection('payments').where('providerPaymentId', '==', providerPaymentId).limit(1).get();
    if (matches.empty) throw new PaymentError(404, 'payment_not_found', 'Payment was not found.');
    paymentRef = matches.docs[0].ref;
  }
  const providerRecord = await bankStatus(provider, providerPaymentId);
  await applyVerifiedPayment(db, paymentRef, provider, providerRecord);
}

async function paymentStatus(req, orderId) {
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(String(orderId || ''))) {
    throw new PaymentError(400, 'invalid_order_id', 'Order identifier is invalid.');
  }
  const user = await verifyUser(req, { guestOrderId: orderId });
  const db = getServices().db;
  const paymentRef = db.collection('payments').doc(String(orderId));
  let snapshot = await paymentRef.get();
  if (!snapshot.exists || snapshot.data().userUid !== user.uid) {
    throw new PaymentError(404, 'payment_not_found', 'Payment was not found.');
  }
  let payment = snapshot.data();
  if (payment.status === 'PROCESSING' && payment.providerPaymentId) {
    const bankRecord = await bankStatus(payment.provider, payment.providerPaymentId);
    await applyVerifiedPayment(db, paymentRef, payment.provider, bankRecord);
    snapshot = await paymentRef.get();
    payment = snapshot.data();
  }
  return {
    orderId: snapshot.id,
    status: payment.status,
    itemPrice: centsToGel(payment.itemPriceCents),
    deliveryFee: centsToGel(payment.deliveryFeeCents),
    platformCommission: centsToGel(payment.platformCommissionCents),
    sellerNetAmount: centsToGel(payment.sellerNetCents),
    totalChargedAmount: centsToGel(payment.totalChargedCents)
  };
}

function sendJson(res, status, value) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.status(status).json(value);
}

function normalizeThrownValue(value) {
  if (value instanceof Error && typeof value.message === 'string' && value.message.trim()) return value;
  let detail = '';
  if (value instanceof Error) {
    detail = `${value.name || 'Error'} was thrown without a message.`;
  } else if (typeof value === 'string') {
    detail = value;
  } else if (value === undefined || value === null) {
    detail = `${String(value)} was thrown without a message.`;
  } else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || typeof value === 'symbol') {
    detail = String(value);
  } else if (value && typeof value === 'object') {
    if (typeof value.message === 'string' && value.message.trim()) {
      detail = value.message;
    } else {
      try {
        detail = JSON.stringify(value);
      } catch {
        detail = '';
      }
    }
  }
  if (!detail) detail = `A ${typeof value} value was thrown without a message.`;
  const normalized = new Error(detail);
  if (value instanceof Error) {
    normalized.name = value.name || 'Error';
    if (value.stack) normalized.stack = value.stack;
  }
  if (value && typeof value === 'object') {
    if (value.code !== undefined) normalized.code = String(value.code);
    if (value.responseData !== undefined) normalized.responseData = value.responseData;
    else if (value.response?.data !== undefined) normalized.responseData = value.response.data;
    if (value.responseStatus !== undefined) normalized.responseStatus = value.responseStatus;
    else if (value.response?.status !== undefined) normalized.responseStatus = value.response.status;
  }
  return normalized;
}

function sendError(res, thrown, context = {}) {
  const serviceCode = thrown instanceof Error ? String(thrown.code || '').toLowerCase() : '';
  const firebaseServiceUnavailable = /^(?:(firestore|storage|app)\/)?(unavailable|deadline-exceeded|permission-denied|not-found|failed-precondition|no-app|invalid-app-options|4|5|7|9|14|16)$/.test(serviceCode);
  const normalizedThrown = firebaseServiceUnavailable
    ? new PaymentError(503, 'firebase_admin_unavailable',
      'Firebase Admin/Firestore is unavailable. Verify the Firebase environment variables, Firestore database availability, and service-account access.')
    : thrown;
  const error = normalizeThrownValue(normalizedThrown);
  const isPaymentError = error instanceof PaymentError;
  const status = isPaymentError ? error.status : 500;
  const code = isPaymentError ? error.code : 'payment_request_failed';
  const detail = redactSensitiveText(error.message);
  if (status >= 500) {
    console.error('Payment API failed.', {
      ...context,
      errorName: error.name,
      message: detail,
      code: error.code || code,
      responseStatus: error.responseStatus ?? error.response?.status,
      responseData: redactSensitiveData(error.responseData ?? error.response?.data),
      stack: redactSensitiveText(error.stack)
    });
  }
  return sendJson(res, status, {
    ok: false,
    error: code,
    detail,
    ...(isPaymentError ? { message: detail } : {})
  });
}

module.exports = {
  PaymentError,
  applyVerifiedPayment,
  bankAmountCents,
  bankCurrency,
  bankEndpoints,
  callback,
  calculateCommission,
  calculateDeliveryFee,
  centsToGel,
  createPayment,
  createPaymentQuoteToken,
  guestPaymentIdentity,
  isAvailableProduct,
  normalizeBankStatus,
  paymentCredentialState,
  paymentMode,
  paymentQuoteSecret,
  paymentRequestHash,
  paymentStatus,
  rawRequestBody,
  sendError,
  sendJson,
  toCents,
  transitionStatus,
  verifyPaymentQuoteToken,
  verifyBogSignature
};
