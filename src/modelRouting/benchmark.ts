import type { Pair } from './schedule';

export type Arm = 'A' | 'B' | 'C' | 'D';
export const strategies = {
  A: 'strong-direct', B: 'economy-direct', C: 'strong-contract-economy-implementation', D: 'scheduled',
} as const;

/** Observations are supplied by a host adapter. Omitted measurements must be null.
 * A slot hit, a reused conversation and a provider-reported cache hit are distinct. */
export interface CallObservation extends Pair {
  callId: string;
  role: 'contract' | 'implementation' | 'other';
  tier: 'strong' | 'economy';
  routeEvidenceId?: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  contextReadBytes: number | null;
  cashUsd: number | null;
  slotReused: boolean | null;
  contextReused: boolean | null;
}
export interface Trial {
  kind: 'synthetic' | 'observed';
  arm: Arm;
  taskId: string;
  baseline: string;
  /** Independent host acceptance record, not the model's self-report. */
  evidenceId: string;
  accepted: boolean;
  firstPass: boolean;
  reworks: number;
  humanMs: number | null;
  elapsedMs: number;
  calls: readonly CallObservation[];
  /** Percentage-point consumption by pool + window. Null if not attributable.
   * Never sum overlapping windows or compare percentages across different pools. */
  quota: readonly { pool: string; window: string; consumed: number }[] | null;
}

const nonnegative = (v: number) => Number.isFinite(v) && v >= 0;
const count = (v: number) => Number.isSafeInteger(v) && v >= 0;
const total = (values: readonly (number | null)[]) => {
  let sum = 0;
  for (const v of values) {
    if (v === null) return null;
    sum += v;
    if (!Number.isFinite(sum)) throw new RangeError('Metric overflow');
  }
  return sum;
};

function validateTrial(t: Trial) {
  if (!Object.prototype.hasOwnProperty.call(strategies, t.arm) || !t.taskId.trim() || !t.baseline.trim() ||
    !t.evidenceId.trim() || typeof t.accepted !== 'boolean' || typeof t.firstPass !== 'boolean' ||
    (t.firstPass && (!t.accepted || t.reworks > 0)) || !count(t.reworks) ||
    !nonnegative(t.elapsedMs) || (t.humanMs !== null && !nonnegative(t.humanMs)) || !t.calls.length) {
    throw new RangeError('Invalid trial');
  }
  for (const c of t.calls) {
    if (!c.callId.trim() || !c.modelId.trim() || !c.channelId.trim() ||
      !['contract', 'implementation', 'other'].includes(c.role) || !['strong', 'economy'].includes(c.tier) ||
      [c.inputTokens, c.outputTokens, c.cachedInputTokens, c.contextReadBytes].some(v => v !== null && !count(v)) ||
      (c.cashUsd !== null && !nonnegative(c.cashUsd)) ||
      (c.cachedInputTokens !== null && c.inputTokens !== null && c.cachedInputTokens > c.inputTokens) ||
      [c.slotReused, c.contextReused].some(v => v !== null && typeof v !== 'boolean')) {
      throw new RangeError('Invalid call observation');
    }
  }
  const implementation = t.calls.findIndex(c => c.role === 'implementation');
  const contract = t.calls.findIndex(c => c.role === 'contract' && c.tier === 'strong');
  if (implementation < 0 ||
    (t.arm === 'A' && t.calls.some(c => c.tier !== 'strong')) ||
    (t.arm === 'B' && t.calls.some(c => c.tier !== 'economy')) ||
    (t.arm === 'C' && (contract < 0 || contract >= implementation ||
      t.calls.some(c => c.role === 'implementation' && c.tier !== 'economy'))) ||
    (t.arm === 'D' && t.calls.some(c => !c.routeEvidenceId?.trim()))) {
    throw new RangeError('Calls do not match benchmark arm');
  }
  const windows = new Set<string>();
  for (const q of t.quota ?? []) {
    const k = JSON.stringify([q.pool, q.window]);
    if (!q.pool.trim() || !q.window.trim() || !nonnegative(q.consumed) || windows.has(k)) {
      throw new RangeError('Invalid quota observation');
    }
    windows.add(k);
  }
}

function summarizeArm(arm: Arm, trials: readonly Trial[]) {
  const n = trials.length;
  const accepted = trials.filter(t => t.accepted).length;
  const calls = trials.flatMap(t => t.calls);
  const strong = calls.filter(c => c.tier === 'strong');
  const cashUsd = total(calls.map(c => c.cashUsd));
  const quota = new Map<string, { pool: string; window: string; consumed: number }>();
  for (const t of trials) for (const q of t.quota ?? []) {
    const k = JSON.stringify([q.pool, q.window]);
    const consumed = (quota.get(k)?.consumed ?? 0) + q.consumed;
    if (!Number.isFinite(consumed)) throw new RangeError('Quota metric overflow');
    quota.set(k, { pool: q.pool, window: q.window, consumed });
  }
  return {
    arm, strategy: strategies[arm], n, acceptanceRate: accepted / n,
    firstPassRate: trials.filter(t => t.firstPass).length / n,
    cashUsd, cashPerAcceptedUsd: accepted && cashUsd !== null ? cashUsd / accepted : null,
    quota: trials.some(t => t.quota === null) ? null : [...quota.values()],
    calls: calls.length, strongCalls: strong.length, strongCashUsd: total(strong.map(c => c.cashUsd)),
    inputTokens: total(calls.map(c => c.inputTokens)), outputTokens: total(calls.map(c => c.outputTokens)),
    cachedInputTokens: total(calls.map(c => c.cachedInputTokens)),
    slotReuses: total(calls.map(c => c.slotReused === null ? null : Number(c.slotReused))),
    contextReuses: total(calls.map(c => c.contextReused === null ? null : Number(c.contextReused))),
    contextReadBytes: total(calls.map(c => c.contextReadBytes)),
    humanMs: total(trials.map(t => t.humanMs)), elapsedMs: total(trials.map(t => t.elapsedMs)),
    reworks: total(trials.map(t => t.reworks)), evidenceIds: trials.map(t => t.evidenceId),
  };
}

/** Descriptive comparison only. Does not attest provenance or statistical significance. */
export function summarizeBenchmark(rows: readonly Trial[]) {
  const kind = rows[0]?.kind;
  if (kind !== 'synthetic' && kind !== 'observed') throw new RangeError('Missing benchmark provenance');
  const tasks = new Map<string, { baseline: string; arms: Set<Arm> }>();
  const evidence = new Set<string>();
  const callIds = new Set<string>();
  for (const row of rows) {
    validateTrial(row);
    const task = tasks.get(row.taskId) ?? { baseline: row.baseline, arms: new Set<Arm>() };
    if (kind !== row.kind || task.baseline !== row.baseline ||
        task.arms.has(row.arm) || evidence.has(row.evidenceId)) throw new RangeError('Non-comparable trial');
    for (const c of row.calls) {
      if (callIds.has(c.callId)) throw new RangeError('Duplicate call');
      callIds.add(c.callId);
    }
    evidence.add(row.evidenceId);
    task.arms.add(row.arm);
    tasks.set(row.taskId, task);
  }
  if ([...tasks.values()].some(t => t.arms.size !== 4)) throw new RangeError('Incomplete A/B/C/D group');
  return {
    kind, taskCount: tasks.size,
    arms: (Object.keys(strategies) as Arm[]).map(arm => summarizeArm(arm, rows.filter(r => r.arm === arm))),
  };
}
