const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

process.env.SUPABASE_URL = 'https://supabase.test';
process.env.SUPABASE_ANON_KEY = 'test-key';
process.env.MAKAMESCO_WEBHOOK_SECRET = 'test-webhook-secret';
const handler = require('../api/makamesco-webhook');

function response() {
  return {
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

function request(payload, secret = process.env.MAKAMESCO_WEBHOOK_SECRET) {
  const rawBody = Buffer.from(JSON.stringify(payload, null, 2));
  const signature = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return { method: 'POST', rawBody, headers: { 'x-webhook-signature': 'sha256=' + signature } };
}

test('signed gateway callbacks credit the deposit once and cannot undo completion', async t => {
  const tx = {
    id: 'tx-1', reference: 'MK-1', checkout_request_id: 'checkout-1',
    type: 'deposit', gateway: 'makamescopay', status: 'pending', amount: '300.00'
  };
  let balance = 20;
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    const parsed = new URL(url);
    let result;
    if (parsed.pathname.endsWith('/rpc/complete_makamesco_deposit')) {
      const body = JSON.parse(options.body);
      assert.equal(body.p_reference, tx.reference);
      assert.equal(body.p_gateway_ref, 'receipt-1');
      const alreadyCompleted = tx.status === 'completed';
      if (!alreadyCompleted) {
        balance += Number(tx.amount);
        tx.status = 'completed';
      }
      result = [{ already_completed: alreadyCompleted, new_balance: balance }];
    } else if (options.method === 'PATCH') {
      assert.equal(parsed.searchParams.get('status'), 'eq.pending');
      if (tx.status === 'pending') Object.assign(tx, JSON.parse(options.body));
      result = null;
    } else {
      const matchesRef = parsed.searchParams.get('reference') === 'eq.MK-1' ||
        parsed.searchParams.get('checkout_request_id') === 'eq.checkout-1';
      result = matchesRef && parsed.searchParams.get('type') === 'eq.deposit' &&
        parsed.searchParams.get('gateway') === 'eq.makamescopay' ? [tx] : [];
    }
    return { ok: true, text: async () => JSON.stringify(result) };
  };
  t.after(() => { global.fetch = originalFetch; });

  const data = {
    accountReference: 'MK-1', checkoutRequestId: 'checkout-1',
    status: 'completed', amount: '300', mpesaReceiptNumber: 'receipt-1'
  };
  const firstFailure = response();
  await handler(request({ event: 'payment.cancelled', data }), firstFailure);
  assert.equal(firstFailure.code, 200);
  assert.equal(tx.status, 'failed');

  const completed = { event: 'payment.completed', data };
  for (let i = 0; i < 2; i++) {
    const res = response();
    await handler(request(completed), res);
    assert.equal(res.code, 200);
    assert.equal(res.body.result[0].already_completed, i === 1);
    assert.equal(balance, 320);
  }

  const failed = response();
  await handler(request({ event: 'payment.failed', data }), failed);
  assert.equal(failed.code, 200);
  assert.equal(tx.status, 'completed');
  assert.equal(balance, 320);

  const byCheckout = response();
  await handler(request({ event: 'payment.completed', data: { ...data, accountReference: undefined } }), byCheckout);
  assert.equal(byCheckout.code, 200);
  assert.equal(balance, 320);
});

test('webhook rejects untrusted or mismatched payment details', async t => {
  let calls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    calls++;
    return {
      ok: true,
      text: async () => JSON.stringify([{
        id: 'tx-1', reference: 'MK-1', checkout_request_id: 'checkout-1', amount: '300'
      }])
    };
  };
  t.after(() => { global.fetch = originalFetch; });
  const data = { accountReference: 'MK-1', checkoutRequestId: 'checkout-1', status: 'completed', amount: 300 };

  const badSignature = response();
  await handler(request({ event: 'payment.completed', data }, 'wrong-secret'), badSignature);
  assert.equal(badSignature.code, 401);
  assert.equal(calls, 0);

  for (const changes of [{ amount: 301 }, { checkoutRequestId: 'other' }, { status: 'pending' }]) {
    const res = response();
    await handler(request({ event: 'payment.completed', data: { ...data, ...changes } }), res);
    assert.equal(res.code, 400);
  }
  assert.equal(calls, 3);

  const unknownEvent = response();
  await handler(request({ event: 'payment.pending', data }), unknownEvent);
  assert.equal(unknownEvent.code, 200);
  assert.equal(unknownEvent.body.ignored, true);
  assert.equal(calls, 3);

  const secret = process.env.MAKAMESCO_WEBHOOK_SECRET;
  delete process.env.MAKAMESCO_WEBHOOK_SECRET;
  const unconfigured = response();
  await handler(request({ event: 'payment.completed', data }, secret), unconfigured);
  process.env.MAKAMESCO_WEBHOOK_SECRET = secret;
  assert.equal(unconfigured.code, 503);
  assert.equal(calls, 3);
});

test('reads the raw Vercel request stream without accessing the parsed body helper', async () => {
  const signed = request({ event: 'payment.pending', data: {} });
  const req = Readable.from([signed.rawBody.subarray(0, 10), signed.rawBody.subarray(10)]);
  req.method = 'POST';
  req.headers = signed.headers;
  Object.defineProperty(req, 'body', { get() { throw new Error('Parsed body was accessed'); } });
  const res = response();
  await handler(req, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.ignored, true);
});
