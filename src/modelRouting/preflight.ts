import type { AgentConfig } from '../types/agent';
import { inspectPool, type QuotaObservation, type QuotaState } from './quota';
import { planRoute, type Offer, type RouteRequest } from './schedule';

/** Project upstream configuration onto an explicit allow-list before the UI sees it.
 * Neither endpoint URLs nor vault references are channel IDs. */
export function toChoice(agent: Pick<AgentConfig, 'id' | 'protocol' | 'model' | 'subscription'>) {
  return { id: agent.id, model: agent.model, protocol: agent.protocol, subscription: agent.subscription === true };
}
export type Choice = ReturnType<typeof toChoice>;

export interface ManualSnapshot {
  /** Explicit group selected by user, not inferred from provider/model names. */
  group: readonly string[];
  observedAt: string;
  remaining: number;
  confidence: number;
}

export function previewQuota(snapshot: ManualSnapshot, nowMs: number) {
  const pool = 'manual';
  const observation: QuotaObservation = {
    pool, window: 'snapshot', source: 'manual', remaining: snapshot.remaining,
    observedAt: snapshot.observedAt, confidence: snapshot.confidence,
  };
  return inspectPool({
    pools: [{ id: pool, windows: ['snapshot'], maxAgeMs: 15 * 60_000, minConfidence: 0.7, reservePercent: 10 }],
    observations: [observation], backoffs: [],
  }, pool, nowMs, false).windows[0];
}

/** Future host adapter: absence of a binding must NOT be filled in from protocol or a
 * user-entered quota snapshot. A manual snapshot cannot grant permission or displace a 429. */
export interface HostPreflight {
  scope: string | null;
  provenance: 'host' | 'synthetic';
  request: Omit<RouteRequest, 'nowMs'>;
  state: QuotaState;
  bindings: readonly { choiceId: string; offer: Offer }[];
}

export function evaluateChoices(choices: readonly Choice[], nowMs: number, host?: HostPreflight) {
  const bindings = choices.map(choice => {
    const matches = host?.bindings.filter(b => b.choiceId === choice.id && b.offer.model.id === choice.model);
    return matches?.length === 1 ? [matches[0].offer] : [];
  });
  const plan = host ? planRoute({ ...host.request, nowMs }, bindings.flat(), host.state) : null;
  let next = 0;
  return {
    status: plan?.status ?? 'hold',
    rows: choices.map((choice, i) => {
      const evidence = bindings[i].length ? plan!.evidence[next++] : null;
      return {
        choice, evidence,
        recommended: !!(evidence && plan?.selected && evidence.channelId === plan.selected.channelId &&
          evidence.modelId === plan.selected.modelId),
      };
    }),
  };
}
