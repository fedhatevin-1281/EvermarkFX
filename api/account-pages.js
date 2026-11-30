const { isConfigured, sbFetch } = require('../lib/supabase');

async function allRows(path) {
  const rows = [];
  const size = 500;
  for (;;) {
    const page = await sbFetch(`${path}&limit=${size}&offset=${rows.length}`);
    if (!Array.isArray(page)) throw new Error('Unexpected Supabase response');
    if (!page.length) return rows;
    rows.push(...page);
  }
}

async function userRows(table, fields, user, extra = '') {
  const query = `${table}?select=${fields}${extra}&order=created_at.desc,id.desc`;
  const [linked, legacy] = await Promise.all([
    allRows(`${query}&user_id=eq.${encodeURIComponent(user.id)}`),
    allRows(`${query}&user_id=is.null&username=eq.${encodeURIComponent(user.username)}`)
  ]);
  return linked.concat(legacy).sort((a, b) =>
    b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)
  );
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!isConfigured()) return res.status(503).json({ error: 'Supabase not configured' });

  const username = String((req.query || {}).username || '').trim();
  const page = (req.query || {}).page;
  if (!username || !['profile', 'trades'].includes(page)) {
    return res.status(400).json({ error: 'Username and valid page are required' });
  }

  try {
    const users = await sbFetch(`users?select=id,username,email,phone,created_at,real_balance,demo_balance,sim_access&username=eq.${encodeURIComponent(username)}&limit=1`);
    if (!Array.isArray(users)) throw new Error('Unexpected Supabase user response');
    if (!users.length) return res.status(404).json({ error: 'Account not found. Please sign in again.' });
    const user = users[0];
    if (page === 'profile') {
      const [settings, transactions] = await Promise.all([
        sbFetch('platform_settings?select=usd_rate,min_deposit,min_withdrawal&id=eq.1&limit=1'),
        userRows('transactions', 'id,reference,type,amount,status,gateway_ref,created_at', user)
      ]);
      if (!Array.isArray(settings) || !settings.length) throw new Error('Platform settings not found');
      return res.status(200).json({ user, settings: settings[0], transactions });
    }

    const mode = (req.query || {}).mode;
    if (!['real', 'demo', 'simulated'].includes(mode)) {
      return res.status(400).json({ error: 'Invalid trade mode' });
    }
    if (mode === 'simulated' && !user.sim_access) {
      return res.status(403).json({ error: 'Simulated trade history is not available for this account' });
    }
    const modeFilter = mode === 'simulated'
      ? '&is_simulated=eq.true'
      : `&is_simulated=eq.false&is_demo=eq.${mode === 'demo'}`;
    const trades = await userRows('trades', 'id,trade_id,trade_type,stake,entry_rate,exit_rate,payout,won,status,settled_at,created_at', user, modeFilter);
    return res.status(200).json({ sim_access: user.sim_access, trades });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
