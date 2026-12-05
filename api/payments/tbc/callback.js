const { callback, sendError, sendJson } = require('../../payment-core');

module.exports = async function tbcPaymentCallback(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  }
  try {
    await callback('tbc', req);
    return sendJson(res, 200, { ok: true });
  } catch (error) {
    return sendError(res, error, { provider: 'tbc', route: '/api/payments/tbc/callback' });
  }
};

module.exports.config = { api: { bodyParser: false } };
