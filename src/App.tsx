import { findSourceMessage } from './projectControl/sourceMessage';
import type { InboxItem } from './projectControl/inboxProjection';
import { recordWorkerFeedbackChoice } from './projectControl/workerFeedbackDecision';
import { useWorkerRunObservationEvents } from './foyer/useWorkerRunObservationEvents';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { X, Keyboard } from 'lucide-react';
import TopBar from './components/TopBar';
import Inspector from './components/Inspector';
import StatusBar from './components/StatusBar';
import SettingsCenter from './components/SettingsCenter';
import { SideRail, SidePanel, type SidePanelKey } from './components/LeftSidebar';
import { createInboxCommandCallbacks } from './components/inboxCommandDispatcher';
import { persistControlMutation } from './components/projectSession/persistControlMutation';
import ShortcutsModal from './components/ShortcutsModal';
import ExamplesModal from './components/ExamplesModal';
import WorkflowWizard from './components/WorkflowWizard';
import WelcomeModal from './components/WelcomeModal';
import NewProjectModal from './components/NewProjectModal';
import InterventionInboxObserver from './components/InterventionModal';
import BeginnerExperience from './components/BeginnerExperience';
import ProfessionalCanvasWorkspace, { type GraphGrowthViewSnapshot } from './components/ProfessionalCanvasWorkspace';
import WindowTitleBar from './components/WindowTitleBar';
import WorkflowEditor from './canvas/WorkflowEditor';
import { NamePrompt } from './components/NamePrompt';
import { registerBuiltins } from './nodes/builtin';
import { scanPluginsDir, scanProgramCustomNodes } from './plugins/pluginManager';
import { createProjectLifecycleController } from './projectControl/projectLifecycleController';
import { createProjectOperationGuard } from './projectControl/projectOperation';
import { isTauri } from './platform/env';
import { getLastSession } from './io/projectIO';
import { exportWorkflow } from './io/workflowIO';
import { useWorkflowStore } from './store/workflowStore';
import { shouldRenderWelcomeModal, useViewStore } from './store/viewStore';
import { loadGlobalAgents } from './agents/globalAgents';
import { useWorkflowFileDrop } from './hooks/useWorkflowFileDrop';
import { startProjectSessionCommand } from './projectControl/commands';
import { getPendingProjectEvents, getProjectEventBufferQuarantine, recordProjectEvents } from './projectControl/eventBuffer';
import { projectInbox } from './projectControl/inboxProjection';
import type { InterveneRequest } from './engine/intervention';
import { createWorkerRecoverySingleFlight } from './projectControl/workerRecoverySingleFlight';
import { createAppWorkerRuntime } from './app/workerRuntime';
import { isReplayLocked, setReplayLocked } from './app/replayLock';
import { captureProjectStartupState, isCleanCachedProject, restoreLastProjectSession, type ProjectStartupState } from './app/projectStartup';
import { installGlobalShortcuts } from './app/globalShortcuts';
import { cancelActivePanelResize, installPanelResize } from './app/panelResize';
import { useT } from './i18n/useT';
import { FoyerSwitch } from './foyer/FoyerWorkspace';
import FoyerShell from './foyer/FoyerShell';
import InboxPanel from './components/InboxPanel';

registerBuiltins();

// The persisted store can restore a clean project shell without its native
// Worker facts. Only this pre-mount cache can be reopened at startup.
let startupCache: ProjectStartupState | undefined = captureProjectStartupState(useWorkflowStore.getState());

/** 拆分视图：左右并排显示两个不同的工作流图，右侧边栏显示焦点节点信息 */
function SplitCanvas({
  splitWfId,
  setSplitWfId,
  onNewProject,
}: {
  splitWfId: string;
  setSplitWfId: (id: string) => void;
  onNewProject?: () => void;
}) {
  const t = useT();
  const workflows = useWorkflowStore((s) => s.workflows);
  const activeWfId = useWorkflowStore((s) => s.activeWfId);
  const ids = Object.keys(workflows);
  // 右侧分栏默认显示「非当前激活」的第一个工作流
  const targetId =
    splitWfId && workflows[splitWfId]
      ? splitWfId
      : ids.find((id) => id !== activeWfId) ?? activeWfId;

  return (
    <div className="flex min-w-0 flex-1">
      {/* 左：当前激活工作流 */}
      <div className="min-w-0 flex-1 border-r border-sm-line">
        <div className="flex h-7 shrink-0 items-center gap-2 border-b border-sm-line px-3 text-[12px] text-sm-ink-soft">
          <span className="font-semibold text-sm-ink">{t('app.split.mainWorkflow')}</span>
          <span className="truncate text-sm-ink-faint">
            {workflows[activeWfId]?.name ?? ''}
          </span>
        </div>
        <div className="h-[calc(100%-1.75rem)]">
          <WorkflowEditor onNewProject={onNewProject} />
        </div>
      </div>

      {/* 右：另一个工作流（可在下拉中切换） */}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-7 shrink-0 items-center gap-2 border-b border-sm-line px-3">
          <span className="shrink-0 text-[12px] font-semibold text-sm-ink">
            {t('app.split.title')}
          </span>
          <select
            className="max-w-[200px] flex-1 rounded border border-sm-line bg-transparent px-1.5 py-0.5 text-[11.5px] text-sm-ink-soft outline-none"
            value={targetId}
            onChange={(e) => setSplitWfId(e.target.value)}
            title={t('app.split.selectWorkflow')}
          >
            {ids.map((id) => (
              <option key={id} value={id} className="bg-sm-bg">
                {workflows[id]?.name ?? id}
                {id === activeWfId ? t('app.split.activeSuffix') : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="min-h-0 flex-1">
          {ids.length <= 1 ? (
            <div className="flex h-full items-center justify-center p-6 text-center text-[12.5px] text-sm-ink-faint">
              {t('app.split.onlyOneWorkflow')}
            </div>
          ) : (
            <WorkflowEditor wfId={targetId} onNewProject={onNewProject} />
          )}
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const t = useT();
  const opening = useT('beginner')('home.opening');
  const [restoringStartupProject, setRestoringStartupProject] = useState(
    () => isTauri && !!startupCache && isCleanCachedProject(startupCache, getLastSession()),
  );
  const [showFoyer, setShowFoyer] = useState(() => !isTauri && ['foyer', 'project'].includes(new URLSearchParams(window.location.search).get('view') ?? ''));
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [activePanel, setActivePanel] = useState<SidePanelKey | null>(null);
  // 右侧边栏（检查器）开关从 viewStore 读取（持久化，记住上次状态）
  const inspectorOpen = useViewStore((s) => s.inspectorOpen);
  const toggleInspector = useViewStore((s) => s.toggleInspector);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const examplesOpen = useWorkflowStore((s) => s.examplesOpen);
  const setExamplesOpen = useWorkflowStore((s) => s.setExamplesOpen);
  const [showSettings, setShowSettings] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const viewTheme = useViewStore((s) => s.theme);
  const setViewTheme = useViewStore((s) => s.setTheme);
  const workspaceMode = useViewStore((s) => s.workspaceMode);
  const setWorkspaceMode = useViewStore((s) => s.setWorkspaceMode);
  const projectId = useWorkflowStore((s) => s.projectId);
  const projectPath = useWorkflowStore((s) => s.projectPath);
  const projectControl = useWorkflowStore((s) => s.projectControl);
  const workerRuns = useWorkflowStore((s) => s.workerRuns);
  const workerRunRecoveries = useWorkflowStore((s) => s.workerRunRecoveries);
  const workerRunEvidence = useWorkflowStore((s) => s.workerRunEvidence);
  const workerRunSideEffects = useWorkflowStore((s) => s.workerRunSideEffects);
  const workerCleanupProposals = useWorkflowStore((s) => s.workerCleanupProposals);
  const [replayMode, setReplayMode] = useState(false);
  const replayModeRef = useRef(replayMode);
  replayModeRef.current = replayMode;
  const handleReplayModeChange = useCallback((replaying: boolean) => {
    setReplayLocked(replaying);
    replayModeRef.current = replaying;
    setReplayMode(replaying);
  }, []);
  const [graphViewSnapshot, setGraphViewSnapshot] = useState<GraphGrowthViewSnapshot | null>(null);
  const [graphFocusRequest, setGraphFocusRequest] = useState<{ nodeId: string; requestId: number } | null>(null);
  const [inboxSessionOverride, setInboxSessionOverride] = useState<{ projectId: string; sessionId: string; autoStart?: boolean; sourceMessage?: { id: string; path: string | null } } | null>(null);
  const [inboxFocus, setInboxFocus] = useState<{ item: InboxItem } | null>(null);
  const [inboxNow, setInboxNow] = useState(() => new Date().toISOString());
  const [pendingInterventions, setPendingInterventions] = useState<InterveneRequest[]>([]);
  const graphFocusSequence = useRef(0);
  const handleGraphSnapshotChange = useCallback((snapshot: GraphGrowthViewSnapshot | null) => {
    setGraphViewSnapshot(snapshot);
  }, []);
  const foyerInboxEvents = useWorkerRunObservationEvents(projectId, projectPath, showFoyer && !!workerRuns.length);
  const inboxItems = useMemo(() => projectInbox({
    projectId,
    projectControl,
    events: showFoyer ? foyerInboxEvents.events : graphViewSnapshot?.events ?? [],
    graphProjection: showFoyer ? undefined : graphViewSnapshot?.projection,
    graphProjectionEvents: graphViewSnapshot?.events,
    graphProjectionProjectId: graphViewSnapshot?.projectId,
    now: inboxNow,
    interventions: pendingInterventions,
    workerRuns,
    workerRunRecoveries,
    workerRunEvidence,
    workerRunSideEffects,
    workerCleanupProposals,
  }), [
    graphViewSnapshot,
    showFoyer,
    foyerInboxEvents.events,
    inboxNow,
    pendingInterventions,
    projectControl,
    projectId,
    workerCleanupProposals,
    workerRunEvidence,
    workerRunRecoveries,
    workerRunSideEffects,
    workerRuns,
  ]);
  useEffect(() => {
    setReplayLocked(false);
    return () => setReplayLocked(false);
  }, []);
  const [prompt, setPrompt] = useState<{ title: string; initial: string; onConfirm: (name: string) => void } | null>(null);
  const splitView = useViewStore((s) => s.splitView);
  const splitWfId = useViewStore((s) => s.splitWfId);
  const setSplitWfId = useViewStore((s) => s.setSplitWfId);
  // 允许从窗口外拖拽 .workflow.json 进入应用直接打开
  const { dragActive, onDragEnter, onDragLeave, onDragOver, onDrop } =
    useWorkflowFileDrop();
  // 底侧边栏开关与高度从 viewStore 读取（持久化，记住上次状态）
  const panelOpen = useViewStore((s) => s.panelOpen);
  const togglePanel = useViewStore((s) => s.togglePanel);
  const panelH = useViewStore((s) => s.panelH);
  const setPanelH = useViewStore((s) => s.setPanelH);

  const recoverySingleFlightRef = useRef<ReturnType<typeof createWorkerRecoverySingleFlight> | null>(null);
  const recoverySingleFlight = recoverySingleFlightRef.current ?? (
    recoverySingleFlightRef.current = createWorkerRecoverySingleFlight()
  );

  const projectOperationGuard = useRef<ReturnType<typeof createProjectOperationGuard> | null>(null);
  const operationGuard = projectOperationGuard.current ?? (projectOperationGuard.current = createProjectOperationGuard(
    () => {
      const state = useWorkflowStore.getState();
      return { projectId: state.projectId, projectPath: state.projectPath };
    },
  ));
  const getProjectOperation = operationGuard.get;
  const assertProjectOperation = operationGuard.assert;
  const clearProjectOperation = operationGuard.clear;
  const workerRuntimeRef = useRef<ReturnType<typeof createAppWorkerRuntime> | null>(null);
  const workerRuntime = workerRuntimeRef.current ?? (
    workerRuntimeRef.current = createAppWorkerRuntime({
      store: { getState: () => useWorkflowStore.getState() },
      isTauri,
      recoverySingleFlight,
      getProjectOperation,
      assertProjectOperation,
    })
  );
  const {
    recoverInterruptedWorkerEffects,
    loadProjectWorkerEvidence,
    restoreWorkerWorktrees,
    auditLoadedWorkerRunFacts,
    refreshWorkerCleanupProposals,
    runQueuedWorker,
    recoverWorkerRun,
    cleanupWorkerRun,
  } = workerRuntime;

  // 面板尺寸（可拖拽调节）
  const [leftW, setLeftW] = useState(248);
  const [rightW, setRightW] = useState(288);
  const [shortcutsH] = useState(208);

  const openPanel = (key: SidePanelKey) => setActivePanel(key);
  const closePanel = () => setActivePanel(null);
  const handleInboxLocateNode = useCallback((nodeId: string) => {
    if (useViewStore.getState().splitView) useViewStore.getState().toggleSplit();
    graphFocusSequence.current += 1;
    setGraphFocusRequest({ nodeId, requestId: graphFocusSequence.current });
  }, []);
  const handleInboxOpenSession = useCallback((sessionId: string, autoStart?: boolean) => {
    if (!projectId || !projectControl.sessions.some((session) => session.id === sessionId)) return;
    setInboxSessionOverride({ projectId, sessionId, autoStart });
    setActivePanel(null);
    setWorkspaceMode('simple');
  }, [projectControl.sessions, projectId, setWorkspaceMode]);
  const { canExecute: canExecuteInboxCommand, execute: handleInboxCommand } = createInboxCommandCallbacks({
    isTauri,
    getProjectControl: () => useWorkflowStore.getState().projectControl,
    persistControlMutation, recoverWorkerRun,
    cleanupWorkerRun,
    getCurrentProjectId: () => useWorkflowStore.getState().projectId,
    recordWorkerFeedback: async (address, optionId) => {
      const initial = useWorkflowStore.getState();
      const root = initial.projectPath;
      if (!isTauri || !root || initial.projectId !== address.projectId) throw new Error('feedback-stale');
      const operation = getProjectOperation(address.projectId, root);
      const assertCurrent = () => {
        assertProjectOperation(operation);
        if (isReplayLocked()) throw new Error('feedback-stale');
        if (getPendingProjectEvents(address.projectId).length
          || getProjectEventBufferQuarantine(address.projectId)) throw new Error('feedback-source-unavailable');
      };
      assertCurrent();
      const [{ EventStreamRepository }, { createTauriEventStoreAdapter }] = await Promise.all([
        import('./domain/eventStore'), import('./domain/tauriEventStore'),
      ]);
      await recordWorkerFeedbackChoice(address, optionId, {
        repository: new EventStreamRepository(createTauriEventStoreAdapter(root), root),
        assertCurrent,
        getProjectControl: () => useWorkflowStore.getState().projectControl,
        getWorkerRuns: () => useWorkflowStore.getState().workerRuns,
        now: () => new Date().toISOString(),
      });
    },
  });
  useEffect(() => {
    if (activePanel !== 'inbox' && !showFoyer) return;
    const interval = globalThis.setInterval(() => setInboxNow(new Date().toISOString()), 60_000);
    return () => globalThis.clearInterval(interval);
  }, [activePanel, showFoyer]);
  useEffect(() => {
    setGraphFocusRequest(null);
    setInboxSessionOverride(null);
  }, [projectId]);

  const startProjectSession = (goal: string) => {
    const normalizedGoal = goal.trim();
    if (!normalizedGoal) return;
    // These punctuation marks are functional sentence boundaries in goal parsing, not UI copy.
    const firstLine = normalizedGoal.split(/[\n。！？!?]/)[0]?.trim() || normalizedGoal;
    const projectName = firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine;
    const state = useWorkflowStore.getState();
    state.newProject(projectName || t('topbar.untitledProject'));
    const projectId = useWorkflowStore.getState().projectId;
    if (!projectId) return;
    const now = new Date().toISOString();
    const id = globalThis.crypto?.randomUUID?.() ?? `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const { snapshot, events } = startProjectSessionCommand({
      projectId,
      sessionId: id,
      issueId: `issue-${id}`,
      projectName,
      goal: normalizedGoal,
      now,
    });
    recordProjectEvents(projectId, events);
    useWorkflowStore.getState().setProjectControl(snapshot);
  };

  const toggleTheme = () => {
    // 三态循环：dark -> light -> system -> dark
    const next = viewTheme === 'dark' ? 'light' : viewTheme === 'light' ? 'system' : 'dark';
    setViewTheme(next);
  };

  // setTheme 已在 store 内套用 data-theme（含 system 跟随），此处无需再手动设置

  // 拖拽分隔条由无 React 的 adapter 负责，App 只提供 state ports。
  const startResize = (
    axis: 'x' | 'y',
    side: 'left' | 'right' | 'bottom',
    initial: number,
  ) => (event: React.PointerEvent) => {
    installPanelResize({
      axis,
      side,
      initial,
      setLeftWidth: setLeftW,
      setRightWidth: setRightW,
      setPanelHeight: setPanelH,
    })(event);
  };

  useEffect(() => () => cancelActivePanelResize(), []);

  useEffect(() => {
    // 桌面端启动时自动扫描插件目录
    if (isTauri) scanPluginsDir();
    // 启动时从 AppData 加载全局通用智能体（跨项目共享）到 store
    loadGlobalAgents().then((gs) => {
      if (gs.length > 0) useWorkflowStore.getState().setGlobalAgents(gs);
    });
  }, []);

  // P3 项目欢迎页：当前无项目加载时弹出（项目加载后自动隐藏，关闭项目后重新出现）
  const [showWelcome, setShowWelcome] = useState(() => !useWorkflowStore.getState().projectId);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const startup = restoreLastProjectSession({
      isTauri,
      getLastSession,
      getState: () => useWorkflowStore.getState(),
      subscribe: (listener) => useWorkflowStore.subscribe(listener),
      startupCache,
      grantProjectAccess: async (path) => {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('grant_project_access', { path });
      },
      projectExists: async (path) => {
        const fs = await import('@tauri-apps/plugin-fs');
        return fs.exists(path);
      },
      openProjectByPath: async (path) => {
        const { openProjectByPath } = await import('./io/projectIO');
        return openProjectByPath(path);
      },
      openProject: (file, path) => useWorkflowStore.getState().openProject(file, path),
      scanProgramCustomNodes,
      isCancelled: () => cancelled,
    });
    const projectLifecycle = createProjectLifecycleController({
      getState: () => useWorkflowStore.getState(),
      subscribe: (listener) => useWorkflowStore.subscribe(listener),
      setShowWelcome,
      getProjectOperation,
      clearProjectOperation,
      reportWarning: (message) => useWorkflowStore.getState().addLog('warn', message),
      restoreWorkerWorktrees,
      loadProjectWorkerEvidence,
      auditLoadedWorkerRunFacts,
      refreshWorkerCleanupProposals,
      recoverInterruptedWorkerEffects,
    });
    // Do not audit a cached title/graph before startup has loaded its real facts.
    void startup.then(() => {
      if (cancelled) return;
      startupCache = undefined;
      projectLifecycle.start();
      setRestoringStartupProject(false);
    });
    return () => {
      cancelled = true;
      projectLifecycle.dispose();
    };
  }, []);


  // 全局快捷键由无 React 的 adapter 负责，App 只提供 store/UI ports。
  useEffect(() => showFoyer ? undefined : installGlobalShortcuts({
    isReplayMode: () => replayModeRef.current,
    exportWorkflow,
    undo: () => useWorkflowStore.getState().undo(),
    redo: () => useWorkflowStore.getState().redo(),
    newWorkflowInProject: () => useWorkflowStore.getState().newWorkflowInProject(),
    copySelection: () => useWorkflowStore.getState().copySelection(),
    pasteClipboard: () => useWorkflowStore.getState().pasteClipboard(),
    duplicateSelection: () => useWorkflowStore.getState().duplicateSelection(),
    selectAll: () => useWorkflowStore.getState().selectAll(),
    toggleNodeBypass: (id) => useWorkflowStore.getState().toggleNodeBypass(id),
    toggleNodeMute: (id) => useWorkflowStore.getState().toggleNodeMute(id),
    addLog: (level, message) => useWorkflowStore.getState().addLog(level, message),
    getSelectedNodeIds: () => useWorkflowStore.getState().nodes.filter((node) => node.selected).map((node) => node.id),
    getSubgraphCount: () => Object.keys(useWorkflowStore.getState().subgraphs).length,
    createGroup: (ids) => useWorkflowStore.getState().createGroup(ids),
    packSelectionAsSubgraph: (ids, name) => { useWorkflowStore.getState().packSelectionAsSubgraph(ids, name); },
    promptForName: (title, initial, onConfirm) => setPrompt({ title, initial, onConfirm }),
  }), [showFoyer]);

  return (
    <ReactFlowProvider>
      <div
        className={`flex h-screen flex-col font-app bg-sm-bg text-sm-ink ${workspaceMode === 'advanced' ? 'sm-pro-shell' : 'sm-simple-root'}`}
        onDragEnter={onDragEnter}
        onDragLeave={onDragLeave}
        onDragOver={onDragOver}
        onDrop={onDrop}
      >
        <WindowTitleBar />
        <div className="sm-app-content">
          {(!showFoyer || restoringStartupProject) && <FoyerSwitch open={showFoyer} onToggle={() => setShowFoyer((value) => !value)} onSettings={() => setShowSettings(true)} />}
          {restoringStartupProject ? (
            <p className="px-6 py-8 text-sm text-sm-ink-soft" role="status">{opening}</p>
          ) : showFoyer ? <FoyerShell
            projectId={projectId}
            onBack={() => setShowFoyer(false)} onSettings={() => setShowSettings(true)}
            onCreateProject={() => setNewProjectOpen(true)}
            onOpenSource={(sessionId, messageId) => {
              const latest = useWorkflowStore.getState();
              if (!latest.projectControl || !projectId || latest.projectId !== projectId || latest.projectPath !== projectPath
                || !findSourceMessage(latest.projectControl, projectId, sessionId, messageId)) return;
              setInboxSessionOverride({ projectId, sessionId, autoStart: false, sourceMessage: { id: messageId, path: projectPath } });
              setActivePanel(null);
              setWorkspaceMode('simple');
              setShowFoyer(false);
            }}
            onSession={(sessionId) => { handleInboxOpenSession(sessionId, false); setShowFoyer(false); }}
            inboxItems={!foyerInboxEvents.unavailable ? inboxItems : undefined}
            onFocusInboxItem={(item) => setInboxFocus({ item })}
            inbox={projectId && (inboxItems.length > 0 || foyerInboxEvents.unavailable) ? <InboxPanel
              items={inboxItems}
              focusRequest={inboxFocus}
              onFocusRequestHandled={setInboxFocus}
              replayMode={false}
              sourceError={foyerInboxEvents.unavailable}
              onOpenSession={(sessionId) => { handleInboxOpenSession(sessionId, false); setShowFoyer(false); }}
              onLocateNode={(nodeId) => { handleInboxLocateNode(nodeId); setWorkspaceMode('advanced'); setShowFoyer(false); }}
              onCommand={handleInboxCommand}
              canExecuteCommand={canExecuteInboxCommand}
            /> : undefined}
          /> : workspaceMode === 'simple' ? (
            <BeginnerExperience
              onOpenAdvanced={() => setWorkspaceMode('advanced')}
              onNewProject={() => setNewProjectOpen(true)}
              onStartProjectSession={startProjectSession}
              onRunWorker={isTauri ? runQueuedWorker : undefined}
              onRecoverWorkerRun={isTauri ? recoverWorkerRun : undefined}
              sessionIdOverride={inboxSessionOverride?.projectId === projectId && (!inboxSessionOverride.sourceMessage || inboxSessionOverride.sourceMessage.path === projectPath) ? inboxSessionOverride.sessionId : null}
              sourceMessage={inboxSessionOverride?.projectId === projectId && inboxSessionOverride.sourceMessage?.path === projectPath ? inboxSessionOverride.sourceMessage : undefined}
              autoStartSession={inboxSessionOverride?.projectId === projectId && (!inboxSessionOverride.sourceMessage || inboxSessionOverride.sourceMessage.path === projectPath) ? inboxSessionOverride.autoStart : undefined}
            />
          ) : (
            <>
            <TopBar
              replayMode={replayMode}
              sidebarOpen={sidebarOpen}
              onToggleSidebar={() => setSidebarOpen((v) => !v)}
              panelOpen={panelOpen}
              onTogglePanel={togglePanel}
              inspectorOpen={inspectorOpen}
              onToggleInspector={toggleInspector}
              onOpenPanel={openPanel}
              onOpenShortcuts={() => setShowShortcutsModal(true)}
              onNewProject={() => setNewProjectOpen(true)}
              onOpenWizard={() => setWizardOpen(true)}
              onOpenSimpleView={() => setWorkspaceMode('simple')}
            />
            <main className="sm-pro-main flex flex-1 overflow-hidden">
          {/* 通栏图标条：贯穿整个高度，底部面板在其右侧打开，永不被遮盖 */}
          {sidebarOpen && (
            <SideRail
              active={activePanel}
              onClose={closePanel}
              onOpen={openPanel}
              onOpenExamples={() => setExamplesOpen(true)}
              examplesActive={examplesOpen}
              onOpenSettings={() => setShowSettings(true)}
              onToggleTheme={toggleTheme}
              shortcutsOpen={shortcutsOpen}
              onToggleShortcuts={() => setShortcutsOpen((v) => !v)}
              panelOpen={panelOpen}
              onTogglePanel={togglePanel}
              inboxCount={inboxItems.length}
            />
          )}
          {/* 内容区：展开面板 + 画布 + Inspector + 底部面板（均位于图标条右侧） */}
          <div className="sm-pro-content flex min-w-0 flex-1 flex-col overflow-x-visible overflow-y-hidden">
            <div className={`sm-pro-stage flex min-h-0 flex-1 ${activePanel === 'agents' ? 'overflow-visible' : 'overflow-hidden'}`}>
              {sidebarOpen && activePanel && (
                <>
                  <SidePanel
                    active={activePanel}
                    width={leftW}
                    onResize={setLeftW}
                    onClose={closePanel}
                    onRecoverWorkerRun={isTauri ? recoverWorkerRun : undefined}
                    onCleanupWorkerRun={isTauri ? cleanupWorkerRun : undefined}
                    inbox={{
                      items: inboxItems,
                      replayMode,
                      sourceError: graphViewSnapshot?.error ?? false,
                      onLocateNode: handleInboxLocateNode,
                      onOpenSession: handleInboxOpenSession,
                      onCommand: handleInboxCommand,
                      canExecuteCommand: canExecuteInboxCommand,
                    }}
                  />
                  <div
                    className="sm-pro-resize-handle sm-pro-resize-handle-x w-1 shrink-0 cursor-col-resize hover:bg-accent-soft bg-sm-line"
                    onPointerDown={startResize('x', 'left', leftW)}
                    title={t('app.resize.expandedPanel')}
                  />
                </>
              )}
          <div className="sm-pro-canvas-region flex min-w-0 flex-1">
              {splitView ? (
                <SplitCanvas
                  splitWfId={splitWfId}
                  setSplitWfId={setSplitWfId}
                  onNewProject={() => setNewProjectOpen(true)}
                />
              ) : (
                <ProfessionalCanvasWorkspace
                  key={`${projectId ?? ''}\u0000${projectPath ?? ''}`}
                  projectRoot={projectPath}
                  projectId={projectId}
                  isTauri={isTauri}
                  onReplayModeChange={handleReplayModeChange}
                  focusRequest={graphFocusRequest}
                  onGraphSnapshotChange={handleGraphSnapshotChange}
                  renderEditor={(isActive) => (
                    <WorkflowEditor isActive={isActive} onNewProject={() => setNewProjectOpen(true)} />
                  )}
                />
              )}
            </div>
            {inspectorOpen && (
              <>
                <Inspector width={rightW} />
                <div
                  className="sm-pro-resize-handle sm-pro-resize-handle-x w-1 shrink-0 cursor-col-resize hover:bg-accent-soft bg-sm-line"
                  onPointerDown={startResize('x', 'right', rightW)}
                  title={t('app.resize.inspector')}
                />
              </>
            )}
            </div>
            {/* 底部面板：仅在图标条右侧的内容区出现，不遮盖图标条 */}
            {shortcutsOpen && (
              <>
                <div
                  className="sm-pro-resize-handle sm-pro-resize-handle-y h-1 shrink-0 cursor-row-resize hover:bg-accent-soft bg-sm-line"
                  onPointerDown={startResize('y', 'bottom', shortcutsH)}
                  title={t('app.resize.shortcutsHeight')}
                />
                <div className="sm-panel shrink-0 text-sm-ink-soft">
                  <div className="sm-panel-tabs">
                    <button className="sm-panel-tab" data-active={true}>
                      <Keyboard size={12} /> {t('app.shortcuts')}
                    </button>
                    <div className="flex flex-1 items-center justify-end">
                      <button
                        className="flex cursor-pointer items-center gap-1 border-l border-sm-line px-3 text-[11px] text-sm-ink-faint transition-colors hover:text-ink"
                        onClick={() => setShortcutsOpen(false)}
                        title={t('app.shortcuts.close')}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  </div>
                  <ShortcutsModal inline />
                </div>
              </>
            )}
            {panelOpen && (
              <>
                <div
                  className="sm-pro-resize-handle sm-pro-resize-handle-y h-1 shrink-0 cursor-row-resize hover:bg-accent-soft bg-sm-line"
                  onPointerDown={startResize('y', 'bottom', panelH)}
                  title={t('app.resize.bottomPanel')}
                />
                <StatusBar open={panelOpen} height={panelH} onToggle={togglePanel} />
              </>
            )}
          </div>
            </main>
            {showShortcutsModal && <ShortcutsModal onClose={() => setShowShortcutsModal(false)} />}
            {examplesOpen && <ExamplesModal onClose={() => setExamplesOpen(false)} />}
            {wizardOpen && <WorkflowWizard onClose={() => setWizardOpen(false)} />}
            {prompt && (
              <NamePrompt
                title={prompt.title}
                initial={prompt.initial}
                onConfirm={(name) => {
                  prompt.onConfirm(name);
                  setPrompt(null);
                }}
                onCancel={() => setPrompt(null)}
              />
            )}
            {shouldRenderWelcomeModal(workspaceMode, showWelcome) && (
              <WelcomeModal onClose={() => setShowWelcome(false)} onNewProject={() => setNewProjectOpen(true)} />
            )}
            </>
          )}
        </div>
        {showSettings && <SettingsCenter onClose={() => setShowSettings(false)} />}
        {newProjectOpen && <NewProjectModal onClose={() => setNewProjectOpen(false)} />}
        {/* Live intervention requests are projected into Inbox; details are user-expanded. */}
        <InterventionInboxObserver onRequestsChange={setPendingInterventions} />
        {dragActive && (
          <div
            className="pointer-events-none fixed inset-0 z-fatal flex items-center justify-center"
            style={{
              background: 'color-mix(in srgb, var(--sm-bg) 70%, transparent)',
              backdropFilter: 'blur(2px)',
            }}
          >
            <div
              className="rounded-lg border-2 border-dashed border-sm-accent px-10 py-8 text-center text-[15px] font-semibold text-sm-accent"
            >
              {t('app.fileDrop.releaseToOpenWorkflow')}
            </div>
          </div>
        )}
      </div>
    </ReactFlowProvider>
  );
}
