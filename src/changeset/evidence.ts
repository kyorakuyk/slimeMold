import type { EvidenceKind, EvidenceRecord } from '../dev/evidence';
import { regressionFailure, type AuthenticatedRegression } from './independentRegression';
import type { Attempt } from '../steward/host';
import type { BranchProof, ChangeSet, DeliveryRun, Inspection } from './model';
import { commit, currentAttempts, digest, guard, same, text } from './invariants';

export function deliveryRecords(run: DeliveryRun): EvidenceRecord[] {
  return [run.branches.fake.result, run.branches.real.result, ...Object.values(run.checks)];
}

/** Validates linkage, not authenticity: records and role labels must be read
 * from the host, and never deserialized from a model's response or local UI. */
export function evaluateRun(state: ChangeSet, inspection: Inspection, run: DeliveryRun,
  authenticated: readonly AuthenticatedRegression[] = [],
): string[] {
  const p = state.proposal, c = p.contract;
  guard(run.projectId === p.projectId && run.changeSetId === c.id && run.revision === c.revision,
    'run scope mismatch');
  guard(text(run.id) && !state.runs.some(prev => prev.id === run.id), 'reused run');
  guard(commit(run.candidateCommit) && run.candidateCommit !== c.sourceCommit && text(run.candidateWorktree)
    && digest(run.contractSuiteHash), 'invalid candidate');
  const failures: string[] = [];
  const ids = new Set(state.runs.flatMap(deliveryRecords).map(r => r.id));
  function check(role: string, r: EvidenceRecord, kind: EvidenceKind, tree: string, head: string) {
    guard(r && text(r.id) && !ids.has(r.id), 'missing or reused evidence: ' + role);
    ids.add(r.id);
    guard(r.capturedBy === 'host' && r.kind === kind && r.orchestrationId === run.id
      && r.stageId === role && r.baseRevision === c.sourceCommit && r.headRevision === head
      && r.worktreePath === tree && text(r.summary) && text(r.createdAt) && digest(r.contentHash ?? ''),
      'unbound evidence: ' + role);
    const executable = kind === 'command' || kind === 'test';
    guard(!executable || text(r.command), 'command missing: ' + role);
    if (r.status !== 'passed' || (executable && r.exitCode !== 0)) failures.push(role);
  }
  function branch(role: 'fake' | 'real', proof: BranchProof, a: Attempt) {
    guard(proof && same(proof.snapshot, a.snapshot) && proof.worktree === a.worktree
      && proof.targetIdentity === a.targetIdentity && proof.worktree !== run.candidateWorktree
      && same(proof.writtenFiles, a.writtenFiles)
      && Object.entries(proof.writtenFiles).every(([f, h]) => a.leases.includes(f) && digest(h)),
      'branch mismatch: ' + role);
    guard(proof.suitePath === c.need.conformanceTest && proof.suiteHash === run.contractSuiteHash,
      'conformance suite mismatch');
    guard(['host-file', 'external-worktree', 'sandbox'].includes(proof.isolation)
      && ['verified', 'unverified', 'temporary'].includes(proof.sourceAccess), 'unknown isolation');
    if (proof.isolation === 'external-worktree') guard(proof.sourceAccess === 'unverified', 'unverified external reads');
    if (proof.sourceAccess === 'temporary') guard(text(proof.transientReadDecisionId), 'missing temporary read approval');
    if (proof.sourceAccess !== 'unverified') {
      guard(Array.isArray(proof.readFiles) && proof.readFiles.every(text)
        && a.readFiles.every(f => proof.readFiles?.includes(f)), 'missing read observations');
    }
    if (proof.sourceAccess === 'verified') {
      guard(proof.readFiles?.every(f => a.leases.includes(f) || f === c.need.conformanceTest), 'undeclared cross-module read');
    }
    check(role, proof.result, 'test', a.worktree, c.sourceCommit);
  }
  const [requester, owner] = currentAttempts(p, inspection);
  branch('fake', run.branches.fake, requester);
  branch('real', run.branches.real, owner);
  const roles = { diff: 'diff', stubsRemoved: 'artifact', integration: 'test',
    typecheck: 'command', regression: 'test' } as const;
  guard(Object.keys(run.checks).length === Object.keys(roles).length, 'unexpected checks');
  for (const role of Object.keys(roles) as (keyof typeof roles)[]) {
    check(role, run.checks[role], roles[role], run.candidateWorktree, run.candidateCommit);
  }
  const independent = regressionFailure(state, run, authenticated);
  if (independent) failures.push(independent);
  return failures;
}

