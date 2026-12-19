import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import FoyerWorkspace from './FoyerWorkspace';
import { chatWithAgent } from '../agents/agentManager';

vi.mock('../i18n/useT', () => ({ useT: () => (key: string) => key }));
vi.mock('../agents/agentManager', async (original) => ({
  ...await original<typeof import('../agents/agentManager')>(),
  chatWithAgent: vi.fn(),
}));
vi.mock('../platform/env', async (original) => ({
  ...await original<typeof import('../platform/env')>(),
  isTauri: false,
}));

it('lets a browser visitor explore and follow a sample fork without writing history or calling a provider', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (key: string) => Array.from(host.querySelectorAll('button')).find((el) => el.textContent === key)!;
  try {
    act(() => root.render(<FoyerWorkspace projectId="ui-test" />));
    expect(host.textContent).toContain('welcomeBody');
    await act(async () => button('sample.open').click());
    expect(host.textContent).toContain('sample.firstAnswer');
    act(() => button('fork').click());
    expect(host.textContent).toContain('branch');
    expect(host.textContent).toContain('sample.firstAnswer');
    act(() => button('source').click());
    expect(host.textContent).toContain('conversation');
    expect(document.activeElement?.tagName).toBe('ARTICLE');
    expect(localStorage.getItem('slimemold.v3.threads.v1')).toBeNull();
    expect(chatWithAgent).not.toHaveBeenCalled();
    act(() => button('sample.exit').click());
    expect(host.textContent).toContain('welcomeBody');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('shows a clear first-turn composer, without inventing active work or contacting a model', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    act(() => root.render(<FoyerWorkspace projectId="foyer-empty-test" />));
    const newThread = Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'new');
    expect(newThread).toBeDefined();
    act(() => newThread!.click());
    expect(host.querySelector('.foyer-main-start .foyer-start h2')?.textContent).toBe('startTitle');
    expect(host.querySelector('.foyer-main-start form label')?.textContent).toBe('prompt');
    expect(host.querySelector('.foyer-compose button[type="submit"]')?.hasAttribute('disabled')).toBe(true);
    expect(host.querySelector('.foyer-running')).toBeNull();
    expect(chatWithAgent).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    localStorage.removeItem('slimemold.v3.threads.v1');
  }
});
