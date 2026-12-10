// Access tokens, private keys, provider session IDs and account IDs stay server-side.
import { createClient } from 'npm:@supabase/supabase-js@2.81.0';
import { bankApi, BankError, isUuid, selectPersonalAccount } from '../_shared/enable-banking-api.ts';
import { previewBbvaTransactions } from '../_shared/enable-banking-import.ts';

const required = (key: string) => {
  const value = Deno.env.get(key);
  if (!value) throw new Error('Pilot configuration is incomplete');
  return value;
};
const dayMs = 86_400_000;
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const msg = (e: unknown) => e instanceof BankError ? e.bankCode : '';
const sameSecret = async (value: string, secret: string) => {
  const sha = async (input: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)));
  const [a, b] = await Promise.all([sha(value), sha(secret)]);
  return a.reduce((x, byte, index) => x | (byte ^ b[index]), 0) === 0;
};

Deno.serve(async (req: Request) => {
  const headers = new Headers({ 'cache-control': 'no-store', 'content-type': 'application/json',
    'referrer-policy': 'no-referrer', vary: 'Origin' });
  const reply = (data: unknown, status = 200) => Response.json(data, { headers, status });
  try {
    const callback = new URL(required('BBVA_PILOT_CALLBACK_URL'));
    if (callback.protocol !== 'https:' || callback.search || callback.hash || callback.username || callback.password) return reply({ error: 'unavailable' }, 503);
    const origin = req.headers.get('origin');
    if (origin && origin !== callback.origin) return reply({ error: 'forbidden' }, 403);
    if (origin) headers.set('access-control-allow-origin', origin);
    if (req.method === 'OPTIONS') {
      headers.set('access-control-allow-headers', 'authorization, x-client-info, apikey, content-type');
      headers.set('access-control-allow-methods', 'POST, OPTIONS');
      return new Response(null, { headers, status: 204 });
    }
    if (req.method !== 'POST') return reply({ error: 'method' }, 405);
    const owner = required('BBVA_PILOT_OWNER_ID');
    if (!isUuid(owner)) return reply({ error: 'unavailable' }, 503);
    const input = await req.json().catch(() => null);
    const action = input?.action;
    const service = createClient(required('SUPABASE_URL'), required('SUPABASE_SERVICE_ROLE_KEY'),
      { auth: { autoRefreshToken: false, persistSession: false } });
    if (action === 'background') {
      const actual = req.headers.get('x-bbva-job-key') ?? '';
      if (!actual || actual.length > 256 || !await sameSecret(actual, required('BBVA_PILOT_JOB_KEY'))) return reply({ error: 'forbidden' }, 403);
    } else {
      const token = req.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
      if (!token || origin !== callback.origin) return reply({ error: 'unauthenticated' }, 401);
      const { data: { user }, error } = await service.auth.getUser(token);
      if (error || user?.id !== owner || !user.email_confirmed_at) return reply({ error: 'forbidden' }, 403);
    }
    const bankName = Deno.env.get('ENABLE_BANKING_BANK_NAME') || 'BBVA';
    const bank = () => bankApi(required('ENABLE_BANKING_APP_ID'), required('ENABLE_BANKING_PRIVATE_KEY'), bankName);

    if (action === 'start') {
      const state = crypto.randomUUID();
      const { error } = await service.from('bbva_pilot_pending').upsert({ owner_id: owner, state, created_at: new Date().toISOString() });
      if (error) return reply({ error: 'unavailable' }, 503);
      return reply({ url: await bank().start(state, callback.href) });
    }
    if (action === 'finish') {
      const code = input.code;
      if (!isUuid(input.state) || typeof code !== 'string' || code.length < 1 || code.length > 1024) return reply({ error: 'invalid_consent' }, 400);
      // Atomically consume the server-side state for this authenticated owner.
      const { data, error } = await service.from('bbva_pilot_pending').delete()
        .eq('owner_id', owner).eq('state', input.state)
        .gte('created_at', new Date(Date.now() - 15 * 60_000).toISOString()).select('owner_id').maybeSingle();
      if (error || !data) return reply({ error: 'invalid_consent' }, 400);
      const consent = selectPersonalAccount(await bank().complete(code), bankName);
      if (!consent) return reply({ error: 'select_one_personal_account' }, 422);
      const { data: old, error: existingError } = await service.from('bbva_pilot_connection')
        .select('account_hash,last_success_at,imported_through').eq('owner_id', owner).maybeSingle();
      if (existingError) return reply({ error: 'unavailable' }, 503);
      if (old && old.account_hash !== consent.account_hash) return reply({ error: 'choose_existing_account' }, 409);
      const { error: saveError } = await service.from('bbva_pilot_connection').upsert({
        owner_id: owner, ...consent, paused: false, continuation_key: null, date_from: null, date_to: null,
        last_success_at: old?.last_success_at ?? null, imported_through: old?.imported_through ?? null,
      });
      return saveError ? reply({ error: 'unavailable' }, 503) : reply({ status: 'connected' });
    }
    if (action === 'snapshot') {
      const [{ data: connection, error: stateError }, { data: rows, error: activityError }] = await Promise.all([
        service.from('bbva_pilot_connection').select('expires_at,last_success_at,paused,continuation_key').eq('owner_id', owner).maybeSingle(),
        service.from('bbva_pilot_activity').select('booked_on,signed_cents,description,currency')
          .eq('owner_id', owner).order('booked_on', { ascending: false }).order('reference_key').limit(100),
      ]);
      if (stateError || activityError) return reply({ error: 'unavailable' }, 503);
      return reply({
        connection: connection ? { expiry: connection.expires_at, lastSynced: connection.last_success_at, more: !!connection.continuation_key,
          needsConsent: connection.paused || Date.parse(connection.expires_at) <= Date.now() } : null,
        rows,
      });
    }
    if (action === 'pause') {
      const { error } = await service.from('bbva_pilot_connection').update({ paused: true }).eq('owner_id', owner);
      return error ? reply({ error: 'unavailable' }, 503) : reply({ status: 'paused' });
    }
    if (action !== 'sync' && action !== 'background') return reply({ error: 'unknown_action' }, 400);

    const { data: allowed, error: reservationError } = await service.rpc('bbva_pilot_reserve', {
      p_owner: owner, p_source: action === 'background' ? 'background' : 'open',
    });
    if (reservationError) return reply({ error: 'unavailable' }, 503);
    if (allowed !== 'allowed') return reply({ status: allowed });
    const { data: c, error: connError } = await service.from('bbva_pilot_connection').select(
      'account_hash,account_uid,provider_session,expires_at,imported_through,paused,continuation_key,date_from,date_to',
    ).eq('owner_id', owner).single();
    if (connError || !c) return reply({ error: 'unavailable' }, 503);
    if (c.paused || Date.parse(c.expires_at) <= Date.now()) return reply({ status: 'needs_consent' });
    const now = Date.now();
    const from = c.continuation_key ? c.date_from : day(Math.max(now - 89 * dayMs,
      c.imported_through ? Date.parse(c.imported_through) - 7 * dayMs : now - 7 * dayMs));
    const to = c.continuation_key ? c.date_to : day(now);
    let response;
    try {
      response = await bank().transactions(c.account_uid, from, to, c.continuation_key);
    } catch (e) {
      if (['EXPIRED_SESSION','REVOKED_SESSION','ASPSP_PSU_ACTION_REQUIRED','CLOSED_SESSION','SESSION_DOES_NOT_EXIST'].includes(msg(e))) {
        await service.from('bbva_pilot_connection').update({ paused: true }).eq('owner_id', owner).eq('provider_session', c.provider_session);
        return reply({ status: 'needs_consent' });
      }
      if (msg(e) === 'ASPSP_RATE_LIMIT_EXCEEDED' || e instanceof BankError && e.status === 429) return reply({ status: 'limit' });
      return reply({ status: 'retry_later' });
    }
    if (!Array.isArray(response.transactions) || response.continuation_key && response.continuation_key === c.continuation_key) return reply({ status: 'retry_later' });
    const preview = previewBbvaTransactions(c.account_hash, response.transactions);
    const { data: saved, error: saveError } = await service.rpc('bbva_pilot_store_page', {
      p_owner: owner, p_session: c.provider_session, p_rows: preview.rows, p_next: response.continuation_key || null,
      p_from: from, p_to: to,
    });
    if (saveError || !saved) return reply({ status: 'retry_later' });
    return reply({ status: response.continuation_key ? 'more' : 'synced' });
  } catch {
    // Don't expose request payloads, session identifiers or underlying infra errors.
    return reply({ error: 'unavailable' }, 503);
  }
});
