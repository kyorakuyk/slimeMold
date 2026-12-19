import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serializeEventStream } from '../domain/eventStore';
import { createWorkerRunQueue } from '../domain/workerQueue';
import { createFeedbackRequest } from '../projectControl/protocol';
import type { ProjectTask, ProjectTaskGraph } from '../projectControl/types';
import { openProjectFile } from '../io/projectIO';
import type { ComponentProps } from 'react';
import { projectInbox } from '../projectControl/inboxProjection';
import type { ProjectFile } from '../types/projectFile';

vi.mock('../i18n/useT', () => ({ useT: () => (key: string) => key }));
vi.mock('../platform/env', async (original) => ({
  ...await original<typeof import('../platform/env')>(),
  isTauri: true,
}));
vi.mock('../io/projectIO', async (original) => ({
  ...await original<typeof import('../io/projectIO')>(),
  openProjectFile: vi.fn(),
}));
vi.mock('../steward/StewardPanel', () => ({ default: () => null }));
const { readDeskEvents, readDeskOwners, readDevStatus } = vi.hoisted(() => ({
  readDeskEvents: vi.fn(), readDeskOwners: vi.fn(), readDevStatus: vi.fn(),
}));
vi.mock('../dev/gui', async (original) => ({
  ...await original<typeof import('../dev/gui')>(),
  getDevGuiStatus: readDevStatus,
}));
vi.mock('../steward/host', () => ({ readObservedStewardship: readDeskOwners }));
vi.mock('../domain/tauriEventStore', () => ({
  createTauriEventStoreAdapter: (path: string) => ({ readText: () => readDeskEvents(path) }),
}));

const fixture: ProjectFile & { path: string } = {
  version: 1, kind: 'project', id: 'project-from-picker', name: 'Picked project', path: '/tmp/desk-test',
  createdAt: '2026-12-15T01:00:00.000Z', updatedAt: '2026-12-15T01:00:00.000Z',
  activeId: 'workflow', workflows: { workflow: {
    version: 1, name: 'Workflow', savedAt: '2026-12-15T01:00:00.000Z', nodes: [], edges: [], agents: [],
  } },
};

describe('desktop Desk Open Project', () => {
  let unmount: (() => void) | undefined;
  beforeEach(() => {
    vi.resetModules();
    vi.mocked(openProjectFile).mockReset();
    readDeskEvents.mockReset();
    readDeskOwners.mockReset();
    readDevStatus.mockReset().mockReturnValue('idle');
    localStorage.clear();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });
  afterEach(() => { unmount?.(); unmount = undefined; });

  async function mount() {
    const [{ default: ProjectDesk }, { useWorkflowStore }] = await Promise.all([
      import('./ProjectDesk'), import('../store/workflowStore'),
    ]);
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const render = (props?: Partial<ComponentProps<typeof ProjectDesk>>) =>
      act(() => root.render(<ProjectDesk onSession={vi.fn()} onCreateProject={vi.fn()} {...props} />));
    render();
    unmount = () => { act(() => root.unmount()); host.remove(); };
    return {
      host, store: useWorkflowStore, render,
      open: Array.from(host.querySelectorAll('button')).find((el) => el.textContent === 'desk.open')!,
    };
  }

  it('starts clean with a fresh profile and can open a real project state via the picker', async () => {
    vi.mocked(openProjectFile).mockResolvedValue(fixture);
    const { host, store, open } = await mount();
    expect(store.getState().projectId).toBeNull();
    expect(store.getState().activeWfId).toBeTruthy();
    expect(store.getState().projectDirty).toBe(false);
    expect(host.textContent).not.toContain('desk.saveFirst');
    expect(open.disabled).toBe(false);
    await act(async () => open.click());
    expect(openProjectFile).toHaveBeenCalledOnce();
    expect(store.getState()).toMatchObject({ projectId: fixture.id, projectPath: fixture.path, projectDirty: false });
    expect(host.textContent).toContain(fixture.name);
  });

  it('does not overwrite an edited canvas, with or without a project id', async () => {
    const { host, store, open } = await mount();
    for (const hasProject of [false, true]) {
      if (hasProject) act(() => { store.getState().openProject(fixture, fixture.path); });
      act(() => store.getState().setWorkflowName('Unsaved workflow edit'));
      expect(store.getState().projectId).toBe(hasProject ? fixture.id : null);
      expect(store.getState().projectDirty).toBe(true);
      expect(host.textContent).toContain('desk.saveFirst');
      expect(open.disabled).toBe(true);
      await act(async () => open.click());
      expect(openProjectFile).not.toHaveBeenCalled();
      expect(store.getState().workflowName).toBe('Unsaved workflow edit');
    }
  });

  it('retains unsaved draft changes restored from a previous launch', async () => {
    localStorage.setItem('slime-mold-workflow', JSON.stringify({ version: 0, state: {
      projectId: null, projectPath: null, projectDirty: true, workflowName: 'Restored unsaved draft',
    } }));
    const { host, store, open } = await mount();
    expect(store.getState()).toMatchObject({ projectId: null, workflowName: 'Restored unsaved draft', projectDirty: true });
    expect(host.textContent).toContain('desk.saveFirst');
    expect(open.disabled).toBe(true);
    await act(async () => open.click());
    expect(openProjectFile).not.toHaveBeenCalled();
  });

  it('rechecks dirty state before applying a selection from a pending picker', async () => {
    let finish!: (pick: typeof fixture) => void;
    vi.mocked(openProjectFile).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { host, store, open } = await mount();
    act(() => open.click());
    expect(openProjectFile).toHaveBeenCalledOnce();
    act(() => store.getState().setWorkflowName('Edit while picker open'));
    await act(async () => finish(fixture));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('desk.changed');
    expect(store.getState()).toMatchObject({ projectId: null, workflowName: 'Edit while picker open', projectDirty: true });
  });

  it('shows an exact file owner, run allocation and feedback separately without leaking foreign facts', async () => {
    readDevStatus.mockReturnValue('ready');
    const { host, store, render } = await mount();
    const now = fixture.updatedAt;
    const task = (id: string, title: string): ProjectTask => ({
      id, title, version: 1, architectureId: 'arch', description: title, moduleId: id, scope: [`src/${id}.ts`, 'src', 'src/UI.ts'],
      dependsOn: [], acceptanceCriteria: [], category: 'implementation', status: 'approved', createdAt: now, updatedAt: now,
    });
    const taskGraph: ProjectTaskGraph = { version: 1, id: 'graph', sessionId: 'session', architectureId: 'arch',
      graphVersion: 1, tasks: [task('api', 'API owner task'), task('ui', 'UI caller task')], approval: 'approved',
      createdAt: now, updatedAt: now };
    const snapshotFor = async (projectId: string) => {
      const queue = createWorkerRunQueue({ projectId, taskGraph, runId: 'run', now });
      const allocator = { allocate: async ({ task: selected }: { task: ProjectTask }) => ({
        worktreeId: `wt-${selected.id}`, path: `/fixture/${selected.id}`, branch: `worker/${selected.id}`, baseRevision: 'base',
        targetIdentity: 'opaque-test-directory-identity',
      }) };
      await queue.claimTask('api', allocator);
      const ui = (await queue.claimTask('ui', allocator))!;
      queue.markWaitingFeedback('ui', createFeedbackRequest({
        schemaVersion: 1, feedbackId: 'question', projectId, taskId: 'ui', parentTaskId: 'api', attemptId: ui.attemptId,
        contextVersion: 1, ambiguity: `Compatibility question from ${projectId}`, affectedScope: ui.task.scope,
        affectedAcceptance: [{ projectId, kind: 'acceptance', id: 'ui-acceptance', version: 1 }],
        options: [{ id: 'yes', label: 'Keep compatible' }, { id: 'no', label: 'Propose breaking change' }],
        blocking: true, requestedBy: { projectId, agentId: 'worker', role: 'worker', taskId: 'ui' },
        sourceRefs: [{ projectId, kind: 'evidence', id: 'request', version: 1 }], expiresAt: '2027-01-01T00:00:00.000Z',
      }), now, ui.attemptId);
      const events = queue.drainEvents();
      return { run: queue.snapshot(), events, text: serializeEventStream(events) };
    };
    const install = (projectId: string, projectPath: string, run: Awaited<ReturnType<typeof snapshotFor>>['run']) => {
      act(() => store.setState({
        projectId, projectPath, workerRuns: [run],
        projectControl: { ...store.getState().projectControl, activeSessionId: 'session', taskGraphs: [taskGraph],
          sessions: [{ version: 1, id: 'session', projectId, status: 'architecture-review', taskGraphId: 'graph',
            messages: [], openQuestions: [], decisionIds: [], createdAt: now, updatedAt: now }] },
      }));
    };
    const first = await snapshotFor('first');
    // Serve a stale first project's stream for the second project too. Matching IDs and attempt alone are insufficient.
    readDeskEvents.mockResolvedValue(first.text);
    readDeskOwners.mockResolvedValue({
      projectId: 'first', revision: 4, ownershipVersion: 2,
      stewards: [
        { id: 'frontend-steward', kind: 'human', files: ['src/ui.ts'] },
        { id: 'backend-steward', kind: 'agent', files: ['src/api.ts'] },
      ],
    });
    install('first', '/fixture/first', first.run);
    const detail = () => host.querySelector('[aria-label="desk.taskDetail"]')!;
    await act(async () => vi.waitFor(() => expect(readDeskEvents).toHaveBeenCalledWith('/fixture/first')));
    await act(async () => vi.waitFor(() => expect(readDeskOwners).toHaveBeenCalledWith('first', '/fixture/first')));
    expect(detail().textContent).toContain('Compatibility question from first');
    expect(detail().textContent).toContain('desk.waitingOn: API owner task');
    expect(detail().textContent).toContain('TaskFeedbackRequested');
    const onFocusInboxItem = vi.fn();
    const items = projectInbox({ projectId: 'first', projectControl: store.getState().projectControl,
      events: first.events, workerRuns: [first.run], now });
    const decision = items.find((item) => item.availableCommands.some(({ kind }) => kind === 'record-worker-feedback'))!;
    expect(decision).toBeDefined();
    render({ inboxItems: items, onFocusInboxItem });
    const jump = () => detail().querySelector<HTMLButtonElement>('.desk-inbox-jump');
    expect(jump()?.textContent).toBe('desk.openDecision');
    act(() => jump()?.click());
    expect(onFocusInboxItem).toHaveBeenCalledOnce();
    expect(onFocusInboxItem).toHaveBeenCalledWith(decision);
    const accountability = () => detail().querySelector<HTMLDetailsElement>('.desk-steward-trace')!;
    act(() => accountability().querySelector('summary')!.click());
    expect(accountability().open).toBe(true);
    expect(accountability().textContent).toContain('src/ui.tsfrontend-steward');
    expect(accountability().textContent).toContain('src/UI.tsdesk.noExactOwner');
    expect(accountability().textContent).toContain('srcdesk.noExactOwner');
    expect(accountability().textContent).not.toContain('backend-steward');
    expect(accountability().textContent).toContain('TaskStarted');
    expect(accountability().textContent).toContain('wt-ui');
    expect(accountability().textContent).toContain('desk.noLinkedWriteLease');
    expect(accountability().textContent).not.toContain('opaque-test-directory-identity');
    const api = Array.from(host.querySelectorAll<HTMLButtonElement>('.desk-graph-node')).find((x) => x.textContent?.includes('API owner task'))!;
    expect(api.dataset.status).toBe('execution-unconfirmed');
    expect(api.getAttribute('aria-pressed')).toBe('false');
    act(() => api.click());
    expect(api.getAttribute('aria-pressed')).toBe('true');
    expect(detail().textContent).toContain('desk.executionUnconfirmed');
    expect(accountability().textContent).toContain('src/api.tsbackend-steward');
    expect(accountability().textContent).toContain('wt-api');
    expect(accountability().textContent).not.toContain('frontend-steward');
    const second = await snapshotFor('second');
    install('second', '/fixture/second', second.run);
    const ui = Array.from(host.querySelectorAll<HTMLButtonElement>('.desk-graph-node')).find((x) => x.textContent?.includes('UI caller task'))!;
    act(() => ui.click());
    await act(async () => vi.waitFor(() => expect(readDeskEvents).toHaveBeenCalledWith('/fixture/second')));
    await act(async () => vi.waitFor(() => expect(readDeskOwners).toHaveBeenCalledWith('second', '/fixture/second')));
    expect(detail().textContent).toContain('desk.feedbackDetailUnavailable');
    expect(jump()).toBeNull();
    expect(detail().textContent).not.toContain('Compatibility question from first');
    expect(accountability().textContent).toContain('desk.ownershipUnavailable');
    expect(accountability().textContent).toContain('desk.noWorktreeReceipt');
    expect(accountability().textContent).not.toContain('frontend-steward');
  });
});
