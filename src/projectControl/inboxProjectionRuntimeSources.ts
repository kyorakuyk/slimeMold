import type { GraphGrowthNode } from './graphGrowthProjection';
import type { ProjectTaskGraph } from './types';
import { workerRunViewsFor } from './workerRunView';
import type { InboxItem, InboxProjectionInput } from './inboxProjectionTypes';

type AddInboxCandidate = (
  item: Omit<InboxItem, 'projectId' | 'waitingDurationMs'>,
  waitingSince: unknown,
) => void;

/** Append runtime recovery, cleanup, and intervention sources without creating new command authority. */
export function appendRuntimeInboxItems(
  input: InboxProjectionInput,
  add: AddInboxCandidate,
  taskGraphs: readonly ProjectTaskGraph[],
  graphNodeForTask: (graphId: string, taskId: string) => GraphGrowthNode | undefined,
  blockedDescendantTaskIds: (graphId: string, taskId: string) => readonly string[],
): void {
  const projectRuns = input.projectId
    ? (input.workerRuns ?? []).filter((run) => run.projectId === input.projectId)
    : [];
  const projectRecoveries = input.projectId
    ? (input.workerRunRecoveries ?? []).filter((recovery) => recovery.projectId === input.projectId)
    : [];
  const orchestrationIds = [...new Set(projectRuns
    .map((run) => run.orchestrationId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const workerViews = orchestrationIds.flatMap((orchestrationId) => workerRunViewsFor(
    projectRuns,
    projectRecoveries,
    orchestrationId,
    input.workerRunEvidence ?? [],
    input.workerRunSideEffects ?? [],
    input.workerCleanupProposals ?? [],
    taskGraphs,
  ));
  const runsById = new Map(projectRuns.map((run) => [run.runId, run]));
  for (const view of workerViews) {
    const run = runsById.get(view.runId);
    if (view.recovery) {
      const failedTasks = run
        ? Object.values(run.tasks).filter((task) => task.status === 'failed' || task.status === 'running')
        : [];
      const targetTask = failedTasks[0];
      const taskGraphId = run?.taskGraphId;
      const graphNode = taskGraphId && targetTask
        ? graphNodeForTask(taskGraphId, targetTask.taskId)
        : undefined;
      const blockedTaskIds = new Set(failedTasks.flatMap((task) => (
        taskGraphId ? blockedDescendantTaskIds(taskGraphId, task.taskId) : []
      )));
      add({
        id: `worker-recovery:${view.runId}`,
        sourceType: 'worker-recovery',
        title: view.recovery.message,
        summary: view.recovery.reason,
        runId: view.runId,
        ...(taskGraphId ? { taskGraphId } : {}),
        ...(targetTask ? { taskId: targetTask.taskId } : {}),
        ...(graphNode ? { graphNodeId: graphNode.id } : {}),
        blockedDownstreamTaskCount: blockedTaskIds.size,
        options: [],
        availableCommands: view.recoveryActions.map((decision) => ({
          kind: 'recover-worker-run',
          runId: view.runId,
          decision,
          reason: `用户在专业编排中选择 ${decision}`,
        })),
      }, view.updatedAt);
    }

    for (const task of view.tasks) {
      if (task.cleanup?.status !== 'ready') continue;
      const taskGraphId = run?.taskGraphId;
      const graphNode = taskGraphId ? graphNodeForTask(taskGraphId, task.taskId) : undefined;
      add({
        id: `worker-cleanup:${view.runId}:${task.taskId}`,
        sourceType: 'worker-cleanup',
        title: task.taskId,
        summary: task.cleanup.acceptanceId,
        runId: view.runId,
        taskId: task.taskId,
        ...(taskGraphId ? { taskGraphId } : {}),
        ...(graphNode ? { graphNodeId: graphNode.id } : {}),
        blockedDownstreamTaskCount: 0,
        options: [],
        availableCommands: [{
          kind: 'cleanup-worker-run',
          runId: view.runId,
          taskId: task.taskId,
          action: task.cleanup.approvalStatus === 'approved' ? 'cleanup' : 'approve',
        }],
      }, view.updatedAt);
    }
  }

  for (const intervention of input.interventions ?? []) {
    if (!intervention.requestId || intervention.projectId !== input.projectId) continue;
    const { projectId, requestId, wfId, runId, nodeId } = intervention;
    const address = { projectId, requestId, wfId, runId, nodeId };
    add({
      id: `intervention:${requestId}`,
      sourceType: 'intervention',
      title: intervention.label ?? intervention.nodeId,
      summary: intervention.message,
      intervention,
      blockedDownstreamTaskCount: 0,
      options: [],
      availableCommands: [
        {
          kind: 'resolve-intervention',
          ...address,
        },
        {
          kind: 'cancel-intervention',
          ...address,
          reason: '人工取消',
        },
      ],
    }, undefined);
  }
}
