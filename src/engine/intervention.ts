/** Live intervention registry. Request identity is assigned here, not by the node or UI. */
import type { InterventionAddress } from '../types/intervention';
import type { InterventionRequest, InterventionResult } from '../types/node';
import { emitNode, getRunBus } from './runEvents';

export interface InterveneRequest extends InterventionRequest, InterventionAddress {
  label?: string;
  typeId?: string;
}

export type NewIntervention = Omit<InterveneRequest, 'requestId'>;

interface PendingEntry {
  req: InterveneRequest;
  resolve: (r: InterventionResult) => void;
  reject: (e: Error) => void;
  detach: () => void;
}

const pending = new Map<string, PendingEntry>();
const byNode = new Map<string, string>();
const listeners = new Set<() => void>();
let nextId = 0;

function nodeKey({ projectId, wfId, runId, nodeId }: NewIntervention | InterveneRequest): string {
  return JSON.stringify([projectId, wfId, runId, nodeId]);
}

function publish(): void {
  for (const listener of listeners) listener();
}

export function subscribeToInterventions(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function remove(entry: PendingEntry): void {
  pending.delete(entry.req.requestId);
  byNode.delete(nodeKey(entry.req));
  entry.detach();
}

export function requestIntervention(request: NewIntervention, signal?: AbortSignal): Promise<InterventionResult> {
  if (signal?.aborted) return Promise.resolve({ kind: 'cancelled' });
  const req: InterveneRequest = { ...request, requestId: String(++nextId) };
  const key = nodeKey(req);
  return new Promise<InterventionResult>((resolve, reject) => {
    const previousId = byNode.get(key);
    const previous = previousId === undefined ? undefined : pending.get(previousId);
    if (previous) {
      remove(previous);
      previous.reject(new Error('介入请求被新请求取代'));
    }
    const abort = () => { rejectIntervention(req); };
    const entry: PendingEntry = {
      req, resolve, reject,
      detach: () => signal?.removeEventListener('abort', abort),
    };
    pending.set(req.requestId, entry);
    byNode.set(key, req.requestId);
    signal?.addEventListener('abort', abort, { once: true });
    emitNode(getRunBus(), 'node.intervene', { wfId: req.wfId, runId: req.runId }, req.nodeId, {
      label: req.label,
      typeId: req.typeId,
      message: req.message,
      defaultResult: req.defaultResult,
    });
    publish();
  });
}

function settle(address: InterventionAddress, result: InterventionResult): boolean {
  const entry = pending.get(address.requestId);
  if (!entry || entry.req.projectId !== address.projectId || entry.req.wfId !== address.wfId
    || entry.req.runId !== address.runId || entry.req.nodeId !== address.nodeId) return false;
  remove(entry);
  entry.resolve(result);
  publish();
  return true;
}

export function resolveIntervention(address: InterventionAddress, result: string): boolean {
  return settle(address, { kind: 'resolved', result });
}

export function rejectIntervention(address: InterventionAddress, error?: string): boolean {
  return settle(address, { kind: 'cancelled', error });
}

export function getPendingInterventions(): InterveneRequest[] {
  return [...pending.values()].map((entry) => entry.req);
}

export function hasPendingInterventions(): boolean {
  return pending.size > 0;
}

export function cancelInterventionsForRun(projectId: string | null, wfId: string, runId: number): void {
  let changed = false;
  for (const entry of pending.values()) {
    if (entry.req.projectId !== projectId || entry.req.wfId !== wfId || entry.req.runId !== runId) continue;
    remove(entry);
    entry.resolve({ kind: 'cancelled', error: `运行 ${wfId}/${runId} 已结束，介入请求被取消` });
    changed = true;
  }
  if (changed) publish();
}

/** Test isolation; keep the sequence monotone so stale addresses never come back. */
export function resetInterventions(): void {
  for (const entry of pending.values()) {
    remove(entry);
    entry.reject(new Error('介入注册表已重置（测试隔离）'));
  }
  publish();
}
