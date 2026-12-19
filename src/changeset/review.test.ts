import { planIntegration } from './integrationPlan';
import { parseProjectControlSnapshot, serializeProjectControlSnapshot } from '../projectControl/persistence';
import { observeChangeSet } from './observeChangeSet';
import type { Attempt, BranchCapture } from '../steward/host';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { startProjectSessionCommand } from '../projectControl/commands/session';
import { projectReview, recordScopeApproval, reviewContext, type ReviewScope } from './review';
import ChangeSetReview from './ChangeSetReview';
import type { ProjectControlSnapshot } from '../projectControl/types';

const { saveProject, store } = vi.hoisted(() => {
  const saveProject = vi.fn(async () => '/repo');
  const store = {
    projectId: 'kitchen', projectPath: '/repo', projectControl: undefined as unknown as ProjectControlSnapshot,
    setProjectControl: (control: ProjectControlSnapshot) => { store.projectControl = control; }, saveProject,
  };
  return { saveProject, store };
});
vi.mock('../store/workflowStore', () => ({ useWorkflowStore: { getState: () => store } }));
vi.mock('../i18n/useT', () => ({ useT: () => (key: string) => key }));

const now = '2026-12-15T00:00:00Z';
function setup() {
  const projectId = 'kitchen', contractId = 'portion', sourceCommit = 'a'.repeat(40);
  const { snapshot } = startProjectSessionCommand({
    projectId, projectName: 'Menu', sessionId: 'session', issueId: 'issue', goal: 'Show portions', now,
  });
  const scope: ReviewScope = {
    projectId, contractId,
    inspection: { head: sourceCommit, manifest: {
      projectId, revision: 1, schema: 1, ownershipVersion: 2, attempts: [], stewards: [],
      contracts: [{
        id: contractId, revision: 1, sourceCommit, status: 'requested',
        need: { requester: 'menu', owner: 'units', file: 'units.ts', version: '1',
          signature: 'format()', invariants: 'zero-safe', conformanceTest: 'format.test.ts',
          compatibility: 'compatible', updateReason: 'show portions' },
      }],
    } },
  };
  const initial = snapshot.sessions[0].messages[0];
  snapshot.sessions[0].messages.push({ ...initial, id: 'follow-up', content: 'Use exact portion rounding' });
  const shown = projectReview(snapshot, scope, 'issue', 'follow-up');
  const locked = recordScopeApproval(snapshot, scope, shown, 'approval', now);
  return { snapshot, scope, shown, locked };
}

it('links the approved contract only to the expected current session, issue and source message', () => {
  const { snapshot, scope, shown, locked } = setup();
  expect(snapshot.decisions).toHaveLength(0);
  expect(locked.sessions[0].decisionIds).toEqual(['approval']);
  expect(projectReview(JSON.parse(JSON.stringify(locked)), scope, 'issue')).toMatchObject({
    phase: 'locked', runs: [], proposal: {
      sourceTurns: [{ threadId: 'session', turnId: 'follow-up' }],
    },
  });
  expect(() => recordScopeApproval(locked, scope, shown, 'second', now)).toThrow();
  expect(() => projectReview(locked, scope, 'other')).toThrow();
  expect(reviewContext(locked, { ...scope, projectId: 'other' })).toBeUndefined();
  expect(() => projectReview({ ...locked, activeSessionId: null }, scope, 'issue')).toThrow();
});

it('does not recycle a decision after manifest drift or detached decision history', () => {
  const { snapshot, scope, shown, locked } = setup();
  expect(() => projectReview({ ...locked, sessions: snapshot.sessions }, scope, 'issue')).toThrow();
  scope.inspection.manifest.contracts[0].need.invariants = 'negative values only';
  expect(() => projectReview(locked, scope, 'issue')).toThrow();
  expect(() => recordScopeApproval(snapshot, scope, shown, 'second', now)).toThrow();
});

it('persists only on explicit approval, and never interprets scope approval as host evidence', async () => {
  const { snapshot, scope } = setup();
  store.projectControl = snapshot;
  saveProject.mockClear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const target = document.body.appendChild(document.createElement('div'));
  const root = createRoot(target);
  const show = () => act(() => root.render(createElement(ChangeSetReview, { ...scope, path: '/repo' })));
  try {
    show();
    expect(saveProject).not.toHaveBeenCalled();
    expect(target.querySelector('button')).toBeNull();
    const select = target.querySelectorAll('select')[1];
    act(() => {
      select.value = select.options[2].value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(target.textContent).toContain('source · Use exact portion rounding');
    expect(saveProject).not.toHaveBeenCalled();
    await act(async () => { target.querySelector('button')!.click(); });
    expect(saveProject).toHaveBeenCalledTimes(1);
    expect(saveProject).toHaveBeenCalledWith({ projectId: 'kitchen', projectPath: '/repo' });
    expect(store.projectControl.decisions).toHaveLength(1);
    show();
    expect(target.querySelector('button')).toBeNull();
    expect(target.textContent).toContain('locked');
    expect(target.textContent).toContain('missing');
    expect(target.textContent).not.toContain('merged');
  } finally { act(() => root.unmount()); target.remove(); }
});


function activeReview() {
  const { locked, scope } = setup();
  const persisted = parseProjectControlSnapshot(serializeProjectControlSnapshot(locked));
  const { head: sourceCommit, manifest: m } = scope.inspection;
  const c = m.contracts[0];
  c.status = 'active';
  m.revision = 5;
  m.stewards = ['menu', 'units'].map(id => ({
    id, files: [id + '.ts'], responsibility: id + '-format',
    assignment: { kind: 'agent', profileId: id + '-profile' },
  }));
  m.attempts = m.stewards.map<Attempt>(({ id, files }, i) => ({
    snapshot: { projectId: scope.projectId, changeSetId: c.id, changeSetRevision: c.revision,
      ownershipVersion: m.ownershipVersion, stewardId: id, sourceCommit,
      contractVersions: { 'units.ts': '1' }, contextDigest: (i ? 'b' : 'c').repeat(64),
      policyVersion: 'm2', taskExecutionId: id + '-task', attemptId: id + '-attempt' },
    worktree: 'tree-' + id, targetIdentity: 'target-' + id, leases: [...files],
    readFiles: i ? [...files] : [], writtenFiles: i ? { [files[0]]: 'd'.repeat(64) } : {},
    status: 'active',
  }));
  const state = projectReview(persisted, scope, 'issue');
  const capture: BranchCapture = {
    id: 'f'.repeat(64),
    observation: { schema: 1, projectId: scope.projectId, changeSetId: c.id, changeSetRevision: c.revision,
      sourceCommit, capturedBy: 'host', suiteHash: 'a'.repeat(64), contractDigest: 'b'.repeat(64),
      branches: m.attempts.map(({ snapshot, targetIdentity, worktree, leases }, i) => ({
        snapshot, targetIdentity, worktree, command: 'git diff --binary --full-index --no-ext-diff --no-textconv --no-renames --no-color --no-relative HEAD --',
        observedFiles: { [leases[0]]: 'd'.repeat(64) }, exitCode: 0, diffBytes: i ? 15 : 0, diffHash: 'e'.repeat(64),
      })),
    },
  };
  return { persisted, state, scope, capture };
}

it('projects only an active current slice, refusing detached decisions, foreign projects and stray reads', () => {
  const { state, scope: { inspection }, capture } = activeReview();
  expect(observeChangeSet(state, inspection, capture)?.nodes.map(n => n.steward.id)).toEqual(['menu', 'units']);
  expect(observeChangeSet({ ...state, contractDecision: undefined }, inspection)).toBeUndefined();
  expect(observeChangeSet(state, { ...inspection, head: 'a'.repeat(39) + 'b' })).toBeUndefined();
  expect(observeChangeSet(state, { ...inspection, manifest: { ...inspection.manifest, projectId: 'other' } })).toBeUndefined();
  inspection.manifest.attempts[0].readFiles.push('units.ts');
  expect(observeChangeSet(state, inspection, capture)).toBeUndefined();
});

it('drops a capture on new writes, command substitution or mismatched host attempt', () => {
  const { state, scope: { inspection }, capture } = activeReview();
  const observe = () => observeChangeSet(state, inspection, capture)?.receipt;
  const proof = capture.observation.branches[0];
  expect(observe()).toBe(capture);
  const cmd = proof.command;
  proof.command = 'other';
  expect(observe()).toBeUndefined();
  proof.command = cmd;
  const attempt = proof.snapshot;
  proof.snapshot = { ...attempt, attemptId: 'other' };
  expect(observe()).toBeUndefined();
  proof.snapshot = attempt;
  inspection.manifest.attempts[1].writtenFiles['units.ts'] = '0'.repeat(64);
  expect(observe()).toBeUndefined();
});

it('selects a context by keyboard-accessible button after persisted approval, without I/O or pretend telemetry', () => {
  const { persisted, state, scope, capture } = activeReview();
  store.projectControl = persisted;
  saveProject.mockClear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const target = document.body.appendChild(document.createElement('div'));
  const root = createRoot(target);
  const onCapture = vi.fn();
  const show = (receipt?: BranchCapture) => act(() => root.render(createElement(ChangeSetReview, {
    ...scope, path: '/repo', capture: receipt, onCapture,
  })));
  try {
    show();
    const graph = target.querySelector('figure')!;
    expect(graph.textContent).toContain('menu-profile');
    expect(graph.textContent).toContain(state.proposal.sourceTurns[0].turnId);
    expect(graph.textContent).toContain('noReceipt');
    expect(graph.textContent).toContain('unverified');
    expect(graph.textContent).toContain('unknown');
    expect(graph.textContent).toContain('noBreakdown');
    expect(graph.querySelector('[draggable]')).toBeNull();
    const nodes = graph.querySelectorAll('button');
    expect(nodes).toHaveLength(2);
    act(() => nodes[1].click());
    expect(nodes[1].getAttribute('aria-pressed')).toBe('true');
    expect(graph.querySelector('section')!.id).toBe(nodes[1].getAttribute('aria-controls'));
    expect(graph.textContent).toContain('units-profile');
    expect(graph.textContent).not.toContain('menu-profile');
    show(capture);
    expect(graph.textContent).toContain(capture.id);
    expect(graph.textContent).toContain('15 B');
    expect(graph.textContent).toContain('units-attempt');
    show();
    expect(graph.textContent).not.toContain(capture.id);
    expect(target.textContent).toContain('missing');
    expect(saveProject).not.toHaveBeenCalled();
    expect(onCapture).not.toHaveBeenCalled();
    persisted.sessions[0].decisionIds = [];
    show(capture);
    expect(target.querySelector('figure')).toBeNull();
    expect(target.textContent).toContain('outdated');
  } finally { act(() => root.unmount()); target.remove(); }
});

it('shows an audit-only integration plan from two host-written leases, never a candidate or an approval', () => {
  const { persisted, scope, state, capture } = activeReview();
  expect(planIntegration(state, scope.inspection, capture)).toBeUndefined();
  scope.inspection.manifest.attempts[0].writtenFiles['menu.ts'] = 'd'.repeat(64);
  capture.observation.branches[0].diffBytes = 8;
  const plan = planIntegration(state, scope.inspection, capture);
  expect(plan).toMatchObject({ status: 'audit-only', scopeDecisionId: 'approval', captureId: capture.id,
    sourceCommit: scope.inspection.head, conformance: { result: 'unverified' },
    checkouts: [
      { role: 'requester', files: [{ path: 'menu.ts', postimage: 'd'.repeat(64) }] },
      { role: 'owner', files: [{ path: 'units.ts', postimage: 'd'.repeat(64) }] },
    ],
  });
  expect(Object.isFrozen(plan?.checkouts[0].files)).toBe(true);
  expect(state.phase).toBe('working');
  expect(state.runs).toHaveLength(0);
  store.projectControl = persisted;
  const target = document.body.appendChild(document.createElement('div'));
  const root = createRoot(target);
  try {
    const show = () => act(() => root.render(createElement(ChangeSetReview, { ...scope, path: '/repo', capture })));
    show();
    expect(target.textContent).toContain('integrationPlanNote');
    expect(target.textContent).toContain('missing');
    expect(target.textContent).not.toContain('merged');
    scope.inspection.manifest.attempts[0].writtenFiles['other.ts'] = 'a'.repeat(64);
    expect(planIntegration(state, scope.inspection, capture)).toBeUndefined();
    show();
    expect(target.textContent).not.toContain('integrationPlanNote');
  } finally { act(() => root.unmount()); target.remove(); }
});

it('requires explicit unambiguous source for new scopes and rechecks it at approval', () => {
  const { snapshot, scope, shown, locked } = setup();
  expect(() => projectReview(snapshot, scope, 'issue')).toThrow(/source/);
  expect(() => projectReview(snapshot, scope, 'issue', 'foreign')).toThrow(/source/);
  const session = snapshot.sessions[0];
  const duplicate = { ...session, messages: [...session.messages, { ...session.messages[1], role: 'assistant' as const }] };
  expect(() => recordScopeApproval({ ...snapshot, sessions: [duplicate] }, scope, shown, 'other', now)).toThrow(/source/);
  const missing = { ...session, messages: [session.messages[0]] };
  expect(() => recordScopeApproval({ ...snapshot, sessions: [missing] }, scope, shown, 'other', now)).toThrow(/source/);
  expect(projectReview({ ...locked, sessions: [{ ...locked.sessions[0], messages: missing.messages }] }, scope, 'issue').proposal.sourceTurns)
    .toEqual([{ threadId: session.id, turnId: 'follow-up' }]);
});

it('opens only the exact recorded same-session user message and does not write', () => {
  const { scope, locked } = setup();
  store.projectControl = locked;
  saveProject.mockClear();
  const onOpenSource = vi.fn();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const target = document.body.appendChild(document.createElement('div'));
  const root = createRoot(target);
  const show = () => act(() => root.render(createElement(ChangeSetReview, { ...scope, path: '/repo', onOpenSource })));
  try {
    show();
    const original = locked.sessions[0].messages.find(message => message.id === 'follow-up')!;
    act(() => target.querySelector('button')!.click());
    expect(onOpenSource).toHaveBeenCalledTimes(1);
    expect(onOpenSource).toHaveBeenCalledWith('session', original.id);
    locked.sessions[0].messages.push({ ...original, role: 'assistant' });
    show();
    expect(target.querySelector('button')).toBeNull();
    expect(target.textContent).toContain('recordedSourceUnavailable');
    locked.sessions[0].messages = [];
    show();
    expect(target.querySelector('button')).toBeNull();
    expect(saveProject).not.toHaveBeenCalled();
  } finally { act(() => root.unmount()); target.remove(); }
});
