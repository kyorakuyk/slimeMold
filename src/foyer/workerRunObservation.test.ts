// @vitest-environment node
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DomainEvent } from '../domain/contracts';
import { EventStreamRepository, NodeFileEventStoreAdapter } from '../domain/eventStore';
import { createWorkerRunQueue, runWorkerQueue, type WorkerRunQueueState, type WorkerTaskLease } from '../domain/workerQueue';
import { clearProjectEventBuffer, flushPendingProjectEvents, recordProjectEvents } from '../projectControl/eventBuffer';
import { createFeedbackRequest } from '../projectControl/protocol';
import type { ProjectTask, ProjectTaskGraph } from '../projectControl/types';
import { rehydrateWorkerRunsFromEvents } from '../projectControl/workerRunRehydration';
import { rehydrateWorkerRunRegistry } from '../projectControl/workerRunRuntime';
import { observeWorkerRun } from './workerRunObservation';

const now = '2026-12-19T00:00:00.000Z';
const projectId = 'desk-observer-project';
const runId = 'desk-observer-run';
const task = (id: string, title: string, dependsOn: string[] = []): ProjectTask => ({
  version: 1, id, architectureId: 'arch', moduleId: id, title, description: title, dependsOn,
  scope: [`src/${id}.ts`], acceptanceCriteria: ['fixture'], category: 'implementation', status: 'approved',
  createdAt: now, updatedAt: now,
});
const graph: ProjectTaskGraph = {
  version: 1, id: 'desk-graph', graphVersion: 1, sessionId: 'session', architectureId: 'arch', approval: 'approved',
  tasks: [task('ui', 'UI'), task('api', 'API'), task('handoff', 'Read accepted API output', ['api'])],
  createdAt: now, updatedAt: now,
};
const allocator = {
  allocate: async ({ task: leased }: { task: ProjectTask }) => ({
    worktreeId: `wt-${leased.id}`, path: `/fixture/${leased.id}`, branch: `worker/${leased.id}`, baseRevision: 'base',
  }),
};
const feedback = ({ task: leased, attemptId }: WorkerTaskLease) => createFeedbackRequest({
  schemaVersion: 1, feedbackId: 'interface-question', projectId, taskId: leased.id, parentTaskId: 'api', attemptId,
  contextVersion: 1, ambiguity: 'Confirm interface compatibility', affectedScope: leased.scope,
  affectedAcceptance: [{ projectId, kind: 'acceptance', id: 'ui-acceptance', version: 1 }],
  options: [{ id: 'compat', label: 'Keep compatibility' }, { id: 'breaking', label: 'Propose breaking change' }],
  blocking: true, requestedBy: { projectId, agentId: 'ui-worker', role: 'worker', taskId: leased.id },
  sourceRefs: [{ projectId, kind: 'evidence', id: 'ui-scope-proof', version: 1 }], expiresAt: '2027-01-01T00:00:00.000Z',
});
const accepted = (id: string) => ({ status: 'succeeded' as const, evidenceIds: [`e-${id}`], acceptanceId: `a-${id}` });
const deferred = () => {
  let finish!: () => void;
  const promise = new Promise<void>((resolve) => { finish = resolve; });
  return { promise, finish };
};

describe('durable Worker run observation', () => {
  it('projects an allocation only from one exact TaskStarted identity in the selected run', async () => {
    const queue = createWorkerRunQueue({ projectId, taskGraph: graph, runId, now });
    const next = { allocate: async (input: Parameters<typeof allocator.allocate>[0]) => ({
      ...await allocator.allocate(input), targetIdentity: 'fixture-directory-id',
    }) };
    const ui = (await queue.claimTask('ui', next))!;
    queue.markWaitingFeedback('ui', feedback(ui), now, ui.attemptId);
    const run = queue.snapshot();
    const events = queue.drainEvents();
    const observed = (list: readonly DomainEvent[]) =>
      observeWorkerRun({ projectId, graph, run, events: list, dispatcherActive: false }).get('ui');
    const start = events.find((event) => event.eventType === 'TaskStarted')!;
    const starts = (fields: object, eventFields: object = {}) => events.map((event) => event === start
      ? { ...event, ...eventFields, payload: { ...(event.payload as object), ...fields } } : event);
    expect(observed(events)).toMatchObject({ status: 'waiting-feedback', allocation: {
      attempt: 1, worktreeId: 'wt-ui', sequence: start.sequence,
    }});
    expect(observed(starts({ targetIdentity: undefined }))?.allocation).toBeUndefined();
    expect(observed(starts({ attemptId: 'older-attempt' }))?.allocation).toBeUndefined();
    expect(observed(starts({ runId: 'unrelated-run' }))?.allocation).toBeUndefined();
    expect(observed(starts({}, { streamId: 'foreign-project' }))?.allocation).toBeUndefined();
    expect(observed(starts({}, { source: { ...start.source, objectVersion: 2 } }))?.allocation).toBeUndefined();
    expect(observed([...events, { ...start, eventId: 'ambiguous-start' }])?.allocation).toBeUndefined();
  });

  it('records interface feedback before the parallel sibling ends, then restores without redoing either attempt', async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), 'slimemold-observation-'));
    const repository = new EventStreamRepository(new NodeFileEventStoreAdapter(dir), dir);
    const apiStarted = deferred();
    const finishApi = deferred();
    const waitPublished = deferred();
    const controller = new AbortController();
    const calls: string[] = [];
    let waitingCheckpoint: WorkerRunQueueState | undefined;
    function restore(events: readonly DomainEvent[]) {
      const restored = rehydrateWorkerRunsFromEvents({ projectId, taskGraphs: [graph], events });
      expect(restored.issues).toEqual([]);
      expect(restored.runs).toHaveLength(1);
      return restored.runs[0];
    }
    const queue = createWorkerRunQueue({ projectId, runId, taskGraph: graph, now });
    const firstWave = runWorkerQueue(queue, {
      allocator, signal: controller.signal, concurrency: 2,
      executor: { execute: async (lease) => {
        calls.push(lease.task.id);
        if (lease.task.id === 'ui') {
          await apiStarted.promise;
          return { status: 'waiting-feedback', feedbackRequest: feedback(lease) };
        }
        apiStarted.finish();
        await finishApi.promise;
        return accepted(lease.task.id);
      } },
      onTransition: async ({ state, events }) => {
        recordProjectEvents(projectId, events);
        await flushPendingProjectEvents(projectId, repository);
        if (events.some((event) => event.eventType === 'TaskFeedbackRequested')) {
          waitingCheckpoint = state;
          waitPublished.finish();
        }
        if (state.tasks.api.status === 'succeeded') controller.abort(); // Stop at an immutable batch boundary.
      },
    });
    try {
      await Promise.race([waitPublished.promise, firstWave.then(() => { throw new Error('wave ended before feedback'); })]);
      expect(calls).toEqual(['ui', 'api']);
      const events = (await repository.readStream()).events;
      expect(waitingCheckpoint?.tasks.api.status).toBe('running');
      expect(events.some((event) => event.eventType === 'TaskSucceeded')).toBe(false);
      const observations = observeWorkerRun({ projectId, graph, run: waitingCheckpoint!, events, dispatcherActive: true });
      expect(observations.get('ui')).toMatchObject({
        status: 'waiting-feedback', feedback: { question: 'Confirm interface compatibility', recipient: { id: 'api' } },
        source: { eventType: 'TaskFeedbackRequested' },
      });
      expect(observations.get('api')).toMatchObject({ status: 'dispatch-observed', source: { eventType: 'TaskStarted' } });
      expect(observations.get('handoff')).toMatchObject({ status: 'waiting-prerequisites', waitingOn: [{ id: 'api' }] });

      const interrupted = restore(events);
      expect(observeWorkerRun({ projectId, graph, run: interrupted, events, dispatcherActive: false }).get('api')?.status)
        .toBe('execution-unconfirmed');
      expect(rehydrateWorkerRunRegistry({ projectId, taskGraphs: [graph], runs: [interrupted] }).recoveries[0]?.reason)
        .toBe('unfinished-worker-lease');
      const wrongEvents = events.map((event) => event.eventType === 'TaskFeedbackRequested' ? {
        ...event, payload: { ...(event.payload as object), attemptId: 'old-attempt', ambiguity: 'wrong evidence' },
      } : event);
      expect(observeWorkerRun({ projectId, graph, run: interrupted, events: wrongEvents, dispatcherActive: false }).get('ui'))
        .toEqual({ status: 'waiting-feedback', waitingOn: [] });
      expect(observeWorkerRun({ projectId: 'other-project', graph, run: interrupted, events, dispatcherActive: true }).size)
        .toBe(0);

      finishApi.finish();
      await firstWave;
      const restartedRepository = new EventStreamRepository(new NodeFileEventStoreAdapter(dir), dir);
      const checkpoint = restore((await restartedRepository.readStream()).events);
      const restoredRuntime = rehydrateWorkerRunRegistry({ projectId, taskGraphs: [graph], runs: [checkpoint] });
      expect(restoredRuntime.recoveries).toEqual([]);
      const restoredQueue = restoredRuntime.queues.get(runId)!;
      expect(restoredQueue.runnableTaskIds()).toEqual(['handoff']);
      const result = await runWorkerQueue(restoredQueue, {
        allocator,
        executor: { execute: async (lease) => {
          calls.push(lease.task.id);
          expect(lease.dependencyArtifacts).toMatchObject([{ taskId: 'api', worktreeId: 'wt-api' }]);
          return accepted(lease.task.id);
        } },
        onTransition: async ({ events: update }) => {
          recordProjectEvents(projectId, update);
          await flushPendingProjectEvents(projectId, restartedRepository);
        },
      });
      const replayed = (await restartedRepository.readStream()).events;
      expect(restore(replayed).tasks.handoff.status).toBe('succeeded');
      expect(calls).toEqual(['ui', 'api', 'handoff']);
      expect(result.tasks.ui.status).toBe('waiting-feedback'); // Never auto-resolve an unmade decision.
      expect(observeWorkerRun({ projectId, graph, run: result, events: replayed, dispatcherActive: false }).get('ui'))
        .toMatchObject({ feedback: { recipient: { id: 'api' } }, source: { eventType: 'TaskFeedbackRequested' } });
    } finally {
      controller.abort();
      finishApi.finish();
      await firstWave.catch(() => {});
      clearProjectEventBuffer(projectId);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('retains a failed publication without manufacturing a failed Worker or writing a superseding snapshot', async () => {
    const queue = createWorkerRunQueue({ projectId, runId, taskGraph: graph, now });
    const started = deferred();
    const nextWorker = deferred();
    const publishFailed = deferred();
    const transitions = vi.fn(async ({ events }: { events: DomainEvent[] }) => {
      if (events.some((event) => event.eventType === 'TaskFeedbackRequested')) {
        publishFailed.finish();
        throw new Error('durable transition failed');
      }
    });
    const running = runWorkerQueue(queue, {
      allocator, concurrency: 2, onTransition: transitions,
      executor: { execute: async (lease) => {
        if (lease.task.id === 'ui') {
          await started.promise;
          return { status: 'waiting-feedback', feedbackRequest: feedback(lease) };
        }
        started.finish();
        await nextWorker.promise;
        return accepted(lease.task.id);
      } },
    });
    await Promise.race([publishFailed.promise, running]);
    nextWorker.finish();
    await expect(running).rejects.toThrow('durable transition failed');
    expect(transitions).toHaveBeenCalledTimes(2);
    expect(queue.snapshot().tasks.api.status).toBe('running');
    expect(queue.drainEvents().map((event) => event.eventType)).toEqual(['TaskFeedbackRequested']);
  });
});
