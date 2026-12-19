import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isReplayLocked, setReplayLocked } from './replayLock';
import { useWorkflowStore } from '../store/workflowStore';

vi.mock('../i18n/useT', () => ({
  useT: () => (key: string) => key,
}));

import ExamplesModal from '../components/ExamplesModal';
import TemplateSuggestions from '../components/TemplateSuggestions';
import WorkflowWizard from '../components/WorkflowWizard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function resetStore() {
  localStorage.removeItem('slime-mold-workflow');
  useWorkflowStore.setState({
    activeWfId: '',
    workflowName: '',
    nodes: [],
    edges: [],
    workflows: {},
    runHistory: [],
  });
}

function render(root: Root, child: ReactNode) {
  act(() => root.render(child));
}

describe('replay-mode workflow write entry points', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setReplayLocked(false);
    resetStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setReplayLocked(false);
    resetStore();
    vi.restoreAllMocks();
  });

  it('blocks template examples while replaying and restores them live', () => {
    const loadGraph = vi.spyOn(useWorkflowStore.getState(), 'loadGraph');
    setReplayLocked(true);
    render(root, <ExamplesModal onClose={vi.fn()} />);
    const replayButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('examplesModal.use'),
    ) as HTMLButtonElement;

    expect(replayButton.disabled).toBe(true);
    act(() => replayButton.click());
    expect(loadGraph).not.toHaveBeenCalled();

    setReplayLocked(false);
    render(root, <ExamplesModal onClose={vi.fn()} />);
    const liveButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('examplesModal.use'),
    ) as HTMLButtonElement;
    expect(liveButton.disabled).toBe(false);
    act(() => liveButton.click());
    expect(loadGraph).toHaveBeenCalledOnce();
  });

  it('blocks generated template suggestions while replaying and restores them live', () => {
    const run = {
      status: 'success',
      nodes: [
        { typeId: 'input.text', label: 'Input' },
        { typeId: 'output.text', label: 'Output' },
      ],
      cost: { totalTokens: 1 },
      durationMs: 1,
    } as never;
    useWorkflowStore.setState({ runHistory: [run, run] });
    const loadGraph = vi.spyOn(useWorkflowStore.getState(), 'loadGraph');
    setReplayLocked(true);
    render(root, <TemplateSuggestions />);
    const replayButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('templates.genDraft'),
    ) as HTMLButtonElement;

    expect(replayButton.disabled).toBe(true);
    act(() => replayButton.click());
    expect(loadGraph).not.toHaveBeenCalled();

    setReplayLocked(false);
    render(root, <TemplateSuggestions />);
    const liveButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('templates.genDraft'),
    ) as HTMLButtonElement;
    expect(liveButton.disabled).toBe(false);
    act(() => liveButton.click());
    expect(loadGraph).toHaveBeenCalledOnce();
  });

  it('blocks wizard completion while replaying and restores it live', () => {
    const loadGraph = vi.spyOn(useWorkflowStore.getState(), 'loadGraph');
    setReplayLocked(true);
    render(root, <WorkflowWizard onClose={vi.fn()} />);
    const next = () => Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('wizard.next'),
    ) as HTMLButtonElement;
    act(() => next().click());
    act(() => next().click());
    const replayFinish = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('wizard.generate'),
    ) as HTMLButtonElement;

    expect(replayFinish.disabled).toBe(true);
    act(() => replayFinish.click());
    expect(loadGraph).not.toHaveBeenCalled();

    setReplayLocked(false);
    render(root, <WorkflowWizard onClose={vi.fn()} />);
    const liveFinish = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('wizard.generate'),
    ) as HTMLButtonElement;
    expect(liveFinish.disabled).toBe(false);
    act(() => liveFinish.click());
    expect(loadGraph).toHaveBeenCalledOnce();
  });

  it('keeps the lock readable for production assembly checks', () => {
    setReplayLocked(true);
    expect(isReplayLocked()).toBe(true);
  });
});
