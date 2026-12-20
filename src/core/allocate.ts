export type RemovalStrategy = 'FEFO' | 'FIFO';

export interface AvailableQuant {
  lotId: number;
  lotNo: string;
  locationId: number;
  locationCode: string;
  qty: number;
  receivedDate: string;
  expDate: string | null;
}

export interface AllocationLine {
  lotId: number;
  lotNo: string;
  locationId: number;
  locationCode: string;
  qty: number;
  expDate: string | null;
}

export interface AllocationResult {
  lines: AllocationLine[];
  allocatedQty: number;
  shortageQty: number;
}

export interface AllocateOptions {
  strategy: RemovalStrategy;
  /** Lots with exp_date before this ISO date are expired. */
  asOf: string;
  /** Only scrapping may take expired lots. */
  includeExpired: boolean;
}

/**
 * Picks lots for an outgoing quantity. Pure function: no I/O, same input → same output.
 * FEFO = earliest expiry first (no-expiry lots last), FIFO = earliest receipt first.
 */
export function allocate(quants: AvailableQuant[], qty: number, opts: AllocateOptions): AllocationResult {
  const usable = quants.filter((q) => q.qty > 0 && (opts.includeExpired || !isExpired(q.expDate, opts.asOf)));
  const sorted = [...usable].sort(opts.strategy === 'FEFO' ? compareFefo : compareFifo);

  const lines: AllocationLine[] = [];
  let remaining = qty;
  for (const q of sorted) {
    if (remaining <= 0) break;
    const take = round3(Math.min(remaining, q.qty));
    lines.push({ lotId: q.lotId, lotNo: q.lotNo, locationId: q.locationId, locationCode: q.locationCode, qty: take, expDate: q.expDate });
    remaining = round3(remaining - take);
  }
  return { lines, allocatedQty: round3(qty - remaining), shortageQty: remaining };
}

export function isExpired(expDate: string | null, asOf: string): boolean {
  return expDate !== null && expDate < asOf;
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function compareFefo(a: AvailableQuant, b: AvailableQuant): number {
  if (a.expDate !== b.expDate) {
    if (a.expDate === null) return 1;
    if (b.expDate === null) return -1;
    return a.expDate < b.expDate ? -1 : 1;
  }
  return compareFifo(a, b);
}

function compareFifo(a: AvailableQuant, b: AvailableQuant): number {
  if (a.receivedDate !== b.receivedDate) return a.receivedDate < b.receivedDate ? -1 : 1;
  if (a.lotNo !== b.lotNo) return a.lotNo < b.lotNo ? -1 : 1;
  return a.locationCode < b.locationCode ? -1 : 1;
}
