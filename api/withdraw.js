const { isConfigured, sbFetch, sbRpc } = require('../lib/supabase');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });
  if (!isConfigured()) return res.status(503).json({ success: false, error: 'Supabase not configured' });

  const { username, amount, phone } = req.body || {};
  const kesAmount = Math.round(Number(amount || 0));
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  if (!username || kesAmount < 1) {
    return res.status(400).json({ success: false, error: 'Valid username and amount required' });
  }

  const refNum = 'WD-' + Date.now() + '-' + Math.floor(100 + Math.random() * 900);

  try {
    // Check user balance without deducting yet
    const userRows = await sbFetch(`users?username=ilike.${encodeURIComponent(username)}&limit=1`);
    const user = Array.isArray(userRows) ? userRows[0] : null;
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    const currentBalance = Number(user.real_balance || 0);
    if (currentBalance < kesAmount) {
      return res.status(400).json({ success: false, error: 'Insufficient balance' });
    }

    // Create withdrawal request as pending verification (no balance deduction yet)
    await sbFetch('transactions', {
      method: 'POST',
      body: {
        reference: refNum,
        username,
        phone: cleanPhone,
        type: 'withdrawal',
        amount: kesAmount,
        status: 'pending_verification',
        gateway: 'makamescopay',
        note: 'Withdrawal request submitted - awaiting admin verification'
      }
    });

    return res.status(200).json({ 
      success: true, 
      refNum, 
      message: 'Withdrawal request submitted for admin verification',
      currentBalance 
    });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
};
