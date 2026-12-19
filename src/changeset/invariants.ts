import type { Attempt } from '../steward/host';
import type { Binding, ChangeSet, Inspection, Proposal } from './model';

export function guard(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('ChangeSet: ' + message);
}
export const text = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0;
export const digest = (s: string) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
export const commit = (s: string) => typeof s === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(s);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

/** Only JSON domain records cross this seam. Object key order is irrelevant. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) =>
    Object.prototype.hasOwnProperty.call(b, k) && same(Reflect.get(a, k), Reflect.get(b, k)));
}

export function freezeCopy<T>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value)) as T;
  function freeze(item: unknown) {
    if (item && typeof item === 'object') {
      Object.values(item).forEach(freeze);
      Object.freeze(item);
    }
  }
  freeze(copy);
  return copy;
}

export function validateProposal(p: Proposal) {
  const c = p.contract;
  const n = c.need;
  guard([p.projectId, p.sessionId, p.issueId, c.id, n.requester, n.owner, n.version, n.file,
    n.signature, n.invariants, n.conformanceTest, n.compatibility, n.updateReason].every(text), 'incomplete proposal');
  guard(p.sourceTurns.length > 0 && p.sourceTurns.every(t => text(t.threadId) && text(t.turnId)), 'missing source');
  guard(positive(p.ownershipVersion) && positive(c.revision) && commit(c.sourceCommit), 'invalid version');
  guard(n.requester !== n.owner && n.conformanceTest.endsWith('.test.ts'), 'invalid contract');
}

export function binding(a: Attempt): Binding {
  return { snapshot: a.snapshot, worktree: a.worktree, targetIdentity: a.targetIdentity, leases: a.leases };
}

/** Read only an inspected host reply. A manifest revision bump from an unrelated
 * project operation is NOT by itself a reason to invalidate the affected work. */
export function currentAttempts(p: Proposal, { manifest: m, head }: Inspection): [Attempt, Attempt] {
  const c = p.contract;
  const n = c.need;
  guard(m.schema === 1 && p.projectId === m.projectId, 'project mismatch');
  guard(m.ownershipVersion === p.ownershipVersion && head === c.sourceCommit, 'source or ownership changed');
  const matches = m.contracts.filter(x => x.id === c.id);
  guard(matches.length === 1 && matches[0].status === 'active' && matches[0].revision === c.revision
    && same(matches[0].need, n) && matches[0].sourceCommit === c.sourceCommit, 'contract changed');
  const active = m.attempts.filter(a => a.snapshot.changeSetId === c.id && a.status === 'active');
  guard(active.length === 2, 'two active attempts required');
  function get(id: string) {
    const a = active.find(item => item.snapshot.stewardId === id);
    const owner = m.stewards.filter(s => s.id === id);
    guard(a && owner.length === 1 && a.leases.length > 0 && same(owner[0].files, a.leases), 'invalid leases');
    const x = a.snapshot;
    guard(x.projectId === p.projectId && x.sourceCommit === c.sourceCommit && x.ownershipVersion === p.ownershipVersion
      && x.changeSetRevision === c.revision && same(x.contractVersions, { [n.file]: n.version })
      && digest(x.contextDigest) && [a.worktree, a.targetIdentity, x.taskExecutionId, x.attemptId, x.policyVersion].every(text),
      'snapshot mismatch');
    return a;
  }
  const left = get(n.requester), right = get(n.owner);
  const paths = [...left.leases, ...right.leases].map(f => f.toLowerCase());
  guard(right.leases.includes(n.file) && new Set(paths).size === paths.length
    && !paths.includes(n.conformanceTest.toLowerCase()), 'ownership overlap');
  guard(left.worktree !== right.worktree && left.targetIdentity !== right.targetIdentity
    && left.snapshot.attemptId !== right.snapshot.attemptId
    && left.snapshot.taskExecutionId !== right.snapshot.taskExecutionId
    && left.snapshot.policyVersion === right.snapshot.policyVersion, 'attempt collision');
  return [left, right];
}

export function staleReason(state: ChangeSet, inspection: Inspection): string | undefined {
  if (!state.bindings) return;
  try {
    const attempts = currentAttempts(state.proposal, inspection);
    guard(same(attempts.map(binding), state.bindings), 'execution inputs changed');
    if (state.phase === 'review' || state.phase === 'approved') {
      const { fake, real } = state.runs[state.runs.length - 1].branches;
      guard(same(attempts[0].writtenFiles, fake.writtenFiles)
        && same(attempts[1].writtenFiles, real.writtenFiles), 'candidate changed');
    }
  } catch (err) {
    return err instanceof Error ? err.message : 'inspection unavailable';
  }
}

