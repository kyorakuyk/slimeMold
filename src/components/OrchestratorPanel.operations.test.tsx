import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../i18n/useT', () => ({
  useT: () => (key: string) => key,
}));

import { bindStageWorkflow, confirmDraft, createDraftOrchestration } from '../orchestrator/confirm';
import { useWorkflowStore } from '../store/workflowStore';
import type { AgentConfig } from '../types/agent';
import OrchestratorPanel from './OrchestratorPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const testAgent = {
  id: 'agent-orchestrator-operations-test',
  name: 'Orchestrator operations test agent',
  protocol: 'ollama',
  model: 'llama3',
  baseUrl: 'http://127.0.0.1:11434',
  enabled: true,
} as unknown as AgentConfig;

const NOW = '2026-09-01T00:00:00.000Z';

function resetWorkflowStore() {
  localStorage.removeItem('slime-mold-workflow');
  localStorage.removeItem('sm.lastSession');
  act(() => useWorkflowStore.getState().closeProject());
  const current = useWorkflowStore.getState();
  useWorkflowStore.setState({
    ...current,
    projectName: 'Orchestrator operations test project',
    projectId: 'orchestrator-operations-test-project',
    projectCreatedAt: null,
    projectPath: null,
    projectDirty: false,
    lastSavedSnapshot: null,
    workflows: {},
    activeWfId: '',
    workflowName: '',
    nodes: [],
    edges: [],
    agents: [testAgent],
    globalAgents: [],
    defaultAgentId: testAgent.id,
    agentRouteTable: {},
    orchestrations: [],
    workerRuns: [],
    workerRunRecoveries: [],
    workerRunEvidence: [],
    workerRunSideEffects: [],
    workerCleanupProposals: [],
    logs: [],
    projectControl: current.projectControl,
  } as never, true);
  useWorkflowStore.setState({ projectDirty: false });
}

function seedReadyOrchestration(goal: string) {
  const orchestration = createDraftOrchestration(
    { goal, source: 'ui' },
    { agents: [testAgent], defaultAgentId: testAgent.id },
  );
  const workflows: Record<string, unknown> = {};
  for (const stage of orchestration.draft?.stages ?? []) {
    const wfId = `wf-${stage.id}`;
    bindStageWorkflow(orchestration.id, stage.id, { kind: 'existing', wfId });
    workflows[wfId] = {
      name: wfId,
      nodes: [{
        id: `node-${stage.id}`,
        type: 'base',
        position: { x: 0, y: 0 },
        data: { typeId: 'input.text', label: stage.label, params: {}, status: 'idle' },
      }],
      edges: [],
    };
  }
  useWorkflowStore.setState({ workflows } as never);
  confirmDraft(orchestration.id, 'approved');
  return orchestration;
}

function taskGraph(taskGraphId: string, taskId: string) {
  return {
    version: 1,
    id: taskGraphId,
    sessionId: 'session-operations-test',
    architectureId: 'architecture-operations-test',
    graphVersion: 1,
    tasks: [{
      version: 1,
      id: taskId,
      architectureId: 'architecture-operations-test',
      title: 'Characterized task',
      description: 'Characterized task',
      moduleId: 'module-operations-test',
      scope: [],
      dependsOn: [],
      acceptanceCriteria: [],
      category: 'logic',
      status: 'approved',
      createdAt: NOW,
      updatedAt: NOW,
    }],
    approval: 'approved',
    createdAt: NOW,
    updatedAt: NOW,
  };
}

async function selectOrchestration(container: HTMLDivElement, goal: string) {
  const item = Array.from(container.querySelectorAll('button')).find((button) =>
    button.textContent?.includes(goal),
  );
  expect(item).toBeDefined();
  await act(async () => {
    (item as HTMLButtonElement).click();
  });
}

describe('OrchestratorPanel existing action arguments', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    resetWorkflowStore();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    resetWorkflowStore();
  });

  it('forwards retry and skip with the existing run identity, decision, and audit reason', async () => {
    const goal = 'Characterize Worker recovery commands';
    const orchestration = seedReadyOrchestration(goal);
    const runId = 'worker-run-recovery-operations-test';
    const taskGraphId = 'task-graph-recovery-operations-test';
    const taskId = 'task-recovery-operations-test';
    const graph = taskGraph(taskGraphId, taskId);
    const current = useWorkflowStore.getState();
    useWorkflowStore.setState({
      projectControl: { ...current.projectControl, taskGraphs: [graph] },
      workerRuns: [{
        version: 1,
        projectId: current.projectId,
        runId,
        orchestrationId: orchestration.id,
        taskGraphId,
        taskGraphVersion: 1,
        status: 'partial',
        createdAt: NOW,
        updatedAt: NOW,
        tasks: {
          [taskId]: {
            taskId,
            status: 'failed',
            attempt: 1,
            evidenceIds: [],
            error: 'synthetic failure',
            updatedAt: NOW,
          },
        },
      }],
      workerRunRecoveries: [{
        runId,
        projectId: current.projectId,
        reason: 'failed-tasks',
        message: 'synthetic recovery reason',
      }],
      workerRunEvidence: [],
      workerRunSideEffects: [],
      workerCleanupProposals: [],
    } as never);
    const onRecoverWorkerRun = vi.fn();

    await act(async () => {
      root.render(<OrchestratorPanel embedded onRecoverWorkerRun={onRecoverWorkerRun} />);
    });
    await selectOrchestration(container, goal);

    const retry = container.querySelector(
      `button[data-testid="orchestrator-worker-retry-${runId}"]`,
    ) as HTMLButtonElement;
    expect(retry).not.toBeNull();
    await act(async () => {
      retry.click();
      await Promise.resolve();
    });
    expect(onRecoverWorkerRun).toHaveBeenNthCalledWith(
      1,
      runId,
      'retry',
      '用户在专业编排中选择 retry',
    );

    const skip = container.querySelector(
      `button[data-testid="orchestrator-worker-skip-${runId}"]`,
    ) as HTMLButtonElement;
    expect(skip).not.toBeNull();
    await act(async () => {
      skip.click();
      await Promise.resolve();
    });
    expect(onRecoverWorkerRun).toHaveBeenNthCalledWith(
      2,
      runId,
      'skip',
      '用户在专业编排中选择 skip',
    );
  });

  it('forwards an already-approved cleanup proposal as the existing cleanup action', async () => {
    const goal = 'Characterize Worker cleanup command';
    const orchestration = seedReadyOrchestration(goal);
    const runId = 'worker-run-cleanup-operations-test';
    const taskId = 'task-cleanup-operations-test';
    useWorkflowStore.setState({
      workerRuns: [{
        version: 1,
        projectId: useWorkflowStore.getState().projectId,
        runId,
        orchestrationId: orchestration.id,
        status: 'succeeded',
        createdAt: NOW,
        updatedAt: NOW,
        tasks: {
          [taskId]: {
            taskId,
            status: 'succeeded',
            attempt: 1,
            evidenceIds: [],
            updatedAt: NOW,
          },
        },
      }],
      workerCleanupProposals: [{
        status: 'ready',
        runId,
        taskId,
        attempt: 1,
        taskExecutionId: 'task-execution-cleanup-operations-test',
        attemptId: 'attempt-cleanup-operations-test',
        worktreeId: 'worktree-cleanup-operations-test',
        branch: 'worker/cleanup-operations-test',
        branchRevision: 'revision-cleanup-operations-test',
        branchRevisionRequired: true,
        worktreePath: 'C:/fixtures/cleanup-operations-test',
        baseRevision: 'base-cleanup-operations-test',
        stateSignature: 'signature-cleanup-operations-test',
        acceptanceId: 'acceptance-cleanup-operations-test',
        orchestrationId: orchestration.id,
        stageId: 'stage-cleanup-operations-test',
        taskStatus: 'succeeded',
        cleanupStatus: 'active',
        approvalStatus: 'approved',
      }],
    } as never);
    const onCleanupWorkerRun = vi.fn();

    await act(async () => {
      root.render(<OrchestratorPanel embedded onCleanupWorkerRun={onCleanupWorkerRun} />);
    });
    await selectOrchestration(container, goal);

    const cleanup = container.querySelector(
      `button[data-testid="orchestrator-worker-cleanup-action-${taskId}"]`,
    ) as HTMLButtonElement;
    expect(cleanup).not.toBeNull();
    await act(async () => {
      cleanup.click();
      await Promise.resolve();
    });
    expect(onCleanupWorkerRun).toHaveBeenCalledTimes(1);
    expect(onCleanupWorkerRun).toHaveBeenCalledWith(runId, taskId, 'cleanup');
  });
});
