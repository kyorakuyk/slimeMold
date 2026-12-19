import type { DomainEvent } from '../domain/contracts';
import { EventStoreError, type EventStreamRepository } from '../domain/eventStore';
import { createAttemptId, createTaskExecutionId } from '../domain/execution';
import type { WorkerRunQueueState } from '../domain/workerQueue';
import { createFeedbackRequest, type CreateFeedbackRequestInput, type FeedbackRequest } from './protocol';
import type { ProjectControlSnapshot } from './types';
import { rehydrateWorkerRunsFromEvents } from './workerRunRehydration';

const RECORDED = 'WorkerFeedbackChoiceRecorded';
const AGGREGATE = 'WorkerFeedbackDecision';

export interface WorkerFeedbackAddress {
  projectId: string;
  taskGraphId: string;
  graphVersion: number;
  runId: string;
  taskId: string;
  attemptId: string;
  feedbackId: string;
  contextVersion: number;
  sourceEventId: string;
}
export interface WorkerFeedbackChoice {
  optionId: string;
  optionLabel: string;
  recordedAt: string;
}

const keys = ['projectId', 'taskGraphId', 'graphVersion', 'runId', 'taskId', 'attemptId',
  'feedbackId', 'contextVersion', 'sourceEventId'] as const;

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object'
  && !Array.isArray(value) ? value as Record<string, unknown> : {};

const receiptId = (address: WorkerFeedbackAddress) => RECORDED + ':' + JSON.stringify([
  address.projectId, address.sourceEventId,
]);

function sameAddress(address: WorkerFeedbackAddress, other: unknown): boolean {
  const p = record(other);
  return keys.every((key) => p[key] === address[key]);
}

function isPast(value: string, now: string): boolean {
  const until = Date.parse(value);
  const at = Date.parse(now);
  return !Number.isFinite(until) || !Number.isFinite(at) || at >= until;
}

interface FeedbackView {
  address: WorkerFeedbackAddress;
  request: FeedbackRequest;
  choice?: WorkerFeedbackChoice;
  expired: boolean;
  inconsistent: boolean;
}

/** Only an exact, currently waiting runtime attempt is actionable; unknown legacy rows stay readable. */
export function workerFeedbackView(input: {
  projectId: string;
  projectControl: ProjectControlSnapshot;
  workerRuns: readonly WorkerRunQueueState[];
  events: readonly DomainEvent[];
  sourceEvent: DomainEvent;
  now: string;
}): FeedbackView | undefined {
  const { projectId, projectControl, workerRuns, events, sourceEvent: event, now } = input;
  if (event.streamId !== projectId || event.actor !== 'runtime' || event.schemaVersion !== 1
    || event.eventType !== 'TaskFeedbackRequested' || event.aggregateType !== 'TaskExecution'
    || !Number.isFinite(Date.parse(event.occurredAt))
    || !event.source?.objectId || !Number.isSafeInteger(event.source.objectVersion)) return;
  const p = record(event.payload);
  if (typeof p.runId !== 'string' || event.correlationId !== p.runId
    || typeof p.taskId !== 'string' || !p.taskId || typeof p.attempt !== 'number'
    || !Number.isSafeInteger(p.attempt) || p.attempt < 1) return;
  let request: FeedbackRequest;
  let taskExecutionId: string;
  try {
    request = createFeedbackRequest(p as unknown as CreateFeedbackRequestInput);
    taskExecutionId = createTaskExecutionId(p.runId, p.taskId);
  } catch {
    return;
  }
  if (event.aggregateId !== taskExecutionId || p.taskExecutionId !== taskExecutionId
    || request.attemptId !== createAttemptId(taskExecutionId, p.attempt)
    || !request.blocking || request.projectId !== projectId
    || request.requestedBy.taskId !== p.taskId) return;

  const graphs = (projectControl.taskGraphs ?? []).filter((g) => g.id === event.source?.objectId);
  const graph = graphs[0];
  if (graphs.length !== 1 || !graph || graph.graphVersion !== event.source.objectVersion
    || graph.approval !== 'approved' || graph.tasks.filter((task) => task.id === p.taskId).length !== 1
    || projectControl.sessions.filter((s) => s.id === graph.sessionId
      && s.projectId === projectId && s.taskGraphId === graph.id && s.status !== 'cancelled').length !== 1) return;
  const runs = workerRuns.filter((item) => item.projectId === projectId && item.taskGraphId === graph.id
    && item.taskGraphVersion === graph.graphVersion)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId));
  const run = runs[0];
  if (!run || run.runId !== p.runId || runs.filter((r) => r.runId === p.runId).length !== 1) return;
  const task = run.tasks[p.taskId];
  if (!task || task.status !== 'waiting-feedback' || task.feedbackId !== request.feedbackId
    || task.currentAttemptId !== request.attemptId || task.taskExecutionId !== taskExecutionId
    || task.attempt !== p.attempt) return;
  if (events.some((next) => next.streamId === projectId && next.aggregateType === 'TaskExecution'
    && next.aggregateId === taskExecutionId && next.sequence > event.sequence)) return;

  const address: WorkerFeedbackAddress = {
    projectId, taskGraphId: graph.id, graphVersion: graph.graphVersion, runId: run.runId,
    taskId: p.taskId, attemptId: request.attemptId, feedbackId: request.feedbackId,
    contextVersion: request.contextVersion, sourceEventId: event.eventId,
  };
  const receipts = events.filter((e) => e.streamId === projectId && e.eventId === receiptId(address));
  const receipt = receipts[0];
  const value = record(receipt?.payload);
  const option = request.options.find((candidate) => candidate.id === value.optionId);
  const consistent = receipts.length === 1 && receipt.eventType === RECORDED && receipt.actor === 'user'
    && receipt.aggregateType === AGGREGATE && receipt.aggregateId === receipt.eventId
    && receipt.aggregateVersion === 1 && receipt.schemaVersion === 1
    && receipt.source?.objectId === graph.id && receipt.source.objectVersion === graph.graphVersion
    && receipt.correlationId === run.runId && receipt.sequence > event.sequence
    && sameAddress(address, value.address) && !!option
    && value.optionLabel === option.label && !isPast(request.expiresAt, receipt.occurredAt)
    && Date.parse(receipt.occurredAt) >= Date.parse(event.occurredAt);
  return {
    address, request, expired: isPast(request.expiresAt, now), inconsistent: receipts.length > 0 && !consistent,
    ...(consistent && option ? {
      choice: { optionId: option.id, optionLabel: option.label, recordedAt: receipt.occurredAt },
    } : {}),
  };
}

interface FeedbackWritePorts {
  repository: Pick<EventStreamRepository, 'readStream' | 'append'>;
  assertCurrent: () => void;
  getProjectControl: () => ProjectControlSnapshot;
  getWorkerRuns: () => readonly WorkerRunQueueState[];
  now: () => string;
}

/** Write one user receipt through the project journal's existing exclusive append/CAS. No run mutation. */
export async function recordWorkerFeedbackChoice(
  address: WorkerFeedbackAddress,
  optionId: string,
  ports: FeedbackWritePorts,
): Promise<void> {
  ports.assertCurrent();
  const parsed = await ports.repository.readStream();
  ports.assertCurrent();
  if (parsed.status !== 'ok' || parsed.events.some((e) => e.streamId !== address.projectId)) {
    throw new Error('feedback-source-unavailable');
  }
  const sourceEvent = parsed.events.find((e) => e.eventId === address.sourceEventId);
  if (!sourceEvent) throw new Error('feedback-stale');
  const snapshot = ports.getProjectControl();
  const liveRuns = ports.getWorkerRuns();
  const now = ports.now();
  const facts = { projectId: address.projectId, projectControl: snapshot, events: parsed.events, sourceEvent, now };
  const view = workerFeedbackView({ ...facts, workerRuns: liveRuns });
  if (!view || !sameAddress(address, view.address) || view.inconsistent) throw new Error('feedback-stale');
  const replay = rehydrateWorkerRunsFromEvents({
    projectId: address.projectId, taskGraphs: snapshot.taskGraphs ?? [], events: parsed.events,
  });
  const replayed = workerFeedbackView({ ...facts, workerRuns: replay.runs });
  if (replay.issues.some((issue) => !issue.runId || issue.runId === address.runId)
    || !replayed || !sameAddress(address, replayed.address)) throw new Error('feedback-stale');

  if (view.choice) {
    if (view.choice.optionId === optionId) return; // Same local receipt; never append a second one.
    throw new Error('feedback-already-recorded');
  }
  if (view.expired) throw new Error('feedback-expired');
  const option = view.request.options.find((candidate) => candidate.id === optionId);
  if (!option) throw new Error('feedback-option-invalid');
  if (Date.parse(now) < Date.parse(sourceEvent.occurredAt)) throw new Error('feedback-stale');
  const id = receiptId(address);
  const sameSource = (other: DomainEvent | undefined) => JSON.stringify(other) === JSON.stringify(sourceEvent);
  try {
    await ports.repository.append({
      eventId: id, streamId: address.projectId, sequence: parsed.lastSequence + 1,
      aggregateType: AGGREGATE, aggregateId: id, aggregateVersion: 1,
      eventType: RECORDED, schemaVersion: 1, actor: 'user',
      occurredAt: now, correlationId: address.runId,
      source: { objectId: address.taskGraphId, objectVersion: address.graphVersion },
      sensitivity: 'normal', payload: { address: view.address, optionId: option.id, optionLabel: option.label },
    }, parsed.lastSequence, (current) => {
      ports.assertCurrent();
      if (!sameSource(current.events.find((event) => event.eventId === sourceEvent.eventId))) {
        throw new Error('feedback-stale');
      }
      if (ports.getProjectControl() !== snapshot || ports.getWorkerRuns() !== liveRuns) throw new Error('feedback-stale');
      if (isPast(view.request.expiresAt, ports.now())) throw new Error('feedback-expired');
    });
  } catch (cause) {
    if (!(cause instanceof EventStoreError) || !['sequence-conflict', 'event-conflict'].includes(cause.code)) throw cause;
    // An unrelated journal write invalidates the CAS. Never overwrite or silently retry with a new sequence.
    ports.assertCurrent();
    const current = await ports.repository.readStream();
    ports.assertCurrent();
    if (current.status !== 'ok' || current.events.some((e) => e.streamId !== address.projectId)) {
      throw new Error('feedback-source-unavailable');
    }
    if (!sameSource(current.events.find((event) => event.eventId === sourceEvent.eventId))) {
      throw new Error('feedback-stale');
    }
    const confirmed = workerFeedbackView({
      ...facts, now: ports.now(), projectControl: ports.getProjectControl(),
      workerRuns: ports.getWorkerRuns(), events: current.events,
    });
    if (confirmed?.choice && sameAddress(confirmed.address, address)) {
      if (confirmed.choice.optionId === optionId) return;
      throw new Error('feedback-already-recorded');
    }
    throw new Error('feedback-stale');
  }
}
