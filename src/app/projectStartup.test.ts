import { describe, expect, it, vi } from 'vitest';
import { captureProjectStartupState, restoreLastProjectSession } from './projectStartup';
import type { ProjectStartupDependencies, ProjectStartupState } from './projectStartup';
import type { ProjectFile } from '../types/projectFile';
import { useWorkflowStore } from '../store/workflowStore';
import { getActiveWorkerRunRuntime, hasActiveWorkerRun } from '../projectControl/workerRunRuntime';
import { createWorkerRunQueue } from '../domain/workerQueue';
import type { ProjectTaskGraph } from '../projectControl/types';

const path = 'C:/projects/demo';
const now = '2026-01-01T00:00:00.000Z';

function project(id = 'project-1'): ProjectFile {
  return {
    version: 1, kind: 'project', id, name: 'Demo', createdAt: now, updatedAt: now,
    workflows: {
      'wf-1': { version: 1, name: 'One', savedAt: now, nodes: [], edges: [], agents: [], roles: [] },
      'wf-2': { version: 1, name: 'Two', savedAt: now, nodes: [], edges: [], agents: [], roles: [] },
    },
    activeId: 'wf-1',
  };
}

function fixture(state: Partial<ProjectStartupState> = {}, overrides: Partial<ProjectStartupDependencies> = {}) {
  let live: ProjectStartupState = {
    projectId: null, projectPath: null, projectDirty: false, lastSavedSnapshot: null,
    activeWfId: '', workflows: {}, nodes: [], edges: [], projectControl: {}, workerRuns: [], ...state,
  };
  const listeners = new Set<(state: ProjectStartupState) => void>();
  const deps: ProjectStartupDependencies = {
    isTauri: true,
    getLastSession: () => ({ path, activeId: 'wf-2' }),
    getState: () => live,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    grantProjectAccess: vi.fn(async () => undefined),
    projectExists: vi.fn(async () => true),
    openProjectByPath: vi.fn(async () => project()),
    openProject: vi.fn(() => true),
    scanProgramCustomNodes: vi.fn(async () => undefined),
    ...overrides,
  };
  return {
    deps,
    set(patch: Partial<ProjectStartupState>) {
      live = { ...live, ...patch };
      listeners.forEach((listener) => listener(live));
    },
    subscriptions: () => listeners.size,
  };
}

const cached = { projectId: 'project-1', projectPath: path, lastSavedSnapshot: 'saved project' };

function cachedFixture(overrides: Partial<ProjectStartupDependencies> = {}) {
  const f = fixture(cached, overrides);
  f.deps.startupCache = captureProjectStartupState(f.deps.getState());
  return f;
}

describe('project startup bootstrap', () => {
  it('restores the saved project and requested active workflow through ports', async () => {
    const { deps, subscriptions } = fixture({ activeWfId: 'default-blank-workflow' });

    await restoreLastProjectSession(deps);

    expect(deps.grantProjectAccess).toHaveBeenCalledWith(path);
    expect(deps.projectExists).toHaveBeenCalledWith(path);
    expect(deps.openProject).toHaveBeenCalledWith(expect.objectContaining({ activeId: 'wf-2' }), path);
    expect(deps.scanProgramCustomNodes).toHaveBeenCalledOnce();
    expect(subscriptions()).toBe(0);
  });

  it('fails closed when the project is missing or a project is already loaded in this process', async () => {
    const { deps: missing } = fixture({}, { projectExists: vi.fn(async () => false) });
    await restoreLastProjectSession(missing);
    expect(missing.openProject).not.toHaveBeenCalled();

    const { deps: alreadyLoaded } = fixture(cached); // No matching pre-mount cache.
    await restoreLastProjectSession(alreadyLoaded);
    expect(alreadyLoaded.grantProjectAccess).not.toHaveBeenCalled();
    expect(alreadyLoaded.openProject).not.toHaveBeenCalled();
  });

  it('reloads exact clean cached project and prefers its valid selected workflow', async () => {
    const disk = project();
    disk.activeId = 'wf-2';
    const { deps } = fixture({ ...cached, activeWfId: 'wf-1' }, { openProjectByPath: vi.fn(async () => disk) });
    deps.startupCache = captureProjectStartupState(deps.getState());

    await restoreLastProjectSession(deps);

    expect(deps.openProject).toHaveBeenCalledWith(expect.objectContaining({ id: 'project-1', activeId: 'wf-1' }), path);
    expect(disk.activeId).toBe('wf-2');
  });

  it('never grants another path or automatically reopens a dirty cache', async () => {
    const otherPath = cachedFixture({ getLastSession: () => ({ path: 'C:/other' }) });
    const dirty = fixture({ ...cached, projectDirty: true });
    dirty.deps.startupCache = captureProjectStartupState(dirty.deps.getState());
    for (const { deps } of [dirty, otherPath]) {
      await restoreLastProjectSession(deps);
      expect(deps.grantProjectAccess).not.toHaveBeenCalled();
      expect(deps.openProject).not.toHaveBeenCalled();
    }
  });

  it('fails closed on a denied scoped grant or changed on-disk identity', async () => {
    const { deps: denied } = cachedFixture({ grantProjectAccess: vi.fn(async () => { throw new Error('scope denied'); }) });
    await restoreLastProjectSession(denied);
    expect(denied.projectExists).not.toHaveBeenCalled();
    expect(denied.openProjectByPath).not.toHaveBeenCalled();

    const { deps: replaced } = cachedFixture({ openProjectByPath: vi.fn(async () => project('other-project')) });
    await restoreLastProjectSession(replaced);
    expect(replaced.openProject).not.toHaveBeenCalled();
    expect(replaced.scanProgramCustomNodes).not.toHaveBeenCalled();
  });

  it.each(['edit+undo', 'switch+return'] as const)('invalidates an async read after %s even if identity looks unchanged again', async (change) => {
    let finish!: (file: ProjectFile) => void;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const f = cachedFixture({ openProjectByPath: vi.fn(() => {
      started();
      return new Promise<ProjectFile>((resolve) => { finish = resolve; });
    }) });
    const pending = restoreLastProjectSession(f.deps);
    await reading;

    if (change === 'edit+undo') {
      f.set({ projectDirty: true });
      f.set({ projectDirty: false });
    } else {
      f.set({ projectId: 'another-project', projectPath: 'C:/other' });
      f.set(cached);
    }
    finish(project());
    await pending;

    expect(f.deps.openProject).not.toHaveBeenCalled();
    expect(f.subscriptions()).toBe(0);
  });

  it('hydrates disk Worker facts through the real project open path without dispatching a lease', async () => {
    const graph: ProjectTaskGraph = {
      version: 1, id: 'fixture-graph', graphVersion: 1, sessionId: 'fixture-session',
      architectureId: 'fixture-architecture', approval: 'approved', createdAt: now, updatedAt: now,
      tasks: [{
        version: 1, id: 'api', architectureId: 'fixture-architecture', moduleId: 'api', title: 'API', description: '',
        scope: ['src/api.ts'], dependsOn: [], acceptanceCriteria: ['fixture'], category: 'implementation', status: 'approved',
        createdAt: now, updatedAt: now,
      }],
    };
    const queue = createWorkerRunQueue({ projectId: 'project-1', taskGraph: graph, runId: 'run-1', now });
    const lease = await queue.claimTask('api', { allocate: async () => ({
      worktreeId: 'fixture-only', path: '/fixture/api', branch: 'worker/fixture', baseRevision: 'fixture',
    }) });
    expect(lease).toBeTruthy();

    const disk: ProjectFile = { ...project(), workerRuns: [queue.snapshot()], projectControl: {
      ...useWorkflowStore.getState().projectControl, taskGraphs: [graph],
    } };
    const store = useWorkflowStore;
    try {
      store.getState().closeProject();
      store.setState({ ...cached, activeWfId: 'wf-2', workerRuns: [] });
      store.setState({ projectDirty: false });
      const { deps } = cachedFixture({
        getState: store.getState,
        subscribe: (listener) => store.subscribe(listener),
        openProjectByPath: vi.fn(async () => disk),
        openProject: (file, root) => store.getState().openProject(file, root),
      });

      await restoreLastProjectSession(deps);

      expect(store.getState().workerRuns[0]?.tasks.api.status).toBe('running'); // recorded, not live
      expect(store.getState().workerRunRecoveries[0]?.reason).toBe('unfinished-worker-lease');
      expect(getActiveWorkerRunRuntime()?.queues.has('run-1')).toBe(false);
      expect(hasActiveWorkerRun('project-1', 'run-1')).toBe(false);
    } finally {
      store.getState().closeProject();
    }
  });
});
