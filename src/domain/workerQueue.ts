import {
  appendDomainEvent,
  type DomainEvent,
  type RunProjectionStatus,
  type SideEffectRecord,
  type TaskProjectionStatus,
} from './contracts';
import type { ProjectTask, ProjectTaskGraph } from '../projectControl/types';
import { createContextPack, type ContextPack, type FeedbackRequest } from '../projectControl/protocol';
import { normalizeWorkerSuccessProvenance, workerRunSuccessIsValid } from './workerSuccess';
import {
  createAttemptId,
  createTaskExecutionId,
  parseAttemptId,
  type AttemptId,
  type TaskExecutionId,
} from './execution';

export interface WorkerWorktreeAssignment {
  worktreeId: string;
  path: string;
  branch: string;
  baseRevision: string;
  branchRevision?: string;
  targetIdentity?: string;
}

export interface WorkerAllocationRepairFact {
  taskId: string;
  attempt: number;
  taskExecutionId: TaskExecutionId;
  attemptId: AttemptId;
  assignment: WorkerWorktreeAssignment;
  worktreeStatus: 'orphaned' | 'registration-pending';
  reason: string;
}

export interface WorkerDependencyArtifact {
  taskId: string;
  attempt: number;
  worktreeId?: string;
  path: string;
  branch?: string;
  baseRevision?: string;
  branchRevision?: string;
}

export interface WorkerWorktreeAllocator {
  allocate(input: {
    projectId: string;
    runId: string;
    task: ProjectTask;
    attempt: number;
    taskExecutionId: TaskExecutionId;
    attemptId: AttemptId;
    signal?: AbortSignal;
  }): Promise<WorkerWorktreeAssignment>;
  /** Best-effort rollback for an allocation that lost its dispatch fence before execution. */
  release?(assignment: WorkerWorktreeAssignment, signal?: AbortSignal): Promise<void>;
}

export interface WorkerTaskLease {
  projectId: string;
  runId: string;
  orchestrationId?: string;
  task: ProjectTask;
  assignment: WorkerWorktreeAssignment;
  attempt: number;
  taskExecutionId: TaskExecutionId;
  attemptId: AttemptId;
  contextPack?: ContextPack;
  /** Read-only references to successful dependency worktrees. */
  dependencyArtifacts?: readonly WorkerDependencyArtifact[];
}

export interface WorkerExecutionResult {
  status: 'succeeded' | 'failed' | 'waiting-feedback';
  error?: string;
  feedbackRequest?: FeedbackRequest;
  evidenceIds?: string[];
  acceptanceId?: string;
}

export interface WorkerExecutor {
  execute(lease: WorkerTaskLease, options?: { signal?: AbortSignal }): Promise<WorkerExecutionResult>;
}

export interface WorkerSideEffectClaim {
  record: SideEffectRecord;
  claimed: boolean;
}

/** Host-owned receipt boundary around a Worker execution side effect. */
export interface WorkerSideEffectRecorder {
  start(lease: WorkerTaskLease): Promise<SideEffectRecord>;
  claim?(lease: WorkerTaskLease): Promise<WorkerSideEffectClaim>;
  complete(record: SideEffectRecord, result: WorkerExecutionResult): Promise<SideEffectRecord>;
  markUnknown?(record: SideEffectRecord, reason: string): Promise<SideEffectRecord>;
}

export type WorkerWorktreeStatus = 'created' | 'cleaned' | 'orphaned' | 'registration-pending';

export interface WorkerQueueTask {
  taskId: string;
  /** Host Acceptance stage expected for this task; defaults to taskId. */
  acceptanceStageId?: string;
  /** Version of the TaskDefinition used to derive side-effect inputHash. */
  taskDefinitionVersion?: 1;
  /** Stable identity of this task definition within the current Run. */
  taskExecutionId?: TaskExecutionId;
  status: TaskProjectionStatus;
  attempt: number;
  /** Retry attempt reserved by recovery before the next claim. */
  pendingAttempt?: number;
  currentAttemptId?: AttemptId;
  worktreeId?: string;
  worktreePath?: string;
  branch?: string;
  baseRevision?: string;
  /** Host-owned stable identity used to rebind the live worktree after restart. */
  targetIdentity?: string;
  worktreeStatus?: WorkerWorktreeStatus;
  branchRevision?: string;
  cleanupStateSignature?: string;
  evidenceIds: string[];
  contextPackId?: string;
  contextPackVersion?: number;
  feedbackId?: string;
  acceptanceId?: string;
  cleanupStatus?: 'cleaned';
  cleanupReceiptId?: string;
  error?: string;
  updatedAt: string;
}

export interface WorkerRunQueueState {
  version: 1;
  projectId: string;
  runId: string;
  orchestrationId?: string;
  taskGraphId: string;
  taskGraphVersion: number;
  status: RunProjectionStatus;
  createdAt: string;
  updatedAt: string;
  tasks: Record<string, WorkerQueueTask>;
}

export interface CreateWorkerRunQueueInput {
  projectId: string;
  runId: string;
  orchestrationId?: string;
  taskGraph: ProjectTaskGraph;
  contextPacks?: readonly ContextPack[];
  requireContextPack?: boolean;
  now: string;
}

export interface RestoreWorkerRunQueueInput {
  taskGraph: ProjectTaskGraph;
  state: WorkerRunQueueState;
  contextPacks?: readonly ContextPack[];
  requireContextPack?: boolean;
}

export interface RunWorkerQueueOptions {
  allocator: WorkerWorktreeAllocator;
  executor: WorkerExecutor;
  /** 并发 worker 数；缺省为所有当前可运行任务。 */
  concurrency?: number;
  /** 把派发和每个已观察的任务结果按顺序交给持久层。 */
  onTransition?: (update: { state: WorkerRunQueueState; events: DomainEvent[] }) => Promise<void> | void;
  /** 执行前后记录 Worker side-effect receipt。 */
  sideEffects?: WorkerSideEffectRecorder;
  /** 在分配 worktree 和开始 Worker 外部副作用前重新核对 dispatch fence。 */
  assertBeforeExternalWork?: (state: WorkerRunQueueState) => Promise<void> | void;
  signal?: AbortSignal;
}

export class WorkerDispatchFenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerDispatchFenceError';
  }
}

export class WorkerAllocationRepairRequiredError extends Error {
  constructor(message: string, readonly allocation: WorkerAllocationRepairFact) {
    super(message);
    this.name = 'WorkerAllocationRepairRequiredError';
  }
}

interface WorkerTaskQueueCheckpoint {
  state: WorkerRunQueueState;
  events: DomainEvent[];
  eventHistory: DomainEvent[];
  nextSequence: number;
  aggregateVersions: Array<[string, number]>;
  runStartedEmitted: boolean;
}

function requiredText(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${field} 不能为空`);
  return normalized;
}

function workerPathKey(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//')
    ? normalized.toLowerCase()
    : normalized;
}

export function resolveWorkerAcceptanceStageId(
  taskId: string,
  acceptanceStageId?: string,
): string | undefined {
  const fallback = taskId.trim();
  if (!fallback) return undefined;
  if (acceptanceStageId === undefined) return fallback;
  const normalized = acceptanceStageId.trim();
  return normalized || undefined;
}

function cloneTask(task: ProjectTask): ProjectTask {
  return {
    ...task,
    scope: [...task.scope],
    dependsOn: [...task.dependsOn],
    acceptanceCriteria: [...task.acceptanceCriteria],
  };
}

function cloneContextPack(pack: ContextPack): ContextPack {
  return createContextPack(pack);
}

function contextPackMap(
  projectId: string,
  runId: string,
  taskGraph: ProjectTaskGraph,
  packs: readonly ContextPack[],
): ReadonlyMap<string, ContextPack> {
  const byTask = new Map<string, ContextPack>();
  for (const pack of packs) {
    const normalized = cloneContextPack(pack);
    if (normalized.projectId !== projectId) {
      throw new Error(`ContextPack 不属于当前 project：${normalized.contextPackId}`);
    }
    if (!taskGraph.tasks.some((task) => task.id === normalized.taskId)) {
      throw new Error(`ContextPack 绑定了不存在的 Task：${normalized.taskId}`);
    }
    const expectedTaskExecutionId = createTaskExecutionId(runId, normalized.taskId);
    if (normalized.taskExecutionId !== expectedTaskExecutionId) {
      throw new Error(`ContextPack 与 run/task execution lineage 不一致：${normalized.contextPackId}`);
    }
    const parsedAttempt = parseAttemptId(normalized.attemptId);
    if (parsedAttempt.taskExecutionId !== expectedTaskExecutionId) {
      throw new Error(`ContextPack 与 task execution/attempt 不一致：${normalized.contextPackId}`);
    }
    if (byTask.has(normalized.taskId)) {
      throw new Error(`同一 Task 不能绑定多个 ContextPack：${normalized.taskId}`);
    }
    byTask.set(normalized.taskId, normalized);
  }
  return byTask;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error('Worker queue 已取消');
  error.name = 'AbortError';
  throw error;
}

function taskState(
  taskId: string,
  runId: string,
  now: string,
  taskDefinitionVersion: 1,
  acceptanceStageId?: string,
  contextPack?: ContextPack,
): WorkerQueueTask {
  return {
    taskId,
    ...(acceptanceStageId === undefined ? {} : { acceptanceStageId }),
    taskDefinitionVersion,
    ...(contextPack ? {
      contextPackId: contextPack.contextPackId,
      contextPackVersion: contextPack.contextVersion,
    } : {}),
    taskExecutionId: createTaskExecutionId(runId, taskId),
    status: 'queued',
    attempt: 0,
    evidenceIds: [],
    updatedAt: now,
  };
}

function cloneQueueTask(task: WorkerQueueTask): WorkerQueueTask {
  return { ...task, evidenceIds: [...task.evidenceIds] };
}

function normalizeQueueTask(
  task: WorkerQueueTask,
  runId: string,
): WorkerQueueTask {
  const expected = createTaskExecutionId(runId, task.taskId);
  const acceptanceStageId = resolveWorkerAcceptanceStageId(task.taskId, task.acceptanceStageId);
  if (!acceptanceStageId) {
    throw new Error(`Worker Task acceptanceStageId 无效：${task.taskId}`);
  }
  if (!['queued', 'running', 'waiting-feedback', 'succeeded', 'failed', 'blocked', 'cancelled'].includes(task.status)) {
    throw new Error(`Worker Task status 无效：${task.taskId}`);
  }
  if (task.taskExecutionId && task.taskExecutionId !== expected) {
    throw new Error(`Worker Task lineage 与 Run/task 不一致：${task.taskId}`);
  }
  if (!Number.isSafeInteger(task.attempt) || task.attempt < 0) {
    throw new Error(`Worker Task 的 attempt 无效：${task.taskId}`);
  }
  if ((task.status === 'running' || task.status === 'waiting-feedback' || task.status === 'succeeded' || task.status === 'failed')
    && task.attempt < 1) {
    throw new Error(`Worker Task 的 attempt 无效：${task.taskId}`);
  }
  if (task.status === 'waiting-feedback' && !task.feedbackId?.trim()) {
    throw new Error(`waiting-feedback Worker Task 缺少 feedbackId：${task.taskId}`);
  }
  if (task.status !== 'waiting-feedback' && task.feedbackId !== undefined) {
    throw new Error(`非 waiting-feedback Worker Task 不能携带 feedbackId：${task.taskId}`);
  }
  if (task.worktreeStatus !== undefined
    && !['created', 'cleaned', 'orphaned', 'registration-pending'].includes(task.worktreeStatus)) {
    throw new Error(`Worker Task worktreeStatus 无效：${task.taskId}`);
  }
  if ((task.worktreeStatus === 'orphaned' || task.worktreeStatus === 'registration-pending')
    && !task.branchRevision?.trim()) {
    throw new Error(`Worker Task ${task.worktreeStatus} 缺少 branchRevision：${task.taskId}`);
  }
  const hasWorktreeAssignment = [task.worktreeId, task.worktreePath, task.branch, task.baseRevision]
    .every((value) => typeof value === 'string' && value.trim().length > 0);
  const hasAnyWorktreeAssignment = [task.worktreeId, task.worktreePath, task.branch, task.baseRevision]
    .some((value) => value !== undefined);
  if (task.worktreeStatus !== undefined
    && ['created', 'orphaned', 'registration-pending'].includes(task.worktreeStatus)
    && !hasWorktreeAssignment) {
    throw new Error(`Worker Task ${task.worktreeStatus} 缺少完整 worktree assignment：${task.taskId}`);
  }
  if (task.worktreeStatus === undefined && hasAnyWorktreeAssignment && !hasWorktreeAssignment) {
    throw new Error(`Worker Task worktree assignment 不完整：${task.taskId}`);
  }
  if (task.cleanupStatus !== undefined) {
    if (task.cleanupStatus !== 'cleaned') {
      throw new Error(`Worker Task cleanupStatus 无效：${task.taskId}`);
    }
    if (task.status !== 'succeeded' || task.worktreeStatus !== 'cleaned' || !task.cleanupReceiptId?.trim()) {
      throw new Error(`Worker Task cleaned 状态缺少 cleanup receipt：${task.taskId}`);
    }
  }
  if (task.worktreeStatus === 'cleaned' && task.cleanupStatus !== 'cleaned') {
    throw new Error(`Worker Task cleaned 状态缺少 cleanup receipt：${task.taskId}`);
  }
  let normalizedSuccess: ReturnType<typeof normalizeWorkerSuccessProvenance> | undefined;
  if (task.status === 'succeeded') {
    normalizedSuccess = normalizeWorkerSuccessProvenance(task.evidenceIds, task.acceptanceId);
  }
  if (task.pendingAttempt !== undefined) {
    if (!Number.isSafeInteger(task.pendingAttempt) || task.pendingAttempt !== task.attempt + 1 || task.status !== 'queued') {
      throw new Error(`Worker Task pendingAttempt 无效：${task.taskId}`);
    }
    if (task.currentAttemptId) throw new Error(`queued retry 不能保留 currentAttemptId：${task.taskId}`);
  }
  if (task.currentAttemptId) {
    const parsed = parseAttemptId(task.currentAttemptId);
    if (parsed.taskExecutionId !== expected || parsed.attempt !== task.attempt) {
      throw new Error(`Worker Task currentAttemptId 与 execution/attempt 不一致：${task.taskId}`);
    }
  }
  const currentAttemptId = task.currentAttemptId
    ?? ((task.status === 'running' || task.status === 'waiting-feedback') && task.attempt > 0
      ? createAttemptId(expected, task.attempt)
      : undefined);
  return cloneQueueTask({
    ...task,
    ...(task.acceptanceStageId === undefined ? {} : { acceptanceStageId }),
    ...(normalizedSuccess ? {
      evidenceIds: normalizedSuccess.evidenceIds,
      acceptanceId: normalizedSuccess.acceptanceId,
    } : {}),
    taskExecutionId: expected,
    currentAttemptId,
  });
}

function validateGraph(taskGraph: ProjectTaskGraph): void {
  if (taskGraph.approval !== 'approved') {
    throw new Error(`任务图尚未批准，不能创建 Worker 队列：${taskGraph.approval}`);
  }
  if (taskGraph.tasks.length === 0) throw new Error('任务图不能为空');
  const ids = new Set<string>();
  for (const task of taskGraph.tasks) {
    if (ids.has(task.id)) throw new Error(`任务图中的任务 id 不能重复：${task.id}`);
    ids.add(task.id);
  }
  for (const task of taskGraph.tasks) {
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency)) {
        throw new Error(`任务 ${task.id} 依赖不存在的任务：${dependency}`);
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (taskId: string): void => {
    if (visiting.has(taskId)) throw new Error(`任务图存在循环依赖：${taskId}`);
    if (visited.has(taskId)) return;
    visiting.add(taskId);
    const task = taskGraph.tasks.find((item) => item.id === taskId)!;
    for (const dependency of task.dependsOn) visit(dependency);
    visiting.delete(taskId);
    visited.add(taskId);
  };
  for (const task of taskGraph.tasks) visit(task.id);
}

export class WorkerTaskQueue {
  private readonly tasksById: ReadonlyMap<string, ProjectTask>;
  private readonly contextPacksByTask: ReadonlyMap<string, ContextPack>;
  private readonly requireContextPack: boolean;
  private state: WorkerRunQueueState;
  private events: DomainEvent[] = [];
  private eventHistory: DomainEvent[] = [];
  private nextSequence = 1;
  private readonly aggregateVersions = new Map<string, number>();
  private runStartedEmitted = false;
  private readonly claiming = new Set<string>();

  constructor(
    private readonly taskGraph: ProjectTaskGraph,
    initialState: WorkerRunQueueState,
    emitInitialEvents = false,
    contextPacks: readonly ContextPack[] = [],
    requireContextPack = false,
  ) {
    validateGraph(taskGraph);
    this.tasksById = new Map(taskGraph.tasks.map((task) => [task.id, task]));
    this.contextPacksByTask = contextPackMap(initialState.projectId, initialState.runId, taskGraph, contextPacks);
    this.requireContextPack = requireContextPack
      || Object.values(initialState.tasks).some((task) => task.contextPackId !== undefined);
    this.state = {
      ...initialState,
      tasks: Object.fromEntries(
        Object.entries(initialState.tasks).map(([id, task]) => {
          if (task.taskId !== id) {
            throw new Error(`Worker Task state key 与 taskId 不一致：${id}/${task.taskId}`);
          }
          const taskDefinition = this.tasksById.get(id);
          const expectedStageId = resolveWorkerAcceptanceStageId(id, taskDefinition?.stageId);
          const persistedStageId = task.acceptanceStageId === undefined
            ? expectedStageId
            : resolveWorkerAcceptanceStageId(id, task.acceptanceStageId);
          if (!expectedStageId || persistedStageId !== expectedStageId) {
            throw new Error(`Worker Task acceptance stage 与 TaskGraph 不一致：${id}`);
          }
          const contextPack = this.contextPacksByTask.get(id);
          if (this.requireContextPack && !contextPack) {
            throw new Error(`hierarchical Worker 缺少 ContextPack：${id}`);
          }
          if (task.contextPackId !== undefined
            && (!contextPack || task.contextPackId !== contextPack.contextPackId
              || task.contextPackVersion !== contextPack.contextVersion)) {
            throw new Error(`Worker Task ContextPack binding 不一致：${id}`);
          }
          if (contextPack) {
            const expectedContextAttempt = task.status === 'queued'
              ? (task.pendingAttempt ?? task.attempt + 1)
              : task.attempt;
            if (expectedContextAttempt > 0
              && task.status !== 'blocked'
              && task.status !== 'cancelled'
              && contextPack.attemptId !== createAttemptId(
                contextPack.taskExecutionId,
                expectedContextAttempt,
              )) {
              throw new Error(`ContextPack 与 Worker attempt 不一致：${id}`);
            }
          }
          const normalized = normalizeQueueTask(
            {
              ...task,
              acceptanceStageId: expectedStageId,
              taskDefinitionVersion: task.taskDefinitionVersion ?? taskDefinition?.version,
            },
            initialState.runId,
          );
          return [id, {
            ...normalized,
            ...(contextPack ? {
              contextPackId: contextPack.contextPackId,
              contextPackVersion: contextPack.contextVersion,
            } : {}),
          }] as const;
        }),
      ),
    };
    this.runStartedEmitted = initialState.status !== 'queued';
    this.validateState();
    if (emitInitialEvents) {
      this.emitRun('RunCreated', {
        runId: this.state.runId,
        orchestrationId: this.state.orchestrationId,
        taskGraphId: this.state.taskGraphId,
        taskGraphVersion: this.state.taskGraphVersion,
        taskIds: this.taskGraph.tasks.map((task) => task.id),
      }, this.state.createdAt);
      for (const task of this.taskGraph.tasks) {
        this.emitTask('TaskQueued', task.id, {
          runId: this.state.runId,
          taskGraphId: this.state.taskGraphId,
        }, this.state.createdAt);
      }
    }
  }

  snapshot(): WorkerRunQueueState {
    return {
      ...this.state,
      tasks: Object.fromEntries(
        Object.entries(this.state.tasks).map(([id, task]) => [id, cloneQueueTask(task)]),
      ),
    };
  }

  checkpointForClaimBatch(): WorkerTaskQueueCheckpoint {
    return {
      state: this.snapshot(),
      events: [...this.events],
      eventHistory: [...this.eventHistory],
      nextSequence: this.nextSequence,
      aggregateVersions: [...this.aggregateVersions.entries()],
      runStartedEmitted: this.runStartedEmitted,
    };
  }

  restoreClaimBatch(checkpoint: WorkerTaskQueueCheckpoint): void {
    this.state = {
      ...checkpoint.state,
      tasks: Object.fromEntries(
        Object.entries(checkpoint.state.tasks).map(([id, task]) => [id, cloneQueueTask(task)]),
      ),
    };
    this.events = [...checkpoint.events];
    this.eventHistory = [...checkpoint.eventHistory];
    this.nextSequence = checkpoint.nextSequence;
    this.aggregateVersions.clear();
    for (const [key, version] of checkpoint.aggregateVersions) this.aggregateVersions.set(key, version);
    this.runStartedEmitted = checkpoint.runStartedEmitted;
  }

  getTask(taskId: string): ProjectTask | undefined {
    const task = this.tasksById.get(taskId);
    return task ? cloneTask(task) : undefined;
  }

  drainEvents(): DomainEvent[] {
    const drained = [...this.events];
    this.events = [];
    return drained;
  }

  restoreEvents(events: readonly DomainEvent[]): void {
    this.events = [...events, ...this.events];
  }

  runnableTaskIds(): string[] {
    this.reconcileBlocked(this.state.updatedAt);
    return this.taskGraph.tasks
      .filter((task) => {
        const current = this.state.tasks[task.id];
        return current.status === 'queued' && task.dependsOn.every(
          (dependency) => this.state.tasks[dependency]?.status === 'succeeded',
        );
      })
      .map((task) => task.id);
  }

  async claimTask(
    taskId: string,
    allocator: WorkerWorktreeAllocator,
    signal?: AbortSignal,
    assertBeforeAllocation?: () => Promise<void> | void,
    assertAfterAllocation?: () => Promise<void> | void,
  ): Promise<WorkerTaskLease | null> {
    throwIfAborted(signal);
    this.reconcileBlocked(this.state.updatedAt);
    const task = this.tasksById.get(taskId);
    const current = this.state.tasks[taskId];
    if (!task || !current) throw new Error(`队列中不存在任务：${taskId}`);
    if (current.status !== 'queued') {
      throw new Error(`任务当前不可 claim：${taskId} (${current.status})`);
    }
    if (!task.dependsOn.every((dependency) => this.state.tasks[dependency]?.status === 'succeeded')) {
      throw new Error(`任务依赖尚未完成，不能 claim：${taskId}`);
    }
    if (this.claiming.has(taskId)) throw new Error(`任务正在 claim：${taskId}`);
    const attempt = current.pendingAttempt ?? current.attempt + 1;
    const taskExecutionId = current.taskExecutionId ?? createTaskExecutionId(this.state.runId, taskId);
    const attemptId = createAttemptId(taskExecutionId, attempt);
    const contextPack = this.contextPacksByTask.get(taskId);
    const dependencyArtifacts = task.dependsOn.flatMap((dependencyId): WorkerDependencyArtifact[] => {
      const dependency = this.state.tasks[dependencyId];
      if (!dependency || dependency.status !== 'succeeded' || !dependency.worktreePath) return [];
      return [{
        taskId: dependencyId,
        attempt: dependency.attempt,
        ...(dependency.worktreeId ? { worktreeId: dependency.worktreeId } : {}),
        path: dependency.worktreePath,
        ...(dependency.branch ? { branch: dependency.branch } : {}),
        ...(dependency.baseRevision ? { baseRevision: dependency.baseRevision } : {}),
        ...(dependency.branchRevision ? { branchRevision: dependency.branchRevision } : {}),
      }];
    });
    if (this.requireContextPack && !contextPack) {
      throw new Error(`hierarchical Worker claim 缺少 ContextPack：${taskId}`);
    }
    if (contextPack && contextPack.attemptId !== attemptId) {
      throw new Error(`ContextPack 与当前 claim Attempt 不一致：${taskId}`);
    }
    this.claiming.add(taskId);
    let allocatedAssignment: WorkerWorktreeAssignment | undefined;
    try {
      await assertBeforeAllocation?.();
      allocatedAssignment = await allocator.allocate({
        projectId: this.state.projectId,
        runId: this.state.runId,
        task: cloneTask(task),
        attempt,
        taskExecutionId,
        attemptId,
        signal,
      });
      const reusedBy = Object.values(this.state.tasks).find(
        (item) => item.taskId !== taskId
          && (item.worktreeId === allocatedAssignment!.worktreeId
            || (item.worktreePath !== undefined && workerPathKey(item.worktreePath) === workerPathKey(allocatedAssignment!.path))),
      );
      if (reusedBy) {
        const duplicateId = allocatedAssignment.worktreeId;
        allocatedAssignment = undefined;
        throw new Error(`worktree 已被任务 ${reusedBy.taskId} 占用，拒绝复用：${duplicateId}`);
      }
      throwIfAborted(signal);
      await assertAfterAllocation?.();
      throwIfAborted(signal);
      const now = new Date().toISOString();
      this.state = {
        ...this.state,
        status: 'running',
        updatedAt: now,
        tasks: {
          ...this.state.tasks,
          [taskId]: {
            ...current,
            taskExecutionId,
            currentAttemptId: attemptId,
            status: 'running',
            attempt,
            pendingAttempt: undefined,
            worktreeId: requiredText(allocatedAssignment!.worktreeId, 'worktree id'),
            worktreePath: requiredText(allocatedAssignment!.path, 'worktree 路径'),
            branch: requiredText(allocatedAssignment!.branch, 'worktree 分支'),
            baseRevision: requiredText(allocatedAssignment!.baseRevision, 'worktree 基线'),
            targetIdentity: allocatedAssignment!.targetIdentity,
            worktreeStatus: 'created',
            branchRevision: undefined,
            cleanupStateSignature: undefined,
            updatedAt: now,
          },
        },
      };
      if (!this.runStartedEmitted) {
        this.emitRun('RunStarted', { runId: this.state.runId }, now);
      }
      this.emitTask('TaskStarted', taskId, {
        runId: this.state.runId,
        taskId,
        taskExecutionId,
        attemptId,
        worktreeId: allocatedAssignment!.worktreeId,
        worktreePath: allocatedAssignment!.path,
        branch: allocatedAssignment!.branch,
        baseRevision: allocatedAssignment!.baseRevision,
        targetIdentity: allocatedAssignment!.targetIdentity,
        worktreeStatus: 'created',
        branchRevision: undefined,
        attempt,
      }, now);
      return {
        projectId: this.state.projectId,
        runId: this.state.runId,
        orchestrationId: this.state.orchestrationId,
        task: cloneTask(task),
        assignment: allocatedAssignment!,
        attempt,
        taskExecutionId,
        attemptId,
        ...(contextPack ? { contextPack: cloneContextPack(contextPack) } : {}),
        ...(dependencyArtifacts.length > 0 ? { dependencyArtifacts } : {}),
      };
    } catch (cause) {
      if (cause instanceof WorkerAllocationRepairRequiredError) throw cause;
      let rollbackError: unknown;
      if (allocatedAssignment && allocator.release) {
        try {
          await allocator.release(allocatedAssignment, signal);
        } catch (releaseCause) {
          rollbackError = releaseCause;
        }
      } else if (allocatedAssignment) {
        rollbackError = new Error(`宿主未提供 worktree cleanup：${allocatedAssignment.worktreeId}`);
      }
      if (allocatedAssignment && rollbackError) {
        const message = `${errorMessage(cause)}；worktree rollback 失败：${errorMessage(rollbackError)}`;
        throw new WorkerAllocationRepairRequiredError(message, {
          taskId,
          attempt,
          taskExecutionId,
          attemptId,
          assignment: allocatedAssignment,
          worktreeStatus: 'orphaned',
          reason: message,
        });
      }
      if (cause instanceof WorkerDispatchFenceError) throw cause;
      if (rollbackError) {
        cause = new Error(`${errorMessage(cause)}；worktree rollback 失败：${errorMessage(rollbackError)}`);
      }
      if (signal?.aborted) throwIfAborted(signal);
      const now = new Date().toISOString();
      const message = `worktree 分配失败：${errorMessage(cause)}`;
      this.state = {
        ...this.state,
        status: 'running',
        updatedAt: now,
        tasks: {
          ...this.state.tasks,
          [taskId]: {
            ...current,
            taskExecutionId,
            currentAttemptId: attemptId,
            status: 'running',
            attempt,
            pendingAttempt: undefined,
            updatedAt: now,
          },
        },
      };
      if (!this.runStartedEmitted) {
        this.emitRun('RunStarted', { runId: this.state.runId }, now);
      }
      this.emitTask('TaskStarted', taskId, {
        runId: this.state.runId,
        taskId,
        taskExecutionId,
        attemptId,
        attempt,
      }, now);
      this.state = {
        ...this.state,
        updatedAt: now,
        tasks: {
          ...this.state.tasks,
          [taskId]: {
            ...current,
            taskExecutionId,
            currentAttemptId: attemptId,
            status: 'failed',
            attempt,
            pendingAttempt: undefined,
            error: message,
            updatedAt: now,
          },
        },
      };
      this.emitTask('TaskFailed', taskId, {
        runId: this.state.runId,
        taskId,
        taskExecutionId,
        attemptId,
        error: message,
        attempt,
      }, now);
      this.reconcileBlocked(now);
      this.recomputeRunStatus(now);
      return null;
    } finally {
      this.claiming.delete(taskId);
    }
  }

  markSucceeded(
    taskId: string,
    evidenceIds: string[],
    now: string,
    acceptanceId: string | undefined,
    expectedAttemptId: AttemptId,
  ): void {
    const current = this.requireRunning(taskId, expectedAttemptId);
    const normalizedSuccess = normalizeWorkerSuccessProvenance(evidenceIds, acceptanceId);
    this.state = {
      ...this.state,
      updatedAt: now,
      tasks: {
        ...this.state.tasks,
        [taskId]: {
          ...current,
          status: 'succeeded',
          evidenceIds: normalizedSuccess.evidenceIds,
          acceptanceId: normalizedSuccess.acceptanceId,
          error: undefined,
          updatedAt: now,
        },
      },
    };
    const taskExecutionId = current.taskExecutionId ?? createTaskExecutionId(this.state.runId, taskId);
    const attemptId = current.currentAttemptId ?? createAttemptId(taskExecutionId, current.attempt);
    this.emitTask('TaskSucceeded', taskId, {
      runId: this.state.runId,
      taskId,
      taskExecutionId,
      attemptId,
      attempt: current.attempt,
      evidenceIds: normalizedSuccess.evidenceIds,
      acceptanceId: normalizedSuccess.acceptanceId,
      worktreeId: current.worktreeId,
    }, now);
    this.reconcileBlocked(now);
    this.recomputeRunStatus(now);
  }

  markFailed(
    taskId: string,
    error: string,
    now: string,
    evidenceIds: string[],
    acceptanceId: string | undefined,
    expectedAttemptId: AttemptId,
  ): void {
    const current = this.requireRunning(taskId, expectedAttemptId);
    const message = requiredText(error, '失败原因');
    const uniqueEvidenceIds = [...new Set(evidenceIds.map((id) => requiredText(id, 'Evidence id')))];
    const normalizedAcceptanceId = acceptanceId?.trim()
      ? requiredText(acceptanceId, 'acceptance id')
      : undefined;
    this.state = {
      ...this.state,
      updatedAt: now,
      tasks: {
        ...this.state.tasks,
        [taskId]: {
          ...current,
          status: 'failed',
          evidenceIds: uniqueEvidenceIds,
          ...(normalizedAcceptanceId ? { acceptanceId: normalizedAcceptanceId } : {}),
          error: message,
          updatedAt: now,
        },
      },
    };
    const taskExecutionId = current.taskExecutionId ?? createTaskExecutionId(this.state.runId, taskId);
    const attemptId = current.currentAttemptId ?? createAttemptId(taskExecutionId, current.attempt);
    this.emitTask('TaskFailed', taskId, {
      runId: this.state.runId,
      taskId,
      taskExecutionId,
      attemptId,
      error: message,
      attempt: current.attempt,
      ...(uniqueEvidenceIds.length > 0 ? { evidenceIds: uniqueEvidenceIds } : {}),
      ...(normalizedAcceptanceId ? { acceptanceId: normalizedAcceptanceId } : {}),
      ...(current.worktreeStatus === 'orphaned' || current.worktreeStatus === 'registration-pending' ? {
        worktreeId: current.worktreeId,
        worktreePath: current.worktreePath,
        branch: current.branch,
        baseRevision: current.baseRevision,
        ...(current.targetIdentity ? { targetIdentity: current.targetIdentity } : {}),
        worktreeStatus: current.worktreeStatus,
        branchRevision: current.branchRevision,
      } : {}),
    }, now);
    this.reconcileBlocked(now);
    this.recomputeRunStatus(now);
  }

  recordAllocationRepairRequired(allocation: WorkerAllocationRepairFact, now: string): void {
    const current = this.state.tasks[allocation.taskId];
    if (!current || current.status !== 'queued') {
      throw new Error(`allocation repair task is not queued: ${allocation.taskId}`);
    }
    const taskExecutionId = createTaskExecutionId(this.state.runId, allocation.taskId);
    const parsedAttempt = parseAttemptId(allocation.attemptId);
    if (allocation.taskExecutionId !== taskExecutionId
      || parsedAttempt.taskExecutionId !== taskExecutionId
      || parsedAttempt.attempt !== allocation.attempt
      || allocation.attempt !== (current.pendingAttempt ?? current.attempt + 1)) {
      throw new Error(`allocation repair lineage mismatch: ${allocation.taskId}`);
    }
    const worktreeId = requiredText(allocation.assignment.worktreeId, 'worktree id');
    const worktreePath = requiredText(allocation.assignment.path, 'worktree 路径');
    const branch = requiredText(allocation.assignment.branch, 'worktree 分支');
    const baseRevision = requiredText(allocation.assignment.baseRevision, 'worktree 基线');
    const branchRevision = requiredText(
      allocation.assignment.branchRevision ?? baseRevision,
      'worktree 分支 revision',
    );
    if (!this.runStartedEmitted) {
      this.emitRun('RunStarted', { runId: this.state.runId }, now);
    }
    this.state = {
      ...this.state,
      status: 'running',
      updatedAt: now,
      tasks: {
        ...this.state.tasks,
        [allocation.taskId]: {
          ...current,
          taskExecutionId,
          currentAttemptId: allocation.attemptId,
          status: 'running',
          attempt: allocation.attempt,
          pendingAttempt: undefined,
          worktreeId,
          worktreePath,
          branch,
          baseRevision,
          branchRevision,
          targetIdentity: allocation.assignment.targetIdentity,
          worktreeStatus: allocation.worktreeStatus,
          cleanupStatus: undefined,
          cleanupReceiptId: undefined,
          cleanupStateSignature: undefined,
          evidenceIds: [],
          acceptanceId: undefined,
          error: undefined,
          updatedAt: now,
        },
      },
    };
    this.emitTask('TaskStarted', allocation.taskId, {
      runId: this.state.runId,
      taskId: allocation.taskId,
      taskExecutionId,
      attemptId: allocation.attemptId,
      attempt: allocation.attempt,
      worktreeId,
      worktreePath,
      branch,
      baseRevision,
      ...(allocation.assignment.targetIdentity ? { targetIdentity: allocation.assignment.targetIdentity } : {}),
      worktreeStatus: allocation.worktreeStatus,
      branchRevision,
    }, now);
    this.markFailed(
      allocation.taskId,
      allocation.reason,
      now,
      [],
      undefined,
      allocation.attemptId,
    );
  }

  markWaitingFeedback(
    taskId: string,
    request: FeedbackRequest,
    now: string,
    expectedAttemptId: AttemptId,
  ): void {
    const current = this.requireRunning(taskId, expectedAttemptId);
    const feedbackId = requiredText(request.feedbackId, 'feedback id');
    if (!request.blocking) throw new Error(`非 blocking FeedbackRequest 不能暂停 Worker：${feedbackId}`);
    if (request.projectId !== this.state.projectId || request.taskId !== taskId) {
      throw new Error(`FeedbackRequest 不属于当前项目或 Task：${feedbackId}`);
    }
    const taskExecutionId = current.taskExecutionId ?? createTaskExecutionId(this.state.runId, taskId);
    const attemptId = current.currentAttemptId ?? createAttemptId(taskExecutionId, current.attempt);
    if (request.attemptId !== attemptId) {
      throw new Error(`FeedbackRequest 与当前 Attempt 不一致：${feedbackId}`);
    }
    this.state = {
      ...this.state,
      status: 'blocked',
      updatedAt: now,
      tasks: {
        ...this.state.tasks,
        [taskId]: {
          ...current,
          status: 'waiting-feedback',
          feedbackId,
          error: undefined,
          updatedAt: now,
        },
      },
    };
    this.emitTask('TaskFeedbackRequested', taskId, {
      ...request,
      runId: this.state.runId,
      taskId,
      taskExecutionId,
      attemptId,
      attempt: current.attempt,
    }, now);
    this.recomputeRunStatus(now);
  }

  private requireRunning(taskId: string, expectedAttemptId: AttemptId): WorkerQueueTask {
    const current = this.state.tasks[taskId];
    if (!current) throw new Error(`队列中不存在任务：${taskId}`);
    if (current.status !== 'running') {
      throw new Error(`任务当前不是 running：${taskId} (${current.status})`);
    }
    const taskExecutionId = current.taskExecutionId ?? createTaskExecutionId(this.state.runId, taskId);
    const currentAttemptId = current.currentAttemptId
      ?? createAttemptId(taskExecutionId, current.attempt);
    if (currentAttemptId !== expectedAttemptId) {
      throw new Error(`拒绝过期 Worker Attempt completion：${taskId} (${expectedAttemptId})`);
    }
    return current;
  }

  private reconcileBlocked(now: string): void {
    let changed = true;
    while (changed) {
      changed = false;
      for (const task of this.taskGraph.tasks) {
        const current = this.state.tasks[task.id];
        if (current.status !== 'queued') continue;
        const blockedBy = task.dependsOn.filter((dependency) => {
          const status = this.state.tasks[dependency]?.status;
          return status === 'failed' || status === 'blocked' || status === 'cancelled';
        });
        if (blockedBy.length === 0) continue;
        const message = `依赖任务未成功完成：${blockedBy.join(', ')}`;
        this.state = {
          ...this.state,
          updatedAt: now,
          tasks: {
            ...this.state.tasks,
            [task.id]: { ...current, status: 'blocked', error: message, updatedAt: now },
          },
        };
        this.emitTask('TaskBlocked', task.id, {
          runId: this.state.runId,
          taskId: task.id,
          taskExecutionId: this.state.tasks[task.id].taskExecutionId,
          blockedBy,
          reason: message,
        }, now);
        changed = true;
      }
    }
  }

  private recomputeRunStatus(now: string): void {
    const statuses = Object.values(this.state.tasks).map((task) => task.status);
    const next: RunProjectionStatus = statuses.every((status) => status === 'succeeded')
      ? 'succeeded'
      : statuses.some((status) => status === 'running')
        ? 'running'
        : statuses.some((status) => status === 'failed')
          ? 'partial'
          : statuses.some((status) => status === 'waiting-feedback')
            ? 'blocked'
            : statuses.some((status) => status === 'blocked')
            ? 'blocked'
            : statuses.some((status) => status === 'cancelled')
              ? 'cancelled'
              : 'queued';
    if (next === this.state.status) return;
    this.state = { ...this.state, status: next, updatedAt: now };
    const eventType: Record<RunProjectionStatus, string | undefined> = {
      queued: undefined,
      running: 'RunStarted',
      partial: 'RunPartial',
      blocked: 'RunBlocked',
      failed: 'RunFailed',
      cancelled: 'RunCancelled',
      succeeded: 'RunSucceeded',
    };
    const type = eventType[next];
    if (type && !(type === 'RunStarted' && this.runStartedEmitted)) {
      this.emitRun(type, { runId: this.state.runId, taskGraphId: this.state.taskGraphId }, now);
    }
  }

  private emitRun(eventType: string, payload: unknown, occurredAt: string): void {
    if (eventType === 'RunStarted') this.runStartedEmitted = true;
    this.emit({
      eventId: `${this.state.runId}:${eventType}:attempt-${this.maxAttempt()}:${this.nextSequence}`,
      streamId: this.state.projectId,
      aggregateType: 'Run',
      aggregateId: this.state.runId,
      eventType,
      schemaVersion: 1,
      payload,
      actor: 'runtime',
      occurredAt,
      correlationId: this.state.runId,
      source: { objectId: this.state.taskGraphId, objectVersion: this.state.taskGraphVersion },
      sensitivity: 'normal',
    });
  }

  private emitTask(eventType: string, taskId: string, payload: unknown, occurredAt: string): void {
    const current = this.state.tasks[taskId];
    const taskExecutionId = current.taskExecutionId ?? createTaskExecutionId(this.state.runId, taskId);
    const payloadRecord = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : {};
    const enrichedPayload = { ...payloadRecord, taskId, taskExecutionId } as Record<string, unknown>;
    const attemptId = typeof payloadRecord.attemptId === 'string'
      ? payloadRecord.attemptId
      : 'none';
    this.emit({
      eventId: `${taskExecutionId}:${eventType}:${attemptId}:${this.nextSequence}`,
      streamId: this.state.projectId,
      aggregateType: 'TaskExecution',
      aggregateId: taskExecutionId,
      eventType,
      schemaVersion: 1,
      payload: enrichedPayload,
      actor: 'runtime',
      occurredAt,
      correlationId: this.state.runId,
      source: { objectId: this.state.taskGraphId, objectVersion: this.state.taskGraphVersion },
      sensitivity: 'normal',
    });
  }

  private maxAttempt(): number {
    return Object.values(this.state.tasks).reduce(
      (max, task) => Math.max(max, task.attempt),
      0,
    );
  }

  private emit(event: Omit<DomainEvent, 'sequence' | 'aggregateVersion'>): void {
    const aggregateKey = `${event.aggregateType}\u0000${event.aggregateId}`;
    const aggregateVersion = (this.aggregateVersions.get(aggregateKey) ?? 0) + 1;
    const next: DomainEvent = {
      ...event,
      sequence: this.nextSequence,
      aggregateVersion,
    };
    this.nextSequence += 1;
    this.aggregateVersions.set(aggregateKey, aggregateVersion);
    this.eventHistory = appendDomainEvent(this.eventHistory, next);
    this.events.push(next);
  }

  private validateState(): void {
    const taskIds = new Set(this.taskGraph.tasks.map((task) => task.id));
    const stateIds = new Set(Object.keys(this.state.tasks));
    if (this.state.version !== 1) throw new Error(`不支持的 Worker 队列版本：${this.state.version}`);
    if (!this.state.projectId || !this.state.runId || !this.state.taskGraphId) {
      throw new Error('Worker 队列缺少 projectId/runId/taskGraphId');
    }
    if (this.state.taskGraphId !== this.taskGraph.id || this.state.taskGraphVersion !== this.taskGraph.graphVersion) {
      throw new Error('Worker 队列与任务图版本不一致，拒绝恢复');
    }
    if (taskIds.size !== stateIds.size || [...taskIds].some((id) => !stateIds.has(id))) {
      throw new Error('Worker 队列任务集合与任务图不一致，拒绝恢复');
    }
    if (!['queued', 'running', 'partial', 'blocked', 'failed', 'cancelled', 'succeeded'].includes(this.state.status)) {
      throw new Error(`Worker Run status 无效：${String(this.state.status)}`);
    }
    if (this.state.status === 'succeeded' && !workerRunSuccessIsValid(Object.values(this.state.tasks))) {
      throw new Error('succeeded Worker Run 必须包含完整 success provenance 的 terminal tasks');
    }
  }
}

export function createWorkerRunQueue(input: CreateWorkerRunQueueInput): WorkerTaskQueue {
  const projectId = requiredText(input.projectId, '项目 id');
  const runId = requiredText(input.runId, 'Run id');
  const now = requiredText(input.now, '时间');
  validateGraph(input.taskGraph);
  const contextPacks = input.contextPacks ?? [];
  const contextPacksByTask = contextPackMap(projectId, runId, input.taskGraph, contextPacks);
  if (input.requireContextPack && input.taskGraph.tasks.some((task) => !contextPacksByTask.has(task.id))) {
    throw new Error('hierarchical Worker queue 的每个 Task 都必须有 ContextPack');
  }
  const state: WorkerRunQueueState = {
    version: 1,
    projectId,
    runId,
    ...(input.orchestrationId ? { orchestrationId: input.orchestrationId } : {}),
    taskGraphId: input.taskGraph.id,
    taskGraphVersion: input.taskGraph.graphVersion,
    status: 'queued',
    createdAt: now,
    updatedAt: now,
    tasks: Object.fromEntries(input.taskGraph.tasks.map((task) => [
      task.id,
      taskState(task.id, runId, now, task.version, task.stageId, contextPacksByTask.get(task.id)),
    ])),
  };
  return new WorkerTaskQueue(
    input.taskGraph,
    state,
    true,
    contextPacks,
    input.requireContextPack,
  );
}

export function restoreWorkerRunQueue(input: RestoreWorkerRunQueueInput): WorkerTaskQueue {
  validateGraph(input.taskGraph);
  return new WorkerTaskQueue(
    input.taskGraph,
    input.state,
    false,
    input.contextPacks,
    input.requireContextPack,
  );
}

export async function runWorkerQueue(
  queue: WorkerTaskQueue,
  options: RunWorkerQueueOptions,
): Promise<WorkerRunQueueState> {
  const throwIfCancelled = (): void => throwIfAborted(options.signal);
  const assertDispatchFence = async (expectedState = queue.snapshot()): Promise<void> => {
    try {
      await options.assertBeforeExternalWork?.(expectedState);
    } catch (cause) {
      throw new WorkerDispatchFenceError(errorMessage(cause));
    }
  };
  const concurrency = options.concurrency === undefined
    ? Number.MAX_SAFE_INTEGER
    : Math.max(1, Math.floor(options.concurrency));
  const flushTransition = async (forceFinalize = false): Promise<void> => {
    if (!forceFinalize) throwIfCancelled();
    if (!options.onTransition) return;
    const events = queue.drainEvents();
    if (events.length === 0) return;
    try {
      await options.onTransition({ state: queue.snapshot(), events });
    } catch (error) {
      queue.restoreEvents(events);
      throw error;
    }
  };
  while (true) {
    throwIfCancelled();
    const runnable = queue.runnableTaskIds();
    if (runnable.length === 0) {
      await flushTransition();
      return queue.snapshot();
    }
    const batch = runnable.slice(0, concurrency);
    const leases: WorkerTaskLease[] = [];
    const claimCheckpoint = queue.checkpointForClaimBatch();
    const claimBaseState = queue.snapshot();
    const assertClaimDispatchFence = async (): Promise<void> => assertDispatchFence(claimBaseState);
    try {
      // Claims mutate the in-memory queue and allocate host resources. Serialize
      // this phase so a later claim never fences against an unpersisted sibling.
      for (const taskId of batch) {
        const lease = await queue.claimTask(
          taskId,
          options.allocator,
          options.signal,
          assertClaimDispatchFence,
          assertClaimDispatchFence,
        );
        if (lease) leases.push(lease);
      }
    } catch (cause) {
      let rollbackError: unknown;
      const unresolvedAllocations: WorkerAllocationRepairFact[] = [];
      if (cause instanceof WorkerAllocationRepairRequiredError) {
        unresolvedAllocations.push(cause.allocation);
      }
      for (const lease of [...leases].reverse()) {
        if (!options.allocator.release) {
          const reason = `无法回滚 dispatch fence 前的 worktree：${lease.assignment.worktreeId}`;
          rollbackError ??= new Error(reason);
          unresolvedAllocations.push({
            taskId: lease.task.id,
            attempt: lease.attempt,
            taskExecutionId: lease.taskExecutionId,
            attemptId: lease.attemptId,
            assignment: lease.assignment,
            worktreeStatus: 'orphaned',
            reason,
          });
          continue;
        }
        try {
          await options.allocator.release(lease.assignment, options.signal);
        } catch (releaseCause) {
          const reason = `批量 claim rollback 失败：${errorMessage(releaseCause)}`;
          rollbackError ??= releaseCause;
          unresolvedAllocations.push({
            taskId: lease.task.id,
            attempt: lease.attempt,
            taskExecutionId: lease.taskExecutionId,
            attemptId: lease.attemptId,
            assignment: lease.assignment,
            worktreeStatus: 'orphaned',
            reason,
          });
        }
      }
      queue.restoreClaimBatch(claimCheckpoint);
      if (unresolvedAllocations.length > 0) {
        const now = new Date().toISOString();
        for (const allocation of unresolvedAllocations) {
          queue.recordAllocationRepairRequired(allocation, now);
        }
        await flushTransition(true);
      }
      if (rollbackError) {
        throw new WorkerDispatchFenceError(
          `${errorMessage(cause)}；批量 claim rollback 失败：${errorMessage(rollbackError)}`,
        );
      }
      throw cause;
    }
    // 先把 running lease 写入事实源，再允许 Worker 触碰 worktree/外部副作用。
    await flushTransition();
    await assertDispatchFence();
    // Workers run concurrently, but snapshot + event publication must be serialized.
    // In particular, a feedback request is visible while a sibling is still working.
    // Keep persistence failures out of the executor catch; they aren't Worker failures.
    let publication = Promise.resolve();
    let terminalizedInBatch = false;
    const publishResult = (change: () => Promise<void> | void): Promise<void> => {
      publication = publication.then(async () => {
        await change();
        terminalizedInBatch = true;
        await flushTransition(true);
      });
      return publication;
    };
    const settled = await Promise.allSettled(leases.map(async (lease) => {
      const taskId = lease.task.id;
      let sideEffect: SideEffectRecord | undefined;
      let result: WorkerExecutionResult;
      const recordExecutionFailure = async (cause: unknown): Promise<void> => {
        if (sideEffect && options.sideEffects?.markUnknown) {
          try {
            await options.sideEffects.markUnknown(sideEffect, 'worker-execution-failed-before-receipt');
          } catch {
            // Preserve the task failure; the journal remains an explicit recovery concern.
          }
        }
        if (options.signal?.aborted) throwIfCancelled();
        queue.markFailed(taskId, `Worker 执行异常：${errorMessage(cause)}`,
          new Date().toISOString(), [], undefined, lease.attemptId);
      };
      try {
        throwIfCancelled();
        const claim = options.sideEffects?.claim
          ? await options.sideEffects.claim(lease)
          : { record: await options.sideEffects?.start(lease), claimed: true };
        if (!claim.record) {
          throwIfCancelled();
          result = await options.executor.execute(lease, { signal: options.signal });
          throwIfCancelled();
        } else if (!claim.claimed) {
          sideEffect = claim.record;
          if (claim.record.status !== 'receipt' || !claim.record.receipt?.outcome) return;
          if (claim.record.receipt.outcome === 'succeeded' && claim.record.receipt.evidenceIds === undefined) return;
          result = {
            status: claim.record.receipt.outcome,
            error: claim.record.receipt.error,
            evidenceIds: claim.record.receipt.evidenceIds,
            acceptanceId: claim.record.receipt.acceptanceId,
          };
        } else {
          sideEffect = claim.record;
          throwIfCancelled();
          result = await options.executor.execute(lease, { signal: options.signal });
          throwIfCancelled();
          if (result.status === 'waiting-feedback') {
            if (!result.feedbackRequest) throw new Error('waiting-feedback Worker 结果缺少 FeedbackRequest');
            if (!options.sideEffects?.markUnknown) {
              throw new Error('side effect 已 claim，但 Worker feedback 缺少 unknown recovery handler');
            }
            sideEffect = await options.sideEffects.markUnknown(
              sideEffect,
              'worker-requested-feedback-before-terminal-receipt',
            );
          } else {
            const completed = options.sideEffects
              ? await options.sideEffects.complete(sideEffect, result)
              : sideEffect;
            sideEffect = completed;
            if (completed.status !== 'receipt') return;
          }
        }
      } catch (cause) {
        // Do not poison the publication lane on cancellation; a sibling may
        // already have a receipt that still needs safe finalization.
        if (options.signal?.aborted) {
          await recordExecutionFailure(cause);
          return;
        }
        return publishResult(() => recordExecutionFailure(cause));
      }
      return publishResult(async () => {
        const now = new Date().toISOString();
        try {
          if (result.status === 'succeeded') {
            queue.markSucceeded(taskId, result.evidenceIds ?? [], now, result.acceptanceId, lease.attemptId);
          } else if (result.status === 'waiting-feedback') {
            if (!result.feedbackRequest) throw new Error('waiting-feedback Worker 结果缺少 FeedbackRequest');
            queue.markWaitingFeedback(taskId, result.feedbackRequest, now, lease.attemptId);
          } else {
            queue.markFailed(taskId, result.error ?? 'Worker 未提供失败原因', now,
              result.evidenceIds ?? [], result.acceptanceId, lease.attemptId);
          }
        } catch (cause) {
          await recordExecutionFailure(cause);
        }
      });
    }));
    if (!terminalizedInBatch) await flushTransition();
    const rejected = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    if (rejected) throw rejected.reason;
    if (options.signal?.aborted && terminalizedInBatch) return queue.snapshot();
  }
}
