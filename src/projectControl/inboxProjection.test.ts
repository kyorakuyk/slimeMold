import { describe, expect, it, vi } from 'vitest';
import { createAttemptId, createTaskExecutionId } from '../domain/execution';
import * as graphGrowthProjectionModule from './graphGrowthProjection';
import { graphGrowthProjection } from './graphGrowthProjection';
import { createFeedbackRequest } from './protocol';
import type { ProjectControlSnapshot, ProjectSession } from './types';
import { eventStream, graph, GRAPH_ID, PROJECT_ID, RUN_ID, task } from './graphGrowthProjectionTestUtils';
import { projectInbox } from './inboxProjection';

const NOW = '2026-10-20T01:00:00.000Z';

function emptyProjectControl(overrides: Partial<ProjectControlSnapshot> = {}): ProjectControlSnapshot {
  return {
    version: 1,
    activeSessionId: null,
    sessions: [],
    decisions: [],
    briefs: [],
    architectures: [],
    issues: [],
    taskGraphs: [],
    ...overrides,
  };
}

function createQuestionSession(overrides: Partial<ProjectSession> = {}): ProjectSession {
  return {
    version: 1,
    id: 'session-inbox-questions',
    projectId: PROJECT_ID,
    status: 'clarifying',
    messages: [],
    openQuestions: [],
    decisionIds: [],
    createdAt: '2026-10-20T00:00:00.000Z',
    updatedAt: '2026-10-20T00:00:00.000Z',
    ...overrides,
  };
}

function appendFeedback(
  stream: ReturnType<typeof eventStream>,
  taskId: string,
  feedbackId: string,
) {
  stream.addQueued(taskId);
  stream.addStarted(taskId);
  const taskExecutionId = createTaskExecutionId(RUN_ID, taskId);
  const attemptId = createAttemptId(taskExecutionId, 1);
  const request = createFeedbackRequest({
    schemaVersion: 1,
    feedbackId,
    projectId: PROJECT_ID,
    taskId,
    parentTaskId: 'task-parent',
    attemptId,
    contextVersion: 1,
    ambiguity: `Need a decision for ${taskId}`,
    affectedScope: [`src/${taskId}.ts`],
    affectedAcceptance: [{ projectId: PROJECT_ID, kind: 'acceptance', id: `acceptance-${taskId}`, version: 1 }],
    options: [
      { id: 'keep', label: 'Keep compatibility' },
      { id: 'remove', label: 'Remove compatibility' },
    ],
    recommendation: 'Keep compatibility',
    blocking: true,
    requestedBy: { projectId: PROJECT_ID, agentId: 'worker-1', role: 'worker', taskId },
    sourceRefs: [{ projectId: PROJECT_ID, kind: 'task', id: taskId, version: 1 }],
    expiresAt: '2026-10-20T02:00:00.000Z',
  });
  return stream.append(
    'TaskFeedbackRequested',
    'TaskExecution',
    taskExecutionId,
    { ...request, runId: RUN_ID, taskId, taskExecutionId, attemptId, attempt: 1 },
    { sourceId: GRAPH_ID },
  );
}

function appendBlocked(
  stream: ReturnType<typeof eventStream>,
  taskId: string,
  blockedBy: string[],
) {
  stream.addQueued(taskId);
  const taskExecutionId = createTaskExecutionId(RUN_ID, taskId);
  return stream.append(
    'TaskBlocked',
    'TaskExecution',
    taskExecutionId,
    { runId: RUN_ID, taskId, taskExecutionId, blockedBy, reason: 'dependency pending' },
    { sourceId: GRAPH_ID },
  );
}

describe('projectInbox', () => {
  it('projects one feedback/blocked item per yellow Task node and links each item to the live graph', () => {
    const stream = eventStream();
    const taskGraph = graph(GRAPH_ID, [
      task('task-feedback', 'core'),
      task('task-blocked', 'ui', ['task-feedback']),
    ]);
    stream.addGraph(taskGraph);
    const feedbackEvent = appendFeedback(stream, 'task-feedback', 'feedback-1');
    appendBlocked(stream, 'task-blocked', ['task-feedback']);

    const items = projectInbox({
      projectId: PROJECT_ID,
      projectControl: emptyProjectControl({ taskGraphs: [taskGraph] }),
      events: stream.events,
      now: NOW,
    });
    const graphProjection = graphGrowthProjection(stream.events, stream.events.at(-1)!.sequence);
    const yellowTaskNodes = graphProjection.nodes.filter((node) => (
      node.kind === 'task' && (node.status === 'waiting-feedback' || node.status === 'blocked')
    ));
    const eventItems = items.filter((item) => item.sourceType === 'task-feedback' || item.sourceType === 'task-blocked');
    const feedback = eventItems.find((item) => item.taskId === 'task-feedback');
    const blocked = eventItems.find((item) => item.taskId === 'task-blocked');

    expect(eventItems).toHaveLength(yellowTaskNodes.length);
    expect(eventItems.map((item) => item.graphNodeId).sort()).toEqual(yellowTaskNodes.map((node) => node.id).sort());
    expect(feedback).toMatchObject({
      sourceType: 'task-feedback',
      id: 'task-feedback:graph-live-graph:task-feedback:feedback-1',
      graphNodeId: 'task:graph-live-graph:task-feedback',
      blockedDownstreamTaskCount: 1,
      title: 'Need a decision for task-feedback',
      recommendation: 'Keep compatibility',
      options: [
        { id: 'keep', label: 'Keep compatibility' },
        { id: 'remove', label: 'Remove compatibility' },
      ],
    });
    expect(feedback?.waitingDurationMs).toBe(Date.parse(NOW) - Date.parse(feedbackEvent.occurredAt));
    expect(feedback?.availableCommands).toEqual([]);
    expect(blocked).toMatchObject({
      sourceType: 'task-blocked',
      graphNodeId: 'task:graph-live-graph:task-blocked',
      blockedDownstreamTaskCount: 0,
      summary: 'dependency pending',
    });
  });

  it('reuses a graph projection only when it is bound to the identical project event snapshot', () => {
    const stream = eventStream();
    const taskGraph = graph(GRAPH_ID, [task('task-reuse', 'core')]);
    stream.addGraph(taskGraph);
    appendFeedback(stream, 'task-reuse', 'feedback-reuse');
    const lastSequence = stream.events.at(-1)!.sequence;
    const graphProjection = graphGrowthProjection(stream.events, lastSequence);
    const graphProjectionSpy = vi.spyOn(graphGrowthProjectionModule, 'graphGrowthProjection');
    graphProjectionSpy.mockClear();

    const items = projectInbox({
      projectId: PROJECT_ID,
      projectControl: emptyProjectControl({ taskGraphs: [taskGraph] }),
      events: stream.events,
      now: NOW,
      graphProjection,
      graphProjectionEvents: stream.events,
      graphProjectionProjectId: PROJECT_ID,
    });

    expect(graphProjectionSpy).not.toHaveBeenCalled();
    expect(items).toHaveLength(1);
    expect(items[0].graphNodeId).toBe('task:graph-live-graph:task-reuse');
    graphProjectionSpy.mockRestore();
  });

  it('ranks by blocked downstream impact times wait duration and preserves event order for ties', () => {
    const stream = eventStream();
    const taskGraph = graph(GRAPH_ID, [
      task('task-low-impact', 'core'),
      task('task-low-child', 'ui', ['task-low-impact']),
      task('task-high-impact', 'core'),
      task('task-high-child-a', 'ui', ['task-high-impact']),
      task('task-high-child-b', 'ui', ['task-high-impact']),
    ]);
    stream.addGraph(taskGraph);
    const lowFeedback = appendFeedback(stream, 'task-low-impact', 'feedback-low');
    const highFeedback = appendFeedback(stream, 'task-high-impact', 'feedback-high');
    const firstBlocked = appendBlocked(stream, 'task-low-child', ['task-low-impact']);
    appendBlocked(stream, 'task-high-child-a', ['task-high-impact']);
    appendBlocked(stream, 'task-high-child-b', ['task-high-impact']);

    const input = {
      projectId: PROJECT_ID,
      projectControl: emptyProjectControl({ taskGraphs: [taskGraph] }),
      events: stream.events,
      now: NOW,
    };
    const items = projectInbox(input);
    const repeated = projectInbox(input);
    const low = items.find((item) => item.taskId === 'task-low-impact');
    const high = items.find((item) => item.taskId === 'task-high-impact');
    const blockedItems = items.filter((item) => item.sourceType === 'task-blocked');

    expect(low?.blockedDownstreamTaskCount).toBe(1);
    expect(high?.blockedDownstreamTaskCount).toBe(2);
    expect((high?.blockedDownstreamTaskCount ?? 0) * (high?.waitingDurationMs ?? 0))
      .toBeGreaterThan((low?.blockedDownstreamTaskCount ?? 0) * (low?.waitingDurationMs ?? 0));
    expect(items.indexOf(high!)).toBeLessThan(items.indexOf(low!));
    expect(blockedItems.map((item) => item.taskId)).toEqual([
      'task-low-child',
      'task-high-child-a',
      'task-high-child-b',
    ]);
    expect(items.map((item) => item.id)).toEqual(repeated.map((item) => item.id));
    expect(Date.parse(NOW) - Date.parse(highFeedback.occurredAt))
      .toBeLessThan(Date.parse(NOW) - Date.parse(lowFeedback.occurredAt));
    expect(firstBlocked.eventType).toBe('TaskBlocked');
  });

  it('projects open questions and draft artifact approvals, then removes answered/approved entries', () => {
    const sessionId = 'session-inbox-questions';
    const currentSession = createQuestionSession({
      id: sessionId,
      openQuestions: [
        { id: 'question-open', prompt: 'Which API should be preserved?', status: 'open', createdAt: '2026-10-20T00:10:00.000Z' },
        { id: 'question-answered', prompt: 'Already answered?', status: 'answered', answer: 'yes', createdAt: '2026-10-20T00:05:00.000Z' },
        { id: 'question-deferred', prompt: 'Deferred question', status: 'deferred', createdAt: '2026-10-20T00:01:00.000Z' },
      ],
      briefId: 'brief-draft',
      architectureId: 'architecture-draft',
      taskGraphId: 'graph-draft',
    });
    const draftGraph = { ...graph('graph-draft', [task('draft-task', 'core')]), sessionId, approval: 'draft' as const };
    const projectControl = emptyProjectControl({
      activeSessionId: sessionId,
      sessions: [currentSession],
      briefs: [{
        version: 1,
        id: 'brief-draft',
        sessionId,
        briefVersion: 1,
        goal: 'Preserve the API contract',
        users: [], scope: [], nonGoals: [], constraints: [], acceptanceCriteria: [], assumptions: [],
        approval: 'draft', createdAt: '2026-10-20T00:00:00.000Z', updatedAt: '2026-10-20T00:00:00.000Z',
      }],
      architectures: [{
        version: 1,
        id: 'architecture-draft',
        sessionId,
        briefId: 'brief-draft',
        architectureVersion: 1,
        overview: 'A small modular implementation',
        modules: [], interfaces: [], tasks: [], risks: [],
        approval: 'draft', createdAt: '2026-10-20T00:00:00.000Z', updatedAt: '2026-10-20T00:00:00.000Z',
      }],
      taskGraphs: [draftGraph],
    });

    const items = projectInbox({ projectId: PROJECT_ID, projectControl, events: [], now: NOW });
    expect(items.map((item) => item.sourceType).sort()).toEqual([
      'open-question',
      'brief-approval',
      'architecture-approval',
      'task-graph-approval',
    ].sort());
    expect(items.find((item) => item.sourceType === 'open-question')).toMatchObject({
      id: 'open-question:session-inbox-questions:question-open',
      title: 'Which API should be preserved?',
      availableCommands: [{ kind: 'open-session', sessionId }],
    });
    expect(items.find((item) => item.sourceType === 'brief-approval')?.availableCommands)
      .toContainEqual({ kind: 'approve-brief', sessionId, briefId: 'brief-draft' });
    expect(items.find((item) => item.sourceType === 'architecture-approval')?.availableCommands)
      .toContainEqual({ kind: 'approve-architecture', sessionId, architectureId: 'architecture-draft' });
    expect(items.find((item) => item.sourceType === 'task-graph-approval')?.availableCommands)
      .toContainEqual({ kind: 'approve-task-graph', sessionId, taskGraphId: 'graph-draft' });

    const resolved = projectInbox({
      projectId: PROJECT_ID,
      projectControl: {
        ...projectControl,
        sessions: [{
          ...currentSession,
          openQuestions: currentSession.openQuestions.map((question) => (
            question.id === 'question-open' ? { ...question, status: 'answered' as const, answer: 'Use v2.' } : question
          )),
        }],
        briefs: projectControl.briefs.map((brief) => ({ ...brief, approval: 'approved' as const })),
        architectures: projectControl.architectures.map((architecture) => ({ ...architecture, approval: 'approved' as const })),
        taskGraphs: [draftGraph].map((item) => ({ ...item, approval: 'approved' as const })),
      },
      events: [],
      now: NOW,
    });
    expect(resolved).toEqual([]);
  });

  it('projects only blocking preflight guess points and removes them after a waiver event', () => {
    const stream = eventStream();
    const taskGraph = graph(GRAPH_ID, [task('task-preflight', 'module-preflight')]);
    stream.addGraph(taskGraph);
    const payload = {
      preflightId: 'preflight-1',
      taskGraphId: GRAPH_ID,
      taskId: 'task-preflight',
      graphVersion: 1,
      workOrderDigest: 'digest-1',
      model: 'synthetic-model',
      verdict: 'ambiguous',
      guessPoints: [
        { quote: 'old endpoint', question: 'Must v1 remain supported?', consequence: 'Changes scope', severity: 'blocking', options: ['Keep v1', 'Remove v1'] },
        { quote: 'button color', question: 'Which shade?', consequence: 'Visual detail only', severity: 'minor', options: ['Warm', 'Cool'] },
      ],
      droppedCount: 0,
      cost: { status: 'not-metered' },
      mode: 'shadow',
      createdAt: '2026-10-20T00:00:30.000Z',
    };
    stream.append('WorkOrderPreflightCompleted', 'TaskGraph', GRAPH_ID, payload, { sourceId: GRAPH_ID });

    const input = {
      projectId: PROJECT_ID,
      projectControl: emptyProjectControl({ taskGraphs: [taskGraph] }),
      events: stream.events,
      now: NOW,
    };
    const items = projectInbox(input);
    expect(items.filter((item) => item.sourceType === 'work-order-preflight')).toHaveLength(1);
    expect(items.find((item) => item.sourceType === 'work-order-preflight')).toMatchObject({
      id: 'work-order-preflight:preflight-1:0',
      title: 'Must v1 remain supported?',
      summary: 'old endpoint',
      graphNodeId: 'task:graph-live-graph:task-preflight',
      options: [
        { id: 'option-0', label: 'Keep v1' },
        { id: 'option-1', label: 'Remove v1' },
      ],
      availableCommands: [],
    });

    stream.append('WorkOrderPreflightWaived', 'TaskGraph', GRAPH_ID, {
      preflightId: 'preflight-1', taskGraphId: GRAPH_ID, taskId: 'task-preflight', graphVersion: 1,
      workOrderDigest: 'digest-1', decisionId: 'decision-1', mode: 'shadow', createdAt: NOW,
    }, { sourceId: GRAPH_ID });
    expect(projectInbox({ ...input, events: stream.events }).filter((item) => item.sourceType === 'work-order-preflight'))
      .toEqual([]);
  });
});
