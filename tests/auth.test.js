const test = require('node:test');
const assert = require('node:assert/strict');

process.env.SUPABASE_URL = 'https://supabase.test';
process.env.SUPABASE_ANON_KEY = 'test-key';
const handler = require('../api/auth');

function response() {
  return {
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('auth supports register with password, login verification, and legacy password setup', async t => {
  const originalFetch = global.fetch;
  const users = [
    {
      id: 'legacy-1',
      username: 'LegacyUser',
      email: 'legacy@example.com',
      phone: '254700000001',
      password_hash: null,
      real_balance: 500,
      demo_balance: 10000,
      sim_access: false
    }
  ];

  global.fetch = async (url, opts = {}) => {
    const parsed = new URL(url);
    const table = parsed.pathname.split('/').pop();
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : null;
    assert.equal(table, 'users');

    if (method === 'GET') {
      const uname = parsed.searchParams.get('username');
      const email = parsed.searchParams.get('email');
      const found = users.filter(u =>
        (uname && u.username.toLowerCase() === uname.replace(/^ilike\./, '').toLowerCase()) ||
        (email && (u.email || '').toLowerCase() === email.replace(/^ilike\./, '').toLowerCase())
      );
      return { ok: true, text: async () => JSON.stringify(found) };
    }

    if (method === 'POST') {
      const created = {
        id: `user-${users.length + 1}`,
        real_balance: 0,
        demo_balance: 10000,
        sim_access: false,
        ...body
      };
      users.push(created);
      return { ok: true, text: async () => JSON.stringify([created]) };
    }

    if (method === 'PATCH') {
      const id = parsed.searchParams.get('id').replace(/^eq\./, '');
      const user = users.find(u => u.id === id);
      if (user) Object.assign(user, body);
      return { ok: true, text: async () => JSON.stringify(user ? [user] : []) };
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };
  t.after(() => { global.fetch = originalFetch; });

  // 1. Register new user with password
  const shortPw = response();
  await handler({
    method: 'POST',
    body: { action: 'register', username: 'NewUser', phone: '254712345678', password: '123' }
  }, shortPw);
  assert.equal(shortPw.code, 400);

  const reg = response();
  await handler({
    method: 'POST',
    body: { action: 'register', username: 'NewUser', phone: '254712345678', email: 'new@example.com', password: 'secret123' }
  }, reg);
  assert.equal(reg.code, 201);
  assert.equal(reg.body.success, true);
  assert.equal(reg.body.user.username, 'NewUser');
  assert.equal('password_hash' in reg.body.user, false);

  // Duplicate username rejected
  const dup = response();
  await handler({
    method: 'POST',
    body: { action: 'register', username: 'newuser', phone: '254712345678', password: 'secret123' }
  }, dup);
  assert.equal(dup.code, 409);

  // 2. Login checks password
  const wrongPw = response();
  await handler({
    method: 'POST',
    body: { action: 'login', username: 'NewUser', password: 'wrongpassword' }
  }, wrongPw);
  assert.equal(wrongPw.code, 401);

  const okLogin = response();
  await handler({
    method: 'POST',
    body: { action: 'login', username: 'newuser', password: 'secret123' }
  }, okLogin);
  assert.equal(okLogin.code, 200);
  assert.equal(okLogin.body.success, true);

  // 3. Legacy user without password_hash is prompted to create password
  const legacyLogin = response();
  await handler({
    method: 'POST',
    body: { action: 'login', username: 'LegacyUser', password: '' }
  }, legacyLogin);
  assert.equal(legacyLogin.code, 200);
  assert.equal(legacyLogin.body.success, false);
  assert.equal(legacyLogin.body.requiresPasswordSetup, true);
  assert.equal(legacyLogin.body.username, 'LegacyUser');

  // Legacy user sets initial password and signs in
  const setPw = response();
  await handler({
    method: 'POST',
    body: { action: 'set_password', username: 'LegacyUser', password: 'mypassword', confirmPassword: 'mypassword' }
  }, setPw);
  assert.equal(setPw.code, 200);
  assert.equal(setPw.body.success, true);
  assert.equal(setPw.body.user.balance, 500);

  // Cannot overwrite existing password via set_password
  const overwrite = response();
  await handler({
    method: 'POST',
    body: { action: 'set_password', username: 'LegacyUser', password: 'hackedpassword', confirmPassword: 'hackedpassword' }
  }, overwrite);
  assert.equal(overwrite.code, 403);

  // Legacy user can now log in with new password
  const legacyLogin2 = response();
  await handler({
    method: 'POST',
    body: { action: 'login', username: 'LegacyUser', password: 'mypassword' }
  }, legacyLogin2);
  assert.equal(legacyLogin2.code, 200);
  assert.equal(legacyLogin2.body.success, true);

  // 4. GET ?action=me works for existing users and does not create new ones
  const meOk = response();
  await handler({ method: 'GET', query: { action: 'me', username: 'LegacyUser' } }, meOk);
  assert.equal(meOk.code, 200);
  assert.equal('password_hash' in meOk.body.user, false);

  const meMissing = response();
  await handler({ method: 'GET', query: { action: 'me', username: 'GhostUser' } }, meMissing);
  assert.equal(meMissing.code, 404);
});
