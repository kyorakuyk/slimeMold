import { useEffect, useState } from 'react';
import type { DomainEvent } from '../domain/contracts';
import { isTauri } from '../platform/env';
import { createGraphGrowthEventSource } from '../projectControl/graphGrowthEventSource';

const emptyEvents: readonly DomainEvent[] = [];

/** Reuse the read-only project event source. Never read a different project's cached snapshot. */
export function useWorkerRunObservationEvents(projectId: string | null, projectPath: string | null, enabled: boolean) {
  const [current, setCurrent] = useState<{
    projectId: string; projectPath: string; unavailable: boolean; events: readonly DomainEvent[];
  }>();

  useEffect(() => {
    if (!isTauri || !projectPath || !projectId || !enabled) return;
    let adapterPromise: Promise<ReturnType<typeof import('../domain/tauriEventStore')['createTauriEventStoreAdapter']>> | undefined;
    const adapter = () => adapterPromise ??= import('../domain/tauriEventStore').then(
      ({ createTauriEventStoreAdapter }) => createTauriEventStoreAdapter(projectPath),
    );
    const source = createGraphGrowthEventSource({
      isTauri,
      projectRoot: projectPath,
      adapter: { readText: async (path) => (await adapter()).readText(path) },
    });
    return source.subscribe((snapshot) => {
      const unavailable = snapshot.status === 'error' || snapshot.corruptLineCount > 0;
      setCurrent({ projectId, projectPath, unavailable, events: unavailable ? emptyEvents : snapshot.events });
    });
  }, [enabled, projectId, projectPath]);

  return enabled && current && current.projectId === projectId && current.projectPath === projectPath
    ? current : { unavailable: false, events: emptyEvents };
}
