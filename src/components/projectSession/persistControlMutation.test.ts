import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DomainEvent } from '../../domain/contracts';
import { createEmptyProjectControlSnapshot } from '../../projectControl/persistence';

const mocks = vi.hoisted(() => ({
  store: {
    projectId: 'project-1',
    projectPath: 'C:/fixtures/project-1' as string | null,
    setProjectControl: vi.fn(),
    saveProject: vi.fn(async () => 'C:/fixtures/project-1'),
  },
  recordProjectEvents: vi.fn(),
}));

vi.mock('../../store/workflowStore', () => ({
  useWorkflowStore: { getState: () => mocks.store },
}));
vi.mock('../../projectControl/eventBuffer', () => ({
  recordProjectEvents: mocks.recordProjectEvents,
}));

import { persistControlMutation } from './persistControlMutation';

describe('persistControlMutation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.store.projectId = 'project-1';
    mocks.store.projectPath = 'C:/fixtures/project-1';
  });

  it('records events, updates the store, and saves only when a project path exists', async () => {
    const snapshot = createEmptyProjectControlSnapshot();
    const events: DomainEvent[] = [];
    await persistControlMutation('project-1', snapshot, events);
    expect(mocks.recordProjectEvents).toHaveBeenCalledWith('project-1', events);
    expect(mocks.store.setProjectControl).toHaveBeenCalledWith(snapshot);
    expect(mocks.store.saveProject).toHaveBeenCalledWith({ projectId: 'project-1', projectPath: 'C:/fixtures/project-1' });
  });

  it('updates an in-memory project without starting a save when no project path exists', async () => {
    mocks.store.projectPath = null;
    const snapshot = createEmptyProjectControlSnapshot();
    await persistControlMutation('project-1', snapshot, []);
    expect(mocks.store.setProjectControl).toHaveBeenCalledWith(snapshot);
    expect(mocks.store.saveProject).not.toHaveBeenCalled();
  });
  it('rejects a late result after switching projects without recording events or saving', async () => {
    mocks.store.projectId = 'project-2';
    await expect(persistControlMutation('project-1', createEmptyProjectControlSnapshot(), [])).rejects.toThrow('Project changed');
    expect(mocks.recordProjectEvents).not.toHaveBeenCalled();
    expect(mocks.store.setProjectControl).not.toHaveBeenCalled();
    expect(mocks.store.saveProject).not.toHaveBeenCalled();
  });
});
