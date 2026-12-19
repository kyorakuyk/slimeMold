import { invoke } from '@tauri-apps/api/core';
import { ensureGuiDevSession, getDevGuiError, getDevGuiStatus } from '../dev/gui';
import { getDevSession, type DevSession } from '../dev/session';
import { pathComparisonKeyWeb } from '../dev/path-utils';
import { useWorkflowStore } from '../store/workflowStore';

export type Assignment =
  | { kind: 'human'; userId: string }
  | { kind: 'agent'; profileId: string }
  | { kind: 'assisted'; userId: string; profileId: string };
export type Steward = { id: string; files: string[]; responsibility: string; assignment: Assignment };
export type InterfaceNeed = {
  requester: string; owner: string; file: string; version: string; signature: string;
  invariants: string; conformanceTest: string; compatibility: string; updateReason: string;
};
export type ExecutionSnapshot = {
  projectId: string; changeSetId: string; changeSetRevision: number; stewardId: string;
  ownershipVersion: number; contractVersions: Record<string, string>; sourceCommit: string;
  contextDigest: string; policyVersion: string; taskExecutionId: string; attemptId: string;
};
export type Contract = {
  id: string; sourceCommit: string; revision: number; need: InterfaceNeed;
  status: 'requested' | 'active' | 'stale' | 'closed';
};
export type Attempt = {
  snapshot: ExecutionSnapshot; worktree: string; targetIdentity: string; leases: string[];
  status: 'active' | 'stale' | 'closed'; readFiles: string[]; writtenFiles: Record<string, string>;
};
export type Manifest = {
  schema: 1; projectId: string; revision: number; ownershipVersion: number;
  stewards: Steward[]; contracts: Contract[]; attempts: Attempt[];
};
export type Source = { file: string; digest: string; content: string };
export type BranchCapture = {
  id: string;
  observation: {
    schema: 1; projectId: string; changeSetId: string; changeSetRevision: number; sourceCommit: string;
    capturedBy: 'host'; suiteHash: string; contractDigest: string;
    branches: {
      snapshot: ExecutionSnapshot; worktree: string; targetIdentity: string; command: string;
      observedFiles: Record<string, string>; exitCode: number; diffBytes: number; diffHash: string;
    }[];
  };
};
export type IntegrationTargetObservation = {
  projectId: string; changeSetId: string; changeSetRevision: number; sourceCommit: string;
  worktree: string; targetIdentity: string; status: 'identity-only';
  nativeConfirmation?: { purpose: 'inspection-only'; scopeDigest: string };
};
export type Reply = {
  capture?: BranchCapture; integrationTarget?: IntegrationTargetObservation;
  manifest: Manifest; source: Source | null; head: string; issues: string[];
};
type Action =
  | { kind: 'load' | 'inspect' }
  | { kind: 'register'; steward: Steward }
  | { kind: 'request'; need: InterfaceNeed }
  | { kind: 'bind' | 'close' | 'capture' | 'inspectIntegrationTarget' | 'confirmIntegrationTargetInspection'; contractId: string }
  | { kind: 'read'; attemptId: string; file: string }
  | { kind: 'write'; attemptId: string; file: string; expectedDigest: string; content: string };

function current(projectId: string, path: string) {
  const store = useWorkflowStore.getState();
  if (projectId !== store.projectId || path !== store.projectPath) throw new Error('M2: project changed');
}

async function invokeStewardReply(generation: number, projectId: string, revision: number, action: unknown) {
  const result = await invoke<Reply>('dev_steward', { generation, projectId, revision, action });
  if (result.manifest.projectId !== projectId || result.manifest.schema !== 1) throw new Error('M2: unexpected host response');
  return result;
}

export type StewardshipReadback = Pick<Manifest, 'projectId' | 'revision' | 'ownershipVersion'> & {
  stewards: { id: string; files: readonly string[]; kind: Assignment['kind'] }[];
};

/** Use only the existing desktop session. An observer must not open or register one. */
export async function readObservedStewardship(projectId: string, path: string): Promise<StewardshipReadback> {
  current(projectId, path);
  const session = getDevSession(), generation = session?.hostGeneration;
  if (getDevGuiStatus() !== 'ready' || !session || !generation
    || pathComparisonKeyWeb(session.manager.getBaseRepoPath()) !== pathComparisonKeyWeb(path)) {
    throw new Error('M2: no matching active host session');
  }
  let switched = false;
  const stop = useWorkflowStore.subscribe((state) => {
    switched ||= state.projectId !== projectId || state.projectPath !== path;
  });
  try {
    const { manifest } = await invokeStewardReply(generation, projectId, 0, { kind: 'load' });
    current(projectId, path);
    if (switched || getDevSession() !== session || getDevGuiStatus() !== 'ready') throw new Error('M2: project changed');
    return {
      projectId: manifest.projectId, revision: manifest.revision, ownershipVersion: manifest.ownershipVersion,
      stewards: manifest.stewards.map(({ id, files, assignment }) => ({ id, files, kind: assignment.kind })),
    };
  } finally { stop(); }
}
export function treePath(base: string, name: string) {
  if (!/^sm-v3-[a-f0-9]{32}-[01]$/.test(name)) throw new Error('M2: invalid worktree id');
  return base.replace(/[\\/]+$/, '') + '-workers/' + name;
}

async function restore(session: DevSession, attempt: Attempt, guard: () => void) {
  const manager = session.manager;
  const id = attempt.worktree;
  const path = treePath(manager.getBaseRepoPath(), id);
  guard();
  if (!manager.get(id) && !await manager.restore({
    id, path, branch: 'worker/' + id, baseRevision: attempt.snapshot.sourceCommit,
    targetIdentity: attempt.targetIdentity, status: 'created', createdAt: '',
  })) throw new Error('M2: could not restore ' + id);
}

export async function stewardCommand(projectId: string, path: string, previous: Reply | null, action: Action) {
  const guard = () => current(projectId, path);
  guard();
  const session = await ensureGuiDevSession(path);
  guard();
  if (!session?.hostGeneration || pathComparisonKeyWeb(session.manager.getBaseRepoPath()) !== pathComparisonKeyWeb(path))
    throw new Error(getDevGuiError() || 'M2: open a Git project first');
  const run = async (payload: unknown) => {
    guard();
    const result = await invokeStewardReply(session.hostGeneration!, projectId, previous?.manifest.revision ?? 0, payload);
    guard();
    return result;
  };
  if (action.kind === 'bind') {
    const contract = previous?.manifest.contracts.find((c) => c.id === action.contractId && c.status === 'requested');
    if (!contract) throw new Error('M2: contract not pending');
    const fresh = await run({ kind: 'load' });
    if (fresh.manifest.revision !== previous?.manifest.revision || fresh.head !== contract.sourceCommit)
      throw new Error('M2: refresh the contract before allocation');
    const owners = [contract.need.requester, contract.need.owner];
    if (fresh.manifest.attempts.some((a) => a.status === 'active' && owners.includes(a.snapshot.stewardId)))
      throw new Error('M2: owner already has an active file lease');
    const manager = session.manager;
    const trees = [0, 1].map((i) => 'sm-v3-' + contract.id + '-' + i);
    // Keep incomplete allocations visible for recovery. Never destroy a user's
    // working directory as an implicit rollback of a lost IPC reply.
    for (const id of trees) {
      guard();
      const target = treePath(path, id);
      const info = manager.get(id) ?? await manager.create(id, target, { branch: 'worker/' + id });
      if (info?.status !== 'created' || info.baseRevision !== contract.sourceCommit)
        throw new Error('M2: ' + (manager.getLastCreateError() ?? 'worktree not at contract commit') + ' · ' + trees.map((n) => treePath(path, n)).join(' · '));
    }
    return run({ ...action, trees });
  }
  if (action.kind === 'read' || action.kind === 'write' || action.kind === 'inspect' || action.kind === 'capture') {
    for (const a of previous?.manifest.attempts ?? []) {
      if (a.status !== 'active' || ('attemptId' in action && action.attemptId !== a.snapshot.attemptId)) continue;
      if (action.kind === 'capture' && a.snapshot.changeSetId !== action.contractId) continue;
      await restore(session, a, guard);
    }
  }
  return run(action);
}
