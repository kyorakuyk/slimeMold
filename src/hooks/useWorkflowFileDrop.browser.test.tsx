import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import { useWorkflowStore } from '../store/workflowStore';
import { setReplayLocked } from '../app/replayLock';

const mocks = vi.hoisted(() => ({
  openWorkflowFromText: vi.fn(),
}));

vi.mock('../platform/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../platform/env')>();
  return { ...actual, isTauri: false };
});
vi.mock('../io/workflowIO', () => ({ openWorkflowFromText: mocks.openWorkflowFromText }));

import { useWorkflowFileDrop } from './useWorkflowFileDrop';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function DropHarness() {
  const { dragActive, onDragEnter, onDragLeave, onDragOver, onDrop } = useWorkflowFileDrop();
  return (
    <div data-testid="drop-root" onDragEnter={onDragEnter} onDragLeave={onDragLeave} onDragOver={onDragOver} onDrop={onDrop}>
      {dragActive && <div data-testid="drop-overlay">Release to open</div>}
    </div>
  );
}

function makeWorkflowFile() {
  const file = new File(['{}'], 'fixture.workflow.json', { type: 'application/json' });
  const text = vi.fn().mockResolvedValue('{"version":1,"name":"fixture","nodes":[],"edges":[]}');
  Object.defineProperty(file, 'text', { configurable: true, value: text });
  return { file, text };
}

function dispatchFileDrop(rootElement: Element, file: File): Event {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: { types: ['Files'], files: [file], dropEffect: 'copy' },
  });
  rootElement.dispatchEvent(event);
  return event;
}

describe('browser workflow file drop replay gate', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setReplayLocked(false);
    mocks.openWorkflowFromText.mockReset().mockResolvedValue(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setReplayLocked(false);
    vi.restoreAllMocks();
  });

  it('does not show the drop overlay, read the file, or import while replay is locked', async () => {
    setReplayLocked(true);
    const { file, text } = makeWorkflowFile();
    const addLog = vi.spyOn(useWorkflowStore.getState(), 'addLog');
    await act(async () => root.render(<DropHarness />));

    let event!: Event;
    await act(async () => {
      event = dispatchFileDrop(container.querySelector('[data-testid="drop-root"]')!, file);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(event.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-testid="drop-overlay"]')).toBeNull();
    expect(text).not.toHaveBeenCalled();
    expect(mocks.openWorkflowFromText).not.toHaveBeenCalled();
    expect(addLog).toHaveBeenCalledWith('warn', i18n.t('log.workflowFileDrop.replayBlocked'));
  });

  it('continues to open a dropped workflow after replay returns live', async () => {
    const { file, text } = makeWorkflowFile();
    await act(async () => root.render(<DropHarness />));

    await act(async () => {
      dispatchFileDrop(container.querySelector('[data-testid="drop-root"]')!, file);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(text).toHaveBeenCalledOnce();
    expect(mocks.openWorkflowFromText).toHaveBeenCalledWith('fixture.workflow.json', expect.any(String));
  });
});
