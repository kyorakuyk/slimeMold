import type { BranchCapture } from '../steward/host';
import { decisionTarget } from './index';
import { binding, currentAttempts, digest, same } from './invariants';
import type { ChangeSet, Inspection } from './model';
import { visibleCapture } from './review';

// The graph is an active ChangeSet slice, not a claim that the whole project
// was inspected, or that either assigned worker is currently running.
export function observeChangeSet(state: ChangeSet, inspection: Inspection, capture?: BranchCapture) {
  const { proposal, contractDecision: decision } = state;
  if (state.phase !== 'working' || !state.bindings || decision?.status !== 'approved'
    || decision.sessionId !== proposal.sessionId) return;
  const target = decisionTarget(state, 'lock');
  if (decision.key !== target.key || !same(decision.value, target.value)) return;
  let attempts: ReturnType<typeof currentAttempts>;
  try { attempts = currentAttempts(proposal, inspection); }
  catch { return; }
  if (!same(attempts.map(binding), state.bindings) || attempts.some(a =>
    !a.readFiles.every(path => a.leases.includes(path))
    || !Object.entries(a.writtenFiles).every(([path, hash]) => a.leases.includes(path) && digest(hash)))) return;

  const candidate = visibleCapture(state, capture);
  // A host write need not change the attempt ID. Never carry an old receipt
  // across such an edit, even if the frozen inputs are otherwise identical.
  const receipt = candidate?.observation.branches.every((b, i) =>
    b.command === 'git diff --binary --full-index --no-ext-diff --no-textconv --no-renames --no-color --no-relative HEAD --'
    && Object.entries(attempts[i].writtenFiles).every(([file, hash]) =>
      b.observedFiles[file] === hash)) ? candidate : undefined;
  const nodes = attempts.map((attempt, i) => ({
    steward: inspection.manifest.stewards.find(s => s.id === attempt.snapshot.stewardId)!,
    role: i === 0 ? 'requester' : 'owner',
    attempt, proof: receipt?.observation.branches[i],
  }));
  return { proposal, revision: inspection.manifest.revision, nodes, receipt };
}

export type ObservedChange = NonNullable<ReturnType<typeof observeChangeSet>>;
