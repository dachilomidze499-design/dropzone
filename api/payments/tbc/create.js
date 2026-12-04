const { createPayment, sendError, sendJson } = require('../../payment-core');

module.exports = async function createTbcPayment(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  }
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    return sendJson(res, 200, { ok: true, ...(await createPayment('tbc', req, body)) });
  } catch (error) {
    return sendError(res, error, { provider: 'tbc', route: '/api/payments/tbc/create' });
  }
};
