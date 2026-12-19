import { expectedCostPerAccepted, MIN_SAMPLES } from '../projectControl/costModel';
import { inspectPool, type QuotaEvidence, type QuotaState } from './quota';

export type Isolation = 'external-worktree' | 'host-files' | 'sandbox';
export type Capability = 'reasoning' | 'implementation' | 'tools' | 'vision' | 'structured-output';
export interface Model {
  id: string;
  capabilities: readonly Capability[];
  contextTokens: number;
}
export interface Channel {
  id: string;
  /** Actual execution boundary, NOT the selected frontend/backend label. */
  isolation: Isolation;
  /** Host-issued reference to the enforcement configuration, never an access grant. */
  isolationEvidenceId: string | null;
  capabilities: readonly Capability[];
  contextTokens: number;
  available: boolean;
  billing:
    | { kind: 'local' }
    | { kind: 'subscription'; pool: string; overage: 'disabled' | 'possible' | 'unknown' }
    | { kind: 'metered'; pool?: string };
}

export interface CostTerms {
  /** Cost-equivalent USD per delivery, not necessarily cash. */
  firstRun: number;
  contextRebuild: number;
  quotaOpportunity: number;
  expectedRework: number;
  humanIntervention: number;
  criticalLatency: number;
}
export interface Offer {
  model: Model;
  channel: Channel;
  /** Enforceable per-dispatch cash limit for metered/overage offers; not a prediction. */
  hardCashCapUsd?: number;
  costs: CostTerms;
  /** Numbers for comparable tasks, including failed runs. */
  history?: { attempts: number; firstPasses: number; meanLatencyMs: number };
}
export interface Pair { modelId: string; channelId: string }
export interface RouteRequest {
  taskId: string;
  nowMs: number;
  required: readonly Capability[];
  contextTokens: number;
  minIsolation: Isolation;
  kind: 'background' | 'interactive' | 'critical';
  /** Explicit protected-pool eligibility; being interactive alone is not sufficient. */
  purpose: 'routine' | 'diagnosis' | 'architecture';
  /** Only these exact pairs can be recommended. No provider switch on failure. */
  allowed: readonly Pair[];
  /** If set, every other pair additionally needs explicit fallback permission. */
  preferred?: Pair;
  allowFallback?: boolean;
  /** Separate, explicit approval per paid pair. No implicit approval based on price. */
  spend?: readonly (Pair & { maxUsd: number })[];
}

export type Rejection = 'not-authorized' | 'fallback-disabled' | 'ambiguous-offer' |
  'unavailable' | 'isolation' | 'context' | 'capability' | 'quota' | 'invalid-cost' |
  'invalid-history' | 'paid-unapproved' | 'unbounded-spend' | 'invalid-request' | 'billing-unknown';

export interface RouteEvidence extends Pair {
  rejected: Rejection[];
  isolation: Isolation;
  isolationEvidenceId: string | null;
  sourceReads: 'unverified' | 'requires-host-receipt';
  quota: QuotaEvidence | null;
  costs: CostTerms | null;
  deliveryUsd: number | null;
  expectedPerAcceptedUsd: number | null;
  passRate: number | null;
  meanLatencyMs: number | null;
  attempts: number | null;
  cashLimitUsd: number | null;
}

export interface RoutePlan {
  taskId: string;
  evaluatedAtMs: number;
  status: 'recommend' | 'hold';
  selected: Pair | null;
  fallback: boolean;
  ranking: 'quality-latency-cost' | 'delivery-cost';
  evidence: RouteEvidence[];
}

const isolationRank: Record<Isolation, number> = { 'external-worktree': 0, 'host-files': 1, sandbox: 2 };
const money = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v) && v >= 0;
const count = (v: number) => Number.isSafeInteger(v) && v >= 0;
const same = (a: Pair, b: Pair) => a.channelId === b.channelId && a.modelId === b.modelId;
const pairOf = (o: Offer): Pair => ({ modelId: o.model.id, channelId: o.channel.id });
const knownIsolation = (v: Isolation) => Object.prototype.hasOwnProperty.call(isolationRank, v);

function audit(req: RouteRequest, offer: Offer, state: QuotaState, duplicate: boolean): RouteEvidence {
  const pair = pairOf(offer);
  const { model, channel, history, costs } = offer;
  const { isolation, isolationEvidenceId, billing } = channel;
  const row: RouteEvidence = {
    ...pair, rejected: [], isolation, isolationEvidenceId,
    sourceReads: isolation === 'external-worktree' ? 'unverified' : 'requires-host-receipt',
    quota: null, costs: null, deliveryUsd: null, expectedPerAcceptedUsd: null,
    passRate: null, meanLatencyMs: null, attempts: null, cashLimitUsd: null,
  };
  const reasons = row.rejected;
  if (!req.taskId.trim() || !count(req.nowMs) || !count(req.contextTokens) || !model.id.trim() ||
      !channel.id.trim() || !['background', 'interactive', 'critical'].includes(req.kind) ||
      !['routine', 'diagnosis', 'architecture'].includes(req.purpose)) reasons.push('invalid-request');
  if (duplicate) reasons.push('ambiguous-offer');
  if (!req.allowed.some(p => same(p, pair))) reasons.push('not-authorized');
  if (req.preferred && !same(req.preferred, pair) && req.allowFallback !== true) reasons.push('fallback-disabled');
  if (channel.available !== true) reasons.push('unavailable');
  if (!knownIsolation(req.minIsolation) || !knownIsolation(isolation) || !isolationEvidenceId?.trim() ||
      isolationRank[isolation] < isolationRank[req.minIsolation]) reasons.push('isolation');
  if (!count(model.contextTokens) || !count(channel.contextTokens) ||
      Math.min(model.contextTokens, channel.contextTokens) < req.contextTokens) reasons.push('context');
  if (req.required.some(c => !model.capabilities.includes(c) || !channel.capabilities.includes(c))) {
    reasons.push('capability');
  }
  if (billing.kind === 'subscription' || (billing.kind === 'metered' && billing.pool !== undefined)) {
    const reserve = req.purpose === 'diagnosis' || req.purpose === 'architecture';
    row.quota = inspectPool(state, billing.pool ?? '', req.nowMs, reserve);
    if (row.quota.problems.length) reasons.push('quota');
  }
  if (billing.kind === 'metered' || (billing.kind === 'subscription' && billing.overage !== 'disabled')) {
    const grants = req.spend?.filter(g => same(g, pair)) ?? [];
    const cap = offer.hardCashCapUsd;
    if (!money(cap) || cap === 0) reasons.push('unbounded-spend');
    else row.cashLimitUsd = cap;
    if (grants.length !== 1 || !money(grants[0].maxUsd) || !money(cap) || cap > grants[0].maxUsd) {
      reasons.push('paid-unapproved');
    }
  } else if (billing.kind === 'local' || billing.kind === 'subscription') row.cashLimitUsd = 0;
  else reasons.push('billing-unknown');

  // Never rank a rejected route and never present its missing prices as zero.
  if (reasons.length) return row;
  const { firstRun, contextRebuild, quotaOpportunity, expectedRework, humanIntervention, criticalLatency } = costs;
  const terms = { firstRun, contextRebuild, quotaOpportunity, expectedRework, humanIntervention, criticalLatency };
  const total = Object.values(terms).reduce((sum, term) => sum + term, 0);
  if (!Object.values(terms).every(money) || !money(total)) {
    reasons.push('invalid-cost');
    return row;
  }
  if (history && (!count(history.attempts) || !count(history.firstPasses) ||
    history.firstPasses > history.attempts || !money(history.meanLatencyMs))) {
    reasons.push('invalid-history');
    return row;
  }
  row.costs = terms;
  row.deliveryUsd = total;
  if (history) {
    row.attempts = history.attempts;
    if (history.attempts >= MIN_SAMPLES) {
      row.passRate = history.firstPasses / history.attempts;
      row.meanLatencyMs = history.meanLatencyMs;
      // Independent sensitivity metric: do not divide expected rework by pass rate again.
      const perAccepted = expectedCostPerAccepted({
        attemptCost: firstRun + contextRebuild + quotaOpportunity + criticalLatency,
        reviewCost: humanIntervention, passRate: row.passRate, sampleCount: history.attempts,
      });
      if (perAccepted.status === 'ok') row.expectedPerAcceptedUsd = perAccepted.value;
    }
  }
  return row;
}

/** Pure advisory routing. The caller must recheck the selected channel, budget, quota
 * reservations and host permissions at dispatch. This function never executes a fallback. */
export function planRoute(req: RouteRequest, offers: readonly Offer[], state: QuotaState): RoutePlan {
  const evidence = offers.map(o => audit(req, o, state,
    offers.filter(candidate => same(pairOf(candidate), pairOf(o))).length !== 1));
  const eligible = evidence.filter(e => !e.rejected.length);
  const hot = req.kind !== 'background';
  eligible.sort((a, b) => {
    if (req.preferred) {
      const preference = Number(same(req.preferred, b)) - Number(same(req.preferred, a));
      if (preference) return preference;
    }
    if (hot) {
      const quality = (b.passRate ?? -1) - (a.passRate ?? -1);
      if (quality) return quality;
      const latency = (a.meanLatencyMs ?? Infinity) - (b.meanLatencyMs ?? Infinity);
      if (latency) return latency;
    }
    const cost = a.deliveryUsd! - b.deliveryUsd!;
    if (cost) return cost;
    if (a.channelId !== b.channelId) return a.channelId < b.channelId ? -1 : 1;
    return a.modelId < b.modelId ? -1 : 1;
  });
  const best = eligible[0];
  const selected = best ? { modelId: best.modelId, channelId: best.channelId } : null;
  return {
    taskId: req.taskId, evaluatedAtMs: req.nowMs, status: selected ? 'recommend' : 'hold',
    selected, fallback: !!(req.preferred && selected && !same(req.preferred, selected)),
    ranking: hot ? 'quality-latency-cost' : 'delivery-cost', evidence,
  };
}
