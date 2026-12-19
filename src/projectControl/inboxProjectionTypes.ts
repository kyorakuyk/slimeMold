import type { InterventionAddress } from '../types/intervention';
import type { DomainEvent, SideEffectRecord } from '../domain/contracts';
import type { EvidenceRecord } from '../dev/evidence';
import type { WorkerRunQueueState } from '../domain/workerQueue';
import type { ProjectControlSnapshot } from './types';
import type { WorkerCleanupProposal } from './workerCleanup';
import type { WorkerRunRecovery } from './workerRunRuntime';
import type { GraphGrowthProjection } from './graphGrowthProjection';
import type { WorkerFeedbackAddress, WorkerFeedbackChoice } from './workerFeedbackDecision';

export type InboxSourceType =
  | 'task-feedback'
  | 'task-blocked'
  | 'open-question'
  | 'brief-approval'
  | 'architecture-approval'
  | 'task-graph-approval'
  | 'work-order-preflight'
  | 'intervention'
  | 'worker-recovery'
  | 'worker-cleanup';

export type InboxCommand =
  | { kind: 'record-worker-feedback'; address: WorkerFeedbackAddress }
  | { kind: 'open-session'; sessionId: string }
  | { kind: 'approve-brief'; sessionId: string; briefId: string }
  | { kind: 'approve-architecture'; sessionId: string; architectureId: string }
  | { kind: 'approve-task-graph'; sessionId: string; taskGraphId: string }
  | (InterventionAddress & { kind: 'resolve-intervention' })
  | (InterventionAddress & { kind: 'cancel-intervention'; reason: string })
  | { kind: 'recover-worker-run'; runId: string; decision: 'retry' | 'skip'; reason: string }
  | { kind: 'cleanup-worker-run'; runId: string; taskId: string; action: 'approve' | 'cleanup' };

export interface InboxOption {
  id: string;
  label: string;
}

export interface InboxIntervention extends InterventionAddress {
  label?: string;
  typeId?: string;
  message: string;
  defaultResult?: string;
}

export interface InboxItem {
  id: string;
  sourceType: InboxSourceType;
  title: string;
  summary: string;
  projectId: string | null;
  sessionId?: string;
  taskGraphId?: string;
  taskId?: string;
  runId?: string;
  graphNodeId?: string;
  sourceEventId?: string;
  intervention?: InboxIntervention;
  blockedDownstreamTaskCount: number;
  waitingDurationMs: number | null;
  options: readonly InboxOption[];
  recommendation?: string;
  workerFeedback?: { choice?: WorkerFeedbackChoice; expired: boolean; inconsistent: boolean };
  availableCommands: readonly InboxCommand[];
}

export interface InboxProjectionInput {
  projectId: string | null;
  projectControl: ProjectControlSnapshot;
  events: readonly DomainEvent[];
  graphProjection?: GraphGrowthProjection | null;
  graphProjectionEvents?: readonly DomainEvent[];
  graphProjectionProjectId?: string | null;
  now: string;
  interventions?: readonly InboxIntervention[];
  workerRuns?: readonly WorkerRunQueueState[];
  workerRunRecoveries?: readonly WorkerRunRecovery[];
  workerRunEvidence?: readonly EvidenceRecord[];
  workerRunSideEffects?: readonly SideEffectRecord[];
  workerCleanupProposals?: readonly WorkerCleanupProposal[];
}
