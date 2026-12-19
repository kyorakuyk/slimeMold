import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import FoyerWorkspace from '../foyer/FoyerWorkspace';
import { createThreadWorkspace } from '../foyer/threadWorkspace';
import { getChannel } from '../agents/llmChannel';
import { evaluateChoices, previewQuota, toChoice, type HostPreflight } from './preflight';

vi.mock('../platform/env', () => ({ isTauri: true }));
vi.mock('../i18n/useT', () => ({ useT: () => (key: string) => key }));
vi.mock('../store/workflowStore', () => ({
  useWorkflowStore: (selector: (s: unknown) => unknown) => selector({
    agents: [
      { id: 'one', name: 'First', model: 'alpha', protocol: 'openai', subscription: true, apiKey: 'secret-1' },
      { id: 'two', name: 'Second', model: 'beta', protocol: 'openai', baseUrl: 'secret-2' },
      { id: 'off', name: 'Off', model: 'hidden', protocol: 'openai', enabled: false },
    ],
    globalAgents: [],
  }),
}));
vi.mock('../agents/llmChannel', () => {
  const channel = { chat: vi.fn() };
  return { getChannel: () => channel };
});

function edit(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!;
  act(() => {
    set.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

it('inspects actual enabled choices without starting a request or mutating the composer', () => {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const store = createThreadWorkspace({ read: () => null, write: vi.fn() }, () => 'first');
  store.create('p');
  const click = (key: string) => act(() =>
    [...container.querySelectorAll('button')].find(b => b.textContent === key)!.click());
  const panel = () => container.querySelector<HTMLElement>('.route-panel')!;
  const model = () => container.querySelector<HTMLSelectElement>('.foyer-compose select')!;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  try {
    act(() => root.render(<FoyerWorkspace projectId="p" store={store} />));
    edit(model(), 'two');
    edit(container.querySelector('textarea')!, 'private draft');
    click('title');
    expect(panel().textContent).toContain('hold');
    expect(panel().textContent).toContain('alpha');
    expect(panel().textContent).toContain('beta');
    expect(panel().textContent).not.toMatch(/secret-|private draft|hidden/);
    expect(panel().querySelectorAll('li')).toHaveLength(2);
    expect(panel().querySelector('button')!.disabled).toBe(true);
    act(() => panel().querySelector('summary')!.click());
    for (const input of panel().querySelectorAll<HTMLInputElement>('[type=checkbox]')) act(() => input.click());
    edit(panel().querySelector<HTMLInputElement>('[type=number]')!, '0');
    click('save');
    for (const item of panel().querySelectorAll('li')) {
      expect(item.textContent).toContain('exhausted');
      expect(item.textContent).toContain('noHost');
    }
    expect(model().value).toBe('two');
    expect(container.querySelector('textarea')!.value).toBe('private draft');
    click('close');
    click('title');
    expect(panel().textContent).not.toContain('exhausted');
    expect(getChannel('frontend').chat).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it('requires host facts, handles stale manual readings and never passes credentials', () => {
  const raw = { id: 'choice', model: 'alpha', protocol: 'openai' as const, apiKey: 'secret', credentialKey: 'vault' };
  const choice = toChoice(raw);
  expect(Object.keys(choice).sort()).toEqual(['id', 'model', 'protocol', 'subscription']);
  expect(evaluateChoices([choice], 0).status).toBe('hold');
  expect(previewQuota({ group: ['choice'], observedAt: new Date(0).toISOString(),
    remaining: 78, confidence: 1 }, 901_000).status).toBe('stale');
  const host: HostPreflight = {
    scope: 'p', provenance: 'synthetic',
    request: {
      taskId: 'offline', required: [], contextTokens: 42, minIsolation: 'host-files',
      kind: 'interactive', purpose: 'routine', allowed: [{ modelId: 'alpha', channelId: 'isolated' }],
    },
    state: { pools: [], observations: [], backoffs: [] },
    bindings: [{ choiceId: 'choice', offer: {
      model: { id: 'alpha', contextTokens: 128, capabilities: [] },
      channel: { id: 'isolated', contextTokens: 128, capabilities: [], available: true,
        billing: { kind: 'local' }, isolation: 'host-files', isolationEvidenceId: 'fixture-policy' },
      costs: { firstRun: 0, contextRebuild: 0, quotaOpportunity: 0, expectedRework: 0, humanIntervention: 0, criticalLatency: 0 },
    } }],
  };
  expect(evaluateChoices([choice], 0, host).rows[0].recommended).toBe(true);
  expect(evaluateChoices([{ ...choice, model: 'changed' }], 0, host).status).toBe('hold');
});

it('exercises optional synthetic host evidence through the live Foyer, observing only explicit sends', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  let next = 0;
  const store = createThreadWorkspace({ read: () => null, write: vi.fn() }, () => String(++next));
  store.create('p');
  store.create('other');
  const chat = vi.mocked(getChannel('frontend').chat);
  chat.mockReset();
  chat.mockResolvedValueOnce({ text: 'never show reply in report',
    usage: { promptTokens: 121, completionTokens: 14, cachedPromptTokens: 0 } });
  const fixture: HostPreflight = {
    scope: 'p', provenance: 'synthetic',
    request: { taskId: 'offline', contextTokens: 40, required: [], minIsolation: 'host-files',
      kind: 'interactive', purpose: 'routine', allowed: [{ modelId: 'beta', channelId: 'loopback' }] },
    state: { pools: [], observations: [], backoffs: [] },
    bindings: [{ choiceId: 'two', offer: {
      model: { id: 'beta', contextTokens: 2048, capabilities: [] },
      channel: { id: 'loopback', contextTokens: 2048, capabilities: [], available: true,
        billing: { kind: 'local' }, isolation: 'host-files', isolationEvidenceId: 'fixture-policy' },
      costs: { firstRun: 0, contextRebuild: 0, quotaOpportunity: 0, expectedRework: 0, humanIntervention: 0, criticalLatency: 0 },
    } }],
  };
  const click = (key: string) => [...container.querySelectorAll('button')].find(b => b.textContent === key)!.click();
  const panel = () => container.querySelector<HTMLElement>('.route-panel')!;
  const render = (id: string) => act(() => root.render(
    <FoyerWorkspace projectId={id} store={store} hostPreflight={fixture} />));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  try {
    render('p');
    act(() => click('title'));
    expect(panel().textContent).toContain('synthetic');
    expect(panel().textContent).toContain('recommend');
    expect(chat).not.toHaveBeenCalled();
    const select = container.querySelector<HTMLSelectElement>('.foyer-compose select')!;
    expect(select.value).toBe('');
    edit(select, 'one');
    edit(container.querySelector('textarea')!, 'sample request');
    await act(async () => click('send'));
    expect(chat).toHaveBeenCalledTimes(1);
    expect(chat.mock.calls[0][0].agent.id).toBe('one');
    expect(panel().textContent).toContain('121 / 14 / —');
    expect(panel().textContent).not.toMatch(/secret-|sample request|never show reply/);
    expect(store.getSnapshot().threads[0].turns[0].answer).toBe('never show reply in report');
    chat.mockRejectedValueOnce(new Error('private provider error'));
    edit(container.querySelector('textarea')!, 'second request');
    await act(async () => click('send'));
    expect(panel().textContent).toContain('absent');
    expect(panel().textContent).not.toContain('private provider error');
    render('other');
    expect(panel().textContent).not.toMatch(/121|synthetic|recommend|absent/);
    expect(panel().textContent).toContain('hold');
    expect(chat).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
