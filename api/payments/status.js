const { paymentStatus, sendError, sendJson } = require('../payment-core');

module.exports = async function paymentStatusRoute(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  }
  try {
    const orderId = new URL(req.url, 'https://dropzone.invalid').searchParams.get('orderId');
    return sendJson(res, 200, { ok: true, ...(await paymentStatus(req, orderId)) });
  } catch (error) {
    return sendError(res, error, { route: '/api/payments/status' });
  }
};
