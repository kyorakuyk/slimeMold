import { describe, expect, it } from 'vitest';
import {
  prepareThreadSend, type ExplicitRouteConfirmation, type HostSendSnapshot, type PrepareSendInput, type ReservedBudget,
} from './prepareThreadSend';
import type { Offer } from './schedule';

const target = { scope: 'sample-project', threadId: 'thread-1', draftRevision: 'draft-7' };
const pair = { modelId: 'alpha', channelId: 'host-local' };
const now = 9_000_000;
const confirmation: ExplicitRouteConfirmation = {
  ...target, ...pair, choiceId: 'choice-a', configRevision: 'v2',
  confirmationId: 'review-1', confirmedAtMs: now - 50, taskId: 'send-1',
};
const offer: Offer = {
  model: { id: 'alpha', contextTokens: 2000, capabilities: ['structured-output'] },
  channel: { id: pair.channelId, contextTokens: 2000, capabilities: ['structured-output'],
    isolation: 'host-files', isolationEvidenceId: 'isolated-run', available: true, billing: { kind: 'local' } },
  costs: { firstRun: 0, contextRebuild: 0, quotaOpportunity: 0, expectedRework: 0, humanIntervention: 0, criticalLatency: 0 },
};
const reserve: ReservedBudget = {
  ...target, ...pair, reservationId: 'budget-1', taskId: 'send-1', confirmationId: 'review-1',
  choiceId: 'choice-a', configRevision: 'v2', expiresAtMs: now + 1000, state: 'held',
  proofId: 'reserve-log-1', cashCapUsd: 0, pool: null, allowanceUnits: 0,
};

function fixture() {
  const snapshot: HostSendSnapshot = {
    ...target, provenance: 'synthetic-fixture', verifiedAtMs: now - 20, expiresAtMs: now + 2000,
    policyId: 'policy-1',
    request: { taskId: 'send-1', contextTokens: 500, required: ['structured-output'],
      kind: 'background', purpose: 'routine', minIsolation: 'host-files', allowed: [pair] },
    quota: { pools: [], observations: [], backoffs: [] },
    bindings: [{ choiceId: 'choice-a', configRevision: 'v2', offer }],
    reservations: [reserve],
  };
  const input: PrepareSendInput & { routing: NonNullable<PrepareSendInput['routing']> } = {
    ...target, action: 'explicit-single-send', manuallySelectedChoiceId: 'choice-b', nowMs: now,
    choices: [
      { id: 'choice-a', model: 'alpha', configRevision: 'v2', enabled: true, protocol: 'ollama', subscription: false },
      { id: 'choice-b', model: 'beta', configRevision: 'v4', enabled: true, protocol: 'openai', subscription: false },
    ],
    routing: { confirmation, snapshot, reservationId: 'budget-1' },
  };
  return input;
}

describe('pure guarded prepare for an explicitly initiated thread send', () => {
  it('leaves direct default untouched, with no implicit recommendation', () => {
    const i = fixture();
    expect(prepareThreadSend({ ...i, routing: undefined })).toEqual({ status: 'direct', choiceId: 'choice-b' });
    expect(prepareThreadSend({ ...i, routing: undefined, manuallySelectedChoiceId: null }))
      .toEqual({ status: 'hold', reason: 'missing-direct-choice' });
  });

  it('returns bounded exact pair without turning fixture evidence into a real send', () => {
    const i = fixture();
    expect(prepareThreadSend(i)).toMatchObject({
      status: 'reserved-plan', provenance: 'synthetic-fixture', target,
      selected: { ...pair, configRevision: 'v2', choiceId: 'choice-a' }, useBeforeMs: now + 1000,
    });
    const extra = { ...i, prompt: 'private draft', apiKey: 'secret-key' };
    expect(JSON.stringify(prepareThreadSend(extra))).not.toMatch(/private draft|secret-key/);
    expect(i.routing.snapshot.reservations[0].state).toBe('held');
  });

  it.each(['retry', 'parallel'] as const)('holds opt-in on %s instead of changing the legacy path', action => {
    expect(prepareThreadSend({ ...fixture(), action })).toMatchObject({ status: 'hold', reason: 'single-send-required' });
  });

  it.each([
    ['scope', 'other-project'], ['threadId', 'thread-2'], ['draftRevision', 'draft-6'],
  ] as const)('rejects a changed %s', (field, value) => {
    expect(prepareThreadSend({ ...fixture(), [field]: value })).toMatchObject({ status: 'hold', reason: 'scope-changed' });
  });

  it('rejects stale confirmations and host snapshots; expiry equality cannot pass', () => {
    const i = fixture();
    expect(prepareThreadSend({ ...i, nowMs: i.routing.snapshot.expiresAtMs }))
      .toMatchObject({ status: 'hold', reason: 'stale-host' });
    i.routing.confirmation = { ...confirmation, confirmedAtMs: now - 60_000 };
    expect(prepareThreadSend(i)).toMatchObject({ status: 'hold', reason: 'stale-confirmation' });
    i.routing.confirmation = { ...confirmation, confirmedAtMs: now + 1 };
    expect(prepareThreadSend(i)).toMatchObject({ status: 'hold', reason: 'stale-confirmation' });
  });

  it('rejects changed revisions, disabled configs and ambiguous or swapped bindings', () => {
    const i = fixture();
    i.choices = i.choices.map(c => c.id === 'choice-a' ? { ...c, configRevision: 'v3' } : c);
    expect(prepareThreadSend(i)).toMatchObject({ status: 'hold', reason: 'configuration-changed' });
    const j = fixture();
    j.routing.snapshot.bindings = [...j.routing.snapshot.bindings, { ...j.routing.snapshot.bindings[0], choiceId: 'choice-b' }];
    expect(prepareThreadSend(j)).toMatchObject({ status: 'hold', reason: 'binding-changed' });
  });

  it('does not switch when the cheapest authorized pair changes', () => {
    const i = fixture();
    const alternate = { modelId: 'beta', channelId: 'subscription' };
    const lessCheap = { ...offer, costs: { ...offer.costs, firstRun: 1 } };
    i.routing.snapshot.bindings = [
      { choiceId: 'choice-a', configRevision: 'v2', offer: lessCheap },
      { choiceId: 'choice-b', configRevision: 'v4', offer: {
        ...offer, model: { ...offer.model, id: 'beta' }, channel: { ...offer.channel, id: alternate.channelId },
      } },
    ];
    i.routing.snapshot.request = { ...i.routing.snapshot.request, allowed: [pair, alternate], allowFallback: true };
    expect(prepareThreadSend(i)).toMatchObject({ status: 'hold', reason: 'recommendation-changed' });
  });

  it('requires a unique, unspent exact budget; does not infer no-spend from protocol', () => {
    const i = fixture();
    i.routing.snapshot.reservations = [];
    expect(prepareThreadSend(i)).toMatchObject({ status: 'hold', reason: 'unverified-budget' });
    i.routing.snapshot.reservations = [{ ...reserve, state: 'spent' }];
    expect(prepareThreadSend(i)).toMatchObject({ status: 'hold', reason: 'unverified-budget' });
    i.routing.snapshot.reservations = [{ ...reserve, configRevision: 'different' }];
    expect(prepareThreadSend(i)).toMatchObject({ status: 'hold', reason: 'budget-drift' });
    i.routing.snapshot.reservations = [reserve, { ...reserve, reservationId: 'budget-2' }];
    expect(prepareThreadSend(i)).toMatchObject({ status: 'hold', reason: 'unverified-budget' });
  });

  it('holds even an explicitly approved paid offer while transport cannot enforce its cap', () => {
    const i = fixture();
    i.routing.snapshot.request = { ...i.routing.snapshot.request, spend: [{ ...pair, maxUsd: 1 }] };
    i.routing.snapshot.bindings = [{ ...i.routing.snapshot.bindings[0], offer: {
      ...offer, hardCashCapUsd: 1, channel: { ...offer.channel, billing: { kind: 'metered' } },
    } }];
    expect(prepareThreadSend(i)).toMatchObject({ status: 'hold', reason: 'paid-transport-not-enforced' });
  });

  it('requires current open subscription quota and a reservation for exactly that shared pool', () => {
    const i = fixture();
    i.routing.snapshot.bindings = [{ ...i.routing.snapshot.bindings[0], offer: {
      ...offer, channel: { ...offer.channel, billing: { kind: 'subscription', pool: 'team', overage: 'disabled' } },
    } }];
    i.routing.snapshot.quota = {
      pools: [{ id: 'team', windows: ['rolling'], maxAgeMs: 60_000, minConfidence: 0.9, reservePercent: 10 }],
      observations: [{ pool: 'team', window: 'rolling', observedAt: new Date(now).toISOString(),
        source: 'official', confidence: 1, remaining: 20 }],
      backoffs: [],
    };
    expect(prepareThreadSend(i)).toMatchObject({ status: 'hold', reason: 'budget-drift' });
    i.routing.snapshot.reservations = [{ ...reserve, pool: 'team', allowanceUnits: 1 }];
    expect(prepareThreadSend(i)).toMatchObject({ status: 'reserved-plan' });
    i.routing.snapshot.quota = { ...i.routing.snapshot.quota, backoffs: [{ pool: 'team', failures: 1, retryAtMs: now + 1 }] };
    expect(prepareThreadSend(i)).toMatchObject({ status: 'hold', reason: 'route-rejected' });
  });
});
