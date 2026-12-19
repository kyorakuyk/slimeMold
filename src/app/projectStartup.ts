import type { ProjectFile } from '../types/projectFile';

export interface ProjectStartupSession {
  path: string;
  activeId?: string;
}

// Startup writes only through the usual open action. These observations are
// enough to tell a cached shell from an edited/opened project without copying
// its workflow or execution state into the startup controller.
export interface ProjectStartupState {
  projectId: string | null;
  projectPath: string | null;
  projectDirty: boolean;
  lastSavedSnapshot: string | null;
  activeWfId: string;
  workflows: object;
  nodes: readonly unknown[];
  edges: readonly unknown[];
  projectControl: object;
  workerRuns: readonly unknown[];
}

export function captureProjectStartupState(state: ProjectStartupState): ProjectStartupState {
  const { projectId, projectPath, projectDirty, lastSavedSnapshot, activeWfId, workflows, nodes, edges,
    projectControl, workerRuns } = state;
  return { projectId, projectPath, projectDirty, lastSavedSnapshot, activeWfId, workflows, nodes, edges,
    projectControl, workerRuns };
}

function sameState(previous: ProjectStartupState, next: ProjectStartupState): boolean {
  return previous.projectId === next.projectId
    && previous.projectPath === next.projectPath
    && previous.projectDirty === next.projectDirty
    && previous.lastSavedSnapshot === next.lastSavedSnapshot
    && previous.activeWfId === next.activeWfId
    && previous.workflows === next.workflows
    && previous.nodes === next.nodes
    && previous.edges === next.edges
    && previous.projectControl === next.projectControl
    && previous.workerRuns === next.workerRuns;
}

export function isCleanCachedProject(state: ProjectStartupState, session: ProjectStartupSession | null): boolean {
  return !!state.projectId && !!session && state.projectPath === session.path
    && !state.projectDirty && !!state.lastSavedSnapshot && state.workerRuns.length === 0;
}

export interface ProjectStartupDependencies {
  isTauri: boolean;
  getLastSession: () => ProjectStartupSession | null;
  getState: () => ProjectStartupState;
  subscribe: (listener: (state: ProjectStartupState) => void) => () => void;
  // Only what the app saw before it mounted, never a project opened in this app process.
  startupCache?: ProjectStartupState;
  grantProjectAccess: (path: string) => Promise<void>;
  projectExists: (path: string) => Promise<boolean>;
  openProjectByPath: (path: string) => Promise<ProjectFile | null>;
  openProject: (file: ProjectFile, path: string) => boolean;
  scanProgramCustomNodes: () => Promise<unknown>;
  isCancelled?: () => boolean;
}

/** Restore desktop facts without replacing a dirty draft or launching a Worker. */
export async function restoreLastProjectSession(deps: ProjectStartupDependencies): Promise<void> {
  if (!deps.isTauri || deps.isCancelled?.()) return;
  const session = deps.getLastSession();
  if (!session) return;
  const initial = captureProjectStartupState(deps.getState());
  if (initial.projectDirty || (initial.projectId && (
    !deps.startupCache || !sameState(deps.startupCache, initial) || !isCleanCachedProject(initial, session)
  ))) return;

  // Keep a latch: switching away and back, or editing then undoing, must not
  // revive an old in-flight read. Logs and unrelated app preferences can change.
  let superseded = false;
  const unsubscribe = deps.subscribe((state) => { superseded ||= !sameState(initial, state); });
  const current = () => {
    const latest = deps.getLastSession();
    return !superseded && !deps.isCancelled?.() && sameState(initial, deps.getState())
      && session.path === latest?.path && session.activeId === latest.activeId;
  };

  try {
    if (initial.projectId) {
      // Only repeat the scoped desktop grant for this exact clean cached root.
      await deps.grantProjectAccess(session.path);
    } else {
      // Legacy no-project startup behavior: the path may already be in scope.
      await deps.grantProjectAccess(session.path).catch(() => undefined);
    }
    if (!current() || !(await deps.projectExists(session.path)) || !current()) return;
    const file = await deps.openProjectByPath(session.path);
    if (!file || !current() || (initial.projectId && file.id !== initial.projectId)) return;

    const hasWorkflow = (id: string | undefined): id is string =>
      !!id && Object.prototype.hasOwnProperty.call(file.workflows, id);
    const selected = initial.projectId && hasWorkflow(initial.activeWfId) ? initial.activeWfId
      : hasWorkflow(session.activeId) ? session.activeId : undefined;
    const selection = selected ? { ...file, activeId: selected } : file;
    if (deps.openProject(selection, session.path)) {
      void deps.scanProgramCustomNodes().catch(() => undefined);
    }
  } catch {
    // Startup recovery is best effort and must not block the application shell.
  } finally {
    unsubscribe();
  }
}
