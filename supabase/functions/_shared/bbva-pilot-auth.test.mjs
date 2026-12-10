import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestPilotAccess, verifyPilotCode, neutralEmailNotice } from '../../../src/lib/bbva-pilot-auth.ts';

test('request is read-only sign-in and never creates an account', async () => {
  const auth = { signInWithOtp: async params => {
    assert.deepEqual(params, { email: 'pilot@example.invalid',
      options: { shouldCreateUser: false, emailRedirectTo: 'https://app.example.invalid/' } });
    return { error: null };
  }};
  assert.equal(await requestPilotAccess(auth, ' pilot@example.invalid ', 'https://app.example.invalid'), 'accepted');
  assert.match(neutralEmailNotice, /no está confirmado/);
});

test('returned Mail service error or rejected transport is not success', async () => {
  const source = 'https://app.example.invalid';
  assert.equal(await requestPilotAccess({ signInWithOtp: async () => ({ error: { code: 'email_address_not_authorized' } }) }, 'pilot@example.invalid', source), 'unconfirmed');
  assert.equal(await requestPilotAccess({ signInWithOtp: async () => { throw new Error('offline'); } }, 'pilot@example.invalid', source), 'unconfirmed');
});

test('valid code checks the email captured by request and requires an actual session', async () => {
  const auth = { verifyOtp: async params => {
    assert.deepEqual(params, { email: 'pilot@example.invalid', token: '135791', type: 'email' });
    return { data: { session: { user: { id: 'fake' } } }, error: null };
  }};
  assert.equal(await verifyPilotCode(auth, 'pilot@example.invalid', '135 791'), true);
  assert.equal(await verifyPilotCode({ verifyOtp: async () => ({ data: { session: null }, error: null }) }, 'pilot@example.invalid', '135791'), false);
  assert.equal(await verifyPilotCode({ verifyOtp: async () => ({ error: new Error('expired') }) }, 'pilot@example.invalid', '135791'), false);
});

test('invalid length or characters do not call the auth endpoint', async () => {
  let calls = 0;
  const auth = { verifyOtp: async () => { calls++; return { error: null }; } };
  assert.equal(await verifyPilotCode(auth, 'pilot@example.invalid', 'bad'), false);
  assert.equal(await verifyPilotCode(auth, 'pilot@example.invalid', '01234'), false);
  assert.equal(calls, 0);
});
