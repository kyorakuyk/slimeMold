import { lanePrefix, MAX_PARALLEL, type Lane } from './chiefPlan';
import type { ChatMessage } from '../types/agent';

export type TurnState = 'running' | 'complete' | 'paused' | 'interrupted' | 'failed';
export interface FoyerTurn {
  id: string;
  prompt: string;
  answer: string;
  state: TurnState;
  createdAt: string;
  model: string;
  /** Local provenance only; history() intentionally omits the combined brief. */
  dispatch?: { id: string; brief: string; index: number; count: number };
}
export interface FoyerThread {
  id: string;
  projectId: string | null;
  title: string;
  turns: FoyerTurn[];
  origin?: { threadId: string; turnId: string };
}
export interface FoyerReply {
  label: string;
  send(messages: ChatMessage[], signal: AbortSignal, onToken: (token: string) => void): Promise<string>;
}
type Persistence = { read(): string | null; write(value: string): void };
type Snapshot = { threads: readonly FoyerThread[]; persistenceFailed: boolean };

const statuses: ReadonlySet<string> = new Set(['running', 'complete', 'paused', 'interrupted', 'failed']);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

function storedTurn(v: unknown): v is FoyerTurn {
  return object(v) && typeof v.id === 'string' && typeof v.prompt === 'string'
    && typeof v.answer === 'string' && typeof v.model === 'string'
    && (v.dispatch === undefined || (object(v.dispatch) && typeof v.dispatch.id === 'string'
      && typeof v.dispatch.brief === 'string' && Number.isInteger(v.dispatch.index) && Number.isInteger(v.dispatch.count)))
    && typeof v.createdAt === 'string' && typeof v.state === 'string' && statuses.has(v.state);
}

function storedThread(v: unknown): v is FoyerThread {
  return object(v) && typeof v.id === 'string' && typeof v.title === 'string'
    && (v.projectId === null || typeof v.projectId === 'string') && Array.isArray(v.turns)
    && v.turns.every(storedTurn)
    && (v.origin === undefined || (object(v.origin) && typeof v.origin.threadId === 'string'
      && typeof v.origin.turnId === 'string'));
}

function history(turns: readonly FoyerTurn[]): ChatMessage[] {
  return turns.flatMap<ChatMessage>((turn) => turn.state === 'complete' ? [
    { role: 'user', content: turn.prompt }, { role: 'assistant', content: turn.answer },
  ] : []);
}

export function createThreadWorkspace(storage: Persistence, id: () => string = () => crypto.randomUUID()) {
  let snapshot: Snapshot = { threads: [], persistenceFailed: false };
  let canPersist = true;
  try {
    const raw = storage.read();
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (!object(parsed) || parsed.version !== 1 || !Array.isArray(parsed.threads)
        || !parsed.threads.every(storedThread)) throw new Error('Unsupported thread data');
      const threads = parsed.threads as FoyerThread[];
      if (new Set(threads.map((t) => t.id)).size !== threads.length
        || threads.some((t) => new Set(t.turns.map((turn) => turn.id)).size !== t.turns.length)) {
        throw new Error('Ambiguous discussion identity');
      }
      snapshot = {
        threads: threads.map((thread) => ({
          ...thread, turns: thread.turns.map((turn) => turn.state === 'running'
            ? { ...turn, state: 'interrupted' } : turn),
        })),
        persistenceFailed: false,
      };
    }
  } catch {
    canPersist = false;
    snapshot = { ...snapshot, persistenceFailed: true };
  }

  const listeners = new Set<() => void>();
  const active = new Map<string, { controller: AbortController; turnId: string }>();
  let checkpoint: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    if (checkpoint !== undefined) write(snapshot.threads);
  }
  const write = (threads: readonly FoyerThread[], persist = true) => {
    let persistenceFailed = snapshot.persistenceFailed;
    if (persist && checkpoint !== undefined) {
      clearTimeout(checkpoint);
      checkpoint = undefined;
    }
    if (persist && canPersist) {
      try {
        storage.write(JSON.stringify({ version: 1, threads }));
        persistenceFailed = false;
      } catch {
        persistenceFailed = true;
      }
    }
    snapshot = { threads, persistenceFailed };
    for (const listener of listeners) listener();
  };
  const lookup = (projectId: string | null, threadId: string) =>
    snapshot.threads.find((t) => t.projectId === projectId && t.id === threadId);
  const patchTurn = (threadId: string, turnId: string, patch: Partial<FoyerTurn>, persist: boolean) =>
    write(snapshot.threads.map((t) => t.id === threadId
      ? { ...t, turns: t.turns.map((turn) => turn.id === turnId ? { ...turn, ...patch } : turn) }
      : t), persist);

  function create(projectId: string | null): string {
    const threadId = id();
    write([...snapshot.threads, { id: threadId, projectId, title: '', turns: [] }]);
    return threadId;
  }

  async function run(thread: FoyerThread, turn: FoyerTurn, reply: FoyerReply): Promise<boolean> {
    if (active.has(thread.id)) return false;
    const controller = new AbortController();
    const execution = { controller, turnId: turn.id };
    active.set(thread.id, execution);
    const rest = thread.turns.filter((candidate) => candidate.id !== turn.id);
    write(snapshot.threads.map((candidate) => candidate.id === thread.id
      ? { ...candidate, title: candidate.title || turn.prompt.slice(0, 56), turns: [...rest, turn] }
      : candidate));
    let partial = '';
    try {
      const answer = await reply.send([...history(rest), { role: 'user', content: turn.prompt }],
        controller.signal, (token) => {
          if (active.get(thread.id) !== execution) return;
          const first = !partial;
          partial += token;
          patchTurn(thread.id, turn.id, { answer: partial }, first);
          // Checkpoint the first token immediately, bound later writes across all streams.
          if (!first && checkpoint === undefined) checkpoint = setTimeout(flush, 300);
        });
      if (active.get(thread.id) !== execution) return false;
      patchTurn(thread.id, turn.id, { answer: answer || partial, state: 'complete' }, true);
      return true;
    } catch {
      if (active.get(thread.id) !== execution) return false;
      patchTurn(thread.id, turn.id, { state: 'failed' }, true);
      return false;
    } finally {
      if (active.get(thread.id) === execution) active.delete(thread.id);
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    create,
    flush,
    dispatch(projectId: string | null, brief: string, lanes: readonly Lane[], reply: FoyerReply, emptyId?: string) {
      if (!brief.trim() || lanes.length < 2 || lanes.length > MAX_PARALLEL) return undefined;
      const batchId = id();
      const now = new Date().toISOString();
      const empty = emptyId ? lookup(projectId, emptyId) : undefined;
      const destinations: { thread: FoyerThread; turn: FoyerTurn }[] = [];
      // Validate the entire preview against one scoped snapshot before creating any turn.
      for (const [index, lane] of lanes.entries()) {
        const prefix = lanePrefix(snapshot.threads, projectId, lane.source);
        const prompt = lane.prompt.trim();
        if (!prefix || !prompt) return undefined;
        const thread: FoyerThread = {
          id: index === 0 && empty && empty.turns.length === 0 ? empty.id : id(),
          projectId, title: prompt.slice(0, 56), turns: prefix,
          ...(typeof lane.source === 'object' ? { origin: { ...lane.source } } : {}),
        };
        const turn: FoyerTurn = {
          id: id(), prompt, state: 'running', answer: '', model: reply.label, createdAt: now,
          dispatch: { id: batchId, brief, index: index + 1, count: lanes.length },
        };
        destinations.push({ thread, turn });
      }
      const ids = destinations.map(({ thread }) => thread.id);
      write([...snapshot.threads.filter((thread) => thread.id !== ids[0]),
        ...destinations.map(({ thread, turn }) => ({ ...thread, turns: [...thread.turns, turn] }))]);
      const finished = Promise.all(destinations.map(({ thread, turn }) => run(thread, turn, reply)));
      return { ids, finished };
    },
    fork(projectId: string | null, threadId: string, turnId: string): string | undefined {
      const parent = lookup(projectId, threadId);
      const index = parent?.turns.findIndex((turn) => turn.id === turnId && turn.state === 'complete') ?? -1;
      if (!parent || index < 0) return undefined;
      const threadIdNew = id();
      const turns = parent.turns.slice(0, index + 1).filter((turn) => turn.state === 'complete');
      write([...snapshot.threads, {
        id: threadIdNew, projectId, title: parent.title, turns,
        origin: { threadId: parent.id, turnId },
      }]);
      return threadIdNew;
    },
    send(projectId: string | null, threadId: string, input: string, reply: FoyerReply, now = new Date().toISOString()) {
      const thread = lookup(projectId, threadId);
      const prompt = input.trim();
      if (!thread || !prompt) return Promise.resolve(false);
      return run(thread, { id: id(), prompt, answer: '', state: 'running', createdAt: now, model: reply.label }, reply);
    },
    retry(projectId: string | null, threadId: string, reply: FoyerReply) {
      const thread = lookup(projectId, threadId);
      const last = thread?.turns.at(-1);
      if (!thread || !last || !['paused', 'interrupted', 'failed'].includes(last.state)) return Promise.resolve(false);
      return run(thread, { ...last, answer: '', state: 'running', model: reply.label }, reply);
    },
    pause(projectId: string | null, threadId: string): boolean {
      if (!lookup(projectId, threadId)) return false;
      const execution = active.get(threadId);
      if (!execution) return false;
      active.delete(threadId);
      execution.controller.abort();
      patchTurn(threadId, execution.turnId, { state: 'paused' }, true);
      return true;
    },
  };
}

export function searchFoyerThreads(threads: readonly FoyerThread[], projectId: string | null, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return threads.filter((thread) => thread.projectId === projectId).flatMap((thread) => {
    const matches: { thread: FoyerThread; turn?: FoyerTurn; excerpt: string }[] = [];
    for (const turn of thread.turns) {
      for (const source of [turn.prompt, turn.answer]) {
        const index = source.toLowerCase().indexOf(needle);
        if (index < 0) continue;
        const start = Math.max(0, index - 24);
        matches.push({ thread, turn, excerpt: (start ? '…' : '') + source.slice(start, start + 100) });
        break;
      }
    }
    if (!matches.length && thread.title.toLowerCase().includes(needle)) {
      matches.push({ thread, excerpt: thread.title });
    }
    return matches;
  });
}

export const foyerThreads = createThreadWorkspace({
  read: () => localStorage.getItem('slimemold.v3.threads.v1'),
  write: (value) => localStorage.setItem('slimemold.v3.threads.v1', value),
});

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', foyerThreads.flush);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') foyerThreads.flush();
  });
}
