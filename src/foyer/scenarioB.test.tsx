import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { LLMRequest } from '../agents/llmChannel';
import { getChannel } from '../agents/llmChannel';
import FoyerWorkspace from './FoyerWorkspace';
import { createThreadWorkspace, type FoyerReply } from './threadWorkspace';
import { originalTurn, suggestLanes } from './chiefPlan';

vi.mock('../platform/env', () => ({ isTauri: true }));
vi.mock('../i18n/useT', () => ({ useT: () => (key: string) => key }));
vi.mock('../store/workflowStore', () => ({
  useWorkflowStore: (selector: (s: unknown) => unknown) => selector({
    agents: [{ id: 'local', name: 'Fixture', model: 'fixture', protocol: 'openai' }], globalAgents: [],
  }),
}));
vi.mock('../agents/llmChannel', () => {
  const channel = { chat: vi.fn() };
  return { getChannel: () => channel };
});

const brief = '先分析执行器的性能问题，同时研究 PostgreSQL 是否适合未来的存储层。另外，我想继续昨天讨论的前端设计，先不要改代码。';
const reply = (text: string): FoyerReply => ({ label: 'fixture', send: async () => text });
function setup() {
  let id = 0;
  let saved: string | null = null;
  const load = () => createThreadWorkspace({ read: () => saved, write: (value) => { saved = value; } }, () => String(++id));
  return { store: load(), load };
}
function edit(el: HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

it('Scenario B: reviews a compound request, runs three isolated lanes, pauses one, restores and traces the chosen turn', async () => {
  const { store, load } = setup();
  const source = store.create('p');
  await store.send('p', source, '前端设计', reply('入口颜色'), '2026-12-14T01:00:00Z');
  await store.send('p', source, '前端设计补充', reply('昨日决定：节点只读'), '2026-12-14T02:00:00Z');
  await store.send('p', source, '不应继承的讨论', reply('unrelated'));
  await store.send('other', store.create('other'), '前端设计', reply('another project'));
  const sourceTurn = store.getSnapshot().threads[0].turns[1].id;
  const pending: { req: LLMRequest; finish(text: string): void }[] = [];
  const chat = vi.mocked(getChannel('frontend').chat);
  chat.mockImplementation((req) => new Promise((resolve) => {
    pending.push({ req, finish: (text) => resolve({ text }) });
  }));
  const host = document.body.appendChild(document.createElement('div'));
  const button = (key: string) => Array.from(host.querySelectorAll('button')).find((el) => el.textContent === key)!;
  const click = (key: string) => act(() => button(key).click());
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let root = createRoot(host);
  try {
    act(() => root.render(<FoyerWorkspace projectId="p" store={store} />));
    click('new');
    edit(host.querySelector('select')!, 'local');
    edit(host.querySelector('textarea')!, brief);
    click('split');
    expect(chat).not.toHaveBeenCalled();
    expect(host.querySelectorAll('fieldset')).toHaveLength(3);
    expect(button('launch').disabled).toBe(true);
    expect(host.textContent).not.toContain('another project');
    edit(host.querySelectorAll('select')[2], JSON.stringify([source, sourceTurn]));
    click('launch');
    expect(chat).toHaveBeenCalledTimes(3);
    expect(pending.map(({ req }) => req.messages.map((m) => m.content))).toEqual([
      ['先分析执行器的性能问题，先不要改代码。'],
      ['研究 PostgreSQL 是否适合未来的存储层，先不要改代码。'],
      ['前端设计', '入口颜色', '前端设计补充', '昨日决定：节点只读', '我想继续昨天讨论的前端设计，先不要改代码。'],
    ]);
    act(() => pending.forEach(({ req }, i) => req.onToken?.('partial-' + i)));
    click('pause');
    expect(pending.map(({ req }) => req.signal.aborted)).toEqual([true, false, false]);
    await act(async () => {
      pending[0].finish('late');
      pending[1].finish('storage result');
      pending[2].finish('design result');
    });
    act(() => root.unmount());
    const restored = load();
    root = createRoot(host);
    act(() => root.render(<FoyerWorkspace projectId="p" store={restored} />));
    expect(chat).toHaveBeenCalledTimes(3);
    const lanes = restored.getSnapshot().threads.slice(-3);
    expect(lanes.map((lane) => lane.turns.at(-1)?.state)).toEqual(['paused', 'complete', 'complete']);
    expect(lanes.map((lane) => lane.turns.at(-1)?.answer)).toEqual(['partial-0', 'storage result', 'design result']);
    expect(lanes.every((lane) => lane.turns.at(-1)?.dispatch?.brief === brief)).toBe(true);
    expect(host.textContent).toContain('design result');
    expect(host.textContent).not.toContain('unrelated');
    click('source');
    expect(document.activeElement?.id).toEqual('foyer-' + source + '-' + sourceTurn);
    expect(document.activeElement?.textContent).toContain('昨日决定');
    expect(chat).toHaveBeenCalledTimes(3);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('rejects unresolved, missing, wrong-project and excessive lanes before creating any work', async () => {
  const { store } = setup();
  const other = store.create('other');
  await store.send('other', other, 'private', reply('private answer'));
  const send = vi.fn(async () => 'unexpected');
  const before = store.getSnapshot();
  const plan = suggestLanes(brief);
  const dispatch = (lanes: typeof plan) => store.dispatch('p', brief, lanes, { label: 'fixture', send });
  expect(dispatch(plan)).toBeUndefined();
  for (const threadId of [other, 'deleted']) {
    plan[2].source = { threadId, turnId: before.threads[0].turns[0].id };
    expect(dispatch(plan)).toBeUndefined();
  }
  expect(dispatch(suggestLanes('1\n2\n3\n4\n5\n6\n7'))).toBeUndefined();
  expect(store.getSnapshot()).toBe(before);
  expect(send).not.toHaveBeenCalled();
});

it('saves the initial fragment, coalesces later chunks and flushes on page close without resending', async () => {
  vi.useFakeTimers();
  try {
    const { store, load } = setup();
    const thread = store.create(null);
    let token!: (v: string) => void;
    let finish!: (v: string) => void;
    const send = vi.fn((_m: unknown, _s: AbortSignal, callback: typeof token) => {
      token = callback;
      return new Promise<string>((resolve) => { finish = resolve; });
    });
    const running = store.send(null, thread, 'query', { label: 'fixture', send });
    const restored = () => load().getSnapshot().threads[0].turns[0];
    token('one');
    token(' two');
    expect(restored()).toMatchObject({ state: 'interrupted', answer: 'one' });
    vi.advanceTimersByTime(310);
    expect(restored().answer).toBe('one two');
    token(' three');
    store.flush();
    expect(restored()).toMatchObject({ state: 'interrupted', answer: 'one two three' });
    expect(send).toHaveBeenCalledTimes(1);
    finish('complete');
    await running;
  } finally {
    vi.useRealTimers();
  }
});

it('targets the precise original turn of a nested fork, not just the fork point', async () => {
  const { store, load } = setup();
  const first = store.create('p');
  await store.send('p', first, 'a', reply('initial'));
  const initialTurn = store.getSnapshot().threads[0].turns[0].id;
  const second = store.fork('p', first, initialTurn)!;
  await store.send('p', second, 'b', reply('next'));
  const nextTurn = store.getSnapshot().threads[1].turns[1].id;
  store.fork('p', second, nextTurn);
  const { threads } = load().getSnapshot();
  expect(originalTurn(threads, threads[2], initialTurn)).toEqual({ threadId: first, turnId: initialTurn });
  expect(originalTurn(threads, threads[2], nextTurn)).toEqual({ threadId: second, turnId: nextTurn });
});
