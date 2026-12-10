type SendResult = { error: unknown };
type VerifyResult = { error: unknown; data?: { session: unknown } };
type EmailRequest = {
  email: string;
  options: { shouldCreateUser: false; emailRedirectTo: string };
};
type VerifyRequest = { email: string; token: string; type: 'email' };

export const neutralEmailNotice = 'Si tu correo tiene acceso, revisa tu bandeja de entrada y el correo no deseado. El envío no está confirmado.';

export async function requestPilotAccess(
  auth: { signInWithOtp: (request: EmailRequest) => Promise<SendResult> },
  email: string,
  origin: string,
): Promise<'accepted' | 'unconfirmed'> {
  try {
    const { error } = await auth.signInWithOtp({
      email: email.trim(),
      options: { shouldCreateUser: false, emailRedirectTo: origin + '/' },
    });
    return error ? 'unconfirmed' : 'accepted';
  } catch {
    return 'unconfirmed';
  }
}

export function cleanPilotCode(value: string) {
  return value.replace(/[\s-]/g, '');
}

export async function verifyPilotCode(
  auth: { verifyOtp: (request: VerifyRequest) => Promise<VerifyResult> },
  email: string,
  code: string,
): Promise<boolean> {
  const token = cleanPilotCode(code);
  if (!/^\d{6,10}$/.test(token)) return false;
  try {
    const { data, error } = await auth.verifyOtp({ email: email.trim(), token, type: 'email' });
    return !error && Boolean(data?.session);
  } catch {
    return false;
  }
}
