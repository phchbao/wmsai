import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allocate, type AvailableQuant } from '../src/core/allocate.ts';

const AS_OF = '2026-12-20';

function quant(lotNo: string, qty: number, receivedDate: string, expDate: string | null): AvailableQuant {
  return { lotId: lotNo.length, lotNo, locationId: 1, locationCode: 'WH-RM', qty, receivedDate, expDate };
}

const QUANTS = [
  quant('OLD-EXPIRED', 15, '2026-08-01', '2026-12-15'),
  quant('LATE-RECV-EARLY-EXP', 80, '2026-11-01', '2026-12-30'),
  quant('EARLY-RECV-LATE-EXP', 120, '2026-10-01', '2027-03-20'),
  quant('NO-EXP', 50, '2026-09-01', null),
];

const lots = (r: ReturnType<typeof allocate>) => r.lines.map((l) => [l.lotNo, l.qty]);

test('FEFO takes earliest expiry first, skips expired lots, puts no-expiry lots last', () => {
  const r = allocate(QUANTS, 210, { strategy: 'FEFO', asOf: AS_OF, includeExpired: false });
  assert.deepEqual(lots(r), [
    ['LATE-RECV-EARLY-EXP', 80],
    ['EARLY-RECV-LATE-EXP', 120],
    ['NO-EXP', 10],
  ]);
  assert.equal(r.shortageQty, 0);
});

test('FIFO takes earliest receipt first', () => {
  const r = allocate(QUANTS, 100, { strategy: 'FIFO', asOf: AS_OF, includeExpired: false });
  assert.deepEqual(lots(r), [
    ['NO-EXP', 50],
    ['EARLY-RECV-LATE-EXP', 50],
  ]);
});

test('shortage is reported, never hidden', () => {
  const r = allocate(QUANTS, 300, { strategy: 'FEFO', asOf: AS_OF, includeExpired: false });
  assert.equal(r.allocatedQty, 250);
  assert.equal(r.shortageQty, 50);
});

test('scrap may take expired lots, and FEFO takes them first', () => {
  const r = allocate(QUANTS, 15, { strategy: 'FEFO', asOf: AS_OF, includeExpired: true });
  assert.deepEqual(lots(r), [['OLD-EXPIRED', 15]]);
});

test('a lot expiring today is still usable', () => {
  const r = allocate([quant('TODAY', 5, '2026-12-01', AS_OF)], 5, { strategy: 'FEFO', asOf: AS_OF, includeExpired: false });
  assert.equal(r.shortageQty, 0);
});

test('decimal quantities do not drift', () => {
  const qs = [quant('X', 0.1, '2026-12-01', null), quant('Y', 0.2, '2026-12-02', null)];
  const r = allocate(qs, 0.3, { strategy: 'FIFO', asOf: AS_OF, includeExpired: false });
  assert.equal(r.shortageQty, 0);
  assert.equal(r.allocatedQty, 0.3);
});
