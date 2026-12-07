const { PaymentError, createPayment, sendError, sendJson } = require('./payment-core');

function parseBody(body) {
  if (typeof body === 'string') {
    try {
      return JSON.parse(body);
    } catch {
      throw new PaymentError(400, 'invalid_json', 'The checkout request body is invalid.');
    }
  }
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

module.exports = async function checkoutSession(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { error: 'method_not_allowed' });
  }

  try {
    const body = parseBody(req.body);
    const provider = String(body.provider || '');
    const paymentRequest = { ...body };
    delete paymentRequest.provider;
    const result = await createPayment(provider, req, paymentRequest);
    return sendJson(res, 200, result);
  } catch (error) {
    return sendError(res, error, { route: '/api/checkout-session' });
  }
};
