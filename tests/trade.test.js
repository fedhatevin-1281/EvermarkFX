const test = require('node:test');
const assert = require('node:assert/strict');

process.env.SUPABASE_URL = 'https://supabase.test';
process.env.SUPABASE_ANON_KEY = 'test-key';
const handler = require('../api/trade');

function response() {
  return {
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('api/trade marks real trades as simulated when user has sim_access and prevents duplicate settlement', async t => {
  const originalFetch = global.fetch;
  const user = { id: 'u1', username: 'SimTrader', real_balance: 1000, demo_balance: 10000, sim_access: true };
  const trades = [];
  let rpcCalls = [];

  global.fetch = async (url, opts = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/rest\/v1\//, '');
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : null;

    if (path === 'users') {
      return { ok: true, text: async () => JSON.stringify([user]) };
    }
    if (path === 'rpc/adjust_user_balance') {
      rpcCalls.push(body);
      if (body.p_is_demo) user.demo_balance += body.p_delta;
      else user.real_balance += body.p_delta;
      return { ok: true, text: async () => JSON.stringify(body.p_is_demo ? user.demo_balance : user.real_balance) };
    }
    if (path === 'trades' && method === 'POST') {
      trades.push({ ...body, status: body.status || 'open' });
      return { ok: true, text: async () => JSON.stringify([body]) };
    }
    if (path === 'trades' && method === 'GET') {
      const tid = parsed.searchParams.get('trade_id')?.replace(/^eq\./, '');
      return { ok: true, text: async () => JSON.stringify(trades.filter(tr => tr.trade_id === tid)) };
    }
    if (path === 'trades' && method === 'PATCH') {
      const tid = parsed.searchParams.get('trade_id')?.replace(/^eq\./, '');
      const tr = trades.find(item => item.trade_id === tid);
      if (tr) Object.assign(tr, body);
      return { ok: true, text: async () => JSON.stringify(tr ? [tr] : []) };
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };
  t.after(() => { global.fetch = originalFetch; });

  const placeReal = response();
  await handler({
    method: 'POST',
    body: { action: 'place', username: 'SimTrader', stake: 100, is_demo: false, is_simulated: false, trade_type: 'buy', entry_rate: 0.5, trade_id: 'ZP-1' }
  }, placeReal);
  assert.equal(placeReal.code, 200);
  assert.equal(placeReal.body.new_balance, 900);
  assert.equal(trades[0].is_simulated, true);

  const placeDemo = response();
  await handler({
    method: 'POST',
    body: { action: 'place', username: 'SimTrader', stake: 100, is_demo: true, is_simulated: false, trade_type: 'buy', entry_rate: 0.5, trade_id: 'DEMO-1' }
  }, placeDemo);
  assert.equal(placeDemo.code, 200);
  assert.equal(trades[1].is_simulated, false);

  const settle1 = response();
  await handler({
    method: 'POST',
    body: { action: 'resolve', username: 'SimTrader', trade_id: 'ZP-1', won: true, payout: 200, is_demo: false, exit_rate: 0.8 }
  }, settle1);
  assert.equal(settle1.code, 200);
  assert.equal(settle1.body.new_balance, 1100);

  const settleDup = response();
  await handler({
    method: 'POST',
    body: { action: 'resolve', username: 'SimTrader', trade_id: 'ZP-1', won: true, payout: 200, is_demo: false, exit_rate: 0.8 }
  }, settleDup);
  assert.equal(settleDup.code, 200);
  assert.equal(settleDup.body.already_settled, true);
  assert.equal(settleDup.body.new_balance, 1100);
  assert.equal(rpcCalls.length, 3);
});
