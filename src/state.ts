// Tiny state helpers: revision bumping and prototype-safe record access.
import type { EngineState, Lease } from "./types.ts";

export function touch(state: EngineState): void {
  state.revision = (state.revision ?? 0) + 1;
}

export function own<T>(record: Record<string, T> | undefined | null, key: string): T | undefined {
  if (!record || !Object.hasOwn(record, key)) return undefined;
  return record[key];
}

export function getLease(state: EngineState, leaseId: string): Lease | null {
  return own(state.leases, leaseId) ?? null;
}

export function hasLease(state: EngineState, leaseId: string): boolean {
  return own(state.leases, leaseId) !== undefined;
}

/** Prototype-safe write, so a lease id like "__proto__" is stored as an ordinary own property. */
export function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, writable: true, enumerable: true, configurable: true });
}
