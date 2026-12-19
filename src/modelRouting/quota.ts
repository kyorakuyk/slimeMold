/** One pool can be shared across models AND channels. Window names are provider-defined.
 * All timestamps are ISO-8601 instants; remaining/reserve are percentage points (0..100). */
export interface QuotaObservation {
  pool: string;
  window: string;
  remaining?: number;
  observedAt: string;
  resetAt?: string;
  source: 'official' | 'estimated' | 'manual' | 'unknown';
  confidence: number;
}

export interface QuotaPool {
  id: string;
  windows: readonly string[];
  maxAgeMs: number;
  minConfidence: number;
  reservePercent: number;
}

export interface Backoff {
  pool: string;
  failures: number;
  retryAtMs: number;
}

export interface QuotaState {
  pools: readonly QuotaPool[];
  observations: readonly QuotaObservation[];
  backoffs: readonly Backoff[];
}

/** No account data or model name needed. A different model on the same pool must wait too. */
export function recordRateLimit(
  state: QuotaState, pool: string, nowMs: number, retryAfterMs?: number,
): QuotaState {
  if (!pool.trim() || !Number.isSafeInteger(nowMs) || nowMs < 0 ||
      (retryAfterMs !== undefined && (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0))) {
    throw new RangeError('Invalid rate limit');
  }
  const previous = state.backoffs.filter(b => b.pool === pool);
  const failures = Math.min(10, 1 + Math.max(0, ...previous.map(b => b.failures)));
  const delay = Math.max(retryAfterMs ?? 0, Math.min(300_000, 1000 * 2 ** (failures - 1)));
  const retryAtMs = Math.max(nowMs + delay, ...previous.map(b => b.retryAtMs));
  if (!Number.isSafeInteger(retryAtMs)) throw new RangeError('Invalid retry deadline');
  return {
    ...state,
    backoffs: [...state.backoffs.filter(b => b.pool !== pool), { pool, failures, retryAtMs }],
  };
}

export type QuotaStatus = 'open' | 'exhausted' | 'reserved' | 'unknown' | 'stale' | 'low-confidence';
export interface WindowEvidence {
  window: string;
  status: QuotaStatus;
  observation: QuotaObservation | null;
}
export interface QuotaEvidence {
  pool: string;
  windows: WindowEvidence[];
  retryAtMs: number | null;
  problems: ('invalid-pool' | 'backoff' | Exclude<QuotaStatus, 'open'>)[];
}

function observationFor(pool: QuotaPool, window: string, now: number, all: readonly QuotaObservation[]): WindowEvidence {
  const valid = all.filter(o => o.pool === pool.id && o.window === window &&
    Number.isFinite(Date.parse(o.observedAt)) && Date.parse(o.observedAt) <= now);
  // Official data wins while fresh. A newer official "unknown" or reset invalidates
  // earlier official readings, never silently resurrecting old balances.
  const newest = (rows: QuotaObservation[]) => rows.sort((a, b) =>
    Date.parse(b.observedAt) - Date.parse(a.observedAt) ||
    (a.remaining ?? -1) - (b.remaining ?? -1))[0];
  const fresh = (o: QuotaObservation) => now - Date.parse(o.observedAt) <= pool.maxAgeMs &&
    (o.resetAt === undefined || Date.parse(o.resetAt) > now);
  const official = newest(valid.filter(o => o.source === 'official'));
  const selected = official && fresh(official) ? official : newest(valid);
  if (!selected) return { window, status: 'unknown', observation: null };
  const { remaining, source, confidence, observedAt, resetAt } = selected;
  const observation = { pool: pool.id, window, remaining, source, confidence, observedAt, resetAt };
  let status: QuotaStatus;
  if (!fresh(selected)) status = 'stale';
  else if (!['official', 'estimated', 'manual'].includes(source) || remaining === undefined ||
    !Number.isFinite(remaining) || remaining < 0 || remaining > 100 ||
    !Number.isFinite(confidence) || confidence < 0 || confidence > 1) status = 'unknown';
  else if (remaining === 0) status = 'exhausted';
  else if (confidence < pool.minConfidence || confidence === 0) status = 'low-confidence';
  else if (remaining <= pool.reservePercent) status = 'reserved';
  else status = 'open';
  return { window, observation, status };
}

export function inspectPool(state: QuotaState, id: string, nowMs: number, allowReserve: boolean): QuotaEvidence {
  const matches = state.pools.filter(p => p.id === id);
  const pool = matches[0];
  const result: QuotaEvidence = { pool: id, windows: [], retryAtMs: null, problems: [] };
  if (!id.trim() || matches.length !== 1 || !Number.isSafeInteger(nowMs) || nowMs < 0 ||
      !pool.windows.length || new Set(pool.windows).size !== pool.windows.length || pool.windows.some(w => !w.trim()) ||
      !Number.isSafeInteger(pool.maxAgeMs) || pool.maxAgeMs <= 0 ||
      !(pool.minConfidence >= 0 && pool.minConfidence <= 1) ||
      !(pool.reservePercent >= 0 && pool.reservePercent <= 100)) {
    result.problems.push('invalid-pool');
    return result;
  }
  for (const backoff of state.backoffs.filter(b => b.pool === id)) {
    if (!Number.isSafeInteger(backoff.retryAtMs)) result.problems.push('invalid-pool');
    else if (backoff.retryAtMs > nowMs) result.retryAtMs = Math.max(result.retryAtMs ?? 0, backoff.retryAtMs);
  }
  if (result.retryAtMs !== null) result.problems.push('backoff');
  for (const window of pool.windows) {
    const evidence = observationFor(pool, window, nowMs, state.observations);
    result.windows.push(evidence);
    if (evidence.status !== 'open' && !(allowReserve && evidence.status === 'reserved')) {
      if (!result.problems.includes(evidence.status)) result.problems.push(evidence.status);
    }
  }
  return result;
}
