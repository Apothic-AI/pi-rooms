/**
 * Types for the deliverability counter, so `tsc -p .` can check the tests that
 * drive it. The tool itself is plain ESM JavaScript on purpose: it must run with
 * a bare `node tools/deliverability.mjs` against a live store, without a build
 * step or a TypeScript loader.
 */

export interface CounterSighting {
  file: string;
  at: string;
  text?: string;
  queuedAt?: string;
  room?: string;
  to?: string[];
}

export interface CounterCopy {
  recipient: string;
  where: "inbox" | "read";
  file: string;
  queuedAt?: string;
  deliveredAt?: string | null;
  text?: string;
  mode: "dm" | "room";
  room?: string;
}

export interface CounterRow {
  id: string;
  recipient: string;
  mode: "dm" | "room" | "unknown";
  room?: string;
  queuedAt: string | null;
  receiptDeliveredAt: string | null;
  archiveDeliveredAt: string | null;
  deliveredAt: string | null;
  injectedAt: string | null;
  where: "inbox" | "read" | null;
  beyondWindow: boolean;
  afterIndex: boolean;
  seen: CounterSighting[];
  seenMessage: CounterSighting[];
  sightedElsewhere: boolean;
  verdict: string;
  deliveryLagSeconds: number | null;
  seenLagSeconds: number | null;
  bodyMatch: "identical" | "differs" | "unknown";
  ageSeconds: number | null;
}

export interface CounterRunOptions {
  base?: string;
  sessions?: string[];
  ids?: string[];
  days?: number;
  since?: string;
  indexFile?: string;
}

export interface CounterReport {
  base: string;
  sessionRoots: string[];
  transcriptsScanned: number;
  indexBuiltAt: number;
  skippedHugeLines: number;
  rows: CounterRow[];
  summary: Record<string, any>;
}

export function resolveBase(env?: NodeJS.ProcessEnv): string;
export function defaultSessionRoots(env?: NodeJS.ProcessEnv): string[];
export function listReceiptIds(base: string): string[];
export function readMessageReceipts(base: string, id: string): { id: string; receipts: Record<string, any> };
export function indexCopies(base: string): Map<string, CounterCopy[]>;
export function indexSessions(
  roots: string[],
  options?: { days?: number },
): Promise<{ index: Map<string, CounterSighting[]>; scanned: number; skippedHugeLines: number }>;
export function classify(row: Partial<CounterRow> & { seen?: CounterSighting[]; seenMessage?: CounterSighting[] }): string;
export function bodyMatch(queuedText?: string, seenText?: string): "identical" | "differs" | "unknown";
export function rowsFor(
  base: string,
  copies: Map<string, CounterCopy[]>,
  sessions: Map<string, CounterSighting[]>,
  id: string,
  options?: { cutoff?: number; indexBuiltAt?: number },
): CounterRow[];
export function aggregate(rows: CounterRow[]): Record<string, any>;
export function run(options?: CounterRunOptions): Promise<CounterReport>;
