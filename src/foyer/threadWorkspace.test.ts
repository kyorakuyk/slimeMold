import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../types/agent';
import { createThreadWorkspace, searchFoyerThreads, type FoyerReply } from './threadWorkspace';

function setup() {
  let value: string | null = null;
  let sequence = 0;
  const storage = { read: () => value, write: (next: string) => { value = next; } };
  const reload = () => createThreadWorkspace(storage, () => String(++sequence));
  return { store: reload(), reload, storage };
}

function deferred() {
  let resolve!: (data: string) => void;
  let stream!: (token: string) => void;
  let signal!: AbortSignal;
  const send = vi.fn((_history: ChatMessage[], onAbort: AbortSignal, token: (piece: string) => void) => {
    stream = token;
    signal = onAbort;
    return new Promise<string>((done) => { resolve = done; });
  });
  return { reply: { label: 'test', send }, send, resolve: (v: string) => resolve(v), stream: (v: string) => stream(v), abort: () => signal };
}

const echo = (answer: string): FoyerReply => ({ label: 'fixture', send: async () => answer });

describe('multi-discussion foyer', () => {
  it('runs independent turns with isolated context and rejects duplicate sends while active', async () => {
    const { store } = setup();
    const one = store.create('p');
    const two = store.create('p');
    await store.send('p', one, 'first prior question', echo('first prior answer'));
    const a = deferred();
    const b = deferred();
    const runA = store.send('p', one, 'first now', a.reply);
    const runB = store.send('p', two, 'second now', b.reply);
    expect(await store.send('p', one, 'duplicate', b.reply)).toBe(false);
    expect(store.getSnapshot().threads.map((t) => t.turns.at(-1)?.state)).toEqual(['running', 'running']);
    expect(a.send.mock.calls[0][0].map((m) => m.content)).toEqual(['first prior question', 'first prior answer', 'first now']);
    expect(b.send.mock.calls[0][0].map((m) => m.content)).toEqual(['second now']);
    b.resolve('second finished');
    await expect(runB).resolves.toBe(true);
    expect(store.getSnapshot().threads[0].turns.at(-1)?.state).toBe('running');
    a.resolve('first finished');
    await expect(runA).resolves.toBe(true);
  });

  it('aborts only the chosen thread and cannot apply a stale chunk or reply to a retried turn', async () => {
    const { store } = setup();
    const first = store.create('p');
    const second = store.create('p');
    const old = deferred();
    const fresh = deferred();
    const neighbor = deferred();
    const original = store.send('p', first, 'a', old.reply);
    const other = store.send('p', second, 'b', neighbor.reply);
    old.stream('partial');
    expect(store.pause('wrong', first)).toBe(false);
    expect(store.pause('p', first)).toBe(true);
    expect(old.abort().aborted).toBe(true);
    expect(neighbor.abort().aborted).toBe(false);
    expect(store.getSnapshot().threads[0].turns[0]).toMatchObject({ state: 'paused', answer: 'partial' });
    const retry = store.retry('p', first, fresh.reply);
    old.stream('old chunk');
    old.resolve('old reply');
    await expect(original).resolves.toBe(false);
    fresh.stream('new chunk');
    expect(store.getSnapshot().threads[0].turns[0]).toMatchObject({ state: 'running', answer: 'new chunk' });
    fresh.resolve('fresh');
    neighbor.resolve('neighbor');
    await Promise.all([retry, other]);
    expect(store.getSnapshot().threads[0].turns[0]).toMatchObject({ state: 'complete', answer: 'fresh' });
  });

  it('reloads saved history, marks running turns interrupted, and never calls the provider implicitly', async () => {
    const { store, reload } = setup();
    const thread = store.create(null);
    await store.send(null, thread, 'saved', echo('local'));
    const a = deferred();
    const request = store.send(null, thread, 'in-flight', a.reply);
    const restored = reload();
    expect(restored.getSnapshot().threads[0].turns.map((t) => t.state)).toEqual(['complete', 'interrupted']);
    expect(restored.getSnapshot().threads[0].turns[0].answer).toBe('local');
    expect(a.send).toHaveBeenCalledTimes(1);
    expect(restored.pause(null, thread)).toBe(false);
    expect(store.pause(null, thread)).toBe(true);
    a.resolve('late');
    await request;
    expect(reload().getSnapshot().threads[0].turns.at(-1)?.state).toBe('paused');
  });

  it('forks only the completed prefix, records origin, and searches per project by exact turn', async () => {
    const { store, reload } = setup();
    const thread = store.create('p');
    const other = store.create('q');
    await store.send('p', thread, 'origin', echo('unique needle in answer'));
    await store.send('p', thread, 'later', echo('not inherited'));
    await store.send('q', other, 'separate', echo('needle in other project'));
    const origin = store.getSnapshot().threads[0].turns[0].id;
    expect(store.fork('q', thread, origin)).toBeUndefined();
    expect(await store.send('q', thread, 'wrong', echo('wrong'))).toBe(false);
    const fork = store.fork('p', thread, origin);
    const forked = reload().getSnapshot().threads.find((t) => t.id === fork);
    expect(forked?.origin).toEqual({ threadId: thread, turnId: origin });
    expect(forked?.turns.map((t) => t.prompt)).toEqual(['origin']);
    const matches = searchFoyerThreads(store.getSnapshot().threads, 'p', ' NEEDLE ');
    expect(matches.map(({ thread: t, turn }) => [t.id, turn?.id])).toEqual([[thread, origin], [fork, origin]]);
    expect(searchFoyerThreads(store.getSnapshot().threads, 'p', 'not inherited')).toHaveLength(1);
  });

  it('does not overwrite unreadable storage, and reports write failures', () => {
    const { storage, reload } = setup();
    storage.write('future format');
    const recovered = reload();
    recovered.create(null);
    expect(storage.read()).toBe('future format');
    expect(recovered.getSnapshot()).toMatchObject({ persistenceFailed: true });
    const broken = createThreadWorkspace({ read: () => null, write: () => { throw new Error('quota'); } }, () => 'id');
    broken.create('p');
    expect(broken.getSnapshot()).toMatchObject({ persistenceFailed: true, threads: [{ id: 'id' }] });
  });
});
