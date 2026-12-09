/**
 * Read-only import mapping for an already authorised personal BBVA EUR account.
 * This module makes no network requests and handles no bank credentials.
 * The caller resolves the stable, internal account ID on the server.
 */
export interface ProviderTransaction {
  entry_reference?: string | null;
  transaction_id?: string | null;
  transaction_amount: { currency: string; amount: string };
  credit_debit_indicator: string;
  status: string;
  booking_date?: string | null;
  remittance_information?: string[] | null;
}

export interface ReviewRow {
  key: string;
  bookedOn: string;
  currency: 'EUR';
  signedCents: number;
  description: string;
}

export interface ImportPreview {
  rows: ReviewRow[];
  skipped: { duplicates: number; pending: number; needsReview: number };
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function euroCents(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{1,13}(?:\.\d{1,2})?$/.test(value)) return;
  const [whole, fraction = ''] = value.split('.');
  const cents = Number(BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0')));
  return Number.isSafeInteger(cents) ? cents : undefined;
}

export function previewBbvaTransactions(
  internalAccountKey: string,
  incoming: readonly ProviderTransaction[],
  alreadyImported: ReadonlySet<string> = new Set(),
): ImportPreview {
  if (!internalAccountKey.trim()) throw new Error('An internal account identifier is required');
  const byKey = new Map<string, ReviewRow>();
  const conflicted = new Set<string>();
  const skipped = { duplicates: 0, pending: 0, needsReview: 0 };
  for (const tx of incoming) {
    if (tx.status === 'PDNG') { skipped.pending++; continue; }
    // Per Enable Banking, transaction_id is not a stable identifier.
    const ref = tx.entry_reference?.trim();
    const cents = euroCents(tx.transaction_amount?.amount);
    const direction = tx.credit_debit_indicator;
    if (tx.status !== 'BOOK' || !ref || !isIsoDate(tx.booking_date) ||
        tx.transaction_amount?.currency !== 'EUR' || cents === undefined ||
        (direction !== 'CRDT' && direction !== 'DBIT')) {
      skipped.needsReview++;
      continue;
    }
    const key = JSON.stringify(['enable-banking', internalAccountKey, ref]);
    if (alreadyImported.has(key)) { skipped.duplicates++; continue; }
    if (conflicted.has(key)) { skipped.needsReview++; continue; }
    const row: ReviewRow = {
      key,
      bookedOn: tx.booking_date,
      currency: 'EUR',
      signedCents: direction === 'DBIT' && cents !== 0 ? -cents : cents,
      description: Array.isArray(tx.remittance_information)
        ? tx.remittance_information
            .filter(part => typeof part === 'string')
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 200) || 'Movimiento BBVA'
        : 'Movimiento BBVA',
    };
    const previous = byKey.get(key);
    if (previous) {
      if (previous.signedCents !== row.signedCents || previous.bookedOn !== row.bookedOn) {
        byKey.delete(key);
        conflicted.add(key);
        skipped.needsReview += 2;
      } else {
        skipped.duplicates++;
      }
      continue;
    }
    byKey.set(key, row);
  }
  return { rows: [...byKey.values()], skipped };
}
