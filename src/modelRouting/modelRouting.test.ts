import { describe, expect, it } from 'vitest';
import {
  inspectPool, planRoute, recordRateLimit, summarizeBenchmark,
  type Arm, type CallObservation, type Offer, type QuotaObservation, type QuotaState,
  type RouteRequest, type Trial,
} from './index';

const instant = '2026-12-15T08:00:00Z';
const nowMs = Date.parse(instant);
const defaultPair = { modelId: 'm', channelId: 'monthly' };
const secondPair = { modelId: 'm2', channelId: 'monthly' };
const localPair = { modelId: 'm', channelId: 'local' };
const request: RouteRequest = {
  taskId: 'task-1', nowMs, required: ['tools'], contextTokens: 4000, minIsolation: 'host-files',
  kind: 'background', purpose: 'routine', allowed: [defaultPair, secondPair, localPair],
};
const base: Offer = {
  model: { id: 'm', capabilities: ['tools', 'reasoning'], contextTokens: 8192 },
  channel: {
    id: 'monthly', capabilities: ['tools'], contextTokens: 4096, available: true, isolation: 'host-files',
    isolationEvidenceId: 'host-policy:17', billing: { kind: 'subscription', pool: 'team', overage: 'disabled' },
  },
  costs: {
    firstRun: 0, contextRebuild: 0.05, quotaOpportunity: 0.15, expectedRework: 0.5,
    humanIntervention: 0.25, criticalLatency: 0.05,
  },
  history: { attempts: 5, firstPasses: 4, meanLatencyMs: 500 },
};
const m2: Offer = { ...base, model: { ...base.model, id: 'm2' } };
const local: Offer = {
  ...base, channel: { ...base.channel, id: 'local', billing: { kind: 'local' } },
  costs: { ...base.costs, firstRun: 0.4, expectedRework: 0 },
  history: { attempts: 4, firstPasses: 4, meanLatencyMs: 1 },
};
const observed: QuotaObservation = {
  pool: 'team', window: 'rolling', source: 'official', confidence: 1, remaining: 60, observedAt: instant,
};
function quotas(patch: Partial<QuotaObservation> = {}): QuotaState {
  return {
    pools: [{ id: 'team', windows: ['rolling', 'monthly'], reservePercent: 15, minConfidence: 0.7, maxAgeMs: 60_000 }],
    observations: [{ ...observed, ...patch }, { ...observed, window: 'monthly' }], backoffs: [],
  };
}

describe('shared quota accounting', () => {
  it.each([
    [{ remaining: 0 }, 'exhausted'], [{ remaining: undefined }, 'unknown'],
    [{ confidence: 0.4, source: 'estimated' as const }, 'low-confidence'],
    [{ remaining: -2 }, 'unknown'], [{ remaining: 15 }, 'reserved'], [{ resetAt: instant }, 'stale'],
    [{ observedAt: '2026-12-15T08:00:01Z' }, 'unknown'], [{ observedAt: '2026-12-15T07:58:59Z' }, 'stale'],
  ] as const)('reports %o without inventing balances', (patch, status) => {
    const { evidence, status: outcome } = planRoute(request, [base, m2], quotas(patch));
    expect(outcome).toBe('hold');
    for (const e of evidence) {
      expect(e.quota?.problems).toContain(status);
      expect(e.deliveryUsd).toBeNull();
    }
  });
  it('does not treat a missing required window as available', () => {
    expect(inspectPool({ ...quotas(), observations: [observed] }, 'team', nowMs, false).problems).toEqual(['unknown']);
  });
  it('prefers a fresh official reading to an optimistic manual reading', () => {
    const state = quotas({ remaining: 0, observedAt: '2026-12-15T07:59:30Z' });
    const pool = inspectPool({ ...state, observations: [...state.observations, { ...observed, source: 'manual' }] },
      'team', nowMs, false);
    expect(pool.windows[0].observation?.source).toBe('official');
    expect(pool.problems).toEqual(['exhausted']);
  });
  it('reserves scarce capacity for diagnosis and architecture, never spends exhausted quota', () => {
    const r: RouteRequest = { ...request, purpose: 'diagnosis' };
    expect(planRoute(r, [base], quotas({ remaining: 9 })).status).toBe('recommend');
    expect(planRoute(r, [base], quotas({ remaining: 0 })).status).toBe('hold');
  });
  it('429 backs off the entire pool, honors larger server delay and never shortens it', () => {
    const orig = quotas();
    const first = recordRateLimit(orig, 'team', nowMs, 30_000);
    const next = recordRateLimit(first, 'team', nowMs + 3);
    expect(orig.backoffs).toEqual([]);
    expect(next.backoffs[0]).toEqual({ pool: 'team', failures: 2, retryAtMs: nowMs + 30_000 });
    expect(planRoute(request, [m2], next).status).toBe('hold');
    expect(planRoute({ ...request, nowMs: nowMs + 30_000 }, [m2], next).status).toBe('recommend');
  });
});

describe('deterministic delivery-cost routing, no dispatch', () => {
  it('checks model and channel capabilities, actual isolation and capacity before cost', () => {
    const weak: Offer = {
      ...base, channel: { ...base.channel, isolation: 'external-worktree', contextTokens: 100 },
    };
    const r = planRoute({ ...request, required: ['reasoning'] }, [weak], quotas());
    expect(r.evidence[0]).toMatchObject({
      sourceReads: 'unverified', rejected: ['isolation', 'context', 'capability'], costs: null,
    });
    expect(r.selected).toBeNull();
    expect(planRoute(request, [{ ...base, channel: { ...base.channel, isolationEvidenceId: null } }], quotas())
      .evidence[0].rejected).toContain('isolation');
  });
  it('requires an explicit list, rejecting duplicate pairs and unapproved fallback', () => {
    expect(planRoute({ ...request, allowed: [] }, [base], quotas()).status).toBe('hold');
    expect(planRoute(request, [base, base], quotas()).status).toBe('hold');
    const r = { ...request, preferred: defaultPair };
    const bad = quotas({ remaining: 0 });
    expect(planRoute(r, [base, local], bad).status).toBe('hold');
    expect(planRoute({ ...r, allowFallback: true }, [base, local], bad)).toMatchObject({
      selected: localPair, fallback: true,
    });
  });
  it('holds both metered and potential subscription overage until explicitly bounded and approved', () => {
    for (const billing of [
      { kind: 'metered' }, { kind: 'subscription', pool: 'team', overage: 'unknown' },
    ] as const) {
      const paid = { ...base, channel: { ...base.channel, billing } };
      const bounded = { ...paid, hardCashCapUsd: 1 };
      const allowed = { ...request, spend: [{ ...defaultPair, maxUsd: 1 }] };
      expect(planRoute(request, [bounded], quotas()).status).toBe('hold');
      expect(planRoute(allowed, [paid], quotas()).status).toBe('hold');
      expect(planRoute(allowed, [{ ...bounded, hardCashCapUsd: 2 }], quotas()).status).toBe('hold');
      expect(planRoute(allowed, [bounded], quotas()).status).toBe('recommend');
    }
  });
  it('prefers six-term delivery cost in background, measured quality and latency on critical path', () => {
    const r = planRoute(request, [base, local], quotas());
    expect(r.selected).toEqual(localPair);
    expect(r.evidence[0]).toMatchObject({ deliveryUsd: 1, passRate: 0.8, expectedPerAcceptedUsd: 0.625 });
    expect(r.evidence[1]).toMatchObject({ passRate: null, expectedPerAcceptedUsd: null });
    expect(planRoute({ ...request, kind: 'interactive' }, [local, base], quotas()).selected).toEqual(defaultPair);
    expect(planRoute(request, [{ ...base, costs: { ...base.costs, contextRebuild: NaN } }], quotas()).status)
      .toBe('hold');
  });
  it('does not serialize credentials or unrelated offer metadata into evidence', () => {
    const channel = { ...base.channel, apiKey: 'never-log-me' };
    expect(JSON.stringify(planRoute(request, [{ ...base, channel }], quotas()))).not.toContain('never-log-me');
  });
});

function example(arm: Arm): Trial {
  const call: CallObservation = {
    ...defaultPair, tier: arm === 'A' ? 'strong' : 'economy', role: 'implementation',
    callId: arm, routeEvidenceId: arm === 'D' ? 'route-d' : undefined,
    inputTokens: 100, outputTokens: 40, cachedInputTokens: null, contextReadBytes: 380,
    slotReused: true, contextReused: false, cashUsd: arm === 'A' ? 1 : null,
  };
  return {
    kind: 'synthetic', taskId: 'offline-fixture', baseline: 'fixture-1', evidenceId: 'receipt-' + arm,
    arm, accepted: arm !== 'B', firstPass: arm === 'A', reworks: arm === 'A' ? 0 : 1,
    calls: arm === 'C' ? [
      { ...call, callId: 'design', role: 'contract', tier: 'strong', cashUsd: 0.3 }, call,
    ] : [call],
    humanMs: null, elapsedMs: 2000, quota: null,
  };
}
describe('synthetic A/B/C/D baseline only', () => {
  const rows = (['A', 'B', 'C', 'D'] as const).map(example);
  it('preserves unknown vs measured zero and separates slot, context and remote cache', () => {
    const report = summarizeBenchmark(rows);
    expect(report.kind).toBe('synthetic');
    expect(report.arms[0]).toMatchObject({ firstPassRate: 1, cashPerAcceptedUsd: 1 });
    expect(report.arms[1]).toMatchObject({ acceptanceRate: 0, cashPerAcceptedUsd: null });
    expect(report.arms[2]).toMatchObject({
      calls: 2, strongCalls: 1, strongCashUsd: 0.3, cashUsd: null, quota: null,
      slotReuses: 2, contextReuses: 0, cachedInputTokens: null, humanMs: null,
    });
  });
  it('rejects incomplete sets, mixed provenance, changed baselines and fake arm assignments', () => {
    expect(() => summarizeBenchmark(rows.slice(0, 3))).toThrow();
    expect(() => summarizeBenchmark([...rows, rows[0]])).toThrow();
    expect(() => summarizeBenchmark([{ ...rows[0], kind: 'observed' }, ...rows.slice(1)])).toThrow();
    expect(() => summarizeBenchmark([{ ...rows[0], baseline: 'other' }, ...rows.slice(1)])).toThrow();
    expect(() => summarizeBenchmark([...rows.slice(0, 3), { ...rows[3], calls: rows[1].calls }])).toThrow();
  });
});
