import type { FoyerThread } from './threadWorkspace';

export const MAX_PARALLEL = 6;
export interface Lane {
  prompt: string;
  // An unresolved continuation must not silently lose its prior context.
  source: 'choose' | 'fresh' | { threadId: string; turnId: string };
}

/** Local suggestions only. Never infer that any existing conversation may be shared. */
export function suggestLanes(brief: string): Lane[] {
  const lines = brief.trim().split(/(?:\r?\n|[;；]|[，。！？,.!?]\s*(?:同时|另外|除此之外|与此同时|also\b|meanwhile\b)[，,\s]*)+/iu)
    .map((line) => line.trim()).filter(Boolean);
  const tail = lines.at(-1)?.match(/[,，]\s*((?:先|暂时)?(?:不要|别|勿)(?:改|写|动|修改)(?:动)?(?:任何)?代码[。.!！]?)$/u);
  return lines.map((line, index) => ({
    prompt: tail && index < lines.length - 1 ? line + tail[0] : line,
    source: /继续|接着|上次|昨天|\b(?:resume|continue|yesterday)\b/iu.test(line) ? 'choose' : 'fresh',
  }));
}

export function lanePrefix(threads: readonly FoyerThread[], projectId: string | null, source: Lane['source']) {
  if (source === 'fresh') return [];
  if (source === 'choose') return undefined;
  const thread = threads.find((item) => item.projectId === projectId && item.id === source.threadId);
  const index = thread?.turns.findIndex((t) => t.id === source.turnId && t.state === 'complete') ?? -1;
  return thread && index >= 0 ? thread.turns.slice(0, index + 1).filter((t) => t.state === 'complete') : undefined;
}

/** Turn IDs are preserved when a branch takes a snapshot of a completed prefix. */
export function originalTurn(threads: readonly FoyerThread[], thread: FoyerThread, turnId: string) {
  const seen = new Set<string>([thread.id]);
  let cursor = thread;
  while (cursor.origin) {
    const parent = threads.find((t) => t.projectId === thread.projectId && t.id === cursor.origin?.threadId);
    if (!parent || seen.has(parent.id) || !parent.turns.some((turn) => turn.id === turnId)) break;
    cursor = parent;
    seen.add(cursor.id);
  }
  return cursor.id === thread.id ? undefined : { threadId: cursor.id, turnId };
}
