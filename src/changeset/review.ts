import type { Decision, ProjectControlSnapshot } from '../projectControl/types';
import { approveDecision, createDecision } from '../projectControl/state';
import type { Inspection, ChangeSet } from './model';
import { advanceChangeSet, decisionTarget, proposeChangeSet } from './index';
import type { BranchCapture } from '../steward/host';
import { digest, guard, same } from './invariants';

export interface ReviewScope {
  projectId: string;
  contractId: string;
  inspection: Inspection;
}

function forContract(control: ProjectControlSnapshot, scope: ReviewScope) {
  return control.decisions.filter(d => {
    const value = d.value as Partial<ChangeSet['proposal']> | null;
    return d.key === 'v3.changeSet.lock' && d.status === 'approved'
      && value?.projectId === scope.projectId && value.contract?.id === scope.contractId;
  });
}

/** Resolve a project issue and a real source message. Never infer a past
 * approval from an allocated worktree or a manually completed task. */
export function reviewContext(control: ProjectControlSnapshot, scope: ReviewScope) {
  const { inspection, contractId, projectId } = scope;
  const m = inspection.manifest;
  const session = control.sessions.find(s => s.id === control.activeSessionId && s.projectId === projectId);
  const contract = m.contracts.find(c => c.id === contractId);
  if (!session || !contract || m.projectId !== projectId) return;
  const sourceChoices = session.messages.filter(msg => msg.role === 'user' && msg.id.trim() && msg.content.trim()
    && session.messages.filter(candidate => candidate.id === msg.id).length === 1);
  const issues = control.issues.filter(i => i.sourceSessionId === session.id && i.projectId === projectId);
  const locks = forContract(control, scope);
  const selected = locks[0]?.value as { issueId?: string } | undefined;
  return { session, sourceChoices, contract, issues, locks, linkedIssueId: selected?.issueId };
}

export function projectReview(control: ProjectControlSnapshot, scope: ReviewScope, issueId: string, sourceId?: string): ChangeSet {
  const context = reviewContext(control, scope);
  guard(context, 'missing project session or contract');
  const { session, sourceChoices, contract: c, issues, locks } = context;
  const { inspection, projectId } = scope;
  guard(issues.some(i => i.id === issueId && i.status !== 'cancelled'), 'issue not in current session');
  guard(c.status === 'requested' || c.status === 'active', 'inactive contract');
  guard(c.sourceCommit === inspection.head, 'base changed');
  const decision = locks[0];
  if (decision) guard(locks.length === 1 && session.decisionIds.includes(decision.id), 'ambiguous or unlinked approval');
  const sources = decision
    ? (decision.value as Partial<ChangeSet['proposal']> | null)?.sourceTurns
    : sourceChoices.some(source => source.id === sourceId) ? [{ threadId: session.id, turnId: sourceId! }] : undefined;
  guard(Array.isArray(sources) && sources.length > 0 && sources.every(source => source?.threadId === session.id), 'missing or foreign source');
  const proposal = proposeChangeSet({
    projectId, sessionId: session.id, issueId, ownershipVersion: inspection.manifest.ownershipVersion,
    sourceTurns: sources,
    contract: { id: c.id, revision: c.revision, sourceCommit: c.sourceCommit, need: c.need },
  });
  if (!decision) return proposal;
  const locked = advanceChangeSet(proposal, { type: 'lock', decision, humanId: 'user' });
  return c.status === 'active'
    ? advanceChangeSet(locked, { type: 'start', inspection }) : locked;
}

/** Called only from an explicit user click on the displayed proposal. */
export function recordScopeApproval(
  control: ProjectControlSnapshot, scope: ReviewScope, shown: ChangeSet, id: string, now: string,
): ProjectControlSnapshot {
  const fresh = projectReview(control, scope, shown.proposal.issueId, shown.proposal.sourceTurns[0]?.turnId);
  guard(fresh.phase === 'proposed' && same(fresh.proposal, shown.proposal), 'review changed');
  guard(!control.decisions.some(d => d.id === id), 'decision id used');
  const sessionId = fresh.proposal.sessionId;
  const decision: Decision = approveDecision(createDecision({
    sessionId, id, now, version: 1, ...decisionTarget(fresh, 'lock'),
  }), 'user', now);
  return {
    ...control, decisions: [...control.decisions, decision],
    sessions: control.sessions.map(s => s.id === sessionId && s.projectId === scope.projectId
      ? { ...s, decisionIds: [...s.decisionIds, id], updatedAt: now } : s),
  };
}


/** Render only a matching point-in-time receipt from the latest IPC response.
 * It cannot satisfy any DeliveryRun role (notably the integrated candidate diff). */
export function visibleCapture(state: ChangeSet, capture?: BranchCapture): BranchCapture | undefined {
  if (!capture || !state.bindings || state.phase !== 'working') return;
  const p = state.proposal, c = p.contract, o = capture.observation;
  if (o.schema !== 1 || o.projectId !== p.projectId || o.changeSetId !== c.id || o.changeSetRevision !== c.revision
    || o.sourceCommit !== c.sourceCommit || o.capturedBy !== 'host' || !digest(capture.id) || !digest(o.suiteHash)
    || !digest(o.contractDigest) || o.branches.length !== 2) return;
  if (!state.bindings.every((b, i) => {
    const proof = o.branches[i];
    return proof && same(b.snapshot, proof.snapshot) && proof.worktree === b.worktree
      && proof.targetIdentity === b.targetIdentity && proof.exitCode === 0 && digest(proof.diffHash)
      && Number.isSafeInteger(proof.diffBytes) && proof.diffBytes >= 0
      && Object.keys(proof.observedFiles).length === b.leases.length
      && b.leases.every(f => digest(proof.observedFiles[f]));
  })) return;
  return capture;
}
