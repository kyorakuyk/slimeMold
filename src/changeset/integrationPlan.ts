import type { BranchCapture } from '../steward/host';
import { digest, freezeCopy } from './invariants';
import type { ChangeSet, Inspection } from './model';
import { observeChangeSet } from './observeChangeSet';

/** Audit plan only. Contains neither executable instructions, file contents,
 * candidate ID, nor permission to stage. The host must re-observe the inputs
 * and authorize a fresh isolated target before implementing this plan. */
export function planIntegration(state: ChangeSet, inspection: Inspection, capture?: BranchCapture) {
  const observed = observeChangeSet(state, inspection, capture);
  if (!observed?.receipt) return;
  const { proposal, receipt, nodes } = observed;
  const { contract: c } = proposal;
  const checkouts = nodes.map(({ role, attempt, proof }) => ({
    role, stewardId: attempt.snapshot.stewardId, attemptId: attempt.snapshot.attemptId,
    worktree: attempt.worktree, targetIdentity: attempt.targetIdentity,
    diffHash: proof!.diffHash, diffBytes: proof!.diffBytes,
    files: Object.entries(attempt.writtenFiles).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([path, postimage]) => ({ path, postimage })),
  }));
  if (checkouts.some(checkout => checkout.diffBytes <= 0 || !checkout.files.length)) return;
  const files = checkouts.flatMap(checkout => checkout.files);
  const names = new Set<string>();
  for (const { path, postimage } of files) {
    const key = path.toLowerCase();
    if (names.has(key) || key === c.need.conformanceTest.toLowerCase() || !digest(postimage)
      || path.length > 1024 || /[\\:*?\[\]\u0000-\u001f\u007f\ufffd]/u.test(path)
      || !path.split('/').every(part => part && !part.startsWith('.') && !/[ .]$/u.test(part))) return;
    names.add(key);
  }
  if (!checkouts[1].files.some(({ path }) => path === c.need.file)) return;
  return freezeCopy({
    status: 'audit-only' as const,
    projectId: proposal.projectId, changeSetId: c.id, revision: c.revision,
    sourceCommit: c.sourceCommit, contractDigest: receipt.observation.contractDigest,
    scopeDecisionId: state.contractDecision!.id, captureId: receipt.id,
    conformance: { file: c.need.conformanceTest, hash: receipt.observation.suiteHash, result: 'unverified' as const },
    checkouts,
    blockers: ['trusted-conformance', 'isolated-host-target', 'verified-blob-transfer'] as const,
  });
}
