import { describe, expect, it } from 'vitest';
import type { InboxItem } from '../projectControl/inboxProjection';
import type { WorkerRunObservation } from './workerRunObservation';
import { feedbackInboxTarget } from './feedbackInboxTarget';

const scope = {
  projectId: 'project', taskGraphId: 'graph', graphVersion: 2, taskId: 'task', runId: 'run',
  observation: {
    status: 'waiting-feedback', waitingOn: [],
    source: { eventId: 'event', eventType: 'TaskFeedbackRequested', occurredAt: '2026-12-19', sequence: 2 },
  } satisfies WorkerRunObservation,
};
const address = {
  projectId: 'project', taskGraphId: 'graph', graphVersion: 2, taskId: 'task', runId: 'run', sourceEventId: 'event',
  attemptId: 'attempt', feedbackId: 'question', contextVersion: 1,
};
const item: InboxItem = {
  id: 'decision', title: 'Question', summary: '', sourceType: 'task-feedback', sourceEventId: 'event',
  projectId: 'project', taskGraphId: 'graph', taskId: 'task', blockedDownstreamTaskCount: 0,
  waitingDurationMs: null, options: [], availableCommands: [{ kind: 'record-worker-feedback', address }],
};

describe('feedbackInboxTarget', () => {
  it('links the exact actionable decision, not the first Inbox item', () => {
    expect(feedbackInboxTarget([{ ...item, sourceEventId: 'other' }, item], scope)).toBe(item);
  });

  it('rejects stale, foreign, resolved, unverified or duplicate targets', () => {
    for (const absent of [
      { ...item, projectId: 'foreign' }, { ...item, taskId: 'foreign' }, { ...item, sourceEventId: 'stale' },
      { ...item, availableCommands: [] },
      ...[{ runId: 'old' }, { graphVersion: 1 }, { projectId: 'foreign' }, { sourceEventId: 'stale' }].map((change) => ({
        ...item, availableCommands: [{ kind: 'record-worker-feedback' as const, address: { ...address, ...change } }],
      })),
    ]) expect(feedbackInboxTarget([absent], scope)).toBeUndefined();
    expect(feedbackInboxTarget([item, { ...item }], scope)).toBeUndefined();
    expect(feedbackInboxTarget([item], { ...scope, observation: undefined })).toBeUndefined();
    expect(feedbackInboxTarget([item], { ...scope, observation: { ...scope.observation, status: 'blocked' } })).toBeUndefined();
  });
});
