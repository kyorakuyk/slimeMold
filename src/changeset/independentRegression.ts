import type { ChangeSet, DeliveryRun } from './model';
import { commit, digest, freezeCopy, same, text } from './invariants';

export interface IndependentVerifierPolicy {
  readonly verifierId: string;
  readonly suiteHash: string;
  readonly runnerHash: string;
  readonly testCount: number;
  readonly command: string;
  readonly mode: 'isolated' | 'fixture';
  readonly publicKeySpki: Uint8Array;
}

export interface IndependentRegressionReport {
  schema: 1;
  recipe: Pick<IndependentVerifierPolicy, 'mode' | 'verifierId' | 'suiteHash' | 'runnerHash' | 'testCount' | 'command'>;
  binding: ReturnType<typeof regressionBinding>;
  candidateBefore: string;
  candidateAfter: string;
  cleanBefore: boolean;
  cleanAfter: boolean;
  exitCode: number;
  counts: { passed: number; failed: number; skipped: number };
}

/** Trusted control-plane inputs, never chosen by the candidate. EvidenceHash
 * identifies the exact host-captured verifier output; it is not the suite hash. */
export function regressionBinding(state: ChangeSet, run: DeliveryRun) {
  return {
    projectId: run.projectId, changeSetId: run.changeSetId, revision: run.revision, runId: run.id,
    lockDecisionId: state.contractDecision?.id,
    baseCommit: state.proposal.contract.sourceCommit, candidateCommit: run.candidateCommit,
    candidateWorktree: run.candidateWorktree, contractSuiteHash: run.contractSuiteHash,
    evidenceId: run.checks.regression.id, evidenceHash: run.checks.regression.contentHash,
  };
}

const seal = Symbol('host-authenticated independent regression');
export type AuthenticatedRegression = {
  readonly [seal]: true;
  readonly id: string;
};
const reports = new WeakMap<AuthenticatedRegression, IndependentRegressionReport>();
export const regressionSignatureDomain = 'SlimeMold independent regression report v1\n';
type Verification =
  | { ok: true; receipt: AuthenticatedRegression }
  | { ok: false; reason: 'no-trust-policy' | 'invalid-envelope' | 'invalid-signature' | 'recipe-mismatch' | 'invalid-report' };

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function validReport(value: unknown): value is IndependentRegressionReport {
  if (!object(value) || value.schema !== 1 || !object(value.recipe) || !object(value.binding)
    || !object(value.counts) || !commit(value.candidateBefore as string) || !commit(value.candidateAfter as string)
    || typeof value.cleanBefore !== 'boolean' || typeof value.cleanAfter !== 'boolean'
    || !Number.isSafeInteger(value.exitCode)) return false;
  const b = value.binding;
  if (![b.projectId, b.changeSetId, b.runId, b.lockDecisionId, b.evidenceId, b.candidateWorktree].every(text)
    || !Number.isSafeInteger(b.revision) || Number(b.revision) <= 0
    || !commit(b.baseCommit as string) || !commit(b.candidateCommit as string)
    || !digest(b.contractSuiteHash as string) || !digest(b.evidenceHash as string)) return false;
  const { counts } = value;
  return Object.keys(counts).length === 3
    && ['passed', 'failed', 'skipped'].every(key => Number.isSafeInteger(counts[key]) && Number(counts[key]) >= 0);
}

/** The caller must source the pin from trusted app/host configuration outside
 * the tested project, not from IPC/rendered project data, a command output or
 * the report itself. The private key belongs only to the independent verifier.
 * A signature authenticates its observation; it cannot prove physical isolation.
 * There are no built-in keys or report issuers in application code. */
export async function authenticateIndependentRegression(
  body: string, signature: Uint8Array, policy?: IndependentVerifierPolicy,
): Promise<Verification> {
  const subtle = globalThis.crypto?.subtle;
  if (!policy || !subtle) return { ok: false, reason: 'no-trust-policy' };
  const recipe = {
    mode: policy.mode, verifierId: policy.verifierId, suiteHash: policy.suiteHash,
    runnerHash: policy.runnerHash, command: policy.command, testCount: policy.testCount,
  };
  if (!['isolated', 'fixture'].includes(recipe.mode) || !text(recipe.verifierId) || !text(recipe.command)
    || !digest(recipe.suiteHash) || !digest(recipe.runnerHash)
    || !Number.isSafeInteger(recipe.testCount) || recipe.testCount < 1
    || policy.publicKeySpki.byteLength > 256 || policy.publicKeySpki.byteLength === 0)
    return { ok: false, reason: 'no-trust-policy' };
  if (typeof body !== 'string' || body.length > 16_384 || signature.byteLength !== 64)
    return { ok: false, reason: 'invalid-envelope' };
  const bytes = new TextEncoder().encode(regressionSignatureDomain + body);
  if (bytes.byteLength > 16_384) return { ok: false, reason: 'invalid-envelope' };
  try {
    const key = await subtle.importKey('spki', new Uint8Array(policy.publicKeySpki), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    if (!await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, new Uint8Array(signature), bytes))
      return { ok: false, reason: 'invalid-signature' };
  } catch { return { ok: false, reason: 'invalid-signature' }; }
  let report: unknown;
  try { report = JSON.parse(body); }
  catch { return { ok: false, reason: 'invalid-report' }; }
  if (!validReport(report)) return { ok: false, reason: 'invalid-report' };
  if (!same(report.recipe, recipe)) return { ok: false, reason: 'recipe-mismatch' };
  const bytesHash = await subtle.digest('SHA-256', bytes);
  const id = Array.from(new Uint8Array(bytesHash), b => b.toString(16).padStart(2, '0')).join('');
  const receipt: AuthenticatedRegression = Object.freeze({ [seal]: true as const, id });
  reports.set(receipt, freezeCopy(report));
  return { ok: true, receipt };
}

export function regressionFailure(
  state: ChangeSet, run: DeliveryRun, authenticated: readonly AuthenticatedRegression[],
): string | undefined {
  const token = authenticated.find(item => item.id === run.regressionReceiptId);
  const report = token && reports.get(token);
  if (!report) return 'regression-unverified';
  const evidence = run.checks.regression;
  if (!same(report.binding, regressionBinding(state, run))
    || report.candidateBefore !== run.candidateCommit || report.candidateAfter !== run.candidateCommit
    || report.recipe.command !== evidence.command || report.exitCode !== evidence.exitCode)
    return 'regression-scope';
  if (report.recipe.suiteHash === run.contractSuiteHash) return 'regression-not-independent';
  if (!report.cleanBefore || !report.cleanAfter) return 'regression-dirty-candidate';
  if (report.recipe.mode === 'fixture') return 'regression-fixture';
  const { passed, failed, skipped } = report.counts;
  if (report.exitCode !== 0 || failed !== 0 || skipped !== 0 || passed !== report.recipe.testCount || evidence.status !== 'passed')
    return 'regression-outcome';
}

