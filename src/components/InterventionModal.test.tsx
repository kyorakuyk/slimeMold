import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../i18n/useT', () => ({
  useT: () => (key: string) => key,
}));

import InterventionInboxObserver from './InterventionModal';
import InboxPanel from './InboxPanel';
import { projectInbox } from '../projectControl/inboxProjection';
import { createEmptyProjectControlSnapshot } from '../projectControl/persistence';
import {
  getPendingInterventions,
  cancelInterventionsForRun,
  requestIntervention,
  resolveIntervention,
  resetInterventions,
  type InterveneRequest,
  type NewIntervention,
} from '../engine/intervention';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const request: NewIntervention = {
  projectId: null,
  wfId: 'workflow-intervention-test',
  runId: 7,
  nodeId: 'node-intervention-test',
  label: 'Review this draft',
  typeId: 'input.text',
  message: 'The workflow needs a user decision.',
  defaultResult: 'draft answer',
};

describe('InterventionInboxObserver characterization', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetInterventions();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    resetInterventions();
  });

  it('publishes intervention requests to the inbox without opening a blocking overlay', async () => {
    const onRequestsChange = vi.fn();
    await act(async () => {
      root.render(<InterventionInboxObserver onRequestsChange={onRequestsChange} />);
    });

    const resultPromises: Promise<unknown>[] = [];
    try {
      await act(async () => {
        resultPromises.push(requestIntervention(request));
      });
      expect(container.querySelector('.fixed.inset-0')).toBeNull();
      expect(onRequestsChange).toHaveBeenLastCalledWith([expect.objectContaining(request)]);
    } finally {
      resolveIntervention(getPendingInterventions().find((entry) => entry.nodeId === request.nodeId)!, 'test cleanup');
      await Promise.all(resultPromises.map((promise) => promise.catch(() => undefined)));
    }
  });

  it('keeps multiple pending requests observable without blocking the other branches', async () => {
    const second: NewIntervention = { ...request, runId: 8, nodeId: 'node-intervention-second' };
    const onRequestsChange = vi.fn();
    await act(async () => root.render(<InterventionInboxObserver onRequestsChange={onRequestsChange} />));
    const resultPromises: Promise<unknown>[] = [];
    try {
      await act(async () => {
        resultPromises.push(requestIntervention(request), requestIntervention(second));
      });
      expect(container.querySelector('.fixed.inset-0')).toBeNull();
      expect(onRequestsChange).toHaveBeenLastCalledWith([expect.objectContaining(request), expect.objectContaining(second)]);
      expect(getPendingInterventions()).toEqual([expect.objectContaining(request), expect.objectContaining(second)]);
    } finally {
      resolveIntervention(getPendingInterventions().find((entry) => entry.nodeId === request.nodeId)!, 'first cleanup');
      resolveIntervention(getPendingInterventions().find((entry) => entry.nodeId === second.nodeId)!, 'second cleanup');
      await Promise.all(resultPromises.map((promise) => promise.catch(() => undefined)));
    }
  });

  it('does not miss a request emitted during the initial registry read', async () => {
    const resultPromises: Promise<unknown>[] = [];
    const onRequestsChange = vi.fn((requests: InterveneRequest[]) => {
      if (requests.length === 0 && resultPromises.length === 0) {
        resultPromises.push(requestIntervention(request));
      }
    });
    try {
      await act(async () => root.render(<InterventionInboxObserver onRequestsChange={onRequestsChange} />));
      expect(onRequestsChange).toHaveBeenLastCalledWith([expect.objectContaining(request)]);
    } finally {
      resolveIntervention(getPendingInterventions().find((entry) => entry.nodeId === request.nodeId)!, 'race cleanup');
      await Promise.all(resultPromises.map((promise) => promise.catch(() => undefined)));
    }
  });

  it('renders concurrent requests as inbox rows while unrelated work stays mounted', async () => {
    const projectControl = createEmptyProjectControlSnapshot();
    function InboxHarness() {
      const [interventions, setInterventions] = useState<InterveneRequest[]>([]);
      const items = projectInbox({
        projectId: null,
        projectControl,
        events: [],
        now: '2026-10-27T00:00:00.000Z',
        interventions,
      });
      return (
        <>
          <InterventionInboxObserver onRequestsChange={setInterventions} />
          <InboxPanel items={items} replayMode={false} onCommand={() => undefined} />
          <output data-testid="other-branch">still running</output>
        </>
      );
    }

    await act(async () => root.render(<InboxHarness />));
    const second: NewIntervention = { ...request, runId: 8, nodeId: 'node-intervention-second' };
    const resultPromises: Promise<unknown>[] = [];
    try {
      await act(async () => {
        resultPromises.push(requestIntervention(request), requestIntervention(second));
      });
      expect(container.querySelector('.fixed.inset-0')).toBeNull();
      expect(container.querySelector('[data-testid="inbox-count"]')?.textContent).toBe('2');
      expect(container.querySelectorAll('[data-testid="inbox-item"]')).toHaveLength(2);
      expect(container.querySelector('[data-testid="other-branch"]')?.textContent).toBe('still running');
      await act(async () => cancelInterventionsForRun(request.projectId, request.wfId, request.runId));
      expect(container.querySelector('[data-testid="inbox-count"]')?.textContent).toBe('1');
      await act(async () => cancelInterventionsForRun(second.projectId, second.wfId, second.runId));
      expect(container.querySelector('[data-testid="inbox-count"]')?.textContent).toBe('0');
      expect(container.querySelectorAll('[data-testid="inbox-item"]')).toHaveLength(0);
    } finally {
      await act(async () => {
        cancelInterventionsForRun(request.projectId, request.wfId, request.runId);
        cancelInterventionsForRun(second.projectId, second.wfId, second.runId);
      });
      await Promise.all(resultPromises.map((promise) => promise.catch(() => undefined)));
    }
  });

  it('publishes requests already pending when the observer mounts', async () => {
    let resultPromise!: ReturnType<typeof requestIntervention>;
    await act(async () => {
      resultPromise = requestIntervention(request);
    });
    const onRequestsChange = vi.fn();
    await act(async () => root.render(<InterventionInboxObserver onRequestsChange={onRequestsChange} />));

    expect(onRequestsChange).toHaveBeenLastCalledWith([expect.objectContaining(request)]);
    expect(container.querySelector('.fixed.inset-0')).toBeNull();
    resolveIntervention(getPendingInterventions().find((entry) => entry.nodeId === request.nodeId)!, 'mount cleanup');
    await expect(resultPromise).resolves.toEqual({ kind: 'resolved', result: 'mount cleanup' });
  });
});
