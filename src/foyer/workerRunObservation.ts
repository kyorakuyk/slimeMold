import type { DomainEvent } from '../domain/contracts';
import { createAttemptId, createTaskExecutionId } from '../domain/execution';
import type { WorkerQueueTask, WorkerRunQueueState } from '../domain/workerQueue';
import type { ProjectTask, ProjectTaskGraph } from '../projectControl/types';

export interface WorkerRunObservation {
  status: 'waiting-prerequisites' | 'dispatch-observed' | 'execution-unconfirmed'
    | 'waiting-feedback' | 'blocked' | 'queued' | 'succeeded' | 'failed' | 'cancelled' | 'unrecorded';
  waitingOn: readonly ProjectTask[];
  feedback?: { question: string; recipient?: ProjectTask };
  source?: Pick<DomainEvent, 'eventId' | 'occurredAt' | 'sequence' | 'eventType'>;
  /** A historical worktree allocation receipt, not live execution or a write lease. */
  allocation?: { attempt: number; worktreeId: string; sequence: number };
}

function matchesAllocation(state: WorkerQueueTask, p: Record<string, unknown>, execution: string): boolean {
  return state.taskExecutionId === execution && state.worktreeStatus === 'created'
    && p.worktreeStatus === 'created'
    && !!state.worktreeId && p.worktreeId === state.worktreeId
    && !!state.worktreePath && p.worktreePath === state.worktreePath
    && !!state.branch && p.branch === state.branch
    && !!state.baseRevision && p.baseRevision === state.baseRevision
    && !!state.targetIdentity && p.targetIdentity === state.targetIdentity;
}

/** Scope observations to the selected run, graph version, and current attempt. Never infer an interface decision. */
export function observeWorkerRun(input: {
  projectId: string;
  graph: ProjectTaskGraph;
  run: WorkerRunQueueState;
  events: readonly DomainEvent[];
  dispatcherActive: boolean;
}): ReadonlyMap<string, WorkerRunObservation> {
  const { projectId, graph, run } = input;
  if (run.projectId !== projectId || run.taskGraphId !== graph.id || run.taskGraphVersion !== graph.graphVersion) {
    return new Map();
  }
  const definitions = new Map(graph.tasks.map((task) => [task.id, task]));
  const sourceByTask = new Map<string, DomainEvent>();
  const allocations = new Map<string, WorkerRunObservation['allocation']>();
  for (const event of input.events) {
    if (event.streamId !== projectId || event.correlationId !== run.runId
      || event.source?.objectId !== graph.id || event.source?.objectVersion !== graph.graphVersion
      || event.aggregateType !== 'TaskExecution' || typeof event.payload !== 'object'
      || event.payload === null || Array.isArray(event.payload)) continue;
    const p = event.payload as Record<string, unknown>;
    if (p.runId !== run.runId || typeof p.taskId !== 'string' || !definitions.has(p.taskId)) continue;
    const state = run.tasks[p.taskId];
    if (!state || state.taskId !== p.taskId || state.attempt <= 0 || !state.currentAttemptId) continue;
    const execution = createTaskExecutionId(run.runId, p.taskId);
    if (event.aggregateId !== execution || p.taskExecutionId !== execution
      || p.attempt !== state.attempt || p.attemptId !== state.currentAttemptId
      || p.attemptId !== createAttemptId(execution, state.attempt)) continue;
    if (event.eventType === 'TaskStarted') {
      // A second start marker for the same attempt makes the evidence ambiguous.
      allocations.set(p.taskId, allocations.has(p.taskId) || !matchesAllocation(state, p, execution) ? undefined : {
        attempt: state.attempt, worktreeId: state.worktreeId!, sequence: event.sequence,
      });
    }
    const expected = state.status === 'waiting-feedback' ? 'TaskFeedbackRequested'
      : state.status === 'running' ? 'TaskStarted'
        : state.status === 'succeeded' ? 'TaskSucceeded' : state.status === 'failed' ? 'TaskFailed' : null;
    if (event.eventType !== expected || (expected === 'TaskFeedbackRequested'
      && (p.feedbackId !== state.feedbackId || p.blocking !== true))) continue;
    if ((sourceByTask.get(p.taskId)?.sequence ?? -1) < event.sequence) sourceByTask.set(p.taskId, event);
  }
  return new Map(graph.tasks.map((task): [string, WorkerRunObservation] => {
    const state = run.tasks[task.id];
    const waitingOn = task.dependsOn.flatMap((id) => {
      const prerequisite = definitions.get(id);
      return prerequisite && run.tasks[id]?.status !== 'succeeded' ? [prerequisite] : [];
    });
    if (!state || state.taskId !== task.id) return [task.id, { status: 'unrecorded', waitingOn: [] }];
    const event = sourceByTask.get(task.id);
    const status = state.status === 'running'
      ? input.dispatcherActive && event ? 'dispatch-observed' : 'execution-unconfirmed'
      : state.status === 'queued' && waitingOn.length > 0 ? 'waiting-prerequisites' : state.status;
    const p = event?.payload as Record<string, unknown> | undefined;
    const recipient = typeof p?.parentTaskId === 'string' && p.parentTaskId !== task.id
      ? definitions.get(p.parentTaskId) : undefined;
    const question = typeof p?.ambiguity === 'string' ? p.ambiguity.trim() : '';
    const allocation = allocations.get(task.id);
    return [task.id, {
      status,
      waitingOn: ['waiting-prerequisites', 'blocked'].includes(status) ? waitingOn : [],
      ...(status === 'waiting-feedback' && question ? { feedback: { question, recipient } } : {}),
      ...(allocation ? { allocation } : {}),
      ...(event ? { source: {
        eventId: event.eventId, eventType: event.eventType,
        occurredAt: event.occurredAt, sequence: event.sequence,
      } } : {}),
    }];
  }));
}
