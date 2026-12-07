import { readStorage, writeStorage } from './storage';

/**
 * One Idempotency-Key per checkout attempt.
 *
 * The same order (same customer, cart and shipping data) keeps its key until
 * the server confirms it, also across a page reload, so retrying after a
 * timeout or a lost response returns the existing order instead of creating a
 * second one. Any change to the order starts a new attempt with a new key.
 * If storage is unavailable the attempt is kept in memory for this tab.
 */
const STORAGE_KEY = 'shopflow_checkout_attempt';

type Attempt = { key: string; fingerprint: string };
let memoryAttempt: Attempt | null = null;

function newKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function readAttempt(): Attempt | null {
  const raw = readStorage(STORAGE_KEY);
  if (raw !== null) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.key === 'string' && typeof parsed?.fingerprint === 'string') return parsed;
    } catch {
      // Unreadable leftovers are replaced by a new attempt.
    }
  }
  return memoryAttempt;
}

export function checkoutIdempotencyKey(userId: number, payload: unknown): string {
  const fingerprint = JSON.stringify([userId, payload]);
  const existing = readAttempt();
  if (existing?.fingerprint === fingerprint) return existing.key;
  const attempt = { key: newKey(), fingerprint };
  memoryAttempt = attempt;
  writeStorage(STORAGE_KEY, JSON.stringify(attempt));
  return attempt.key;
}

/** The server stored the order: the next checkout is a new attempt. */
export function finishCheckoutAttempt() {
  memoryAttempt = null;
  writeStorage(STORAGE_KEY, null);
}
