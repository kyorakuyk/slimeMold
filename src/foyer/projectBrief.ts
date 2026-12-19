import { approveDecision, createDecision } from '../projectControl/state';
import type { Decision, ProjectControlSnapshot } from '../projectControl/types';

export const modes = ['collaborative', 'delegated'] as const;
export const approaches = ['iterative', 'waterfall', 'spiral'] as const;
export type ProjectStrategy = {
  participation: typeof modes[number];
  approach: typeof approaches[number];
  criteria: string;
};
export type ProjectReview = { strategyId: string; planId?: string; evidence: string };
const strategyKey = 'foyer.project-strategy.v1';
const reviewKey = 'foyer.manual-acceptance.v1';
type Stamp = { projectId: string; sessionId: string; id: string; now: string };

function current(snapshot: ProjectControlSnapshot, sessionId: string, key: string) {
  return [...snapshot.decisions].reverse().find((d) => d.sessionId === sessionId && d.key === key && d.status === 'approved');
}

export function readStrategy(snapshot: ProjectControlSnapshot, sessionId: string) {
  const decision = current(snapshot, sessionId, strategyKey);
  const v = decision?.value as Partial<ProjectStrategy> | null | undefined;
  if (!decision || !v || !modes.includes(v.participation as ProjectStrategy['participation'])
      || !approaches.includes(v.approach as ProjectStrategy['approach']) || typeof v.criteria !== 'string' || !v.criteria.trim()) return undefined;
  return { decision, value: v as ProjectStrategy };
}

export function readReview(snapshot: ProjectControlSnapshot, sessionId: string) {
  const strategy = readStrategy(snapshot, sessionId);
  const decision = current(snapshot, sessionId, reviewKey);
  const v = decision?.value as Partial<ProjectReview> | null | undefined;
  if (!strategy || !decision || !v || v.strategyId !== strategy.decision.id || v.planId !== readManualPlan(snapshot, sessionId)?.decision.id
      || typeof v.evidence !== 'string' || !v.evidence.trim()) return undefined;
  return { decision, value: v as ProjectReview };
}

function record(snapshot: ProjectControlSnapshot, stamp: Stamp, key: string, value: unknown): ProjectControlSnapshot {
  const session = snapshot.sessions.find((s) => s.id === stamp.sessionId && s.projectId === stamp.projectId);
  if (!session || snapshot.activeSessionId !== session.id) throw new Error('Project session has changed');
  if (snapshot.decisions.some((d) => d.id === stamp.id)) throw new Error('Decision ID is already in use');
  const previous = current(snapshot, session.id, key);
  const decision: Decision = approveDecision(createDecision({
    ...stamp, key, value, version: 1, supersedesId: previous?.id,
  }), 'user', stamp.now);
  return {
    ...snapshot,
    decisions: [...snapshot.decisions.map((d) => d.id === previous?.id
      ? { ...d, status: 'superseded' as const, updatedAt: stamp.now } : d), decision],
    sessions: snapshot.sessions.map((s) => s.id === session.id
      ? { ...s, decisionIds: [...s.decisionIds, decision.id], updatedAt: stamp.now } : s),
  };
}

export function saveStrategy(snapshot: ProjectControlSnapshot, stamp: Stamp, value: ProjectStrategy) {
  if (!modes.includes(value.participation) || !approaches.includes(value.approach) || !value.criteria.trim()) {
    throw new Error('Project strategy needs valid settings and acceptance criteria');
  }
  const previous = readStrategy(snapshot, stamp.sessionId)?.value;
  const criteria = value.criteria.trim();
  if (previous?.participation === value.participation && previous.approach === value.approach && previous.criteria === criteria) {
    return snapshot;
  }
  return record(snapshot, stamp, strategyKey, { ...value, criteria } satisfies ProjectStrategy);
}

export function saveReview(snapshot: ProjectControlSnapshot, stamp: Stamp, strategyId: string, evidence: string) {
  if (!evidence.trim() || readStrategy(snapshot, stamp.sessionId)?.decision.id !== strategyId) {
    throw new Error('Acceptance needs evidence for the current project strategy');
  }
  const plan = readManualPlan(snapshot, stamp.sessionId);
  if (plan && plan.value.verified.length !== plan.value.tasks.length) throw new Error('Verify all manual steps before accepting delivery');
  return record(snapshot, stamp, reviewKey, { strategyId, planId: plan?.decision.id, evidence: evidence.trim() } satisfies ProjectReview);
}

export type ManualPlan = { strategyId: string; tasks: readonly string[]; verified: readonly number[] };
const manualPlanKey = 'foyer.manual-plan.v1';

export function readManualPlan(snapshot: ProjectControlSnapshot, sessionId: string): { decision: Decision; value: ManualPlan } | undefined {
  const strategy = readStrategy(snapshot, sessionId);
  const decision = current(snapshot, sessionId, manualPlanKey);
  const v = decision?.value as Partial<ManualPlan> | null | undefined;
  if (!strategy || !decision || !v || v.strategyId !== strategy.decision.id
      || !Array.isArray(v.tasks) || v.tasks.length < 1 || !v.tasks.every((task) => typeof task === 'string' && task.trim())
      || !Array.isArray(v.verified) || !v.verified.every((index) => Number.isInteger(index) && index >= 0 && index < v.tasks!.length)) return undefined;
  return { decision, value: v as ManualPlan };
}

export function saveManualPlan(snapshot: ProjectControlSnapshot, stamp: Stamp, strategyId: string, lines: string) {
  const previous = readManualPlan(snapshot, stamp.sessionId);
  const tasks = lines.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (readStrategy(snapshot, stamp.sessionId)?.decision.id !== strategyId || !tasks.length || tasks.length > 12
      || tasks.some((task) => task.length > 160) || new Set(tasks).size !== tasks.length) {
    throw new Error('Plan needs 1–12 unique steps (up to 160 characters each) for the current strategy');
  }
  if (previous && previous.value.tasks.length === tasks.length && previous.value.tasks.every((item, i) => item === tasks[i])) {
    return snapshot;
  }
  return record(snapshot, stamp, manualPlanKey, { strategyId, tasks, verified: [] } satisfies ManualPlan);
}

export function verifyManualTask(snapshot: ProjectControlSnapshot, stamp: Stamp, planId: string, index: number) {
  const plan = readManualPlan(snapshot, stamp.sessionId);
  if (!plan || plan.decision.id !== planId || !Number.isInteger(index) || index < 0 || index >= plan.value.tasks.length
      || plan.value.verified.includes(index) || (index > 0 && !plan.value.verified.includes(index - 1))) {
    throw new Error('Only the next step of the current manual plan can be verified');
  }
  return record(snapshot, stamp, manualPlanKey, { ...plan.value, verified: [...plan.value.verified, index] } satisfies ManualPlan);
}
