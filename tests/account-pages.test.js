const test = require('node:test');
const assert = require('node:assert/strict');

process.env.SUPABASE_URL = 'https://supabase.test';
process.env.SUPABASE_ANON_KEY = 'test-key';
const handler = require('../api/account-pages');

function response() {
  return {
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('account pages fetch linked and legacy records, paginate, and restrict simulated mode', async t => {
  const originalFetch = global.fetch;
  const calls = [];
  const user = { id: 'user-id', username: 'Alice', sim_access: false };
  const records = [
    { id: '1', user_id: 'user-id', username: 'old-name', created_at: '2025-01-01', is_demo: false, is_simulated: false },
    { id: '2', user_id: null, username: 'Alice', created_at: '2025-01-02', is_demo: false, is_simulated: false },
    { id: '3', user_id: 'other-id', username: 'Alice', created_at: '2025-01-03', is_demo: false, is_simulated: false },
    { id: '4', user_id: 'user-id', username: 'Alice', created_at: '2025-01-04', is_demo: true, is_simulated: false },
    { id: '5', user_id: 'user-id', username: 'Alice', created_at: '2025-01-05', is_demo: true, is_simulated: true },
    { id: '6', user_id: 'user-id', username: 'Alice', created_at: '2025-01-06', is_demo: false, is_simulated: false }
  ];
  global.fetch = async url => {
    const parsed = new URL(url);
    calls.push(parsed);
    const table = parsed.pathname.split('/').pop();
    const q = parsed.searchParams;
    let data;
    if (table === 'users') data = q.get('username') === 'eq.Alice' ? [user] : [];
    else if (table === 'platform_settings') data = [{ usd_rate: 130, min_deposit: 1000, min_withdrawal: 100 }];
    else {
      data = records.filter(record =>
        (q.get('user_id') === 'eq.user-id' ? record.user_id === 'user-id' : record.user_id === null && q.get('username') === `eq.${record.username}`) &&
        (!q.has('is_demo') || q.get('is_demo') === `eq.${record.is_demo}`) &&
        (!q.has('is_simulated') || q.get('is_simulated') === `eq.${record.is_simulated}`)
      ).sort((a, b) => b.created_at.localeCompare(a.created_at));
      const offset = Number(q.get('offset'));
      data = data.slice(offset, offset + 2);
    }
    return { ok: true, text: async () => JSON.stringify(data) };
  };
  t.after(() => { global.fetch = originalFetch; });

  const profile = response();
  await handler({ method: 'GET', query: { username: 'Alice', page: 'profile' } }, profile);
  assert.equal(profile.code, 200);
  assert.deepEqual(profile.body.transactions.map(row => row.id), ['6', '5', '4', '2', '1']);
  assert.ok(calls.some(url => url.searchParams.get('offset') === '2'));

  for (const [mode, expected] of [['real', ['6', '2', '1']], ['demo', ['4']]]) {
    const res = response();
    await handler({ method: 'GET', query: { username: 'Alice', page: 'trades', mode } }, res);
    assert.equal(res.code, 200);
    assert.deepEqual(res.body.trades.map(row => row.id), expected);
  }
  const forbidden = response();
  await handler({ method: 'GET', query: { username: 'Alice', page: 'trades', mode: 'simulated' } }, forbidden);
  assert.equal(forbidden.code, 403);
  user.sim_access = true;
  const simulated = response();
  await handler({ method: 'GET', query: { username: 'Alice', page: 'trades', mode: 'simulated' } }, simulated);
  assert.deepEqual(simulated.body.trades.map(row => row.id), ['5']);

  const missing = response();
  await handler({ method: 'GET', query: { username: 'nobody', page: 'profile' } }, missing);
  assert.equal(missing.code, 404);
});
