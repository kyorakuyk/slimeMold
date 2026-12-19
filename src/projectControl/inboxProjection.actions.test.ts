import { describe, expect, it } from 'vitest';
import type { ProjectControlSnapshot } from './types';
import { eventStream, graph, GRAPH_ID, PROJECT_ID, task } from './graphGrowthProjectionTestUtils';
import type { InterveneRequest } from '../engine/intervention';
import { projectInbox } from './inboxProjection';

const NOW = '2026-10-20T01:00:00.000Z';

function emptyProjectControl(taskGraphs: ProjectControlSnapshot['taskGraphs'] = []): ProjectControlSnapshot {
  return {
    version: 1,
    activeSessionId: null,
    sessions: [],
    decisions: [],
    briefs: [],
    architectures: [],
    issues: [],
    taskGraphs,
  };
}

describe('projectInbox existing action descriptors', () => {
  it('projects existing intervention resolve/cancel commands without inventing a timestamp', () => {
    const intervention: InterveneRequest = {
      projectId: PROJECT_ID, requestId: 'req-1',
      wfId: 'workflow-static-1',
      runId: 4,
      nodeId: 'node-intervene-1',
      label: 'Review draft',
      typeId: 'input.text',
      message: 'The workflow needs a user decision.',
      defaultResult: 'draft',
    };
    const [item] = projectInbox({
      projectId: PROJECT_ID,
      projectControl: emptyProjectControl(),
      events: [],
      interventions: [intervention],
      now: NOW,
    });

    expect(projectInbox({
      projectId: 'other-project', projectControl: emptyProjectControl(), events: [],
      interventions: [intervention], now: NOW,
    })).toEqual([]);
    expect(item).toMatchObject({
      id: 'intervention:req-1',
      sourceType: 'intervention',
      title: 'Review draft',
      summary: 'The workflow needs a user decision.',
      waitingDurationMs: null,
      intervention: {
        wfId: 'workflow-static-1',
        runId: 4,
        nodeId: 'node-intervene-1',
        typeId: 'input.text',
        defaultResult: 'draft',
      },
      availableCommands: [
        { kind: 'resolve-intervention', projectId: PROJECT_ID, requestId: 'req-1', wfId: 'workflow-static-1', runId: 4, nodeId: 'node-intervene-1' },
        { kind: 'cancel-intervention', projectId: PROJECT_ID, requestId: 'req-1', wfId: 'workflow-static-1', runId: 4, nodeId: 'node-intervene-1', reason: '人工取消' },
      ],
    });
  });

  it('projects only the canonical retry/skip capability and the current cleanup confirmation action', () => {
    const stream = eventStream();
    const taskGraph = graph(GRAPH_ID, [
      task('task-recovery', 'core'),
      task('task-cleanup', 'core'),
    ]);
    stream.addGraph(taskGraph);
    stream.addQueued('task-recovery', undefined, 'run-recovery');
    stream.addStarted('task-recovery', 1, 'run-recovery');
    stream.addFailed('task-recovery', 1, 'run-recovery');
    stream.addQueued('task-cleanup', undefined, 'run-cleanup');
    stream.addStarted('task-cleanup', 1, 'run-cleanup');
    stream.addSucceeded('task-cleanup', 1, 'run-cleanup');

    const recoveryRun = {
      version: 1,
      projectId: PROJECT_ID,
      runId: 'run-recovery',
      orchestrationId: 'orchestration-recovery',
      taskGraphId: GRAPH_ID,
      taskGraphVersion: 1,
      status: 'partial',
      createdAt: '2026-10-20T00:00:00.000Z',
      updatedAt: '2026-10-20T00:10:00.000Z',
      tasks: {
        'task-recovery': {
          taskId: 'task-recovery', status: 'failed', attempt: 1, evidenceIds: [], error: 'synthetic failure',
          updatedAt: '2026-10-20T00:10:00.000Z',
        },
      },
    };
    const cleanupRun = {
      version: 1,
      projectId: PROJECT_ID,
      runId: 'run-cleanup',
      orchestrationId: 'orchestration-cleanup',
      taskGraphId: GRAPH_ID,
      taskGraphVersion: 1,
      status: 'succeeded',
      createdAt: '2026-10-20T00:00:00.000Z',
      updatedAt: '2026-10-20T00:20:00.000Z',
      tasks: {
        'task-cleanup': {
          taskId: 'task-cleanup', status: 'succeeded', attempt: 1, evidenceIds: [],
          updatedAt: '2026-10-20T00:20:00.000Z',
        },
      },
    };
    const cleanupProposal = {
      status: 'ready',
      runId: 'run-cleanup',
      taskId: 'task-cleanup',
      attempt: 1,
      taskExecutionId: 'task-execution-run-cleanup-task-cleanup',
      attemptId: 'attempt-run-cleanup-task-cleanup-1',
      worktreeId: 'worktree-cleanup',
      branch: 'worker/cleanup',
      branchRevision: 'revision-cleanup',
      branchRevisionRequired: true,
      worktreePath: 'C:/fixtures/inbox-cleanup',
      baseRevision: 'base-cleanup',
      stateSignature: 'signature-cleanup',
      acceptanceId: 'acceptance-cleanup',
      orchestrationId: 'orchestration-cleanup',
      stageId: 'task-cleanup',
      taskStatus: 'succeeded',
      cleanupStatus: 'active',
      approvalStatus: 'pending',
    };
    const input = {
      projectId: PROJECT_ID,
      projectControl: emptyProjectControl([taskGraph]),
      events: stream.events,
      workerRuns: [recoveryRun, cleanupRun] as never,
      workerRunRecoveries: [{
        runId: 'run-recovery', projectId: PROJECT_ID, reason: 'failed-tasks', message: 'Recovery needs a decision',
      }] as never,
      workerRunEvidence: [],
      workerRunSideEffects: [],
      workerCleanupProposals: [cleanupProposal] as never,
      now: NOW,
    };

    const items = projectInbox(input);
    const recovery = items.find((item) => item.sourceType === 'worker-recovery');
    const cleanup = items.find((item) => item.sourceType === 'worker-cleanup');
    expect(recovery).toMatchObject({
      runId: 'run-recovery',
      graphNodeId: 'task:graph-live-graph:task-recovery',
      availableCommands: [
        { kind: 'recover-worker-run', runId: 'run-recovery', decision: 'retry', reason: '用户在专业编排中选择 retry' },
        { kind: 'recover-worker-run', runId: 'run-recovery', decision: 'skip', reason: '用户在专业编排中选择 skip' },
      ],
    });
    expect(cleanup).toMatchObject({
      runId: 'run-cleanup',
      taskId: 'task-cleanup',
      graphNodeId: 'task:graph-live-graph:task-cleanup',
      availableCommands: [{ kind: 'cleanup-worker-run', runId: 'run-cleanup', taskId: 'task-cleanup', action: 'approve' }],
    });

    const approvedCleanup = projectInbox({
      ...input,
      workerCleanupProposals: [{ ...cleanupProposal, approvalStatus: 'approved' }] as never,
    }).find((item) => item.sourceType === 'worker-cleanup');
    expect(approvedCleanup?.availableCommands).toEqual([
      { kind: 'cleanup-worker-run', runId: 'run-cleanup', taskId: 'task-cleanup', action: 'cleanup' },
    ]);

    const ambiguousRecovery = projectInbox({
      ...input,
      projectControl: emptyProjectControl([taskGraph, taskGraph]),
    }).find((item) => item.sourceType === 'worker-recovery');
    expect(ambiguousRecovery?.availableCommands).toEqual([]);
  });
});
