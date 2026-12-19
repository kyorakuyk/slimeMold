import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxItem } from '../projectControl/inboxProjection';
import { SidePanel, SideRail, type SidePanelKey } from './LeftSidebar';

vi.mock('../i18n/useT', () => ({
  useT: () => (key: string, options?: Record<string, unknown>) => (
    options ? `${key} ${Object.values(options).join(' ')}` : key
  ),
}));

import InboxPanel, { type InboxPanelProps } from './InboxPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const graphItem: InboxItem = {
  id: 'feedback:graph-1:task-1',
  sourceType: 'task-feedback',
  title: 'Choose an API version',
  summary: 'Need a decision',
  projectId: 'project-1',
  taskGraphId: 'graph-1',
  taskId: 'task-1',
  graphNodeId: 'task:graph-1:task-1',
  blockedDownstreamTaskCount: 2,
  waitingDurationMs: 60_000,
  options: [{ id: 'keep', label: 'Keep v1' }],
  recommendation: 'Keep v1',
  availableCommands: [{
    kind: 'recover-worker-run',
    runId: 'run-1',
    decision: 'retry',
    reason: 'existing reason',
  }],
};

const sessionItem: InboxItem = {
  id: 'question:session-1:question-1',
  sourceType: 'open-question',
  title: 'Which interface should be preserved?',
  summary: '',
  projectId: 'project-1',
  sessionId: 'session-1',
  blockedDownstreamTaskCount: 0,
  waitingDurationMs: 30_000,
  options: [],
  availableCommands: [{ kind: 'open-session', sessionId: 'session-1' }],
};

const interventionItem: InboxItem = {
  id: 'intervention:wf-1:7:node-1',
  sourceType: 'intervention',
  title: 'Review this draft',
  summary: 'The workflow needs a user decision.',
  projectId: null,
  intervention: {
    projectId: 'project-1', requestId: 'req-1',
    wfId: 'wf-1',
    runId: 7,
    nodeId: 'node-1',
    label: 'Review this draft',
    typeId: 'input.text',
    message: 'The workflow needs a user decision.',
    defaultResult: 'draft answer',
  },
  blockedDownstreamTaskCount: 0,
  waitingDurationMs: null,
  options: [],
  availableCommands: [
    { kind: 'resolve-intervention', projectId: 'project-1', requestId: 'req-1', wfId: 'wf-1', runId: 7, nodeId: 'node-1' },
    { kind: 'cancel-intervention', projectId: 'project-1', requestId: 'req-1', wfId: 'wf-1', runId: 7, nodeId: 'node-1', reason: '人工取消' },
  ],
};

describe('InboxPanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function renderPanel(props: InboxPanelProps) {
    act(() => root.render(<InboxPanel {...props} />));
  }

  it('moves keyboard focus only to the requested current card and executes no command', () => {
    const onCommand = vi.fn();
    const onFocusRequestHandled = vi.fn();
    renderPanel({ items: [sessionItem, graphItem], replayMode: false, onCommand,
      focusRequest: { item: graphItem }, onFocusRequestHandled });
    expect(document.activeElement).toBe(container.querySelectorAll('[data-testid="inbox-item"]')[1]);
    expect(onFocusRequestHandled).toHaveBeenCalledWith(null);
    act(() => (document.activeElement as HTMLElement).blur());
    renderPanel({ items: [sessionItem, { ...graphItem }], replayMode: false, onCommand,
      focusRequest: { item: graphItem }, onFocusRequestHandled });
    expect(document.activeElement).toBe(document.body);
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('requires an explicit selected feedback option and renders only the durable receipt as recorded', async () => {
    const onCommand = vi.fn();
    const command = {
      kind: 'record-worker-feedback' as const,
      address: {
        projectId: 'project-1', taskGraphId: 'graph-1', graphVersion: 1, runId: 'run-1',
        taskId: 'task-1', attemptId: 'attempt-1', feedbackId: 'feedback-1', contextVersion: 2,
        sourceEventId: 'event-1',
      },
    };
    const item: InboxItem = {
      ...graphItem, sourceEventId: 'event-1', workerFeedback: { expired: false, inconsistent: false },
      availableCommands: [command],
    };
    renderPanel({ items: [item], replayMode: false, onCommand });
    const button = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const select = container.querySelector<HTMLSelectElement>('select')!;
    expect(button.disabled).toBe(true);
    expect(container.textContent).toContain('inbox.feedback.notice');
    act(() => {
      select.value = 'keep';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(button.disabled).toBe(false);
    expect(onCommand).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(onCommand).toHaveBeenCalledTimes(1);
    expect(onCommand).toHaveBeenCalledWith(command, item, { result: 'keep' });
    expect(container.textContent).not.toContain('inbox.feedback.recorded');
    renderPanel({ items: [{ ...item, availableCommands: [], workerFeedback: {
      expired: false, inconsistent: false, choice: { optionId: 'keep', optionLabel: 'Keep v1', recordedAt: '2026-12-19T00:00:00Z' },
    } }], replayMode: false, onCommand });
    expect(container.textContent).toContain('inbox.feedback.recorded Keep v1');
    expect(container.querySelector('button[type="submit"]')).toBeNull();
    renderPanel({ items: [item], replayMode: true, onCommand });
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
  });

  it('renders a count and locates each item on the graph or its owning session', () => {
    const onLocateNode = vi.fn();
    const onOpenSession = vi.fn();
    renderPanel({
      items: [graphItem, sessionItem],
      replayMode: false,
      onLocateNode,
      onOpenSession,
      onCommand: vi.fn(),
      canExecuteCommand: () => true,
    });

    expect(container.querySelector('[data-testid="inbox-count"]')?.textContent).toBe('2');
    expect(container.querySelectorAll('[data-testid="inbox-item"]')).toHaveLength(2);
    expect(container.querySelector('[data-testid="inbox-title-feedback:graph-1:task-1"]')?.textContent)
      .toContain('Choose an API version');

    act(() => (container.querySelector('[data-testid="inbox-locate-feedback:graph-1:task-1"]') as HTMLButtonElement).click());
    expect(onLocateNode).toHaveBeenCalledWith('task:graph-1:task-1');
    act(() => (container.querySelector('[data-testid="inbox-open-session-question:session-1:question-1"]') as HTMLButtonElement).click());
    expect(onOpenSession).toHaveBeenCalledWith('session-1');
  });

  it('disables answer/operation buttons in replay and restores them live', () => {
    const onCommand = vi.fn();
    renderPanel({ items: [graphItem], replayMode: true, onCommand, canExecuteCommand: () => true });

    const action = container.querySelector('[data-testid="inbox-action-feedback:graph-1:task-1-retry"]') as HTMLButtonElement;
    expect(action).toBeInstanceOf(HTMLButtonElement);
    expect(action.disabled).toBe(true);
    expect(container.querySelector('[data-testid="inbox-replay-notice"]')?.textContent)
      .toContain('inbox.replayDisabled');
    act(() => action.click());
    expect(onCommand).not.toHaveBeenCalled();

    renderPanel({ items: [graphItem], replayMode: false, onCommand, canExecuteCommand: () => true });
    const liveAction = container.querySelector('[data-testid="inbox-action-feedback:graph-1:task-1-retry"]') as HTMLButtonElement;
    expect(liveAction).toBeInstanceOf(HTMLButtonElement);
    expect(liveAction.disabled).toBe(false);
    act(() => liveAction.click());
    expect(onCommand).toHaveBeenCalledWith(graphItem.availableCommands[0], graphItem);
  });

  it('surfaces an unavailable project event source instead of implying the inbox is empty', () => {
    renderPanel({ items: [], replayMode: false, sourceError: true });
    expect(container.querySelector('[role="alert"][data-testid="inbox-source-error"]')).not.toBeNull();
  });

  it('expands intervention details and forwards the exact submitted response', () => {
    const onCommand = vi.fn();
    renderPanel({ items: [interventionItem], replayMode: false, onCommand, canExecuteCommand: () => true });
    expect(container.querySelector('[data-testid="inbox-answer-intervention:wf-1:7:node-1"]')).toBeNull();
    const expand = container.querySelector('[data-testid="inbox-expand-intervention:wf-1:7:node-1"]') as HTMLButtonElement;
    expect(expand).toBeInstanceOf(HTMLButtonElement);
    act(() => expand.click());

    const answer = container.querySelector('[data-testid="inbox-answer-intervention:wf-1:7:node-1"]') as HTMLTextAreaElement;
    expect(answer.value).toBe('draft answer');
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    act(() => {
      setNativeValue?.call(answer, 'approved user answer');
      answer.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => (container.querySelector('[data-testid="inbox-action-intervention:wf-1:7:node-1-resolve-intervention"]') as HTMLButtonElement).click());

    expect(onCommand).toHaveBeenCalledWith(interventionItem.availableCommands[0], interventionItem, {
      result: 'approved user answer',
    });
  });

  it('submits the visible default when the answer is untouched', () => {
    const onCommand = vi.fn();
    renderPanel({ items: [interventionItem], replayMode: false, onCommand, canExecuteCommand: () => true });
    const expand = container.querySelector('[data-testid="inbox-expand-intervention:wf-1:7:node-1"]') as HTMLButtonElement;
    expect(expand).toBeInstanceOf(HTMLButtonElement);
    act(() => expand.click());
    act(() => (container.querySelector('[data-testid="inbox-action-intervention:wf-1:7:node-1-resolve-intervention"]') as HTMLButtonElement).click());
    expect(onCommand).toHaveBeenCalledWith(interventionItem.availableCommands[0], interventionItem, { result: interventionItem.intervention!.defaultResult });
  });

  it('forwards intervention cancellation with the characterized reason', () => {
    const onCommand = vi.fn();
    renderPanel({ items: [interventionItem], replayMode: false, onCommand, canExecuteCommand: () => true });
    const expand = container.querySelector('[data-testid="inbox-expand-intervention:wf-1:7:node-1"]') as HTMLButtonElement;
    expect(expand).toBeInstanceOf(HTMLButtonElement);
    act(() => expand.click());
    act(() => (container.querySelector('[data-testid="inbox-action-intervention:wf-1:7:node-1-cancel-intervention"]') as HTMLButtonElement).click());
    expect(onCommand).toHaveBeenCalledWith(interventionItem.availableCommands[1], interventionItem);
  });

  it('shows an operation failure inside the inbox instead of leaking an unhandled rejection', async () => {
    const rejectedAction = Promise.reject(new Error('approval refused'));
    void rejectedAction.catch(() => undefined);
    const onCommand = vi.fn(() => rejectedAction);
    renderPanel({ items: [interventionItem], replayMode: false, onCommand, canExecuteCommand: () => true });
    const expand = container.querySelector('[data-testid="inbox-expand-intervention:wf-1:7:node-1"]') as HTMLButtonElement;
    expect(expand).toBeInstanceOf(HTMLButtonElement);
    act(() => expand.click());
    act(() => (container.querySelector('[data-testid="inbox-action-intervention:wf-1:7:node-1-resolve-intervention"]') as HTMLButtonElement).click());
    await act(async () => Promise.resolve());
    const actionError = container.querySelector('[data-testid="inbox-action-error"]');
    expect(actionError).not.toBeNull();
    expect(actionError?.textContent).toContain('approval refused');
  });

  it('adds a pending-count entry without opening the panel until selected', () => {
    const onOpen = vi.fn();
    const railProps = {
      active: null as SidePanelKey | null,
      onClose: vi.fn(),
      onOpen,
      onOpenExamples: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleTheme: vi.fn(),
      shortcutsOpen: false,
      onToggleShortcuts: vi.fn(),
      panelOpen: false,
      onTogglePanel: vi.fn(),
      inboxCount: 2,
    };
    const panelProps = { active: null as SidePanelKey | null, width: 260, onResize: vi.fn(), onClose: vi.fn() };
    act(() => root.render(<><SideRail {...railProps} /><SidePanel {...panelProps} /></>));
    const inboxEntry = container.querySelector('[data-testid="sidebar-inbox"]') as HTMLButtonElement;
    expect(inboxEntry).toBeInstanceOf(HTMLButtonElement);
    expect(inboxEntry.getAttribute('aria-label')).toContain('2');
    expect(container.querySelector('[data-testid="inbox-panel"]')).toBeNull();

    act(() => inboxEntry.click());
    expect(onOpen).toHaveBeenCalledWith('inbox');
    act(() => root.render(
      <>
        <SideRail {...railProps} active="inbox" />
        <SidePanel {...panelProps} active="inbox" inbox={{ items: [graphItem], replayMode: false }} />
      </>,
    ));
    expect(container.querySelector('[data-testid="inbox-panel"]')).not.toBeNull();
  });
});
