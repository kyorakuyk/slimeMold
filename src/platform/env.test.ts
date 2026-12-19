import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('defaultStandaloneDir', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('__TAURI_INTERNALS__', {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('@tauri-apps/api/path');
  });

  it('uses the home directory when Linux has no XDG_DOCUMENTS_DIR', async () => {
    vi.doMock('@tauri-apps/api/path', () => ({
      documentDir: async () => { throw new Error('unknown directory'); },
      homeDir: async () => '/home/用户名/',
    }));
    const { defaultStandaloneDir } = await import('./env');
    await expect(defaultStandaloneDir()).resolves.toBe('/home/用户名/SlimeMold/未归类');
  });

  it.each([
    ['/home/user/My Documents', '/home/user/My Documents/SlimeMold/未归类'],
    ['C:\\Users\\user\\Documents\\', 'C:/Users/user/Documents/SlimeMold/未归类'],
  ])('prefers the configured document directory: %s', async (docs, expected) => {
    const homeDir = vi.fn();
    vi.doMock('@tauri-apps/api/path', () => ({ documentDir: async () => docs, homeDir }));
    const { defaultStandaloneDir } = await import('./env');
    await expect(defaultStandaloneDir()).resolves.toBe(expected);
    expect(homeDir).not.toHaveBeenCalled();
  });

  it('never hands native storage a relative directory when both lookups fail', async () => {
    vi.doMock('@tauri-apps/api/path', () => ({
      documentDir: async () => { throw new Error('no documents'); },
      homeDir: async () => { throw new Error('no home'); },
    }));
    const { defaultStandaloneDir } = await import('./env');
    await expect(defaultStandaloneDir()).rejects.toThrow('no home');
  });
});

describe('pickProjectFile', () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
  });

  it('does not open a second native dialog after the folder chooser is cancelled', async () => {
    const open = vi.fn().mockResolvedValue(null);
    vi.doMock('@tauri-apps/plugin-dialog', () => ({ open }));

    const { pickProjectFile } = await import('./env');

    await expect(pickProjectFile()).resolves.toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        directory: true,
        multiple: false,
      }),
    );
  });
});
