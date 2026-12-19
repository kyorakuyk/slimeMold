import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi, afterEach } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { ensureGuiDevSession } from '../dev/gui';
import { readObservedStewardship, stewardCommand, treePath, type Reply } from './host';
import StewardPanel from './StewardPanel';

const { store, getDevSession, getDevGuiStatus, subscribers } = vi.hoisted(() => ({
  store: { projectId: 'p', projectPath: '/repo' },
  getDevSession: vi.fn(), getDevGuiStatus: vi.fn(),
  subscribers: new Set<(store: { projectId: string; projectPath: string }) => void>(),
}));
vi.mock('../store/workflowStore', () => ({ useWorkflowStore: {
  getState: () => store,
  subscribe: (listener: (state: typeof store) => void) => {
    subscribers.add(listener);
    return () => { subscribers.delete(listener); };
  },
} }));
vi.mock('../i18n/useT', () => ({ useT: () => (key: string) => key }));
vi.mock('../dev/gui', () => ({ ensureGuiDevSession: vi.fn(), getDevGuiError: () => null, getDevGuiStatus }));
vi.mock('../dev/session', () => ({ getDevSession }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const sourceCommit = 'a'.repeat(40);
const contractId = 'f'.repeat(32);
function data(): Reply {
  return {
    head: sourceCommit, source: null, issues: [],
    manifest: {
      schema: 1, revision: 3, projectId: 'p', ownershipVersion: 2, attempts: [],
      stewards: [
        { id: 'one', responsibility: 'client', files: ['a.ts'], assignment: { kind: 'human', userId: 'user' } },
        { id: 'two', responsibility: 'server', files: ['b.ts'], assignment: { kind: 'agent', profileId: 'assistant' } },
      ],
      contracts: [{ id: contractId, revision: 1, sourceCommit, status: 'requested',
        need: { owner: 'two', requester: 'one', file: 'b.ts', version: '1', conformanceTest: 'shared.test.ts',
          signature: 'get()', invariants: 'idempotent', compatibility: 'additive', updateReason: 'test' } }],
    },
  };
}

function setup() {
  const create = vi.fn(async (id: string, path: string) => ({ id, path, status: 'created', baseRevision: sourceCommit }));
  vi.mocked(ensureGuiDevSession).mockResolvedValue({ hostGeneration: 7, manager: {
    get: () => undefined, create, getBaseRepoPath: () => store.projectPath,
  } } as unknown as Awaited<ReturnType<typeof ensureGuiDevSession>>);
  vi.mocked(invoke).mockResolvedValue(data());
  return create;
}
afterEach(() => { vi.resetAllMocks(); subscribers.clear(); store.projectId = 'p'; });

it('observer reads a redacted ownership snapshot with only the existing matching host session', async () => {
  const create = setup();
  const getBaseRepoPath = vi.fn(() => '/repo');
  getDevSession.mockReturnValue({ hostGeneration: 7, manager: { getBaseRepoPath } });
  getDevGuiStatus.mockReturnValue('ready');
  await expect(readObservedStewardship('p', '/repo')).resolves.toEqual({
    projectId: 'p', revision: 3, ownershipVersion: 2, stewards: [
      { id: 'one', files: ['a.ts'], kind: 'human' },
      { id: 'two', files: ['b.ts'], kind: 'agent' },
    ],
  });
  expect(ensureGuiDevSession).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith('dev_steward',
    { generation: 7, projectId: 'p', revision: 0, action: { kind: 'load' } });
  getBaseRepoPath.mockReturnValue('/other-root');
  await expect(readObservedStewardship('p', '/repo')).rejects.toThrow('no matching');
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('observer rejects foreign manifests and ignores in-flight switch away and back', async () => {
  setup();
  getDevSession.mockReturnValue({ hostGeneration: 7, manager: { getBaseRepoPath: () => '/repo' } });
  getDevGuiStatus.mockReturnValue('ready');
  const foreign = data();
  foreign.manifest.projectId = 'other';
  vi.mocked(invoke).mockResolvedValueOnce(foreign);
  await expect(readObservedStewardship('p', '/repo')).rejects.toThrow('unexpected host response');
  vi.mocked(invoke).mockImplementationOnce(async () => {
    store.projectId = 'other'; subscribers.forEach((listen) => listen(store));
    store.projectId = 'p'; subscribers.forEach((listen) => listen(store));
    return data();
  });
  await expect(readObservedStewardship('p', '/repo')).rejects.toThrow('project changed');
  expect(subscribers.size).toBe(0);
});
it('opens a persisted project, reviews the interface and only allocates after explicit approval', async () => {
  const create = setup();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const click = (key: string) => act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent === key)!.click(); });
  try {
    act(() => root.render(<StewardPanel projectId="p" path="/repo" />));
    expect(invoke).not.toHaveBeenCalled();
    await click('m2.open');
    expect(host.textContent).toContain('shared.test.ts');
    expect(create).not.toHaveBeenCalled();
    await click('m2.approve');
    const trees = ['sm-v3-' + contractId + '-0', 'sm-v3-' + contractId + '-1'];
    expect(create).toHaveBeenCalledTimes(2);
    trees.forEach((id) => expect(create).toHaveBeenCalledWith(id, '/repo-workers/' + id, { branch: 'worker/' + id }));
    expect(invoke).toHaveBeenLastCalledWith('dev_steward', {
      generation: 7, projectId: 'p', revision: 3, action: { kind: 'bind', contractId, trees },
    });
  } finally { act(() => root.unmount()); host.remove(); }
});
it('does not allocate on changed baseline or on a project switch during refresh', async () => {
  const create = setup();
  vi.mocked(invoke).mockResolvedValueOnce({ ...data(), head: 'b'.repeat(40) });
  const bind = () => stewardCommand('p', '/repo', data(), { kind: 'bind', contractId });
  await expect(bind()).rejects.toThrow(/refresh/);
  vi.mocked(invoke).mockImplementationOnce(async () => { store.projectId = 'other'; return data(); });
  await expect(bind()).rejects.toThrow(/project changed/);
  expect(create).not.toHaveBeenCalled();
});
it('does not trust a restored relative path to escape the worker root', () => {
  expect(() => treePath('C:/repo', 'sm-v3-/../other')).toThrow();
  expect(treePath('C:\\repo\\', 'sm-v3-' + contractId + '-1')).toBe('C:\\repo-workers/sm-v3-' + contractId + '-1');
});

it('loads current native interface requests from Inbox and keyboard-focuses only the refreshed original review', async () => {
  const create = setup();
  const host = document.createElement('div');
  const inbox = document.createElement('div');
  document.body.append(host, inbox);
  const root = createRoot(host);
  const press = async (label: string) => {
    const button = [...inbox.querySelectorAll('button')].find((b) => b.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  try {
    await act(async () => root.render(<StewardPanel projectId="p" path="/repo" inboxSlot={inbox} />));
    expect(invoke).not.toHaveBeenCalled();
    await press('m2.inboxLoad');
    expect(inbox.textContent).toContain('one → two · b.ts @ 1');
    expect(inbox.textContent).not.toContain('m2.approve');
    await press('m2.inboxReview');
    expect(document.activeElement?.textContent).toBe('one → two · b.ts @ 1');
    expect(host.textContent).toContain('m2.approve');
    const changed = data();
    changed.manifest.contracts[0].status = 'closed';
    vi.mocked(invoke).mockResolvedValueOnce(changed);
    await press('m2.inboxReview');
    expect(inbox.textContent).not.toContain('m2.inboxReview');
    expect(host.textContent).toContain('m2.inboxChanged');
    expect(vi.mocked(invoke).mock.calls.map(([, value]) => (value as {action: {kind: string}}).action.kind))
      .toEqual(['load', 'load', 'load']);
    expect(create).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); inbox.remove(); }
});

it('labels a requested contract on an older baseline without offering approval, then restores approval after a current load', async () => {
  const create = setup();
  vi.mocked(invoke).mockResolvedValueOnce({ ...data(), head: 'b'.repeat(40) });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const click = async (label: string) => act(async () => {
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent === label);
    expect(button).toBeDefined();
    button!.click();
  });
  try {
    await act(async () => root.render(<StewardPanel projectId="p" path="/repo" />));
    await click('m2.open');
    const card = host.querySelector('article')!;
    expect(card.textContent).toContain('m2.outdatedBaseline');
    expect(card.textContent).toContain('shared.test.ts');
    expect(card.textContent).toContain(sourceCommit.slice(0, 12));
    expect(card.textContent).toContain('m2.close');
    expect(card.textContent).not.toContain('m2.approve');
    expect(card.textContent).not.toContain('m2.requested');
    await click('m2.refresh');
    expect(card.textContent).toContain('m2.approve');
    expect(card.textContent).not.toContain('m2.outdatedBaseline');
    expect(create).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});
