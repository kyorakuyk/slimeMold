/** @vitest-environment node */
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EVENT_LOCK_RELATIVE_PATH, EventStreamRepository, NodeFileEventStoreAdapter, serializeEventStream } from '../domain/eventStore';
import type { DomainEvent } from '../domain/contracts';
import { createWorkerRunQueue } from '../domain/workerQueue';
import { createEmptyProjectControlSnapshot } from './persistence';
import { createFeedbackRequest } from './protocol';
import { projectInbox } from './inboxProjection';
import { recordWorkerFeedbackChoice } from './workerFeedbackDecision';
import { rehydrateWorkerRunsFromEvents } from './workerRunRehydration';
import type { ProjectTask, ProjectTaskGraph } from './types';

const projectId = 'project-1';
const runId = 'run-1';
const createdAt = '2026-12-19T00:00:00.000Z';
const now = '2026-12-19T00:00:01.000Z';
const expiresAt = '2026-12-19T00:01:00.000Z';
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => { resolve = resolvePromise; });
  return { resolve, promise };
}

async function fixture() {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'feedback-choice-'));
  dirs.push(dir);
  const adapter = new NodeFileEventStoreAdapter(dir);
  const repository = new EventStreamRepository(adapter, dir);
  const task = (id: string): ProjectTask => ({
    version: 1, id, moduleId: id, architectureId: 'arch-1', title: id, description: id,
    scope: [`src/${id}.ts`], dependsOn: [], acceptanceCriteria: ['fixture'],
    category: 'implementation', status: 'approved', createdAt, updatedAt: createdAt,
  });
  const graph: ProjectTaskGraph = {
    version: 1, id: 'graph-1', graphVersion: 1, sessionId: 'session-1', architectureId: 'arch-1',
    approval: 'approved', tasks: [task('ui'), task('api')], createdAt, updatedAt: createdAt,
  };
  const snapshot = {
    ...createEmptyProjectControlSnapshot(), activeSessionId: graph.sessionId, taskGraphs: [graph],
    sessions: [{ version: 1 as const, projectId, id: graph.sessionId, taskGraphId: graph.id,
      status: 'awaiting-user' as const, messages: [], openQuestions: [], decisionIds: [], createdAt, updatedAt: createdAt }],
  };
  const queue = createWorkerRunQueue({ taskGraph: graph, projectId, runId, now: createdAt });
  const lease = await queue.claimTask('ui', { allocate: async () => ({
    worktreeId: 'ui-tree', path: '/fixture/ui', branch: 'worker/ui', baseRevision: 'fixture-base',
  }) });
  if (!lease) throw new Error('Fixture allocation missing');
  queue.markWaitingFeedback('ui', createFeedbackRequest({
    schemaVersion: 1, feedbackId: 'interface-1', projectId, taskId: 'ui', parentTaskId: 'api',
    attemptId: lease.attemptId, contextVersion: 3, ambiguity: 'Confirm version compatibility',
    affectedScope: ['src/ui.ts'], affectedAcceptance: [{ projectId, kind: 'acceptance', id: 'a-1', version: 1 }],
    options: [{ id: 'keep', label: 'Keep version' }, { id: 'break', label: 'Require migration' }],
    blocking: true, requestedBy: { projectId, agentId: 'fixture-ui', role: 'worker', taskId: 'ui' },
    sourceRefs: [{ projectId, kind: 'evidence', id: 'e-1', version: 1 }], expiresAt,
  }), createdAt, lease.attemptId);
  const events = queue.drainEvents();
  for (const [index, event] of events.entries()) await repository.append(event, index);
  const workerRuns = [queue.snapshot()];
  const items = (fresh: readonly DomainEvent[], time = now) => projectInbox({
    projectId, projectControl: snapshot, events: fresh, now: time, workerRuns,
  }).filter((item) => item.sourceType === 'task-feedback');
  const command = items(events)[0]?.availableCommands[0];
  if (!command || command.kind !== 'record-worker-feedback') throw new Error('Missing action for verified fixture');
  let live = true;
  const ports = {
    repository, getProjectControl: () => snapshot, getWorkerRuns: () => workerRuns,
    assertCurrent: () => { if (!live) throw new Error('project-switch'); },
    now: () => now,
  };
  return { dir, adapter, repository, command, items, ports, graph, workerRuns, events, switchProject: () => { live = false; } };
}

describe('local feedback choice receipt', () => {
  it('appends exactly one human receipt, reads it back on reopen and leaves Worker state unchanged', async () => {
    const f = await fixture();
    await expect(recordWorkerFeedbackChoice(f.command.address, 'keep', f.ports)).resolves.toBeUndefined();
    await expect(recordWorkerFeedbackChoice(f.command.address, 'keep', f.ports)).resolves.toBeUndefined();
    await expect(recordWorkerFeedbackChoice(f.command.address, 'break', f.ports)).rejects.toThrow('feedback-already-recorded');
    const reopened = new EventStreamRepository(new NodeFileEventStoreAdapter(f.dir), f.dir);
    const stored = (await reopened.readStream()).events;
    expect(stored.slice(0, -1)).toEqual(f.events);
    expect(stored.at(-1)).toMatchObject({ eventType: 'WorkerFeedbackChoiceRecorded', actor: 'user',
      payload: { optionId: 'keep', address: f.command.address } });
    expect(f.items(stored, expiresAt)[0]).toMatchObject({
      workerFeedback: { choice: { optionId: 'keep', optionLabel: 'Keep version' } }, availableCommands: [],
    });
    const replay = rehydrateWorkerRunsFromEvents({ projectId, taskGraphs: [f.graph], events: stored });
    expect(replay.issues).toEqual([]);
    expect(replay.runs[0].tasks.ui).toMatchObject({ status: 'waiting-feedback', feedbackId: 'interface-1' });
    expect(stored.filter((event) => event.eventType === 'TaskStarted')).toHaveLength(1);
  });

  it('rejects expired, unknown option, forged context, mismatched project and a newer run in memory', async () => {
    const f = await fixture(), { address } = f.command;
    await expect(recordWorkerFeedbackChoice(address, 'keep', { ...f.ports, now: () => expiresAt })).rejects.toThrow('feedback-expired');
    await expect(recordWorkerFeedbackChoice(address, 'junk', f.ports)).rejects.toThrow('feedback-option-invalid');
    await expect(recordWorkerFeedbackChoice({ ...address, contextVersion: 2 }, 'keep', f.ports)).rejects.toThrow('feedback-stale');
    await expect(recordWorkerFeedbackChoice({ ...address, projectId: 'other' }, 'keep', f.ports)).rejects.toThrow('feedback-source-unavailable');
    await expect(recordWorkerFeedbackChoice(address, 'keep', { ...f.ports,
      getWorkerRuns: () => [{ ...f.workerRuns[0], createdAt: now, runId: 'run-new' }, ...f.workerRuns],
    })).rejects.toThrow('feedback-stale');
    expect((await f.repository.readStream()).events).toEqual(f.events);
  });

  it('rejects a project switch while queued behind the journal lock', async () => {
    const f = await fixture();
    const lock = await f.adapter.acquireLock(join(f.dir, EVENT_LOCK_RELATIVE_PATH));
    const entered = deferred();
    const result = recordWorkerFeedbackChoice(f.command.address, 'keep', {
      ...f.ports,
      repository: { readStream: () => f.repository.readStream(), append: (...args) => {
        entered.resolve();
        return f.repository.append(...args);
      } },
    });
    await entered.promise;
    f.switchProject();
    await lock.release();
    await expect(result).rejects.toThrow('project-switch');
    expect((await f.repository.readStream()).events).toEqual(f.events);
  });

  it('rejects replacement of the source event even when its id and journal sequence have not changed', async () => {
    const f = await fixture();
    const previous = f.events.at(-1)!;
    const altered = [...f.events.slice(0, -1), {
      ...previous, payload: { ...(previous.payload as object), ambiguity: 'Changed source request' },
    }];
    const result = recordWorkerFeedbackChoice(f.command.address, 'keep', {
      ...f.ports,
      repository: { readStream: () => f.repository.readStream(), append: async (...args) => {
        await f.adapter.writeTextAtomic(f.repository.eventsPath, serializeEventStream(altered));
        return f.repository.append(...args);
      } },
    });
    await expect(result).rejects.toThrow('feedback-stale');
    expect((await f.repository.readStream()).events).toEqual(altered);
  });

  it('uses the same receipt after a racing identical save rather than appending a second', async () => {
    const f = await fixture();
    const results = await Promise.all([
      recordWorkerFeedbackChoice(f.command.address, 'keep', f.ports),
      recordWorkerFeedbackChoice(f.command.address, 'keep', { ...f.ports, now: () => '2026-12-19T00:00:02.000Z' }),
    ]);
    expect(results).toEqual([undefined, undefined]);
    expect((await f.repository.readStream()).events).toHaveLength(f.events.length + 1);
  });
});
