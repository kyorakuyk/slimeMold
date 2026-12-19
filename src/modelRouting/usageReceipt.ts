import type { TokenUsage } from '../types/agent';
import type { Choice } from './preflight';

/** Per-completion, in-memory measurements only. No prompts, response bodies, endpoint URLs,
 * credentials, errors or storage. "Received" does not mean host acceptance or paid usage. */
export interface UsageReceipt {
  scope: string | null;
  choice: Choice;
  status: 'received' | 'stopped' | 'failed';
  source: 'adapter' | 'absent';
  endedAtMs: number;
  elapsedMs: number;
  input: number | null;
  output: number | null;
  cached: number | null;
}

export function usageReceipt(scope: string | null, choice: Choice, status: UsageReceipt['status'],
  startMs: number, endMs: number, usage?: TokenUsage): UsageReceipt {
  // Legacy providers fill absent fields with zero. Until their contract preserves
  // presence, only use positive integers; never infer billing, cache misses or quota.
  const known = (n?: number) => n !== undefined && Number.isSafeInteger(n) && n > 0 ? n : null;
  const input = known(usage?.promptTokens);
  const output = known(usage?.completionTokens);
  const cached = known(usage?.cachedPromptTokens);
  return {
    scope, choice: { id: choice.id, model: choice.model, protocol: choice.protocol, subscription: choice.subscription },
    status, source: usage ? 'adapter' : 'absent', endedAtMs: endMs,
    elapsedMs: Math.max(0, endMs - startMs), input, output, cached,
  };
}

export function receiptsFor(items: readonly UsageReceipt[], scope: string | null, choice: Choice) {
  return items.filter(r => r.scope === scope && r.choice.id === choice.id &&
    r.choice.model === choice.model && r.choice.protocol === choice.protocol &&
    r.choice.subscription === choice.subscription);
}
