import type { DomainEvent } from '../domain/contracts';
import {
  rejectIntervention,
  resolveIntervention,
} from '../engine/intervention';
import {
  approveArchitectureCommand,
  approveBriefCommand,
  approveTaskGraphCommand,
} from '../projectControl/commands';
import type { InboxCommand, InboxItem } from '../projectControl/inboxProjection';
import type { ProjectControlSnapshot, ProjectSession } from '../projectControl/types';
import type { WorkerFeedbackAddress } from '../projectControl/workerFeedbackDecision';

export interface InboxCommandDispatcherPorts {
  isTauri: boolean;
  getProjectControl: () => ProjectControlSnapshot;
  persistControlMutation: (
    projectId: string,
    snapshot: ProjectControlSnapshot,
    events: readonly DomainEvent[],
  ) => Promise<void>;
  recoverWorkerRun: (runId: string, decision: 'retry' | 'skip', reason: string) => Promise<void> | void;
  cleanupWorkerRun: (runId: string, taskId: string, action: 'approve' | 'cleanup') => Promise<void> | void;
  getCurrentProjectId: () => string | null;
  recordWorkerFeedback?: (address: WorkerFeedbackAddress, optionId: string) => Promise<void>;
  now?: () => string;
}

export interface InboxCommandPayload {
  result: string;
}

export function canExecuteInboxCommand(command: InboxCommand, isTauri: boolean): boolean {
  switch (command.kind) {
    case 'recover-worker-run':
    case 'cleanup-worker-run':
    case 'record-worker-feedback':
      return isTauri;
    case 'approve-brief':
    case 'approve-architecture':
    case 'approve-task-graph':
    case 'resolve-intervention':
    case 'cancel-intervention':
      return true;
    case 'open-session':
      return false;
  }
}

function currentSession(
  snapshot: ProjectControlSnapshot,
  sessionId: string,
  item: InboxItem,
): ProjectSession | null {
  const session = snapshot.sessions.find((candidate) => candidate.id === sessionId);
  if (!session || item.sessionId !== session.id || item.projectId !== session.projectId) return null;
  return session;
}

export async function dispatchInboxCommand(
  command: InboxCommand,
  item: InboxItem,
  payload: InboxCommandPayload | undefined,
  ports: InboxCommandDispatcherPorts,
): Promise<void> {
  switch (command.kind) {
    case 'record-worker-feedback': {
      const a = command.address;
      if (!ports.isTauri || !ports.recordWorkerFeedback || !payload?.result
        || item.sourceType !== 'task-feedback' || item.projectId !== a.projectId
        || item.taskGraphId !== a.taskGraphId || item.taskId !== a.taskId
        || item.sourceEventId !== a.sourceEventId || ports.getCurrentProjectId() !== a.projectId) {
        throw new Error('feedback-stale');
      }
      await ports.recordWorkerFeedback(a, payload.result);
      return;
    }
    case 'recover-worker-run':
      if (ports.isTauri) await ports.recoverWorkerRun(command.runId, command.decision, command.reason);
      return;
    case 'cleanup-worker-run':
      if (ports.isTauri) await ports.cleanupWorkerRun(command.runId, command.taskId, command.action);
      return;
    case 'resolve-intervention':
    case 'cancel-intervention': {
      const intervention = item.intervention;
      if (item.sourceType !== 'intervention' || !intervention
        || ports.getCurrentProjectId() !== command.projectId
        || item.projectId !== command.projectId
        || intervention.projectId !== command.projectId
        || intervention.requestId !== command.requestId
        || intervention.wfId !== command.wfId
        || intervention.runId !== command.runId
        || intervention.nodeId !== command.nodeId) return;
      if (command.kind === 'resolve-intervention') {
        resolveIntervention(command, payload?.result ?? intervention.defaultResult ?? '');
      } else {
        rejectIntervention(command, command.reason);
      }
      return;
    }
    case 'approve-brief': {
      const snapshot = ports.getProjectControl();
      const session = currentSession(snapshot, command.sessionId, item);
      if (!session || session.briefId !== command.briefId) return;
      const next = approveBriefCommand({
        snapshot,
        sessionId: session.id,
        approvedBy: 'user',
        now: ports.now?.() ?? new Date().toISOString(),
      });
      await ports.persistControlMutation(session.projectId, next.snapshot, next.events);
      return;
    }
    case 'approve-architecture': {
      const snapshot = ports.getProjectControl();
      const session = currentSession(snapshot, command.sessionId, item);
      if (!session || session.architectureId !== command.architectureId) return;
      const next = approveArchitectureCommand({
        snapshot,
        sessionId: session.id,
        approvedBy: 'user',
        now: ports.now?.() ?? new Date().toISOString(),
      });
      await ports.persistControlMutation(session.projectId, next.snapshot, next.events);
      return;
    }
    case 'approve-task-graph': {
      const snapshot = ports.getProjectControl();
      const session = currentSession(snapshot, command.sessionId, item);
      if (!session || session.taskGraphId !== command.taskGraphId) return;
      const next = approveTaskGraphCommand({
        snapshot,
        sessionId: session.id,
        approvedBy: 'user',
        now: ports.now?.() ?? new Date().toISOString(),
      });
      await ports.persistControlMutation(session.projectId, next.snapshot, next.events);
      return;
    }
    case 'open-session':
      return;
  }
}

export function createInboxCommandCallbacks(ports: InboxCommandDispatcherPorts) {
  return {
    canExecute: (command: InboxCommand) => canExecuteInboxCommand(command, ports.isTauri)
      && (command.kind !== 'record-worker-feedback' || Boolean(ports.recordWorkerFeedback)),
    execute: (command: InboxCommand, item: InboxItem, payload?: InboxCommandPayload) => (
      dispatchInboxCommand(command, item, payload, ports)
    ),
  };
}
