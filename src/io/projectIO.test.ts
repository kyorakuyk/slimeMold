import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearRecentProjects,
  getRecentProjects,
  pushRecentProject,
  removeRecentProject,
} from './projectIO';

describe('Unix desktop project persistence', () => {
  afterEach(() => {
    vi.doUnmock('../platform/env');
    vi.doUnmock('@tauri-apps/plugin-fs');
    vi.doUnmock('@tauri-apps/api/core');
    vi.resetModules();
  });

  it('waits for the project scope before touching hidden metadata, including on retry', async () => {
    vi.resetModules();
    const root = '/home/user/示例 project';
    const calls: string[] = [];
    const mkdir = async (path: string) => { calls.push(path); };
    const writeTextFile = vi.fn();
    const invoke = vi.fn(async (_command: string, args: { path: string }) => {
      calls.push('grant:' + args.path);
    }).mockRejectedValueOnce(new Error('grant failed'));
    vi.doMock('../platform/env', () => ({ isTauri: true }));
    vi.doMock('@tauri-apps/plugin-fs', () => ({ mkdir, writeTextFile, exists: async () => false }));
    vi.doMock('@tauri-apps/api/core', () => ({ invoke }));
    const { saveProjectFile } = await import('./projectIO');
    const file = {
      version: 1, kind: 'project', id: 'project', name: 'example',
      createdAt: '', updatedAt: '', workflows: {}, activeId: '',
    } as const;
    await expect(saveProjectFile(file, root)).rejects.toThrow('grant failed');
    expect(calls).toEqual([root]);
    expect(writeTextFile).not.toHaveBeenCalled();
    calls.length = 0;
    await expect(saveProjectFile(file, root)).resolves.toBe(root);
    expect(invoke).toHaveBeenCalledWith('grant_project_access', { path: root });
    expect(calls.slice(0, 3)).toEqual([root, 'grant:' + root, root + '/.slimemold']);
    expect(writeTextFile).toHaveBeenCalledWith(root + '/.slimemold/project.json', expect.any(String));
  });
});

describe('recent project history', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('deduplicates the same Windows directory when separators differ', () => {
    pushRecentProject({
      name: 'SMtest',
      path: 'D:\\Agents\\SMtest',
      openedAt: '2026-08-30T02:12:00.000Z',
    });
    pushRecentProject({
      name: 'SMtest',
      path: 'D:/Agents/SMtest',
      openedAt: '2026-08-30T02:13:00.000Z',
    });

    expect(getRecentProjects()).toEqual([
      {
        name: 'SMtest',
        path: 'D:/Agents/SMtest',
        openedAt: '2026-08-30T02:13:00.000Z',
      },
    ]);
  });

  it('removes only the invalid recent project instead of clearing all history', () => {
    pushRecentProject({
      name: 'SMtest',
      path: 'D:/Agents/SMtest',
      openedAt: '2026-08-30T02:12:00.000Z',
    });
    pushRecentProject({
      name: '2048',
      path: 'D:/Agents/2048',
      openedAt: '2026-08-30T02:11:00.000Z',
    });

    removeRecentProject('D:\\Agents\\SMtest');

    expect(getRecentProjects()).toEqual([
      {
        name: '2048',
        path: 'D:/Agents/2048',
        openedAt: '2026-08-30T02:11:00.000Z',
      },
    ]);
  });

  it('clears the complete history only when explicitly requested', () => {
    pushRecentProject({
      name: 'SMtest',
      path: 'D:/Agents/SMtest',
      openedAt: '2026-08-30T02:12:00.000Z',
    });

    clearRecentProjects();

    expect(getRecentProjects()).toEqual([]);
  });
});
