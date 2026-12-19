// @vitest-environment node
import { beforeAll, describe, expect, it } from 'vitest';
import { createHash, webcrypto } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  authenticateIndependentRegression, regressionBinding, regressionSignatureDomain,
  type AuthenticatedRegression, type IndependentRegressionReport, type IndependentVerifierPolicy,
} from './independentRegression';
import { createDecision, approveDecision } from '../projectControl/state';
import type { EvidenceKind, EvidenceRecord } from '../dev/evidence';
import { visibleCapture } from './review';
import type { Attempt, Steward, BranchCapture } from '../steward/host';
import {
  advanceChangeSet as advance, decisionTarget, proposeChangeSet, replayChangeSet,
  type Action, type BranchProof, type ChangeSet, type DeliveryRun, type Inspection, type Proposal,
} from './index';

const sha = (char: string) => char.repeat(64);
const sourceCommit = 'a'.repeat(40);
const candidateCommit = 'b'.repeat(40);
const projectId = 'kitchen', changeSetId = 'portion-format', now = '2026-12-15T04:00:00Z';

let key: CryptoKeyPair;
let policy: IndependentVerifierPolicy;
beforeAll(async () => {
  if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
  key = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  policy = {
    verifierId: 'synthetic-external-verifier', suiteHash: sha('7'), runnerHash: sha('8'),
    command: 'read-only-verifier', testCount: 2, mode: 'isolated',
    publicKeySpki: new Uint8Array(await crypto.subtle.exportKey('spki', key.publicKey)),
  };
});

function regressionReport(state: ChangeSet, run: DeliveryRun, pin = policy): IndependentRegressionReport {
  const { publicKeySpki: _, ...recipe } = pin;
  return { schema: 1, recipe, binding: regressionBinding(state, run),
    candidateBefore: run.candidateCommit, candidateAfter: run.candidateCommit,
    cleanBefore: true, cleanAfter: true, exitCode: 0, counts: { passed: 2, failed: 0, skipped: 0 } };
}

function sign(body: string, issuer = key) {
  return crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, issuer.privateKey,
    new TextEncoder().encode(regressionSignatureDomain + body)).then(s => new Uint8Array(s));
}

async function authenticate(report: IndependentRegressionReport, pin = policy): Promise<AuthenticatedRegression> {
  const body = JSON.stringify(report);
  const result = await authenticateIndependentRegression(body, await sign(body), pin);
  if (!result.ok) throw new Error(result.reason);
  return result.receipt;
}

async function fixture() {
  const contract = {
    id: changeSetId, sourceCommit, revision: 1,
    need: { requester: 'menu', owner: 'units', file: 'units.ts', version: '1.1',
      signature: 'format(grams: number): string', invariants: '0 grams renders as 0 g',
      conformanceTest: 'format.test.ts', compatibility: 'additive', updateReason: 'show portions' },
  };
  const proposal: Proposal = { projectId, issueId: 'issue-1', sessionId: 'session-1', contract, ownershipVersion: 2,
    sourceTurns: [{ threadId: 'analysis', turnId: 'message-4' }, { threadId: 'tests', turnId: 'message-2' }] };
  const stewards: Steward[] = ['menu', 'units'].map(id => ({
    id, files: [id + '.ts'], responsibility: id, assignment: { kind: 'agent', profileId: id },
  }));
  const attempts: Attempt[] = stewards.map(({ id, files }) => ({
    snapshot: { projectId, changeSetId, changeSetRevision: 1, ownershipVersion: 2, stewardId: id,
      sourceCommit, contractVersions: { 'units.ts': '1.1' }, contextDigest: sha('c'),
      policyVersion: 'v1', taskExecutionId: id + '-task', attemptId: id + '-attempt' },
    worktree: 'tree-' + id, targetIdentity: 'target-' + id, leases: [...files], readFiles: [...files],
    writtenFiles: { [files[0]]: sha('d') }, status: 'active',
  }));
  const inspection: Inspection = { head: sourceCommit, manifest: {
    schema: 1, revision: 9, projectId, ownershipVersion: 2, stewards, attempts,
    contracts: [{ ...contract, status: 'active' }],
  } };
  function draft(id: string): DeliveryRun {
    function record(role: string, kind: EvidenceKind, a?: Attempt): EvidenceRecord {
      return { id: id + '/' + role, kind, stageId: role, status: 'passed', orchestrationId: id,
        summary: role, createdAt: now, capturedBy: 'host', baseRevision: sourceCommit,
        command: role === 'regression' ? policy.command : kind === 'test' ? 'vitest run' : 'tsc -b', exitCode: 0, contentHash: sha('e'),
        headRevision: a ? sourceCommit : candidateCommit, worktreePath: a?.worktree ?? 'integration' };
    }
    function branch(role: string, a: Attempt): BranchProof {
      return {
        snapshot: structuredClone(a.snapshot), worktree: a.worktree, targetIdentity: a.targetIdentity,
        writtenFiles: { ...a.writtenFiles }, suitePath: 'format.test.ts', suiteHash: sha('f'),
        isolation: 'external-worktree', sourceAccess: 'unverified', readFiles: null, result: record(role, 'test', a),
      };
    }
    return { id, projectId, changeSetId, revision: 1, candidateWorktree: 'integration', candidateCommit,
      contractSuiteHash: sha('f'), branches: { fake: branch('fake', attempts[0]), real: branch('real', attempts[1]) },
      checks: {
        diff: record('diff', 'diff'), stubsRemoved: record('stubsRemoved', 'artifact'),
        integration: record('integration', 'test'), typecheck: record('typecheck', 'command'),
        regression: record('regression', 'test'),
      } };
  }
  const proposed = proposeChangeSet(proposal);
  const lock = approval(proposed, 'lock');
  const start: Action = { type: 'start', inspection };
  const integrate: Action = { type: 'integrate', inspection };
  const integrating = replayChangeSet(proposal, [lock, start, integrate]);
  const verify = (run: DeliveryRun): Action => ({ type: 'verify', inspection, run });
  const authenticated: AuthenticatedRegression[] = [];
  const runs = new Map<string, DeliveryRun>();
  for (const id of ['run-1', 'run-2']) {
    const run = draft(id);
    const receipt = await authenticate(regressionReport(integrating, run));
    run.regressionReceiptId = receipt.id;
    authenticated.push(receipt);
    runs.set(id, run);
  }
  const delivery = (id = 'run-1') => structuredClone(runs.get(id)!);
  const review = advance(integrating, verify(delivery()), authenticated);
  const approve = { ...approval(review, 'approve'), inspection, type: 'approve' as const };
  const merge: Action = { type: 'recordMerge', inspection, receipt: {
    id: 'receipt', projectId, changeSetId, revision: 1, decisionId: 'decision-approve',
    runId: 'run-1', baseCommit: sourceCommit, candidateCommit, mergedCommit: candidateCommit,
  } };
  return { proposal, inspection, delivery, authenticated, proposed, lock, start, integrate, integrating, verify, review, approve, merge };
}

function approval(state: ChangeSet, kind: 'lock' | 'approve') {
  const decision = createDecision({ ...decisionTarget(state, kind), id: 'decision-' + kind, version: 1,
    sessionId: state.proposal.sessionId, now });
  return { type: 'lock' as const, decision: approveDecision(decision, 'owner', now), humanId: 'owner' };
}

describe('ChangeSet · trusted host projection (synthetic menu fixture)', () => {
  it('replays from proposal to receipt; review and approval never mark a merge by themselves', async () => {
    const f = await fixture();
    const actions: Action[] = [f.lock, f.start, f.integrate, f.verify(f.delivery()), f.approve];
    const approved = replayChangeSet(f.proposal, JSON.parse(JSON.stringify(actions)), f.authenticated);
    expect(approved.phase).toBe('approved');
    expect(approved.receipt).toBeUndefined();
    expect(approved.bindings?.map(a => a.snapshot.stewardId)).toEqual(['menu', 'units']);
    expect(approved.contractDecision?.id).toBe('decision-lock');
    const merged = advance(approved, f.merge);
    expect(merged.phase).toBe('merged');
    expect(merged.receipt?.decisionId).toBe(merged.mergeDecision?.id);
    expect(advance(merged, { type: 'archive', reason: 'released' }).phase).toBe('archived');
    expect(() => advance(merged, f.merge)).toThrow();
  });

  it('freezes inputs deeply and ignores unrelated manifest writes', async () => {
    const f = await fixture();
    f.proposal.sourceTurns[0].turnId = 'changed';
    f.inspection.manifest.revision++;
    expect(advance(f.review, { type: 'inspect', inspection: f.inspection })).toBe(f.review);
    f.inspection.manifest.attempts[0].snapshot.contextDigest = sha('a');
    expect(f.review.proposal.sourceTurns[0].turnId).toBe('message-4');
    expect(f.review.bindings?.[0].snapshot.contextDigest).toBe(sha('c'));
    expect(Object.isFrozen(f.review.bindings?.[0].snapshot.contractVersions)).toBe(true);
  });

  it('requires distinct steward worktrees and matching active bindings', async () => {
    const f = await fixture();
    expect(() => advance(f.integrating, f.approve)).toThrow();
    expect(() => advance(f.review, f.merge)).toThrow();
    const [a, b] = f.inspection.manifest.attempts;
    b.targetIdentity = a.targetIdentity;
    expect(() => replayChangeSet(f.proposal, [f.lock, f.start])).toThrow('collision');
    expect(() => advance(f.proposed, f.start)).toThrow();
  });

  const drift: [string, (i: Inspection) => void][] = [
    ['contractRevision', i => i.manifest.contracts[0].revision++],
    ['project', i => { i.manifest.projectId = 'other'; }],
    ['sourceCommit', i => { i.head = candidateCommit; }],
    ['ownership', i => i.manifest.ownershipVersion++],
    ['policy', i => { i.manifest.attempts[1].snapshot.policyVersion = 'v2'; }],
    ['version', i => { i.manifest.attempts[0].snapshot.contractVersions['units.ts'] = '2'; }],
    ['attempt', i => { i.manifest.attempts[0].snapshot.attemptId += '-retry'; }],
    ['context', i => { i.manifest.attempts[0].snapshot.contextDigest = sha('f'); }],
    ['lease', i => { i.manifest.attempts[0].status = 'closed'; }],
    ['edited after validation', i => { i.manifest.attempts[0].writtenFiles['menu.ts'] = sha('a'); }],
  ];
  it.each(drift)('invalidates stale evidence on %s without deleting its provenance', async (_, change) => {
    const f = await fixture();
    change(f.inspection);
    const stale = advance(f.review, f.approve);
    expect(stale.phase).toBe('stale');
    expect(stale.staleReason).toBeTruthy();
    expect(stale.runs[0].id).toBe('run-1');
    expect(() => advance(stale, f.merge)).toThrow();
  });

  const malformed: [string, (run: DeliveryRun) => void][] = [
    ['foreign project', r => { r.projectId = 'other'; }],
    ['suite', r => { r.branches.real.suiteHash = sha('1'); }],
    ['conformance path', r => { r.branches.fake.suitePath = 'different.test.ts'; }],
    ['borrowed snapshot', r => { r.branches.real.snapshot = r.branches.fake.snapshot; }],
    ['unobserved reads', r => { r.branches.real.sourceAccess = 'verified'; }],
    ['self report', r => { Object.assign(r.checks.diff, { capturedBy: 'agent' }); }],
    ['mixed head', r => { r.checks.integration.headRevision = sourceCommit; }],
    ['duplicate record', r => { r.checks.typecheck.id = r.checks.integration.id; }],
    ['no diff digest', r => { delete r.checks.diff.contentHash; }],
    ['missing independent test', r => { Reflect.deleteProperty(r.checks, 'regression'); }],
  ];
  it.each(malformed)('rejects inconsistent evidence: %s', async (_, destroy) => {
    const f = await fixture(), run = f.delivery();
    destroy(run);
    expect(() => advance(f.integrating, f.verify(run), f.authenticated)).toThrow();
  });

  it('retains failed and unknown checks across a retry and cannot consume an earlier approval', async () => {
    const f = await fixture(), run = f.delivery();
    run.branches.fake.result.exitCode = 1;
    run.checks.stubsRemoved.status = 'unknown';
    run.checks.typecheck.status = 'failed';
    const blocked = advance(f.integrating, f.verify(run), f.authenticated);
    expect(blocked.phase).toBe('blocked');
    expect(blocked.failedChecks).toEqual(['fake', 'stubsRemoved', 'typecheck']);
    expect(() => advance(blocked, f.approve)).toThrow();
    const retry = advance(blocked, f.integrate);
    expect(() => advance(retry, f.verify(f.delivery()))).toThrow('reused run');
    const review = advance(retry, f.verify(f.delivery('run-2')), f.authenticated);
    expect(review.phase).toBe('review');
    expect(review.runs[0].checks.typecheck.status).toBe('failed');
    expect(() => advance(review, f.approve)).toThrow('human decision');
  });

  it('rejects a changed preimage even after human approval', async () => {
    const f = await fixture();
    const approved = advance(f.review, f.approve);
    f.inspection.manifest.attempts[1].writtenFiles['units.ts'] = sha('f');
    const stale = advance(approved, f.merge);
    expect(stale.phase).toBe('stale');
    expect(stale.receipt).toBeUndefined();
  });

  it('requires authorization for temporary cross-module reads', async () => {
    const f = await fixture(), run = f.delivery();
    const proof = run.branches.real;
    proof.isolation = 'host-file';
    proof.sourceAccess = 'verified';
    proof.readFiles = ['units.ts', 'menu.ts'];
    expect(() => advance(f.integrating, f.verify(run), f.authenticated)).toThrow('undeclared');
    proof.sourceAccess = 'temporary';
    expect(() => advance(f.integrating, f.verify(run), f.authenticated)).toThrow('approval');
    proof.transientReadDecisionId = 'read-grant';
    expect(advance(f.integrating, f.verify(run), f.authenticated).phase).toBe('review');
  });

  it('rejects cross-session, mismatched approver and substituted receipt', async () => {
    const f = await fixture();
    expect(() => advance(f.review, { ...f.approve, humanId: 'another' })).toThrow();
    expect(() => advance(f.review, { ...f.approve,
      decision: { ...f.approve.decision, sessionId: 'another' } })).toThrow();
    const approved = advance(f.review, f.approve);
    expect(() => advance(approved, { ...f.merge,
      receipt: { ...f.merge.receipt, candidateCommit: 'c'.repeat(40) } })).toThrow('receipt');
  });
});


it('shows scoped branch fingerprints only for the current working revision, never as delivery evidence', async () => {
  const f = await fixture();
  const working = replayChangeSet(f.proposal, [f.lock, f.start]);
  const capture: BranchCapture = { id: sha('e'), observation: {
    schema: 1, projectId, changeSetId, changeSetRevision: 1, sourceCommit,
    capturedBy: 'host', suiteHash: sha('c'), contractDigest: sha('b'),
    branches: f.inspection.manifest.attempts.map(a => ({
      snapshot: structuredClone(a.snapshot), worktree: a.worktree, targetIdentity: a.targetIdentity,
      command: 'git diff', observedFiles: { ...a.writtenFiles }, exitCode: 0, diffBytes: 300, diffHash: sha('a'),
    })),
  } };
  expect(visibleCapture(working, capture)).toBe(capture);
  expect(working.runs).toHaveLength(0);
  expect(visibleCapture(f.review, capture)).toBeUndefined();
  capture.observation.branches[1].snapshot.attemptId = 'changed attempt';
  expect(visibleCapture(working, capture)).toBeUndefined();
  capture.observation.branches[1].snapshot.attemptId = 'units-attempt';
  capture.observation.projectId = 'other';
  expect(visibleCapture(working, capture)).toBeUndefined();
});

describe('independent regression admission', () => {
  it('requires an authenticated report at replay, not a host label or a serialized token', async () => {
    const f = await fixture();
    const steps = [f.lock, f.start, f.integrate, f.verify(f.delivery())];
    const plain = replayChangeSet(f.proposal, steps, JSON.parse(JSON.stringify(f.authenticated)));
    expect(plain.failedChecks).toEqual(['regression-unverified']);
    expect(plain.phase).toBe('blocked');
    expect(plain.runs[0].regressionReceiptId).toBe(f.delivery().regressionReceiptId);
    expect(() => advance(plain, f.approve)).toThrow();
    expect(replayChangeSet(f.proposal, steps, f.authenticated).phase).toBe('review');
  });

  it('rejects absent or changed pins, self-signed reports, changed bytes and oversized envelopes', async () => {
    const f = await fixture();
    const body = JSON.stringify(regressionReport(f.integrating, f.delivery()));
    const signature = await sign(body);
    expect(await authenticateIndependentRegression(body, signature)).toMatchObject({ ok: false, reason: 'no-trust-policy' });
    expect(await authenticateIndependentRegression(body, signature, { ...policy, suiteHash: sha('1') }))
      .toMatchObject({ ok: false, reason: 'recipe-mismatch' });
    expect(await authenticateIndependentRegression(body, signature, { ...policy, runnerHash: sha('1') }))
      .toMatchObject({ ok: false, reason: 'recipe-mismatch' });
    const impostor = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    expect(await authenticateIndependentRegression(body, await sign(body, impostor), policy))
      .toMatchObject({ ok: false, reason: 'invalid-signature' });
    expect(await authenticateIndependentRegression(body + ' ', signature, policy))
      .toMatchObject({ ok: false, reason: 'invalid-signature' });
    expect(await authenticateIndependentRegression(body.repeat(100), signature, policy))
      .toMatchObject({ ok: false, reason: 'invalid-envelope' });
    expect(await authenticateIndependentRegression('{}', await sign('{}'), policy))
      .toMatchObject({ ok: false, reason: 'invalid-report' });
  });

  it.each([
    ['different evidence bytes', (r: IndependentRegressionReport) => { r.binding.evidenceHash = sha('1'); }, 'regression-scope'],
    ['different worktree', (r: IndependentRegressionReport) => { r.binding.candidateWorktree = 'foreign'; }, 'regression-scope'],
    ['different run', (r: IndependentRegressionReport) => { r.binding.runId = 'foreign'; }, 'regression-scope'],
    ['different human decision', (r: IndependentRegressionReport) => { r.binding.lockDecisionId = 'foreign'; }, 'regression-scope'],
    ['candidate moved', (r: IndependentRegressionReport) => { r.candidateAfter = sourceCommit; }, 'regression-scope'],
    ['dirty candidate', (r: IndependentRegressionReport) => { r.cleanAfter = false; }, 'regression-dirty-candidate'],
    ['zero tests', (r: IndependentRegressionReport) => { r.counts.passed = 0; }, 'regression-outcome'],
    ['skipped test', (r: IndependentRegressionReport) => { r.counts.skipped++; }, 'regression-outcome'],
    ['failed test', (r: IndependentRegressionReport) => { r.counts.failed++; }, 'regression-outcome'],
  ] as const)('blocks %s despite a valid signature', async (_, change, reason) => {
    const f = await fixture();
    const run = f.delivery();
    const report = regressionReport(f.integrating, run);
    change(report);
    const receipt = await authenticate(report);
    run.regressionReceiptId = receipt.id;
    const blocked = advance(f.integrating, f.verify(run), [receipt]);
    expect(blocked).toMatchObject({ phase: 'blocked', failedChecks: [reason] });
  });

  it('requires an external suite fingerprint distinct from conformance', async () => {
    const f = await fixture();
    const run = f.delivery();
    const pin = { ...policy, suiteHash: run.contractSuiteHash };
    const receipt = await authenticate(regressionReport(f.integrating, run, pin), pin);
    run.regressionReceiptId = receipt.id;
    expect(advance(f.integrating, f.verify(run), [receipt]).failedChecks).toEqual(['regression-not-independent']);
  });

  it.each([true, false])('retains measured fixed Clamp fixture output (pass=%s) without qualifying the fixture', async passes => {
    const f = await fixture();
    const run = f.delivery();
    const candidate = mkdtempSync(join(tmpdir(), 'slimemold-candidate-'));
    const verifier = mkdtempSync(join(tmpdir(), 'slimemold-verifier-'));
    const subject = join(candidate, 'subject.mjs');
    const harness = join(verifier, 'check.mjs');
    // Only known, developer-owned fixture constants are ever executed here.
    const script = [
      "import { pathToFileURL } from 'node:url';",
      'const { clamp } = await import(pathToFileURL(process.argv[2]));',
      'const hits = [clamp(-3) === 0, clamp(clamp(9)) === 9];',
      'const passed = hits.filter(Boolean).length, failed = hits.length - passed;',
      'console.log(JSON.stringify({ passed, failed, skipped: 0 }));',
      'process.exitCode = failed === 0 ? 0 : 1;',
    ].join('\n');
    try {
      writeFileSync(harness, script, { flag: 'wx' });
      writeFileSync(subject, passes ? 'export const clamp = n => Math.max(0, n);' : 'export const clamp = n => n;', { flag: 'wx' });
      const result = spawnSync(process.execPath, [harness, subject], {
        cwd: verifier, env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
        encoding: 'utf8', timeout: 3_000, maxBuffer: 16_384,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(passes ? 0 : 1);
      const hash = (s: string) => createHash('sha256').update(s).digest('hex');
      const counts = JSON.parse(result.stdout);
      expect(counts).toEqual({ passed: passes ? 2 : 1, failed: passes ? 0 : 1, skipped: 0 });
      const pin: IndependentVerifierPolicy = { ...policy, mode: 'fixture',
        suiteHash: hash(script), runnerHash: hash(script), command: 'Fixed external Clamp fixture' };
      Object.assign(run.checks.regression, {
        command: pin.command, status: passes ? 'passed' : 'failed', contentHash: hash(result.stdout), exitCode: result.status,
      });
      const report = { ...regressionReport(f.integrating, run, pin), counts, exitCode: result.status! };
      const receipt = await authenticate(report, pin);
      run.regressionReceiptId = receipt.id;
      const blocked = advance(f.integrating, f.verify(run), [receipt]);
      expect(blocked.phase).toBe('blocked');
      expect(blocked.failedChecks).toContain('regression-fixture');
      expect(blocked.runs[0].checks.regression.contentHash).toBe(hash(result.stdout));
      expect(blocked.runs[0].regressionReceiptId).toBe(receipt.id);
    } finally {
      rmSync(candidate, { recursive: true, force: true });
      rmSync(verifier, { recursive: true, force: true });
    }
  });
});
