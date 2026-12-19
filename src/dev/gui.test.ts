import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeDefinition } from '../types/node';
import { mkdir, readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { getNodeDef, useRegistryStore } from '../store/registryStore';
import {
  ensureGuiDevSession,
  getDevGuiError,
  getDevGuiStatus,
  registerGuiDevDefs,
  teardownGuiDevSession,
} from './gui';

const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<string | number> => ''),
}));

vi.mock('../platform/env', async () => {
  const actual = await vi.importActual<typeof import('../platform/env')>('../platform/env');
  return { ...actual, isTauri: true };
});
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/core.js', () => ({ invoke }));
vi.mock('@tauri-apps/plugin-fs', () => ({
  mkdir: vi.fn(async () => {}),
  writeTextFile: vi.fn(async () => {}),
  readTextFile: vi.fn(async () => ''),
}));

const acceptancePath = '/tmp/slimemold-m2/project/.slimemold/acceptance/records.jsonl';
const openError = (path: string, error: string) => `failed to open file at path: ${path} with error: ${error}`;
const linuxMissing = 'No such file or directory (os error 2)';
const devDef = {
  typeId: 'dev.worktree.create',
} as NodeDefinition;

describe('GUI DevSession registry bridge', () => {
  beforeEach(() => {
    useRegistryStore.setState({ defs: {} });
    vi.mocked(readTextFile).mockReset().mockResolvedValue('');
    vi.mocked(mkdir).mockClear();
    vi.mocked(writeTextFile).mockClear();
    invoke.mockReset();
    invoke.mockImplementation(async () => '');
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: { invoke },
    });
  });

  afterEach(async () => {
    await teardownGuiDevSession();
    vi.restoreAllMocks();
  });

  it('registers session defs even when the session already exists', () => {
    expect(getNodeDef(devDef.typeId)).toBeUndefined();

    registerGuiDevDefs([devDef]);

    expect(getNodeDef(devDef.typeId)).toBe(devDef);
  });

  it('tears down a stale project session before initializing another project', async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === 'dev_init_session') return 1;
      return '';
    });

    const first = await ensureGuiDevSession('C:/repo-one');
    const second = await ensureGuiDevSession('C:/repo-two');

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(invoke).toHaveBeenCalledWith('dev_clear_session', { generation: 1 });
    expect(invoke.mock.calls.filter(([command]) => command === 'dev_init_session')).toHaveLength(2);
  });

  it('single-flights concurrent initialization for the same project', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let initCalls = 0;
    invoke.mockImplementation(async (command: string, _args?: unknown) => {
      if (command === 'dev_init_session') {
        initCalls += 1;
        await gate;
        return 17;
      }
      return '';
    });

    const first = ensureGuiDevSession('/repo');
    await Promise.resolve();
    const second = ensureGuiDevSession('/repo');
    release();

    const [firstSession, secondSession] = await Promise.all([first, second]);
    expect(initCalls).toBe(1);
    expect(firstSession).not.toBeNull();
    expect(secondSession).toBe(firstSession);
  });

  it.each([linuxMissing, '文件或目录不存在 (os error 2)'])(
    'opens a fresh Linux project without creating a missing acceptance journal: %s', async (error) => {
    invoke.mockImplementation(async (command) => command === 'dev_init_session' ? 31 : '');
    vi.mocked(readTextFile).mockRejectedValueOnce(openError(acceptancePath, error));

    const session = await ensureGuiDevSession('/tmp/slimemold-m2/project');

    expect(invoke).toHaveBeenCalledWith('dev_init_session', { baseRepo: '/tmp/slimemold-m2/project' });
    expect(readTextFile).toHaveBeenCalledOnce();
    expect(readTextFile).toHaveBeenCalledWith(acceptancePath);
    expect(mkdir).not.toHaveBeenCalled();
    expect(writeTextFile).not.toHaveBeenCalled();
    expect(session?.hostGeneration).toBe(31);
    expect(session?.listAcceptances()).toEqual([]);
    expect(getDevGuiStatus()).toBe('ready');
    expect(getNodeDef(devDef.typeId)).toBeDefined();
  });

  it.each([
    'forbidden path: ' + acceptancePath,
    openError(acceptancePath, 'Permission denied (os error 13)'),
    'forbidden path: ' + acceptancePath + ' (os error 2)',
    openError(acceptancePath, 'Too many levels of symbolic links (os error 40)'),
    openError('/tmp/unrelated/records.jsonl', linuxMissing),
  ])('fails closed on a rejected acceptance read: %s', async (error) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    invoke.mockImplementation(async (command) => command === 'dev_init_session' ? 31 : '');
    vi.mocked(readTextFile).mockRejectedValueOnce(error);

    expect(await ensureGuiDevSession('/tmp/slimemold-m2/project')).toBeNull();
    expect(getDevGuiError()).toBe(error);
    expect(getDevGuiStatus()).toBe('error');
    expect(getNodeDef(devDef.typeId)).toBeUndefined();
    expect(invoke).toHaveBeenCalledWith('dev_clear_session', { generation: 31 });
  });

  it('never treats a malformed acceptance journal as missing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    invoke.mockImplementation(async (command) => command === 'dev_init_session' ? 31 : '');
    vi.mocked(readTextFile).mockResolvedValueOnce('{}\n');

    expect(await ensureGuiDevSession('/tmp/slimemold-m2/project')).toBeNull();
    expect(getDevGuiError()).toMatch(/Acceptance JSONL/);
    expect(getDevGuiStatus()).toBe('error');
    expect(getNodeDef(devDef.typeId)).toBeUndefined();
    expect(invoke).toHaveBeenCalledWith('dev_clear_session', { generation: 31 });
  });

  it('keeps the initialization reason observable while remaining unavailable', async () => {
    invoke.mockImplementation(async (command: string, _args?: unknown) => {
      if (command === 'dev_init_session') throw new Error('Git top-level probe 失败');
      return '';
    });

    expect(await ensureGuiDevSession('C:/repo')).toBeNull();
    expect(getDevGuiError()).toBe('Git top-level probe 失败');
    expect(readTextFile).not.toHaveBeenCalled();
  });

  it('treats a non-Git project as unavailable without an error-level console event', async () => {
    const nonGitFailure = new Error(
      'Git top-level probe 失败（exit code 128）：fatal: not a git repository (or any of the parent directories): .git',
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    invoke.mockImplementation(async (command: string) => {
      if (command === 'dev_init_session') throw nonGitFailure;
      return '';
    });

    expect(await ensureGuiDevSession('C:/ordinary-project')).toBeNull();
    expect(getDevGuiStatus()).toBe('unavailable');
    expect(getDevGuiError()).toBe(nonGitFailure.message);
    expect(warn).toHaveBeenCalledWith('[H4] dev_init_session unavailable for non-Git project:', nonGitFailure);
    expect(error).not.toHaveBeenCalled();
  });

  it('keeps unexpected host initialization failures at error severity', async () => {
    const ipcFailure = new Error('Tauri IPC unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    invoke.mockImplementation(async (command: string) => {
      if (command === 'dev_init_session') throw ipcFailure;
      return '';
    });

    expect(await ensureGuiDevSession('C:/ordinary-project')).toBeNull();
    expect(getDevGuiStatus()).toBe('error');
    expect(getDevGuiError()).toBe(ipcFailure.message);
    expect(error).toHaveBeenCalledWith('[H4] dev_init_session 失败：', ipcFailure);
    expect(warn).not.toHaveBeenCalled();
  });
});
