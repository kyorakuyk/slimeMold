import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectControlSnapshot } from '../projectControl/persistence';
import { architectureSnapshot } from '../projectControl/commands.testFixtures';
import type { ProjectControlSnapshot, ProjectSession, ProjectTaskGraph } from '../projectControl/types';
import type { DomainEvent } from '../domain/contracts';
import type { InboxCommand, InboxItem } from '../projectControl/inboxProjection';
import {
  getPendingInterventions,
  requestIntervention,
  resetInterventions,
  type NewIntervention,
} from '../engine/intervention';
import {
  canExecuteInboxCommand,
  createInboxCommandCallbacks,
  dispatchInboxCommand,
} from './inboxCommandDispatcher';

const NOW = '2026-10-27T00:00:00.000Z';
const item = { id: 'inbox-test', projectId: 'project-1', sessionId: 'session-1' } as InboxItem;

function ports(snapshot: ProjectControlSnapshot) {
  return {
    isTauri: true,
    getProjectControl: () => snapshot,
    persistControlMutation: vi.fn(async (
      _projectId: string,
      _snapshot: ProjectControlSnapshot,
      _events: readonly DomainEvent[],
    ) => undefined),
    recoverWorkerRun: vi.fn(async (_runId: string, _decision: 'retry' | 'skip', _reason: string) => undefined),
    cleanupWorkerRun: vi.fn(async (_runId: string, _taskId: string, _action: 'approve' | 'cleanup') => undefined),
    getCurrentProjectId: vi.fn(() => 'project-1'),
    now: () => NOW,
  };
}

function briefSnapshot(): ProjectControlSnapshot {
  const snapshot = createEmptyProjectControlSnapshot();
  const session: ProjectSession = {
    version: 1,
    id: 'session-1',
    projectId: 'project-1',
    status: 'brief-review',
    messages: [],
    openQuestions: [],
    decisionIds: [],
    briefId: 'brief-1',
    createdAt: NOW,
    updatedAt: NOW,
  };
  return {
    ...snapshot,
    activeSessionId: session.id,
    sessions: [session],
    briefs: [{
      version: 1,
      id: 'brief-1',
      sessionId: session.id,
      briefVersion: 1,
      goal: 'Build a local-first notes app',
      users: [],
      scope: [],
      nonGoals: [],
      constraints: [],
      acceptanceCriteria: [],
      assumptions: [],
      approval: 'draft',
      createdAt: NOW,
      updatedAt: NOW,
    }],
  };
}

function taskGraphSnapshot(): ProjectControlSnapshot {
  const snapshot = createEmptyProjectControlSnapshot();
  const session: ProjectSession = {
    version: 1,
    id: 'session-1',
    projectId: 'project-1',
    status: 'plan-review',
    messages: [],
    openQuestions: [],
    decisionIds: [],
    architectureId: 'architecture-1',
    taskGraphId: 'task-graph-1',
    createdAt: NOW,
    updatedAt: NOW,
  };
  const graph: ProjectTaskGraph = {
    version: 1,
    id: 'task-graph-1',
    sessionId: session.id,
    architectureId: 'architecture-1',
    graphVersion: 1,
    tasks: [],
    approval: 'draft',
    createdAt: NOW,
    updatedAt: NOW,
  };
  return { ...snapshot, activeSessionId: session.id, sessions: [session], taskGraphs: [graph] };
}

describe('Inbox command dispatcher', () => {
  afterEach(() => resetInterventions());

  it('preserves the existing Worker retry, skip, approve, and cleanup callback arguments', async () => {
    const workerPorts = ports(createEmptyProjectControlSnapshot());
    const recoveryRetry: InboxCommand = {
      kind: 'recover-worker-run', runId: 'run-1', decision: 'retry', reason: 'reason-retry',
    };
    const recoverySkip: InboxCommand = {
      kind: 'recover-worker-run', runId: 'run-1', decision: 'skip', reason: 'reason-skip',
    };
    const cleanupApprove: InboxCommand = {
      kind: 'cleanup-worker-run', runId: 'run-1', taskId: 'task-1', action: 'approve',
    };
    const cleanupRun: InboxCommand = {
      kind: 'cleanup-worker-run', runId: 'run-1', taskId: 'task-1', action: 'cleanup',
    };
    for (const command of [recoveryRetry, recoverySkip, cleanupApprove, cleanupRun]) {
      expect(canExecuteInboxCommand(command, true)).toBe(true);
      await dispatchInboxCommand(command, item, undefined, workerPorts);
    }
    expect(workerPorts.recoverWorkerRun.mock.calls).toEqual([
      ['run-1', 'retry', 'reason-retry'],
      ['run-1', 'skip', 'reason-skip'],
    ]);
    expect(workerPorts.cleanupWorkerRun.mock.calls).toEqual([
      ['run-1', 'task-1', 'approve'],
      ['run-1', 'task-1', 'cleanup'],
    ]);
    expect(canExecuteInboxCommand(recoveryRetry, false)).toBe(false);
  });

  it('binds the same dispatcher ports for the Inbox panel callbacks', async () => {
    const actionPorts = ports(createEmptyProjectControlSnapshot());
    const callbacks = createInboxCommandCallbacks(actionPorts);
    const command: InboxCommand = {
      kind: 'recover-worker-run', runId: 'run-sidebar', decision: 'retry', reason: 'same-reason',
    };
    expect(callbacks.canExecute(command)).toBe(true);
    await callbacks.execute(command, item);
    expect(actionPorts.recoverWorkerRun).toHaveBeenCalledWith('run-sidebar', 'retry', 'same-reason');
  });

  it.each([
    {
      command: { kind: 'approve-brief', sessionId: 'session-1', briefId: 'brief-1' } as InboxCommand,
      source: briefSnapshot,
      isApproved: (snapshot: ProjectControlSnapshot) => snapshot.briefs[0]?.approval === 'approved',
    },
    {
      command: { kind: 'approve-architecture', sessionId: 'session-1', architectureId: 'architecture-1' } as InboxCommand,
      source: () => architectureSnapshot(),
      isApproved: (snapshot: ProjectControlSnapshot) => snapshot.architectures[0]?.approval === 'approved',
    },
    {
      command: { kind: 'approve-task-graph', sessionId: 'session-1', taskGraphId: 'task-graph-1' } as InboxCommand,
      source: taskGraphSnapshot,
      isApproved: (snapshot: ProjectControlSnapshot) => snapshot.taskGraphs?.[0]?.approval === 'approved',
    },
  ])('uses the existing project approval command and persistence boundary', async ({ command, source, isApproved }) => {
    const actionPorts = ports(source());
    await dispatchInboxCommand(command, item, undefined, actionPorts);
    expect(actionPorts.persistControlMutation).toHaveBeenCalledTimes(1);
    const [projectId, nextSnapshot, events] = actionPorts.persistControlMutation.mock.calls[0];
    expect(projectId).toBe('project-1');
    expect(isApproved(nextSnapshot)).toBe(true);
    expect(events.length).toBeGreaterThan(0);
  });

  it('resolves and cancels live interventions through the existing registry contract', async () => {
    const request: NewIntervention = {
      projectId: 'project-1', wfId: 'workflow-1', runId: 4, nodeId: 'node-1', label: 'Answer', typeId: 'input.text',
      message: 'Provide the missing value.', defaultResult: '',
    };
    const actionPorts = ports(createEmptyProjectControlSnapshot());
    const resolveResult = requestIntervention(request);
    void resolveResult.catch(() => undefined);
    const resolveCommand: InboxCommand = {
      ...getPendingInterventions()[0]!, kind: 'resolve-intervention',
    };
    expect(canExecuteInboxCommand(resolveCommand, false)).toBe(true);
    const interventionItem = { ...item, sourceType: 'intervention', intervention: getPendingInterventions()[0]! } as InboxItem;
    actionPorts.getCurrentProjectId.mockReturnValueOnce('project-2');
    await dispatchInboxCommand(resolveCommand, interventionItem, { result: 'not the owner' }, actionPorts);
    expect(getPendingInterventions()).toHaveLength(1);
    const replacement = requestIntervention(request);
    await expect(resolveResult).rejects.toThrow(/取代/);
    await dispatchInboxCommand(resolveCommand, interventionItem, { result: 'stale' }, actionPorts);
    const current = getPendingInterventions()[0]!;
    expect(current.requestId).not.toBe(resolveCommand.requestId);
    await dispatchInboxCommand({ ...current, kind: 'resolve-intervention' }, { ...interventionItem, intervention: current }, { result: 'approved answer' }, actionPorts);
    await expect(replacement).resolves.toEqual({ kind: 'resolved', result: 'approved answer' });
    expect(getPendingInterventions()).toEqual([]);

    const cancelRequest: NewIntervention = { ...request, runId: 5, nodeId: 'node-2' };
    const cancelResult = requestIntervention(cancelRequest);
    void cancelResult.catch(() => undefined);
    const cancelCommand: InboxCommand = {
      ...getPendingInterventions()[0]!, kind: 'cancel-intervention', reason: '人工取消',
    };
    await dispatchInboxCommand(cancelCommand, { ...item, sourceType: 'intervention', intervention: getPendingInterventions()[0]! } as InboxItem, undefined, actionPorts);
    await expect(cancelResult).resolves.toEqual({ kind: 'cancelled', error: '人工取消' });
    expect(getPendingInterventions()).toEqual([]);
  });
});
