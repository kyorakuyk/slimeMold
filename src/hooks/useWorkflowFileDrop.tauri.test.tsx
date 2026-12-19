import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import { useWorkflowStore } from '../store/workflowStore';
import { setReplayLocked } from '../app/replayLock';

const mocks = vi.hoisted(() => ({
  onDragDropEvent: vi.fn(),
  readTextFile: vi.fn(),
  handler: null as null | ((event: { payload: { type: string; paths?: string[] } }) => Promise<void> | void),
  unlisten: vi.fn(),
  openWorkflowFromText: vi.fn(),
}));

vi.mock('../platform/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../platform/env')>();
  return { ...actual, isTauri: true };
});
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent: mocks.onDragDropEvent }),
}));
vi.mock('@tauri-apps/plugin-fs', () => ({ readTextFile: mocks.readTextFile }));
vi.mock('../io/workflowIO', () => ({ openWorkflowFromText: mocks.openWorkflowFromText }));

import { useWorkflowFileDrop } from './useWorkflowFileDrop';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function DropHarness() {
  const { dragActive } = useWorkflowFileDrop();
  return dragActive ? <div data-testid="drop-overlay">Release to open</div> : null;
}

async function flushEffects() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('Tauri workflow file drop replay gate', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setReplayLocked(false);
    mocks.handler = null;
    mocks.onDragDropEvent.mockReset().mockImplementation(async (handler) => {
      mocks.handler = handler;
      return mocks.unlisten;
    });
    mocks.readTextFile.mockReset().mockResolvedValue('{"version":1,"name":"fixture","nodes":[],"edges":[]}');
    mocks.openWorkflowFromText.mockReset().mockResolvedValue(true);
    mocks.unlisten.mockReset();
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

  it('does not show the overlay, read a native path, or import while replay is locked', async () => {
    setReplayLocked(true);
    const addLog = vi.spyOn(useWorkflowStore.getState(), 'addLog');
    await act(async () => root.render(<DropHarness />));
    await flushEffects();
    expect(mocks.handler).toBeTypeOf('function');

    await act(async () => {
      await mocks.handler?.({ payload: { type: 'over', paths: ['D:/fixture.workflow.json'] } });
      await mocks.handler?.({ payload: { type: 'drop', paths: ['D:/fixture.workflow.json'] } });
    });

    expect(container.querySelector('[data-testid="drop-overlay"]')).toBeNull();
    expect(mocks.readTextFile).not.toHaveBeenCalled();
    expect(mocks.openWorkflowFromText).not.toHaveBeenCalled();
    expect(addLog).toHaveBeenCalledWith('warn', i18n.t('log.workflowFileDrop.replayBlocked'));
  });

  it('continues to read and open a native workflow after replay returns live', async () => {
    await act(async () => root.render(<DropHarness />));
    await flushEffects();
    await act(async () => {
      await mocks.handler?.({ payload: { type: 'drop', paths: ['D:/fixture.workflow.json'] } });
    });

    expect(mocks.readTextFile).toHaveBeenCalledWith('D:/fixture.workflow.json');
    expect(mocks.openWorkflowFromText).toHaveBeenCalledWith('fixture.workflow.json', expect.any(String));
  });
});
