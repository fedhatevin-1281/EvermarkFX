const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_ANON_KEY;
const handler = require('../api/stk-push');

function response() {
  return {
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('STK push rejects deposits below KES 1000', async () => {
  const res = response();
  await handler({
    method: 'POST',
    body: { username: 'Alice', phone: '254712345678', amount: 999 }
  }, res);

  assert.equal(res.code, 400);
  assert.match(res.body.error, /KES 1000/);
});
