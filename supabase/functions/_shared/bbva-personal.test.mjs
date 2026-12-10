import test from 'node:test';
import assert from 'node:assert/strict';
import { bankApi, BankError, makeSignedToken, selectPersonalAccount } from './enable-banking-api.ts';
import { nextRefreshDecision, onVisibleRefresh } from './bbva-refresh.ts';

const sampleId = 'c0f1f88b-647a-4f4b-8c37-abc002100020';
const sampleAccount = '4a7056e0-2512-4581-8c52-abc000002012';
const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
  publicExponent: new Uint8Array([1,0,1]), hash: 'SHA-256' }, true, ['sign','verify']);
const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64');
const privatePem = '-----BEGIN PRIVATE KEY-----\n' + pkcs8 + '\n-----END PRIVATE KEY-----';

test('JWT is signed with RSA, has the correct audience and is short-lived', async () => {
  const [header, payload, signature] = (await makeSignedToken(sampleId, privatePem, Date.UTC(2026, 11, 10))).split('.');
  const decoded = segment => JSON.parse(Buffer.from(segment, 'base64url'));
  assert.deepEqual(decoded(header), { typ: 'JWT', alg: 'RS256', kid: sampleId });
  assert.equal(decoded(payload).aud, 'api.enablebanking.com');
  assert.equal(decoded(payload).iss, 'enablebanking.com');
  assert.equal(decoded(payload).exp - decoded(payload).iat, 90);
  assert(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', keys.publicKey, Buffer.from(signature, 'base64url'), new TextEncoder().encode(header + '.' + payload)));
});
test('read-only consent, exact callback, code exchange and booked movements use the provider contract', async () => {
  const allowed = awaitbank();
  const url = await allowed.api.start(sampleId, 'https://rialnexus.example/');
  assert.equal(url, 'https://auth.enablebanking.com/consent/sample');
  assert.deepEqual(allowed.calls.map(c => [c.method, c.path]), [['GET','/aspsps'],['POST','/auth']]);
  assert.deepEqual(allowed.calls[1].body.aspsp, { name: 'BBVA', country: 'ES' });
  assert.equal(allowed.calls[1].body.access.transactions, true);
  assert.equal(allowed.calls[1].body.access.balances, false);
  assert.equal(allowed.calls[1].body.psu_type, 'personal');
  assert.equal(allowed.calls[1].body.redirect_url, 'https://rialnexus.example/');
  assert.equal(allowed.calls[1].body.state, sampleId);
  const session = await allowed.api.complete('fictional');
  assert.deepEqual(allowed.calls[2].body, { code: 'fictional' });
  assert.equal(selectPersonalAccount(session, 'BBVA').account_uid, sampleAccount);
  const page = await allowed.api.transactions(sampleAccount, '2026-12-02', '2026-12-10', 'fake+more');
  assert.equal(page.transactions[0].transaction_amount.amount, '10.05');
  assert.equal(allowed.calls[3].params.get('transaction_status'), 'BOOK');
  assert.equal(allowed.calls[3].params.get('continuation_key'), 'fake+more');
  assert.equal(allowed.calls.some(c => /payments/.test(c.path)), false);
});
test('rejects off-domain approval URL and a non-personal, mixed or non-euro connection', async () => {
  const foreign = awaitbank('https://auth.enablebanking.com.example/consent');
  await assert.rejects(() => foreign.api.start(sampleId, 'https://rialnexus.example/'), /Unexpected consent URL/);
  const session = await awaitbank().api.complete('fictional');
  for (const changed of [{psu_type:'business'},{accounts:[...session.accounts,...session.accounts]},
    {accounts:[{...session.accounts[0],currency:'USD'}]}, {aspsp:{name:'BBVA',country:'MX'}}]) {
    assert.equal(selectPersonalAccount({...session,...changed}, 'BBVA'), null);
  }
  const rejected = bankApi(sampleId, privatePem, 'BBVA', () => Promise.resolve(Response.json({code:'ASPSP_RATE_LIMIT_EXCEEDED',detail:'sensitive example'}, {status:429})));
  await assert.rejects(() => rejected.transactions(sampleAccount, '2026-12-02', '2026-12-10'), error =>
    error instanceof BankError && error.bankCode === 'ASPSP_RATE_LIMIT_EXCEEDED' && !error.message.includes('sensitive'));
});
test('periodic reads leave headroom for app openings and respect 4 in any 24 hours', () => {
  const now = Date.UTC(2026,11,10,19);
  const h = 3_600_000;
  const sample = [{ at: now - 20*h, source:'background' }, { at: now - 9*h, source:'background' }];
  assert.equal(nextRefreshDecision(now, sample, 'background'), 'limit');
  assert.equal(nextRefreshDecision(now, sample, 'open'), 'allowed');
  assert.equal(nextRefreshDecision(now, [...sample,{at:now - 1000,source:'open'}], 'open'), 'recent');
  assert.equal(nextRefreshDecision(now, [...sample,{at:now - 2*h,source:'open'},{at:now - h,source:'open'}], 'open'), 'limit');
  assert.equal(nextRefreshDecision(now, [{at:now - 25*h,source:'open'}], 'open'), 'allowed');
});
test('app launch and foreground restore trigger refresh; hidden/duplicate events do not', t => {
  t.mock.method(Date, 'now', () => t.time ?? 0);
  const doc = new EventTarget(); doc.visibilityState = 'visible';
  const win = new EventTarget();
  let called = 0;
  const unbind = onVisibleRefresh(doc, win, () => called++);
  assert.equal(called, 1);
  win.dispatchEvent(new Event('pageshow'));
  doc.visibilityState = 'hidden';
  t.time = 10_000;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(called, 1);
  doc.visibilityState = 'visible';
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(called, 2);
  unbind();
  t.time = 20_000;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(called, 2);
});
function awaitbank(authUrl = 'https://auth.enablebanking.com/consent/sample') {
  const calls = [];
  const api = bankApi(sampleId, privatePem, 'BBVA', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    assert.equal(url.origin, 'https://api.enablebanking.com');
    assert.match(options.headers.Authorization, /^Bearer /);
    calls.push({ path:url.pathname, params:url.searchParams, method:options.method, body:options.body && JSON.parse(options.body) });
    if (url.pathname === '/aspsps') return Response.json({ aspsps:[{ name:'BBVA',country:'ES',psu_types:['personal'],maximum_consent_validity:15552000 }] });
    if (url.pathname === '/auth') return Response.json({ url:authUrl });
    if (url.pathname === '/sessions') return Response.json({ session_id:sampleId, aspsp:{name:'BBVA',country:'ES'}, psu_type:'personal',
      access:{valid_until:new Date(Date.now()+3600000).toISOString()},
      accounts:[{ uid:sampleAccount, identification_hash:'synthetic/account/key', currency:'EUR', usage:'PRIV' }] });
    if (url.pathname.endsWith('/transactions')) return Response.json({ transactions:[{ transaction_amount:{ amount:'10.05',currency:'EUR' } }] });
    assert.fail('Unexpected network request');
  });
  return { calls, api };
}
