const test = require('node:test');
const assert = require('node:assert/strict');

process.env.SUPABASE_URL = 'https://supabase.test';
process.env.SUPABASE_ANON_KEY = 'test-key';
const handler = require('../api/admin');

function response() {
  return {
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('admin API reads and updates global outcome settings and per-user overrides', async t => {
  const originalFetch = global.fetch;
  const settings = {
    id: 1,
    win_rate: 45,
    demo_win_rate: 100,
    sim_win_rate: 70,
    force_outcome: 'auto',
    force_win_rate: 85,
    force_loss_rate: 85
  };
  let userOutcomes = [];
  const audit = [];

  global.fetch = async (url, opts = {}) => {
    const parsed = new URL(url);
    const table = parsed.pathname.split('/').pop();
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : null;

    if (table === 'users') return { ok: true, text: async () => JSON.stringify([]) };
    if (table === 'transactions') return { ok: true, text: async () => JSON.stringify([]) };
    if (table === 'admin_audit_log') {
      if (method === 'POST') audit.push(body);
      return { ok: true, text: async () => JSON.stringify(audit) };
    }
    if (table === 'platform_settings') {
      if (method === 'PATCH') Object.assign(settings, body);
      return { ok: true, text: async () => JSON.stringify([settings]) };
    }
    if (table === 'user_outcomes') {
      if (method === 'GET') {
        return { ok: true, text: async () => JSON.stringify(userOutcomes) };
      }
      if (method === 'DELETE') {
        const idFilter = parsed.searchParams.get('identifier').replace(/^ilike\./, '').toLowerCase();
        userOutcomes = userOutcomes.filter(o => o.identifier.toLowerCase() !== idFilter);
        return { ok: true, text: async () => JSON.stringify([]) };
      }
      if (method === 'POST') {
        userOutcomes.push(body);
        return { ok: true, text: async () => JSON.stringify([body]) };
      }
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };
  t.after(() => { global.fetch = originalFetch; });

  const initial = response();
  await handler({ method: 'GET' }, initial);
  assert.equal(initial.code, 200);
  assert.equal(initial.body.settings.forceOutcome, 'auto');
  assert.equal(initial.body.settings.forceWinRate, 85);
  assert.equal(initial.body.settings.forceLossRate, 85);

  const badMode = response();
  await handler({ method: 'POST', body: { action: 'update_outcome_settings', forceOutcome: 'invalid' } }, badMode);
  assert.equal(badMode.code, 400);

  const updateGlobal = response();
  await handler({
    method: 'POST',
    body: { action: 'update_outcome_settings', forceOutcome: 'force_loss', winRate: 45, forceWinRate: 85, forceLossRate: 90, demoWinRate: 100 }
  }, updateGlobal);
  assert.equal(updateGlobal.code, 200);
  assert.equal(settings.force_outcome, 'force_loss');
  assert.equal(settings.force_loss_rate, 90);

  const setUserDefault = response();
  await handler({
    method: 'POST',
    body: { action: 'set_user_outcome', identifier: 'Alice', mode: 'force_win', rate: '' }
  }, setUserDefault);
  assert.equal(setUserDefault.code, 200);
  assert.equal(setUserDefault.body.rule, 'force_win');
  assert.equal(userOutcomes.length, 1);

  const setUserCustom = response();
  await handler({
    method: 'POST',
    body: { action: 'set_user_outcome', identifier: 'alice', mode: 'force_loss', rate: '75' }
  }, setUserCustom);
  assert.equal(setUserCustom.code, 200);
  assert.equal(setUserCustom.body.rule, 'force_loss:75');
  assert.equal(userOutcomes.length, 1);
  assert.equal(userOutcomes[0].rule, 'force_loss:75');

  const clearUser = response();
  await handler({
    method: 'POST',
    body: { action: 'set_user_outcome', identifier: 'Alice', mode: 'auto' }
  }, clearUser);
  assert.equal(clearUser.code, 200);
  assert.equal(clearUser.body.rule, 'auto');
  assert.equal(userOutcomes.length, 0);
});
