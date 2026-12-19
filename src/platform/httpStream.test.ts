import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchNative = vi.fn();

describe('Tauri model cancellation', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    fetchNative.mockReset();
    vi.doMock('@tauri-apps/plugin-http', () => ({ fetch: fetchNative }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('@tauri-apps/plugin-http');
  });

  it('forwards each SSE signal independently and leaves buffered requests alone', async () => {
    const { httpFetch } = await import('./env');
    fetchNative.mockImplementation(async () => new Response('ok'));
    const a = new AbortController();
    const b = new AbortController();
    const url = 'http://127.0.0.1:11434/v1/chat/completions';
    await httpFetch(url, { signal: a.signal }, true);
    await httpFetch(url, { signal: b.signal }, true);
    await httpFetch(url, { signal: b.signal });
    const calls = fetchNative.mock.calls;
    expect(calls[0][1].signal).toBe(a.signal);
    expect(calls[1][1].signal).toBe(b.signal);
    expect(calls[2][1]).not.toHaveProperty('signal');
    a.abort();
    expect(calls[1][1].signal.aborted).toBe(false);
  });

  it('closes a late response if cancellation races the request/body handoff', async () => {
    const { httpFetch } = await import('./env');
    const a = new AbortController();
    const cancel = vi.fn().mockRejectedValue(new Error('already closed'));
    fetchNative.mockImplementation(async () => {
      a.abort();
      return { body: { cancel } };
    });
    await expect(httpFetch('http://localhost:11434/', { signal: a.signal }, true))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('preserves cancellation instead of reporting a network error before headers', async () => {
    const { httpFetch } = await import('./env');
    const a = new AbortController();
    fetchNative.mockImplementation(async () => {
      a.abort();
      throw new Error('Request canceled');
    });
    await expect(httpFetch('http://localhost:11434/', { signal: a.signal }, true))
      .rejects.toMatchObject({ name: 'AbortError' });
  });
});
