import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { previewBbvaTransactions } from './enable-banking-import.ts';
const tx = (overrides = {}) => ({
  entry_reference: 'fixture-entry-01',
  transaction_amount: { currency: 'EUR', amount: '12.30' },
  credit_debit_indicator: 'DBIT',
  status: 'BOOK',
  booking_date: '2026-12-08',
  remittance_information: ['Compra de prueba'],
  ...overrides,
});
test('maps posted debits and credits exactly, with no floating-point cent errors', () => {
  const { rows } = previewBbvaTransactions('fixture-account-a', [
    tx(), tx({ entry_reference: 'fixture-entry-02', credit_debit_indicator: 'CRDT', transaction_amount:{currency:'EUR',amount:'0.29'} })
  ]);
  assert.deepEqual(rows.map(row => [row.signedCents,row.currency,row.bookedOn]), [
    [-1230,'EUR','2026-12-08'], [29,'EUR','2026-12-08'],
  ]);
});
test('keeps two legitimate identical purchases and deduplicates replayed entries', () => {
  const incoming = [tx(), tx({ entry_reference:'fixture-entry-02' }), tx({ transaction_id:'may-change' })];
  const initial = previewBbvaTransactions('fixture-account-a', incoming);
  assert.equal(initial.rows.length, 2);
  assert.equal(initial.skipped.duplicates, 1);
  const known = new Set(initial.rows.map(row => row.key));
  assert.equal(previewBbvaTransactions('fixture-account-a', incoming, known).rows.length, 0);
  assert.equal(previewBbvaTransactions('fixture-account-b', [tx()], known).rows.length, 1);
});
test('does not automatically import pending entries, invalid dates or amounts, or entries with no stable ID', () => {
  const { rows, skipped } = previewBbvaTransactions('fixture-account-a', [
    tx({status:'PDNG'}), tx({booking_date:'2026-02-31'}),
    tx({entry_reference:null,transaction_id:'not-stable'}),
    tx({transaction_amount:{currency:'EUR',amount:'1.234'}}),
    tx({transaction_amount:{currency:'USD',amount:'12.30'}}),
  ]);
  assert.equal(rows.length,0);
  assert.deepEqual(skipped,{duplicates:0,pending:1,needsReview:4});
});
test('quarantines ambiguous duplicate records instead of picking an amount', () => {
  const { rows, skipped } = previewBbvaTransactions('fixture-account-a', [
    tx(), tx({transaction_amount:{currency:'EUR',amount:'14.30'}}), tx(),
  ]);
  assert.equal(rows.length,0);
  assert.equal(skipped.needsReview,3);
});
