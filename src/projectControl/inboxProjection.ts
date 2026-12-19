import type { DomainEvent } from '../domain/contracts';
import { graphGrowthProjection, type GraphGrowthNode } from './graphGrowthProjection';
import type { ProjectTaskGraph } from './types';
import { appendRuntimeInboxItems } from './inboxProjectionRuntimeSources';
import {
  WORK_ORDER_PREFLIGHT_COMPLETED_EVENT,
  WORK_ORDER_PREFLIGHT_WAIVED_EVENT,
} from './workOrderPreflight';
import type { InboxItem, InboxOption, InboxProjectionInput } from './inboxProjectionTypes';
import { workerFeedbackView } from './workerFeedbackDecision';
export type {
  InboxCommand,
  InboxIntervention,
  InboxItem,
  InboxOption,
  InboxProjectionInput,
  InboxSourceType,
} from './inboxProjectionTypes';

interface RankedItem {
  item: InboxItem;
  score: number;
  order: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function payloadOf(event: DomainEvent): Record<string, unknown> {
  return isRecord(event.payload) ? event.payload : {};
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function durationSince(value: unknown, nowMs: number): number | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? Math.max(0, nowMs - time) : null;
}

function graphIdOf(event: DomainEvent): string | undefined {
  return text(event.source?.objectId) ?? text(payloadOf(event).taskGraphId);
}

function taskKey(graphId: string, taskId: string): string {
  return `${graphId}\u0000${taskId}`;
}

function uniqueTaskGraphs(taskGraphs: readonly ProjectTaskGraph[]): Map<string, ProjectTaskGraph> {
  const graphs = new Map<string, ProjectTaskGraph>();
  const duplicates = new Set<string>();
  for (const graph of taskGraphs) {
    if (graphs.has(graph.id)) duplicates.add(graph.id);
    else graphs.set(graph.id, graph);
  }
  for (const graphId of duplicates) graphs.delete(graphId);
  return graphs;
}

function blockedDescendantIds(
  graphId: string,
  taskId: string,
  graphs: ReadonlyMap<string, ProjectTaskGraph>,
  nodesByTask: ReadonlyMap<string, GraphGrowthNode>,
): string[] {
  const taskGraph = graphs.get(graphId);
  if (!taskGraph) return [];
  const dependents = new Map<string, string[]>();
  for (const task of taskGraph.tasks) {
    for (const dependencyId of task.dependsOn) {
      const values = dependents.get(dependencyId) ?? [];
      values.push(task.id);
      dependents.set(dependencyId, values);
    }
  }
  const visited = new Set([taskId]);
  const pending = [...(dependents.get(taskId) ?? [])];
  const blocked = new Set<string>();
  while (pending.length > 0) {
    const next = pending.shift()!;
    if (visited.has(next)) continue;
    visited.add(next);
    if (nodesByTask.get(taskKey(graphId, next))?.status === 'blocked') blocked.add(next);
    pending.push(...(dependents.get(next) ?? []));
  }
  return [...blocked];
}

function blockedDescendants(
  graphId: string,
  taskId: string,
  graphs: ReadonlyMap<string, ProjectTaskGraph>,
  nodesByTask: ReadonlyMap<string, GraphGrowthNode>,
): number {
  return blockedDescendantIds(graphId, taskId, graphs, nodesByTask).length;
}

function sourceEventForNode(
  node: GraphGrowthNode,
  eventsById: ReadonlyMap<string, DomainEvent>,
  eventType: string,
): DomainEvent | undefined {
  return node.eventIds
    .map((id) => eventsById.get(id))
    .filter((event): event is DomainEvent => !!event && event.eventType === eventType)
    .filter((event) => !node.graphId || graphIdOf(event) === node.graphId)
    .sort((left, right) => left.sequence - right.sequence)
    .at(-1);
}

function feedbackOptions(value: unknown): InboxOption[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((option): InboxOption[] => {
    if (!isRecord(option)) return [];
    const id = text(option.id);
    const label = text(option.label);
    return id && label ? [{ id, label }] : [];
  });
}

function preflightOptions(value: unknown): InboxOption[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((option, index): InboxOption[] => {
    const label = text(option);
    return label ? [{ id: `option-${index}`, label }] : [];
  });
}

/** Project active task-level feedback and blocking facts from the same event prefix as the living graph. */
export function projectInbox(input: InboxProjectionInput): InboxItem[] {
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) throw new Error('Inbox projection now must be a valid timestamp');
  const events = input.projectId
    ? input.events.filter((event) => event.streamId === input.projectId).slice().sort((a, b) => a.sequence - b.sequence)
    : [];
  const lastSequence = events.reduce((latest, event) => Math.max(latest, event.sequence), 0);
  const suppliedProjection = input.graphProjection;
  const canReuseProjection = !!input.projectId
    && !!suppliedProjection
    && input.graphProjectionProjectId === input.projectId
    && input.graphProjectionEvents === input.events
    && events.length === input.events.length
    && input.events.every((event) => event.streamId === input.projectId)
    && suppliedProjection.uptoSeq === lastSequence
    && suppliedProjection.lastSequence === lastSequence;
  const graph = canReuseProjection && suppliedProjection
    ? suppliedProjection
    : graphGrowthProjection(events, lastSequence);
  const graphs = uniqueTaskGraphs(input.projectControl.taskGraphs ?? []);
  const nodesByTask = new Map<string, GraphGrowthNode>();
  const eventsById = new Map(events.map((event) => [event.eventId, event]));
  for (const node of graph.nodes) {
    if (node.kind === 'task' && node.graphId && node.taskId) {
      nodesByTask.set(taskKey(node.graphId, node.taskId), node);
    }
  }
  const ranked: RankedItem[] = [];
  let order = 0;
  const add = (item: Omit<InboxItem, 'projectId' | 'waitingDurationMs'>, waitingSince: unknown) => {
    const waitingDurationMs = durationSince(waitingSince, nowMs);
    const projected: InboxItem = { ...item, projectId: input.projectId, waitingDurationMs };
    ranked.push({
      item: projected,
      score: projected.blockedDownstreamTaskCount * (waitingDurationMs ?? 0),
      order,
    });
    order += 1;
  };

  const taskNodes = graph.nodes
    .map((node, index) => ({ node, index }))
    .filter(({ node }) => (
      node.kind === 'task' && (node.status === 'waiting-feedback' || node.status === 'blocked')
    ))
    .sort((left, right) => {
      const leftType = left.node.status === 'waiting-feedback' ? 'TaskFeedbackRequested' : 'TaskBlocked';
      const rightType = right.node.status === 'waiting-feedback' ? 'TaskFeedbackRequested' : 'TaskBlocked';
      const leftEvent = sourceEventForNode(left.node, eventsById, leftType);
      const rightEvent = sourceEventForNode(right.node, eventsById, rightType);
      return (leftEvent?.sequence ?? Number.MAX_SAFE_INTEGER) - (rightEvent?.sequence ?? Number.MAX_SAFE_INTEGER)
        || left.index - right.index;
    })
    .map(({ node }) => node);
  for (const node of taskNodes) {
    if (!node.graphId || !node.taskId) continue;
    const taskGraph = graphs.get(node.graphId);
    const task = taskGraph?.tasks.find((candidate) => candidate.id === node.taskId);
    const feedback = node.status === 'waiting-feedback';
    const sourceEvent = sourceEventForNode(node, eventsById, feedback ? 'TaskFeedbackRequested' : 'TaskBlocked');
    const payload = sourceEvent ? payloadOf(sourceEvent) : {};
    const question = text(payload.ambiguity);
    const feedbackId = text(payload.feedbackId);
    const validFeedback = feedback && input.projectId && sourceEvent && workerFeedbackView({
      projectId: input.projectId, projectControl: input.projectControl, workerRuns: input.workerRuns ?? [],
      sourceEvent, events, now: input.now,
    });
    add({
      id: feedback
        ? `task-feedback:${node.graphId}:${node.taskId}:${feedbackId ?? 'status'}`
        : `task-blocked:${node.graphId}:${node.taskId}`,
      sourceType: feedback ? 'task-feedback' : 'task-blocked',
      title: feedback ? question ?? task?.title ?? node.label : task?.title ?? node.label,
      summary: feedback ? question ?? task?.description ?? '' : text(payload.reason) ?? node.error ?? task?.description ?? '',
      ...(node.sessionId ? { sessionId: node.sessionId } : {}),
      taskGraphId: node.graphId,
      taskId: node.taskId,
      graphNodeId: node.id,
      ...(sourceEvent ? { sourceEventId: sourceEvent.eventId } : {}),
      blockedDownstreamTaskCount: blockedDescendants(node.graphId, node.taskId, graphs, nodesByTask),
      options: validFeedback ? validFeedback.request.options : feedback ? feedbackOptions(payload.options) : [],
      ...(text(payload.recommendation) ? { recommendation: text(payload.recommendation) } : {}),
      ...(validFeedback ? { workerFeedback: {
        choice: validFeedback.choice, expired: validFeedback.expired, inconsistent: validFeedback.inconsistent,
      } } : {}),
      availableCommands: validFeedback && !validFeedback.choice && !validFeedback.expired && !validFeedback.inconsistent
        ? [{ kind: 'record-worker-feedback', address: validFeedback.address }] : [],
    }, sourceEvent?.occurredAt ?? task?.updatedAt ?? taskGraph?.updatedAt);
  }

  // A saved approved graph can be valid even when older journals have no graph
  // snapshot event. Show exact waiting receipts without inventing a graph node.
  if (input.projectId && input.workerRuns?.length) {
    for (const sourceEvent of events) {
      if (sourceEvent.eventType !== 'TaskFeedbackRequested') continue;
      const payload = payloadOf(sourceEvent);
      const graphId = graphIdOf(sourceEvent), taskId = text(payload.taskId);
      if (!graphId || !taskId || nodesByTask.has(taskKey(graphId, taskId))) continue;
      const verified = workerFeedbackView({
        projectId: input.projectId, projectControl: input.projectControl, workerRuns: input.workerRuns,
        sourceEvent, events, now: input.now,
      });
      const taskGraph = graphs.get(graphId);
      if (!verified || !taskGraph) continue;
      add({
        id: `task-feedback:${graphId}:${taskId}:${verified.address.feedbackId}`,
        sourceType: 'task-feedback', title: verified.request.ambiguity, summary: '',
        sessionId: taskGraph.sessionId, taskGraphId: graphId, taskId,
        sourceEventId: sourceEvent.eventId,
        blockedDownstreamTaskCount: 0,
        options: verified.request.options, recommendation: verified.request.recommendation,
        workerFeedback: { choice: verified.choice, expired: verified.expired, inconsistent: verified.inconsistent },
        availableCommands: !verified.choice && !verified.expired && !verified.inconsistent
          ? [{ kind: 'record-worker-feedback', address: verified.address }] : [],
      }, sourceEvent.occurredAt);
    }
  }

  const sessionNodeIds = new Set(graph.nodes
    .filter((node) => node.kind === 'session')
    .map((node) => node.id));
  const blockedCountForSession = (sessionId: string): number => graph.nodes.filter((node) => (
    node.kind === 'task' && node.sessionId === sessionId && node.status === 'blocked'
  )).length;
  const sessions = input.projectId
    ? input.projectControl.sessions.filter((session) => session.projectId === input.projectId)
    : [];

  for (const session of sessions) {
    const sessionNodeId = `session:${session.id}`;
    for (const question of session.openQuestions) {
      if (question.status !== 'open') continue;
      add({
        id: `open-question:${session.id}:${question.id}`,
        sourceType: 'open-question',
        title: question.prompt,
        summary: '',
        sessionId: session.id,
        ...(sessionNodeIds.has(sessionNodeId) ? { graphNodeId: sessionNodeId } : {}),
        blockedDownstreamTaskCount: blockedCountForSession(session.id),
        options: [],
        availableCommands: [{ kind: 'open-session', sessionId: session.id }],
      }, question.createdAt);
    }

    const brief = session.briefId
      ? input.projectControl.briefs.find((item) => item.id === session.briefId && item.sessionId === session.id)
      : undefined;
    if (brief?.approval === 'draft') {
      const draftGraph = session.taskGraphId ? graphs.get(session.taskGraphId) : undefined;
      add({
        id: `brief-approval:${session.id}:${brief.id}:${brief.briefVersion}`,
        sourceType: 'brief-approval',
        title: brief.goal,
        summary: '',
        sessionId: session.id,
        ...(sessionNodeIds.has(sessionNodeId) ? { graphNodeId: sessionNodeId } : {}),
        blockedDownstreamTaskCount: draftGraph?.approval === 'draft' ? draftGraph.tasks.length : blockedCountForSession(session.id),
        options: [],
        availableCommands: [{ kind: 'approve-brief', sessionId: session.id, briefId: brief.id }],
      }, brief.updatedAt);
    }

    const architecture = session.architectureId
      ? input.projectControl.architectures.find((item) => item.id === session.architectureId && item.sessionId === session.id)
      : undefined;
    if (architecture?.approval === 'draft') {
      const draftGraph = session.taskGraphId ? graphs.get(session.taskGraphId) : undefined;
      add({
        id: `architecture-approval:${session.id}:${architecture.id}:${architecture.architectureVersion}`,
        sourceType: 'architecture-approval',
        title: architecture.overview,
        summary: '',
        sessionId: session.id,
        ...(sessionNodeIds.has(sessionNodeId) ? { graphNodeId: sessionNodeId } : {}),
        blockedDownstreamTaskCount: draftGraph?.approval === 'draft' ? draftGraph.tasks.length : blockedCountForSession(session.id),
        options: [],
        availableCommands: [{ kind: 'approve-architecture', sessionId: session.id, architectureId: architecture.id }],
      }, architecture.updatedAt);
    }

    const taskGraph = session.taskGraphId ? graphs.get(session.taskGraphId) : undefined;
    if (taskGraph?.approval === 'draft') {
      const taskNode = taskGraph.tasks
        .map((task) => nodesByTask.get(taskKey(taskGraph.id, task.id)))
        .find((node): node is GraphGrowthNode => !!node);
      add({
        id: `task-graph-approval:${session.id}:${taskGraph.id}:${taskGraph.graphVersion}`,
        sourceType: 'task-graph-approval',
        title: taskGraph.tasks[0]?.title ?? taskGraph.id,
        summary: '',
        sessionId: session.id,
        taskGraphId: taskGraph.id,
        ...(taskNode ? { graphNodeId: taskNode.id } : sessionNodeIds.has(sessionNodeId) ? { graphNodeId: sessionNodeId } : {}),
        blockedDownstreamTaskCount: taskGraph.tasks.length,
        options: [],
        availableCommands: [{ kind: 'approve-task-graph', sessionId: session.id, taskGraphId: taskGraph.id }],
      }, taskGraph.updatedAt);
    }
  }

  const waivedPreflightIds = new Set(events
    .filter((event) => event.eventType === WORK_ORDER_PREFLIGHT_WAIVED_EVENT)
    .map((event) => text(payloadOf(event).preflightId))
    .filter((id): id is string => !!id));
  const latestPreflights = new Map<string, DomainEvent>();
  for (const event of events) {
    if (event.eventType !== WORK_ORDER_PREFLIGHT_COMPLETED_EVENT) continue;
    const payload = payloadOf(event);
    const graphId = text(payload.taskGraphId);
    const taskId = text(payload.taskId);
    const currentGraph = graphId ? graphs.get(graphId) : undefined;
    if (!graphId || !taskId || !currentGraph || payload.graphVersion !== currentGraph.graphVersion) continue;
    latestPreflights.set(taskKey(graphId, taskId), event);
  }
  for (const event of latestPreflights.values()) {
    const payload = payloadOf(event);
    const preflightId = text(payload.preflightId);
    const graphId = text(payload.taskGraphId);
    const taskId = text(payload.taskId);
    if (!preflightId || !graphId || !taskId || waivedPreflightIds.has(preflightId)) continue;
    if (!Array.isArray(payload.guessPoints)) continue;
    payload.guessPoints.forEach((value, index) => {
      if (!isRecord(value) || value.severity !== 'blocking') return;
      const question = text(value.question);
      if (!question) return;
      const graphNode = nodesByTask.get(taskKey(graphId, taskId));
      const mode = payload.mode === 'gate' ? 'gate' : 'shadow';
      add({
        id: `work-order-preflight:${preflightId}:${index}`,
        sourceType: 'work-order-preflight',
        title: question,
        summary: text(value.quote) ?? '',
        taskGraphId: graphId,
        taskId,
        ...(graphNode ? { graphNodeId: graphNode.id } : {}),
        sourceEventId: event.eventId,
        blockedDownstreamTaskCount: mode === 'gate'
          ? 1 + blockedDescendants(graphId, taskId, graphs, nodesByTask)
          : 0,
        options: preflightOptions(value.options),
        availableCommands: [],
      }, payload.createdAt ?? event.occurredAt);
    });
  }

  appendRuntimeInboxItems(
    input,
    add,
    [...graphs.values()],
    (graphId, taskId) => nodesByTask.get(taskKey(graphId, taskId)),
    (graphId, taskId) => blockedDescendantIds(graphId, taskId, graphs, nodesByTask),
  );

  return ranked
    .sort((left, right) => right.score - left.score || left.order - right.order)
    .map(({ item }) => item);
}
