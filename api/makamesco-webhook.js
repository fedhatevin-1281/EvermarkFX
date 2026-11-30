const crypto = require('crypto');
const { isConfigured, sbFetch, sbRpc } = require('../lib/supabase');

const USD_RATE = 129.00;

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!isConfigured()) return res.status(503).json({ error: 'Supabase not configured' });

  const secret = process.env.MAKAMESCO_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: 'MakamescoPay webhook secret not configured' });
  let rawBody = req.rawBody;
  if (!rawBody && typeof req[Symbol.asyncIterator] === 'function') {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      rawBody = Buffer.concat(chunks);
    } catch (err) {
      return res.status(500).json({ error: `Could not read webhook body: ${err.message}` });
    }
  }
  if (!rawBody) return res.status(500).json({ error: 'Raw webhook body unavailable' });
  const signature = req.headers && req.headers['x-webhook-signature'];
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  if (typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(signature) ||
      !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
    return res.status(401).json({ error: 'Invalid webhook signature' });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString());
  } catch (err) {
    return res.status(400).json({ error: 'Invalid webhook JSON' });
  }
  if (!payload || !payload.data || typeof payload.data !== 'object') {
    return res.status(400).json({ error: 'Missing webhook payment data' });
  }
  if (!['payment.completed', 'payment.failed', 'payment.cancelled'].includes(payload.event)) {
    return res.status(200).json({ received: true, ignored: true });
  }

  const data = payload.data;
  const ref = data.accountReference || data.checkoutRequestId;
  if (typeof ref !== 'string' || !ref) {
    return res.status(400).json({ error: 'Missing reference in webhook payload' });
  }

  try {
    const column = data.accountReference ? 'reference' : 'checkout_request_id';
    const rows = await sbFetch(`transactions?${column}=eq.${encodeURIComponent(ref)}&type=eq.deposit&gateway=eq.makamescopay&limit=1`);
    const tx = Array.isArray(rows) ? rows[0] : null;
    if (!tx) return res.status(404).json({ error: 'Deposit transaction not found' });
    if (data.checkoutRequestId && tx.checkout_request_id && data.checkoutRequestId !== tx.checkout_request_id) {
      return res.status(400).json({ error: 'Checkout reference does not match deposit' });
    }

    if (payload.event === 'payment.completed') {
      if (data.status !== 'completed' || data.amount == null || !Number.isFinite(Number(data.amount))) {
        return res.status(400).json({ error: 'Payment status or amount is invalid' });
      }
      
      // Convert M-Pesa KES amount to USD for comparison with stored USD amount
      const kesAmount = Number(data.amount);
      const usdAmount = Math.round((kesAmount / USD_RATE) * 100) / 100;
      const txUsdAmount = Number(tx.amount);
      
      // Allow small rounding difference (up to 0.01 USD)
      if (Math.abs(usdAmount - txUsdAmount) > 0.01) {
        return res.status(400).json({ error: `Payment amount USD $${usdAmount} does not match deposit USD $${txUsdAmount}` });
      }
      
      const result = await sbRpc('complete_makamesco_deposit', {
        p_reference: tx.reference,
        p_gateway_ref: data.mpesaReceiptNumber || null
      });
      return res.status(200).json({ received: true, completed: true, result });
    }

    await sbFetch(`transactions?id=eq.${encodeURIComponent(tx.id)}&status=eq.pending`, {
      method: 'PATCH',
      body: {
        status: 'failed',
        note: `MakamescoPay callback failed: ${data.message || data.resultDesc || 'Declined/Timeout'}`,
        updated_at: new Date().toISOString()
      }
    });
    return res.status(200).json({ received: true, completed: false });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
