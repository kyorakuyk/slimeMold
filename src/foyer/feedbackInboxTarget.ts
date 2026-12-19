import type { InboxItem } from '../projectControl/inboxProjection';
import type { WorkerRunObservation } from './workerRunObservation';

interface TargetScope {
  projectId: string;
  taskGraphId: string;
  graphVersion: number;
  runId: string;
  taskId: string;
  observation?: WorkerRunObservation;
}

/** Navigation only: the pending decision must independently be backed by the observed event. */
export function feedbackInboxTarget(items: readonly InboxItem[], scope: TargetScope): InboxItem | undefined {
  const observed = scope.observation;
  if (observed?.status !== 'waiting-feedback' || observed.source?.eventType !== 'TaskFeedbackRequested') return;
  const eventId = observed.source.eventId;
  if (!eventId) return;
  const matching = items.filter((item) => item.sourceType === 'task-feedback'
    && item.projectId === scope.projectId && item.taskGraphId === scope.taskGraphId
    && item.taskId === scope.taskId && item.sourceEventId === eventId
    && item.availableCommands.some((command) => command.kind === 'record-worker-feedback'
      && command.address.projectId === scope.projectId && command.address.taskGraphId === scope.taskGraphId
      && command.address.graphVersion === scope.graphVersion && command.address.runId === scope.runId
      && command.address.taskId === scope.taskId && command.address.sourceEventId === eventId));
  return matching.length === 1 ? matching[0] : undefined;
}
