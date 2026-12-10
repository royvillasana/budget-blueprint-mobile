import { useCallback, useEffect, useRef, useState } from 'react';
import { cleanPilotCode, neutralEmailNotice, requestPilotAccess, verifyPilotCode } from '@/lib/bbva-pilot-auth';
import { supabase } from '@/integrations/supabase/client';
import type { Session } from '@supabase/supabase-js';
import { onVisibleRefresh } from '../../supabase/functions/_shared/bbva-refresh';

type Snapshot = {
  connection: { expiry: string; lastSynced: string | null; needsConsent: boolean; more: boolean } | null;
  rows: { booked_on: string; signed_cents: number; description: string }[];
};
type ResponseBody = { status?: string; url?: string; error?: string };
const dateFormat = new Intl.DateTimeFormat('es-ES', { dateStyle: 'medium', timeStyle: 'short' });
const euros = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });
const messages: Record<string, string> = {
  synced: 'Movimientos al día.',
  more: 'Importación parcial. La próxima consulta continuará desde donde quedó.',
  limit: 'Se alcanzó el límite de consultas. Se muestran los últimos datos guardados.',
  needs_consent: 'Vuelve a autorizar la lectura para reanudar la sincronización.',
  retry_later: 'No se pudo consultar BBVA ahora. Se volverá a intentar automáticamente.',
  paused: 'Sincronización pausada. Los movimientos ya importados siguen visibles.',
  select_one_personal_account: 'Selecciona solo una cuenta personal en euros al autorizar.',
  choose_existing_account: 'Selecciona la misma cuenta BBVA que vinculaste antes.',
  invalid_consent: 'El permiso caducó o ya se usó. Vuelve a conectar desde esta pantalla.',
  error: 'No se pudo completar la consulta. Inténtalo más tarde.',
};
const emailCodeEnabled = import.meta.env.VITE_BBVA_PILOT_EMAIL_CODE === 'true';
const button = 'rounded-lg bg-blue-700 px-4 py-2.5 text-white hover:bg-blue-800 disabled:opacity-60';
const secondary = 'rounded-lg border border-slate-300 px-4 py-2.5 hover:bg-slate-100 disabled:opacity-60';

async function invoke<T>(action: string, extra?: Record<string, string>): Promise<T> {
  const { data, error } = await supabase.functions.invoke<T>('bbva-personal', { body: { action, ...extra } });
  if (error || !data) {
    const response = error && 'context' in error ? error.context as Response : null;
    const failure = await response?.json().catch(() => null);
    throw new Error(typeof failure?.error === 'string' ? failure.error : 'error');
  }
  return data;
}
function takeBankCallback() {
  const url = new URL(location.href);
  const state = url.searchParams.get('state'), code = url.searchParams.get('code');
  if (!state || (!code && !url.searchParams.has('error'))) return null;
  for (const key of ['state','code','error','error_description']) url.searchParams.delete(key);
  history.replaceState(null, '', url.pathname + url.search + url.hash);
  return code ? { state, code } : null;
}
export default function BbvaPersonalPilot() {
  const [session, setSession] = useState<Session | null | undefined>();
  const [email, setEmail] = useState('');
  const [requestedEmail, setRequestedEmail] = useState('');
  const [code, setCode] = useState('');
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const callbackRef = useRef<ReturnType<typeof takeBankCallback>>(null);
  const inFlight = useRef(false);
  const userRef = useRef<string | null>(null);

  useEffect(() => {
    callbackRef.current = takeBankCallback();
    let live = true;
    const changeSession = (s: Session | null) => {
      if (!live) return;
      const nextUser = s?.user.id ?? null;
      if (userRef.current !== nextUser) {
        setSnapshot(null);
        setCode('');
        setRequestedEmail('');
        setNotice('');
      }
      userRef.current = nextUser;
      setSession(s);
    };
    void supabase.auth.getSession().then(({ data }) => changeSession(data.session));
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, s) => changeSession(s));
    return () => { live = false; subscription.unsubscribe(); };
  }, []);

  const run = useCallback(async (action: 'sync' | 'start' | 'pause') => {
    const user = userRef.current;
    if (!user || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      if (action === 'start') {
        const { url } = await invoke<ResponseBody>('start');
        if (url && userRef.current === user && new URL(url).origin === 'https://auth.enablebanking.com') location.assign(url);
        return;
      }
      const callback = callbackRef.current;
      if (callback) {
        callbackRef.current = null;
        await invoke('finish', callback);
      }
      const { status } = await invoke<ResponseBody>(action);
      const data = await invoke<Snapshot>('snapshot');
      if (userRef.current !== user) return;
      setSnapshot(data);
      setNotice(status && messages[status] || '');
    } catch (e) {
      if (userRef.current === user) setNotice(messages[e instanceof Error ? e.message : 'error'] ?? messages.error);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, []);
  const userId = session?.user.id;
  useEffect(() => {
    if (!userId) return;
    return onVisibleRefresh(document, window, () => { void run('sync'); });
  }, [run, userId]);

  return (
    <main className="min-h-dvh bg-slate-50 text-slate-950">
      <div className="mx-auto max-w-xl p-5 pt-[max(1.25rem,env(safe-area-inset-top))] sm:py-12">
        <p className="text-sm font-semibold text-slate-600">RialNexus · acceso privado</p>
        <h1 className="mt-1 text-3xl font-semibold">Movimientos de BBVA</h1>
        <p className="mt-2 text-sm text-slate-600">Solo lectura mediante Enable Banking. No se pueden hacer pagos.</p>
        {session === undefined && <p className="mt-6">Abriendo RialNexus…</p>}
        {session === null && <div className="mt-6 space-y-4 rounded-xl border bg-white p-4">
          <form className="space-y-3" onSubmit={async event => {
            event.preventDefault();
            if (busy) return;
            const address = email.trim();
            setBusy(true);
            setRequestedEmail('');
            setCode('');
            const status = await requestPilotAccess(supabase.auth, address, location.origin);
            setRequestedEmail(emailCodeEnabled ? address : '');
            setNotice(status === 'unconfirmed' && !navigator.onLine
              ? 'Estás sin conexión. Vuelve a intentarlo cuando se restablezca.'
              : neutralEmailNotice);
            setBusy(false);
          }}>
            <label htmlFor="pilot-email" className="block font-medium">Correo de acceso</label>
            <input id="pilot-email" className="w-full rounded-lg border p-3" autoComplete="email" type="email"
              required value={email} disabled={busy}
              onChange={event => {
                setEmail(event.target.value);
                setRequestedEmail('');
                setCode('');
                setNotice('');
              }} />
            <button className={button} disabled={busy}>{emailCodeEnabled ? 'Solicitar acceso por correo' : 'Solicitar enlace de acceso'}</button>
          </form>
          {!!requestedEmail && <form className="space-y-3 border-t pt-4" onSubmit={async event => {
            event.preventDefault();
            if (busy || !/^\d{6,10}$/.test(cleanPilotCode(code))) return;
            setBusy(true);
            const ok = await verifyPilotCode(supabase.auth, requestedEmail, code);
            setCode('');
            setNotice(ok ? '' : 'No se pudo validar el código. Comprueba que sea el más reciente o solicita otro.');
            setBusy(false);
          }}>
            <label htmlFor="pilot-code" className="block font-medium">Código de RialNexus</label>
            <p className="text-sm text-slate-600">Si recibiste un código por correo, escríbelo aquí. No es un código de BBVA.</p>
            <input id="pilot-code" className="w-full rounded-lg border p-3" type="text" inputMode="numeric"
              autoComplete="one-time-code" autoCorrect="off" spellCheck={false} enterKeyHint="go" maxLength={14}
              required value={code} disabled={busy} onChange={event => setCode(event.target.value)} />
            <button className={secondary} disabled={busy || !/^\d{6,10}$/.test(cleanPilotCode(code))}>Iniciar sesión</button>
          </form>}
        </div>}
        {session && <section className="mt-6 rounded-xl border bg-white p-4" aria-label="Conexión bancaria">
          <div className="flex flex-wrap justify-between gap-3">
            <div>
              <p className="font-semibold">{snapshot?.connection ? 'BBVA España' : 'Conexión personal'}</p>
              <p className="mt-1 text-sm text-slate-600">{snapshot?.connection?.lastSynced
                ? 'Última actualización: ' + dateFormat.format(new Date(snapshot.connection.lastSynced))
                : snapshot?.connection ? 'Aún no se ha completado la primera sincronización.' : busy ? 'Comprobando conexión…' : 'Sin cuenta conectada.'}</p>
            </div>
            {snapshot && !snapshot.connection && <button className={button} disabled={busy} onClick={() => void run('start')}>Conectar BBVA</button>}
            {snapshot?.connection?.needsConsent && <button className={button} disabled={busy} onClick={() => void run('start')}>Volver a autorizar</button>}
            {snapshot?.connection && !snapshot.connection.needsConsent &&
              <button className={secondary} disabled={busy} onClick={() => void run('pause')}>Pausar</button>}
          </div>
        </section>}
        {notice && <p className="mt-4 rounded-lg bg-slate-200 p-3 text-sm" role="status">{notice}</p>}
        {!!snapshot?.rows.length && <ul aria-label="Últimos movimientos" className="mt-5 divide-y rounded-xl border bg-white">
          {snapshot.rows.map((row, i) => <li key={i} className="flex justify-between gap-3 p-4">
            <div className="min-w-0">
              <p className="break-words font-medium">{row.description}</p>
              <p className="text-sm text-slate-600"><time dateTime={row.booked_on}>{row.booked_on}</time></p>
            </div>
            <span className="shrink-0 tabular-nums">{euros.format(row.signed_cents / 100)}</span>
          </li>)}
        </ul>}
        {session && <button className="mt-6 text-sm underline underline-offset-2" onClick={() => void supabase.auth.signOut()}>Cerrar sesión</button>}
      </div>
    </main>
  );
}
