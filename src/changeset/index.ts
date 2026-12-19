import type { Decision } from '../projectControl/types';
import type { Action, ChangeSet, ChangeSetPhase, Proposal } from './model';
import { deliveryRecords, evaluateRun } from './evidence';
import type { AuthenticatedRegression } from './independentRegression';
import { binding, commit, currentAttempts, freezeCopy, guard, same, staleReason, text, validateProposal } from './invariants';

export type * from './model';
export { deliveryRecords } from './evidence';

export function proposeChangeSet(proposal: Proposal): ChangeSet {
  validateProposal(proposal);
  return freezeCopy({ phase: 'proposed', proposal, runs: [], failedChecks: [] });
}

/** Use this key/value with the existing ProjectControl createDecision. Approval
 * must come from an authenticated human action, never a generated suggestion. */
export function decisionTarget(state: ChangeSet, kind: 'lock' | 'approve') {
  const p = state.proposal;
  const target = { projectId: p.projectId, issueId: p.issueId, contract: p.contract,
    ownershipVersion: p.ownershipVersion, sourceTurns: p.sourceTurns };
  const key = 'v3.changeSet.' + kind;
  if (kind === 'lock') return { key, value: target };
  guard(state.phase === 'review' || state.phase === 'approved', 'not ready for review');
  const run = state.runs[state.runs.length - 1];
  return { key, value: { ...target, runId: run.id, candidateCommit: run.candidateCommit,
    records: deliveryRecords(run).map(r => ({ id: r.id, hash: r.contentHash })),
    contractDecisionId: state.contractDecision?.id, regressionReceiptId: run.regressionReceiptId } };
}

function checkDecision(state: ChangeSet, kind: 'lock' | 'approve', decision: Decision, humanId: string) {
  const { key, value } = decisionTarget(state, kind);
  guard(decision.version === 1 && decision.sessionId === state.proposal.sessionId && decision.key === key
    && text(decision.id) && decision.id !== state.contractDecision?.id && decision.status === 'approved'
    && text(humanId) && humanId === decision.approvedBy && text(decision.approvedAt)
    && same(decision.value, value), 'human decision missing or out of scope');
}

/** Pure read model over trusted host events. Nothing here runs Git, publishes
 * code, or makes a host operation permissible. The host must check the current
 * candidate and approval atomically before recording an actual merge. */
export function advanceChangeSet(
  state: ChangeSet, action: Action, authenticated: readonly AuthenticatedRegression[] = [],
): ChangeSet {
  const { phase } = state;
  function requirePhase(...allowed: ChangeSetPhase[]) {
    guard(allowed.includes(phase), 'cannot ' + action.type + ' from ' + phase);
  }
  function next(to: ChangeSetPhase, patch: Partial<ChangeSet> = {}): ChangeSet {
    return freezeCopy({ ...state, ...patch, phase: to });
  }
  if ('inspection' in action && state.bindings && !['merged', 'archived', 'stale'].includes(phase)) {
    const reason = staleReason(state, action.inspection);
    if (reason) return next('stale', { staleReason: reason });
  }
  switch (action.type) {
    case 'inspect':
      return state;
    case 'lock':
      requirePhase('proposed');
      checkDecision(state, 'lock', action.decision, action.humanId);
      return next('locked', { contractDecision: action.decision });
    case 'start': {
      requirePhase('locked');
      const [a, b] = currentAttempts(state.proposal, action.inspection);
      return next('working', { bindings: [binding(a), binding(b)] });
    }
    case 'integrate':
      requirePhase('working', 'blocked');
      return next('integrating');
    case 'verify': {
      requirePhase('integrating');
      const failedChecks = evaluateRun(state, action.inspection, action.run, authenticated);
      return next(failedChecks.length ? 'blocked' : 'review',
        { failedChecks, runs: [...state.runs, action.run] });
    }
    case 'approve':
      requirePhase('review');
      checkDecision(state, 'approve', action.decision, action.humanId);
      return next('approved', { mergeDecision: action.decision });
    case 'recordMerge': {
      requirePhase('approved');
      const p = state.proposal, run = state.runs[state.runs.length - 1], r = action.receipt;
      guard(text(r.id) && r.decisionId === state.mergeDecision?.id && r.projectId === p.projectId
        && r.changeSetId === p.contract.id && r.revision === p.contract.revision && r.runId === run.id
        && r.baseCommit === p.contract.sourceCommit && r.candidateCommit === run.candidateCommit
        && commit(r.mergedCommit) && r.mergedCommit !== r.baseCommit, 'merge receipt mismatch');
      return next('merged', { receipt: r });
    }
    case 'archive':
      requirePhase('merged', 'stale', 'blocked', 'proposed', 'locked', 'review', 'working');
      guard(text(action.reason), 'archive reason required');
      return next('archived', { archiveReason: action.reason });
    default:
      throw new Error('ChangeSet: unknown action');
  }
}

/** Rebuild on restart from the host journal and re-authenticated receipt bytes,
 * not a saved phase string or a serialized runtime capability. */
export function replayChangeSet(
  proposal: Proposal, actions: readonly Action[], authenticated: readonly AuthenticatedRegression[] = [],
) {
  return actions.reduce((state, action) => advanceChangeSet(state, action, authenticated), proposeChangeSet(proposal));
}

