const { callback, sendError, sendJson } = require('../../payment-core');

module.exports = async function bogPaymentCallback(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  }
  try {
    await callback('bog', req);
    return sendJson(res, 200, { ok: true });
  } catch (error) {
    return sendError(res, error);
  }
};

module.exports.config = { api: { bodyParser: false } };
