import type { ProviderTransaction } from './enable-banking-import.ts';

interface Account {
  uid?: string;
  identification_hash?: string;
  currency?: string;
  usage?: string;
}
interface Session {
  session_id: string;
  aspsp: { name: string; country: string };
  psu_type: string;
  access: { valid_until: string };
  accounts: Account[];
}
export class BankError extends Error {
  readonly status: number;
  readonly bankCode: string;
  constructor(status: number, bankCode: string) {
    super('Enable Banking request failed');
    this.status = status;
    this.bankCode = bankCode;
  }
}
function base64Url(input: Uint8Array) {
  return btoa(String.fromCharCode(...input)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function jwtSegment(value: unknown) {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}
export async function makeSignedToken(appId: string, privateKeyPem: string, now = Date.now()) {
  const match = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----\s*$/.exec(privateKeyPem.trim());
  if (!match) throw new Error('Expected a server-side PKCS#8 private key');
  const bytes = Uint8Array.from(atob(match[1].replace(/\s/g, '')), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', bytes, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const iat = Math.floor(now / 1000);
  const claims = { iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat, exp: iat + 90 };
  const joined = jwtSegment({ typ: 'JWT', alg: 'RS256', kid: appId }) + '.' + jwtSegment(claims);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(joined));
  return joined + '.' + base64Url(new Uint8Array(signature));
}
export function bankApi(appId: string, key: string, name = 'BBVA', bankFetch = fetch) {
  const api = 'https://api.enablebanking.com';
  async function request<T>(path: string, method: 'GET' | 'POST', payload?: unknown): Promise<T> {
    const response = await bankFetch(api + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { Authorization: 'Bearer ' + await makeSignedToken(appId, key), Accept: 'application/json', 'Content-Type': 'application/json' },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      // Never log provider payloads, transaction details, or raw request errors.
      const code = typeof data?.code === 'string' ? data.code : typeof data?.error === 'string' ? data.error : '';
      throw new BankError(response.status, /^[A-Z0-9_]{1,60}$/.test(code) ? code : '');
    }
    return data as T;
  }
  return {
    async start(state: string, callback: string, now = Date.now()) {
      const { aspsps } = await request<{ aspsps: Array<{ name: string; country: string; maximum_consent_validity: number; psu_types?: string[] }> }>('/aspsps?country=ES', 'GET');
      const bank = aspsps.find(a => a.name === name && a.country === 'ES' && a.psu_types?.includes('personal'));
      const seconds = bank?.maximum_consent_validity;
      if (!seconds || !Number.isSafeInteger(seconds) || seconds < 60) throw new Error('Personal BBVA consent not offered');
      const valid = new Date(now + Math.min(seconds - 5, 180 * 86400) * 1000).toISOString();
      const { url } = await request<{ url: string }>('/auth', 'POST', {
        access: { transactions: true, balances: false, transactions_extended_history: false, valid_until: valid },
        aspsp: { name, country: 'ES' }, psu_type: 'personal', redirect_url: callback, state,
      });
      const u = new URL(url);
      if (u.origin !== 'https://auth.enablebanking.com' || u.username || u.password) throw new Error('Unexpected consent URL');
      return u.href;
    },
    complete: (code: string) => request<Session>('/sessions', 'POST', { code }),
    transactions: (account: string, dateFrom: string, dateTo: string, next?: string | null) => {
      const params = new URLSearchParams({ date_from: dateFrom, date_to: dateTo, transaction_status: 'BOOK' });
      if (next) params.set('continuation_key', next);
      return request<{ transactions: ProviderTransaction[]; continuation_key?: string | null }>(
        '/accounts/' + encodeURIComponent(account) + '/transactions?' + params, 'GET');
    },
  };
}

export const isUuid = (input: unknown): input is string =>
  typeof input === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input);

export function selectPersonalAccount(session: Session, bankName: string) {
  const account = session.accounts?.[0];
  const expires = Date.parse(session.access?.valid_until ?? '');
  if (session.aspsp?.name !== bankName || session.aspsp?.country !== 'ES' || session.psu_type !== 'personal' ||
      session.accounts?.length !== 1 || !isUuid(session.session_id) || !isUuid(account?.uid) ||
      !account?.identification_hash || account.identification_hash.length > 1024 ||
      (account.currency && account.currency !== 'EUR') || account.usage === 'ORGA' ||
      !Number.isFinite(expires) || expires <= Date.now()) return null;
  return { provider_session: session.session_id, account_uid: account.uid, account_hash: account.identification_hash, expires_at: new Date(expires).toISOString() };
}
