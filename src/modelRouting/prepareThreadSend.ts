import type { Choice } from './preflight';
import type { QuotaState } from './quota';
import { planRoute, type Offer, type Pair, type RouteEvidence, type RouteRequest } from './schedule';

export interface ThreadSendTarget {
  scope: string | null;
  threadId: string;
  /** Host-managed draft version, not the message, a message hash, or a timestamp. */
  draftRevision: string;
}

export interface ConfiguredChoice extends Choice {
  /** Host-issued version changes if endpoint, credential binding or policy changes.
   * Never derive this from a secret in the renderer. */
  configRevision: string;
  enabled: boolean;
}
type ConfirmedBinding = Pair & { choiceId: string; configRevision: string };

export interface ExplicitRouteConfirmation extends ThreadSendTarget, ConfirmedBinding {
  confirmationId: string;
  confirmedAtMs: number;
  taskId: string;
}

export interface ReservedBudget extends ThreadSendTarget, ConfirmedBinding {
  reservationId: string;
  taskId: string;
  confirmationId: string;
  state: 'held' | 'revoked' | 'spent';
  expiresAtMs: number;
  proofId: string;
  cashCapUsd: number;
  pool: string | null;
  allowanceUnits: number;
}

export interface HostSendSnapshot extends ThreadSendTarget {
  /** A trusted adapter must validate receipts before constructing this object.
   * The pure function cannot authenticate a claimed source or consume a reservation. */
  provenance: 'verified-host' | 'synthetic-fixture';
  verifiedAtMs: number;
  expiresAtMs: number;
  policyId: string;
  request: Omit<RouteRequest, 'nowMs'>;
  quota: QuotaState;
  bindings: readonly { choiceId: string; configRevision: string; offer: Offer }[];
  reservations: readonly ReservedBudget[];
}

export type PrepareSendInput = ThreadSendTarget & {
  action: 'explicit-single-send' | 'retry' | 'parallel';
  nowMs: number;
  manuallySelectedChoiceId: string | null;
  choices: readonly ConfiguredChoice[];
  routing?: {
    confirmation: ExplicitRouteConfirmation;
    snapshot: HostSendSnapshot;
    reservationId: string;
  };
};

export type BlockedSend =
  'missing-direct-choice' | 'single-send-required' | 'bad-target' | 'scope-changed' |
  'stale-host' | 'stale-confirmation' | 'configuration-changed' | 'binding-changed' |
  'recommendation-changed' | 'route-rejected' | 'unverified-budget' | 'budget-drift' |
  'paid-transport-not-enforced';

export type PreparedThreadSend =
  | { status: 'direct'; choiceId: string }
  | { status: 'hold'; reason: BlockedSend; evidence?: RouteEvidence }
  | {
    status: 'reserved-plan';
    provenance: HostSendSnapshot['provenance'];
    target: ThreadSendTarget;
    selected: ConfirmedBinding;
    confirmationId: string;
    reservationId: string;
    policyId: string;
    useBeforeMs: number;
    evidence: RouteEvidence;
  };

const HOST_MAX_AGE_MS = 120_000;
const CONFIRMATION_MAX_AGE_MS = 60_000;
const id = (value: string) => /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const instant = (value: number) => Number.isSafeInteger(value) && value >= 0;
const same = (a: Pair, b: Pair) => a.modelId === b.modelId && a.channelId === b.channelId;
const sameTarget = (a: ThreadSendTarget, b: ThreadSendTarget) =>
  a.scope === b.scope && a.threadId === b.threadId && a.draftRevision === b.draftRevision;
const sameBinding = (a: ConfirmedBinding, b: ConfirmedBinding) =>
  same(a, b) && a.choiceId === b.choiceId && a.configRevision === b.configRevision;

function fresh(now: number, checkedAt: number, maxAgeMs: number) {
  return instant(now) && instant(checkedAt) && checkedAt <= now && now - checkedAt < maxAgeMs;
}

/** Prepare only. Contains no provider handles, prompts, keys, promises or send callback.
 * Opt-in may only hold or prepare the EXACT confirmed pair; it never falls back to
 * direct send. Only an atomic host commit may validate and consume this plan. */
export function prepareThreadSend(input: PrepareSendInput): PreparedThreadSend {
  const hold = (reason: BlockedSend, evidence?: RouteEvidence): PreparedThreadSend =>
    ({ status: 'hold', reason, ...(evidence ? { evidence } : {}) });
  if (!input.routing) {
    const chosen = input.choices.filter(c => c.id === input.manuallySelectedChoiceId);
    return chosen.length === 1 && chosen[0].enabled === true
      ? { status: 'direct', choiceId: chosen[0].id } : hold('missing-direct-choice');
  }
  if (input.action !== 'explicit-single-send') return hold('single-send-required');
  if (!id(input.threadId) || !id(input.draftRevision) || (input.scope !== null && !id(input.scope))) return hold('bad-target');
  const { confirmation, snapshot, reservationId } = input.routing;
  const { nowMs: now } = input;
  if (!sameTarget(input, confirmation) || !sameTarget(input, snapshot)) return hold('scope-changed');
  if (!['verified-host', 'synthetic-fixture'].includes(snapshot.provenance) ||
      !fresh(now, snapshot.verifiedAtMs, HOST_MAX_AGE_MS) ||
      !instant(snapshot.expiresAtMs) || snapshot.expiresAtMs <= now || !id(snapshot.policyId)) return hold('stale-host');
  if (!id(confirmation.confirmationId) || !id(confirmation.taskId) || confirmation.taskId !== snapshot.request.taskId ||
      !fresh(now, confirmation.confirmedAtMs, CONFIRMATION_MAX_AGE_MS)) return hold('stale-confirmation');
  // Re-read bindings and config revisions at prepare time. All ambiguity fails closed.
  const choice = input.choices.filter(c => c.id === confirmation.choiceId);
  if (choice.length !== 1 || choice[0].enabled !== true || !id(choice[0].id) ||
      !id(choice[0].configRevision) || confirmation.configRevision !== choice[0].configRevision ||
      choice[0].model !== confirmation.modelId) return hold('configuration-changed');
  const matches = snapshot.bindings.filter(b => b.choiceId === confirmation.choiceId ||
    same({ modelId: b.offer.model.id, channelId: b.offer.channel.id }, confirmation));
  if (matches.length !== 1 || matches[0].choiceId !== choice[0].id ||
      matches[0].configRevision !== choice[0].configRevision ||
      !same({ modelId: matches[0].offer.model.id, channelId: matches[0].offer.channel.id }, confirmation)) {
    return hold('binding-changed');
  }

  const { modelId, channelId, choiceId, configRevision } = confirmation;
  const selected = { modelId, channelId, choiceId, configRevision };
  const plan = planRoute({ ...snapshot.request, nowMs: now, allowFallback: false },
    snapshot.bindings.map(b => b.offer), snapshot.quota);
  const evidence = plan.evidence.find(e => same(e, selected));
  if (!evidence || evidence.rejected.length || plan.status !== 'recommend' || !plan.selected) {
    return hold('route-rejected', evidence);
  }
  if (!same(plan.selected, selected)) return hold('recommendation-changed', evidence);
  const billing = matches[0].offer.channel.billing;
  // The current LLM transport has no host-owned spend enforcement. Even a cap
  // declared in a recommendation or positive spend grant cannot fill that gap.
  if (billing.kind === 'metered' || (billing.kind === 'subscription' && billing.overage !== 'disabled') ||
    evidence.cashLimitUsd !== 0) return hold('paid-transport-not-enforced', evidence);

  const candidates = snapshot.reservations.filter(r => r.reservationId === reservationId ||
    r.confirmationId === confirmation.confirmationId);
  const reserve = candidates[0];
  if (candidates.length !== 1 || reserve.reservationId !== reservationId || !id(reservationId) ||
      !id(reserve.proofId) || reserve.state !== 'held' || !instant(reserve.expiresAtMs) || reserve.expiresAtMs <= now ||
      reserve.taskId !== confirmation.taskId || reserve.confirmationId !== confirmation.confirmationId) {
    return hold('unverified-budget', evidence);
  }
  if (!sameTarget(reserve, confirmation) || !sameBinding(reserve, confirmation) || reserve.cashCapUsd !== 0 ||
      !Number.isFinite(reserve.allowanceUnits) ||
      (billing.kind === 'subscription'
        ? reserve.pool !== billing.pool || reserve.allowanceUnits <= 0
        : reserve.pool !== null || reserve.allowanceUnits !== 0)) {
    return hold('budget-drift', evidence);
  }
  return {
    status: 'reserved-plan', provenance: snapshot.provenance,
    target: { scope: input.scope, threadId: input.threadId, draftRevision: input.draftRevision },
    selected, confirmationId: confirmation.confirmationId, reservationId, policyId: snapshot.policyId,
    useBeforeMs: Math.min(snapshot.expiresAtMs, reserve.expiresAtMs, snapshot.verifiedAtMs + HOST_MAX_AGE_MS,
      confirmation.confirmedAtMs + CONFIRMATION_MAX_AGE_MS),
    evidence,
  };
}
