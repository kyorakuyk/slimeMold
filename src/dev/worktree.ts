/**
 * H4 WorktreeManager（docs/H4_SELF_DEVELOPMENT_FOUNDATION.md §6）。
 *
 * 自举任务的隔离工作区：创建（带临时分支指向 HEAD）→ 保留到验收结束 → 人工确认后清理。
 * git 操作经注入的 DevGitRunner（Node 环境用 createNodeGitRunner 直接调系统 git；
 * Tauri 环境可注入复用 src/platform/git.ts 的 run_git 通道）。
 */
import type { CommandResult } from './node-run';
import { runCommand } from './node-run';
import { normalizeAbsolutePath, pathComparisonKey } from './path-utils';
import { inspectFailedWorktreeAdd } from './worktreeAddRecovery';
import { WORKER_IDENTITY_MAX_LENGTH } from '../domain/execution';

export interface DevGitRunner {
  git(args: string[], cwd: string): Promise<CommandResult>;
  /** Atomic host cleanup path used by Tauri after the JS proposal gate. */
  cleanupWorktree?(path: string, branch: string, branchRevision: string, cwd: string): Promise<CommandResult>;
}

/** Node/headless git runner：直接调系统 git。 */
export function createNodeGitRunner(): DevGitRunner {
  return { git: (args, cwd) => runCommand('git', args, cwd) };
}

export type WorktreeStatus = 'created' | 'cleaned' | 'orphaned' | 'registration-pending';

function branchStem(id: string): string {
  const stem = id
    .replace(/\\/g, '/')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96);
  return stem || 'worktree';
}

function isSafeBranchName(branch: string): boolean {
  const parts = branch.split('/');
  return (
    branch.length > 0
    && branch.length <= 240
    && /^[A-Za-z0-9._/-]+$/.test(branch)
    && !branch.startsWith('/')
    && !branch.endsWith('/')
    && !branch.includes('..')
    && parts.every((part) => part.length > 0 && part !== '.' && part !== '..' && !part.toLowerCase().endsWith('.lock'))
  );
}

function isObjectId(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
}

/** Rust/Tauri worktree registration uses the target basename as its branch identity. */
export function workerBranchForPath(path: string): string {
  const normalizedInput = path.replace(/\\/g, '/');
  const segments = normalizedInput.split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new Error(`Worker worktree path 无效：${path}`);
  }
  const basename = normalizedInput.replace(/\/+$/, '').split('/').pop() ?? '';
  if (
    !/^[A-Za-z0-9._-]+$/.test(basename)
    || basename.length > WORKER_IDENTITY_MAX_LENGTH
    || basename.startsWith('.')
    || basename.endsWith('.')
    || basename.includes('..')
    || basename.toLowerCase().endsWith('.lock')
  ) {
    throw new Error(`Worker worktree basename 无效：${path}`);
  }
  return `worker/${basename}`;
}

function isWorkerScopedTarget(baseRepoPath: string, path: string, branch: string): boolean {
  if (!branch.startsWith('worker/')) return true;
  try {
    const target = normalizeAbsolutePath(path);
    const root = normalizeAbsolutePath(`${normalizeAbsolutePath(baseRepoPath)}-workers`);
    const parent = target.slice(0, target.lastIndexOf('/')) || '/';
    return pathComparisonKey(parent) === pathComparisonKey(root) && workerBranchForPath(path) === branch;
  } catch {
    return false;
  }
}

export interface WorktreeInfo {
  id: string;
  /** worktree 绝对路径（Agent 可写区） */
  path: string;
  branch: string;
  baseRevision: string;
  /** Branch tip captured immediately before worktree removal; required for CAS branch retry. */
  branchRevision?: string;
  /** Host/runtime stable object identity captured at creation. */
  targetIdentity?: string;
  createdAt: string;
  status: WorktreeStatus;
}

export type WorktreePathVerifier = (path: string, mustExist: boolean) => Promise<boolean>;
export type WorktreeIdentityReader = (path: string, mustExist: boolean) => Promise<string | null>;

export class WorktreeManager {
  private infos = new Map<string, WorktreeInfo>();
  private cleanupReadbacks = new Map<string, NonNullable<CommandResult['cleanupReadback']>>();
  private lastCreateError: string | null = null;

  constructor(
    private readonly runner: DevGitRunner,
    private readonly baseRepoPath: string,
    private readonly ensureParentDirectory?: (path: string) => Promise<void>,
    private readonly verifyPathIdentity?: WorktreePathVerifier,
    private readonly readPathIdentity?: WorktreeIdentityReader,
  ) {}

  getBaseRepoPath(): string {
    return this.baseRepoPath;
  }

  getCleanupReadback(id: string): NonNullable<CommandResult['cleanupReadback']> | undefined {
    return this.cleanupReadbacks.get(id);
  }

  getByIdIncludingCleaned(id: string): WorktreeInfo | undefined {
    return this.infos.get(id);
  }

  getLastCreateError(): string | null {
    return this.lastCreateError;
  }

  /**
   * 创建 worktree：`git worktree add <path> -b <branch> HEAD`。
   * baseRepoPath 非 git 仓库或 git 不可用 → 返回 null（调用方应拒绝自举任务而非降级）。
   */
  async create(id: string, path: string, opts?: { branch?: string; signal?: AbortSignal }): Promise<WorktreeInfo | null> {
    this.lastCreateError = null;
    if (opts?.signal?.aborted) {
      this.lastCreateError = 'signal aborted';
      return null;
    }
    if (opts?.branch && !isWorkerScopedTarget(this.baseRepoPath, path, opts.branch)) {
      this.lastCreateError = `worker scope rejected: ${path}`;
      return null;
    }
    if (opts?.branch?.startsWith('worker/') && this.ensureParentDirectory) {
      const normalizedPath = normalizeAbsolutePath(path);
      const parent = normalizedPath.slice(0, normalizedPath.lastIndexOf('/')) || '/';
      try {
        await this.ensureParentDirectory(parent);
      } catch {
        // Git worktree add remains the final authority; a host mkdir probe may
        // be unavailable in older adapters, while Git still succeeds when the
        // parent already exists.
      }
    }
    if (this.verifyPathIdentity && !(await this.verifyPathIdentity(path, false))) {
      this.lastCreateError = `worktree target identity rejected: ${path}`;
      return null;
    }
    const rev = await this.runner.git(['rev-parse', 'HEAD'], this.baseRepoPath);
    if (rev.exitCode !== 0) {
      this.lastCreateError = `git rev-parse HEAD failed: ${rev.stderr.trim() || `exit ${rev.exitCode}`}`;
      return null;
    }
    if (opts?.signal?.aborted) {
      this.lastCreateError = 'signal aborted';
      return null;
    }
    const baseRevision = rev.stdout.trim();
    if (!baseRevision) {
      this.lastCreateError = 'git rev-parse HEAD returned an empty revision';
      return null;
    }
    const branch = opts?.branch ?? `dev-${branchStem(id)}-${Date.now().toString(36)}`;
    if (!isSafeBranchName(branch)) {
      this.lastCreateError = `unsafe branch: ${branch}`;
      return null;
    }
    let addArgs: string[] = ['worktree', 'add', '-q', path, '-b', branch, 'HEAD'];
    if (opts?.branch) {
      const ref = `refs/heads/${branch}`;
      const branchProbe = await this.runner.git(['show-ref', '--verify', ref], this.baseRepoPath);
      if (branchProbe.exitCode === 0 && branchProbe.stdout.trim()) {
        // An exact show-ref already proves this branch's object identity. Don't
        // ask the native host for a second, unscoped rev-parse by a short name.
        const [oid, actualRef, ...extra] = branchProbe.stdout.trim().split(/\s+/);
        if (branchProbe.unknownEffects || !isObjectId(oid) || oid !== baseRevision || actualRef !== ref || extra.length) {
          this.lastCreateError = `existing branch tip mismatch: ${branch}`;
          return null;
        }
        addArgs = ['worktree', 'add', '-q', path, branch];
      }
    }
    const add = await this.runner.git(addArgs, this.baseRepoPath);
    if (add.exitCode !== 0 || add.unknownEffects) {
      const detail = add.stderr.trim() || `exit ${add.exitCode}`;
      this.lastCreateError = `git ${addArgs.join(' ')} ${add.unknownEffects ? 'outcome unknown' : 'failed'}: ${detail}`;
      if (add.unknownEffects) {
        this.infos.set(id, {
          id,
          path,
          branch,
          baseRevision,
          createdAt: new Date().toISOString(),
          status: 'registration-pending',
        });
      } else {
        const readback = await inspectFailedWorktreeAdd(
          this.runner,
          this.baseRepoPath,
          path,
          branch,
          this.verifyPathIdentity,
        );
        if (readback.status !== 'none') {
          this.infos.set(id, {
            id,
            path,
            branch,
            baseRevision,
            ...(readback.branchRevision ? { branchRevision: readback.branchRevision } : {}),
            createdAt: new Date().toISOString(),
            status: readback.status,
          });
        }
      }
      return null;
    }
    const baseInfo: WorktreeInfo = {
      id,
      path,
      branch,
      baseRevision,
      createdAt: new Date().toISOString(),
      status: 'created',
    };
    this.infos.set(id, baseInfo);
    let targetIdentity: string | null | undefined;
    try {
      targetIdentity = this.readPathIdentity
        ? await this.readPathIdentity(path, true)
        : undefined;
    } catch (cause) {
      this.lastCreateError = `worktree target identity read failed: ${cause instanceof Error ? cause.message : String(cause)}`;
      return null;
    }
    const info: WorktreeInfo = {
      ...baseInfo,
      ...(targetIdentity ? { targetIdentity } : {}),
    };
    this.infos.set(id, info);
    if (this.readPathIdentity && !targetIdentity) {
      this.lastCreateError = `worktree target identity unavailable: ${path}`;
      const rolledBack = await this.cleanupCreated(info);
      if (rolledBack) this.forget(id);
      return null;
    }
    if (opts?.signal?.aborted) {
      const rolledBack = await this.cleanupCreated(info);
      if (rolledBack) this.forget(id);
      return null;
    }
    return info;
  }

  get(id: string): WorktreeInfo | undefined {
    return this.infos.get(id);
  }

  /** 按规范化后的 worktree 路径查找可收尾的登记（含 orphan branch lineage）。 */
  getByPath(path: string): WorktreeInfo | undefined {
    const normalized = pathComparisonKey(path);
    return [...this.infos.values()].find(
      (info) =>
        (info.status === 'created' || info.status === 'registration-pending' || info.status === 'orphaned') &&
        pathComparisonKey(info.path) === normalized,
    );
  }

  getByPathIncludingCleaned(path: string): WorktreeInfo | undefined {
    const normalized = pathComparisonKey(path);
    return [...this.infos.values()].find((info) => pathComparisonKey(info.path) === normalized);
  }

  /** Read the current branch tip for approval/CAS fingerprints. */
  async getBranchRevision(branch: string): Promise<string | null> {
    return this.readBranchRevision(branch);
  }

  /**
   * Restore either a live worktree or an orphaned branch lineage after process restart.
   * ProjectFile metadata is a hint; live worktrees require host git list verification,
   * while orphaned records require an exact branch-tip provenance read-back.
   */
  async restore(info: WorktreeInfo, opts: { signal?: AbortSignal } = {}): Promise<boolean> {
    if (opts.signal?.aborted) return false;
    if (!isSafeBranchName(info.branch)) return false;
    const path = normalizeAbsolutePath(info.path);
    const base = normalizeAbsolutePath(this.baseRepoPath);
    if (pathComparisonKey(path) === pathComparisonKey(base)) return false;
    if (!isWorkerScopedTarget(base, path, info.branch)) return false;
    if (this.verifyPathIdentity && info.status === 'created' && !(await this.verifyPathIdentity(path, true))) return false;
    if (this.readPathIdentity && info.status === 'created') {
      if (!info.targetIdentity) return false;
      const currentIdentity = await this.readPathIdentity(path, true);
      if (currentIdentity !== info.targetIdentity) return false;
    }

    if (info.status === 'orphaned') {
      if (!info.branchRevision) return false;
      const currentRevision = await this.readBranchRevision(info.branch);
      if (opts.signal?.aborted || currentRevision !== info.branchRevision) return false;
      this.infos.set(info.id, { ...info, path, status: 'orphaned' });
      return true;
    }
    if (info.status === 'registration-pending') {
      this.infos.set(info.id, { ...info, path, status: 'registration-pending' });
      return true;
    }
    if (info.status !== 'created') return false;

    const existing = this.infos.get(info.id);
    if (existing) return pathComparisonKey(existing.path) === pathComparisonKey(path) && existing.status === 'created';
    const pathConflict = this.list().find(
      (item) => item.status === 'created' && pathComparisonKey(item.path) === pathComparisonKey(path),
    );
    if (pathConflict) return false;

    const listed = await this.runner.git(['worktree', 'list', '--porcelain'], this.baseRepoPath);
    if (listed.exitCode !== 0) return false;
    if (opts.signal?.aborted) return false;
    const blocks = listed.stdout.split(/\n\s*\n/);
    const live = blocks.some((block) => {
      const lines = block.split('\n').map((line) => line.trim());
      const worktreeLine = lines.find((line) => line.startsWith('worktree '));
      const branchLine = lines.find((line) => line.startsWith('branch '));
      return (
        !!worktreeLine &&
        pathComparisonKey(worktreeLine.slice('worktree '.length)) === pathComparisonKey(path) &&
        branchLine === `branch refs/heads/${info.branch}`
      );
    });
    if (!live) return false;

    this.infos.set(info.id, { ...info, path, status: 'created' });
    return true;
  }

  list(): WorktreeInfo[] {
    return [...this.infos.values()];
  }

  /**
   * 路径是否为已登记且未清理的 worktree。
   * 统一经 path.resolve 规范化比较（解析 . / ..、Windows 分隔符）——审计修复：
   * 避免不同路径表示导致合法 worktree 被拒，或折返路径（worktree2/../worktree）绕过。
   */
  isTracked(path: string): boolean {
    const p = pathComparisonKey(path);
    return [...this.infos.values()].some(
      (i) => i.status === 'created' && pathComparisonKey(i.path) === p,
    );
  }

  isTrackedOrChild(path: string): boolean {
    const p = pathComparisonKey(path);
    return [...this.infos.values()].some((i) => {
      if (i.status !== 'created') return false;
      const root = pathComparisonKey(i.path);
      return p === root || p.startsWith(`${root}/`);
    });
  }

  async verifyCwd(path: string): Promise<boolean> {
    const { realpath } = await import('node:fs/promises');
    let candidate: string;
    try {
      candidate = await realpath(path);
    } catch {
      return false;
    }
    const candidateKey = pathComparisonKey(candidate);
    for (const info of this.infos.values()) {
      if (info.status !== 'created') continue;
      let root: string;
      try {
        root = await realpath(info.path);
      } catch {
        continue;
      }
      const rootKey = pathComparisonKey(root);
      if (candidateKey === rootKey || candidateKey.startsWith(`${rootKey}/`)) return true;
    }
    return false;
  }

  forget(id: string): void {
    this.infos.delete(id);
  }

  /** Attach the host-owned stable target identity returned by native registration. */
  bindTargetIdentity(id: string, targetIdentity: string): WorktreeInfo | undefined {
    const normalized = targetIdentity.trim();
    const info = this.infos.get(id);
    if (!info || !normalized) return info;
    const updated = { ...info, targetIdentity: normalized };
    this.infos.set(id, updated);
    return updated;
  }

  markRegistrationPending(id: string): void {
    const info = this.infos.get(id);
    if (info?.status === 'cleaned') this.infos.set(id, { ...info, status: 'registration-pending' });
  }

  markCleaned(id: string): void {
    const info = this.infos.get(id);
    if (info?.status === 'registration-pending') this.infos.set(id, { ...info, status: 'cleaned' });
  }

  /** P0 审计：cwd 必须属于已登记 worktree，否则抛错（防指向主仓库/任意目录绕过）。 */
  assertTracked(path: string): void {
    if (!this.isTracked(path)) {
      throw new Error(`工作目录不属于任何已登记的 worktree：${path}`);
    }
  }

  /** worktree 是否还有未提交改动（tracked diff 或 untracked 文件）。 */
  async hasUncommittedChanges(id: string): Promise<boolean> {
    const info = this.infos.get(id);
    if (!info || info.status === 'cleaned') return false;
    const [diffQ, untracked] = await Promise.all([
      this.runner.git(['diff', '--quiet', 'HEAD'], info.path),
      this.runner.git(['ls-files', '--others', '--exclude-standard'], info.path),
    ]);
    return diffQ.exitCode !== 0 || untracked.stdout.trim().length > 0;
  }

  private async readBranchRevision(branch: string): Promise<string | null> {
    if (!isSafeBranchName(branch)) return null;
    try {
      const result = await this.runner.git(
        ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`],
        this.baseRepoPath,
      );
      const revision = result.stdout.trim();
      return result.exitCode === 0 && isObjectId(revision) ? revision : null;
    } catch {
      return null;
    }
  }

  private async deleteBranchAtRevision(branch: string, revision: string): Promise<boolean> {
    if (!isSafeBranchName(branch) || !isObjectId(revision)) return false;
    try {
      const result = await this.runner.git(
        ['update-ref', '-d', `refs/heads/${branch}`, revision],
        this.baseRepoPath,
      );
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  private async cleanupCreated(
    info: WorktreeInfo,
    signal?: AbortSignal,
    expectedBranchRevision?: string,
  ): Promise<boolean> {
    if (signal?.aborted) return false;
    const branchRevision = expectedBranchRevision ?? await this.readBranchRevision(info.branch);
    if (!branchRevision) return false;
    if (expectedBranchRevision && await this.readBranchRevision(info.branch) !== expectedBranchRevision) return false;
    if (signal?.aborted) return false;
    if (this.readPathIdentity) {
      const currentIdentity = await this.readPathIdentity(info.path, true);
      if (info.targetIdentity ? currentIdentity !== info.targetIdentity : currentIdentity !== null) return false;
    } else if (this.verifyPathIdentity && !(await this.verifyPathIdentity(info.path, true))) return false;
    if (expectedBranchRevision && this.runner.cleanupWorktree) {
      const cleanup = await this.runner.cleanupWorktree(
        info.path,
        info.branch,
        expectedBranchRevision,
        this.baseRepoPath,
      );
      if (cleanup.exitCode !== 0) {
        this.infos.set(info.id, { ...info, branchRevision, status: 'orphaned' });
        return false;
      }
      if (cleanup.cleanupReadback) this.cleanupReadbacks.set(info.id, cleanup.cleanupReadback);
      this.infos.set(info.id, { ...info, branchRevision, status: 'cleaned' });
      return true;
    }
    let rm: CommandResult;
    try {
      rm = await this.runner.git(['worktree', 'remove', '--force', info.path], this.baseRepoPath);
    } catch {
      return false;
    }
    if (rm.exitCode !== 0) return false;
    if (this.readPathIdentity && await this.readPathIdentity(info.path, true) !== null) {
      this.infos.set(info.id, { ...info, branchRevision, status: 'orphaned' });
      return false;
    }
    if (!(await this.deleteBranchAtRevision(info.branch, branchRevision))) {
      this.infos.set(info.id, { ...info, branchRevision, status: 'orphaned' });
      return false;
    }
    this.infos.set(info.id, { ...info, branchRevision, status: 'cleaned' });
    return true;
  }

  /**
   * 清理 worktree 并删除临时分支。
   * 确认门（审计修复）：必须显式传入 { confirm: true }（由上层在人工验收后调用）——
   * `git worktree remove --force` 会丢弃未提交改动，未确认一律拒绝清理（返回 false）。
   * 失败返回 false（保留现场供回放）。
   */
  async cleanup(
    id: string,
    opts: { confirm?: boolean; signal?: AbortSignal; branchRevision?: string } = {},
  ): Promise<boolean> {
    const info = this.infos.get(id);
    if (!info || info.status === 'cleaned') return false;
    if (!opts.confirm) return false; // 确认门：未确认拒绝清理（防误删未提交改动）
    if (opts.signal?.aborted) return false;
    if (info.status === 'registration-pending') {
      return Boolean(info.targetIdentity?.trim() && info.branchRevision?.trim());
    }
    if (info.status === 'orphaned') {
      if (!info.branchRevision) return false;
      if (opts.branchRevision !== info.branchRevision) return false;
      if (opts.signal?.aborted) return false;
      const currentRevision = await this.readBranchRevision(info.branch);
      if (opts.signal?.aborted) return false;
      if (currentRevision !== info.branchRevision) return false;
      if (this.readPathIdentity) {
        const currentIdentity = await this.readPathIdentity(info.path, true);
        if (info.targetIdentity ? currentIdentity !== info.targetIdentity : currentIdentity !== null) return false;
      } else if (this.verifyPathIdentity && !(await this.verifyPathIdentity(info.path, true))) return false;
      if (this.runner.cleanupWorktree) {
        const cleanup = await this.runner.cleanupWorktree(
          info.path,
          info.branch,
          info.branchRevision,
          this.baseRepoPath,
        );
        if (cleanup.exitCode !== 0) return false;
        if (cleanup.cleanupReadback) this.cleanupReadbacks.set(id, cleanup.cleanupReadback);
        this.infos.set(id, { ...info, status: 'cleaned' });
        return true;
      }
      if (!(await this.deleteBranchAtRevision(info.branch, info.branchRevision))) return false;
      this.infos.set(id, { ...info, status: 'cleaned' });
      return true;
    }
    // remove 已经发生后必须完成分支收尾，不能因取消留下假 created 状态。
    return this.cleanupCreated(info, opts.signal, opts.branchRevision);
  }
}
