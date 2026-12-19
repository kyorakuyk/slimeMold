import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { OpenCodeUsageProbe, supportsGoUsage } from './OpenCodeUsageProbe';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../../i18n/useT', () => ({ useT: () => (key: string) => key }));

it('only exposes the exact supported Go Chat Completions Vault path', () => {
  expect(supportsGoUsage({ id: 'vault-only', protocol: 'openai', baseUrl: 'https://opencode.ai/inference/go/openai/v1' })).toBe(true);
  for (const baseUrl of ['https://opencode.ai.evil.example/inference/go/openai/v1',
    'https://opencode.ai/inference/openai/v1', 'https://opencode.ai/inference/go/openai/v1?q=x']) {
    expect(supportsGoUsage({ id: 'vault-only', protocol: 'openai', baseUrl })).toBe(false);
  }
});

it('starts with no query, sends ID only on click, and replaces expired or failed readings', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const node = document.body.appendChild(document.createElement('div'));
  const root = createRoot(node);
  const backend = vi.mocked(invoke);
  backend.mockReset();
  const now = Date.now();
  backend.mockResolvedValueOnce({ status: 'ok', source: 'opencode-go-official-usage', observedAtMs: now,
    validUntilMs: now + 200, windows: [{ window: 'rolling', status: 'ok', remainingPercent: 75, resetsAtMs: now + 300 }] });
  backend.mockRejectedValueOnce(new Error('raw error not for renderer'));
  try {
    act(() => root.render(<OpenCodeUsageProbe vaultId="vault-one" />));
    expect(backend).not.toHaveBeenCalled();
    await act(async () => node.querySelector('button')!.click());
    expect(backend).toHaveBeenCalledWith('probe_opencode_go_usage', { vaultId: 'vault-one' });
    expect(node.textContent).toContain('rolling');
    await act(async () => vi.advanceTimersByTime(201));
    expect(node.textContent).toContain('stale');
    expect(node.textContent).not.toContain('rolling');
    expect(backend).toHaveBeenCalledTimes(1);
    await act(async () => node.querySelector('button')!.click());
    expect(node.textContent).toContain('unavailable');
    expect(node.textContent).not.toContain('raw error');
  } finally {
    act(() => root.unmount());
    node.remove();
    vi.useRealTimers();
  }
});
