import { useEffect, useState, useSyncExternalStore } from 'react';
import { getDevGuiStatus, subscribeDevGuiStatus } from '../dev/gui';
import { useT } from '../i18n/useT';
import { readObservedStewardship, type StewardshipReadback } from '../steward/host';
import type { WorkerRunObservation } from './workerRunObservation';

type Owner = StewardshipReadback['stewards'][number];

/** Task scope may be a directory, a pattern or only differ in case. Never expand or normalize it into authority. */
export function exactStewardFor(file: string, readback: StewardshipReadback, projectId: string): Owner | undefined {
  if (readback.projectId !== projectId) return undefined;
  const owners = readback.stewards.filter((steward) => steward.files.includes(file));
  return owners.length === 1 ? owners[0] : undefined;
}

type ReadState = { kind: 'missing' } | { kind: 'ready'; readback: StewardshipReadback };
const getIdleStatus = () => 'idle' as const;

export default function TaskStewardship({ projectId, path, scope, observedRun, allocation, revision }: {
  projectId: string; path: string; scope: readonly string[]; observedRun: boolean;
  allocation?: WorkerRunObservation['allocation']; revision: number;
}) {
  const t = useT('foyer');
  const status = useSyncExternalStore(subscribeDevGuiStatus, getDevGuiStatus, getIdleStatus);
  const [request, setRequest] = useState(0);
  const [loaded, setLoaded] = useState<{ revision: number; request: number; value: ReadState }>();
  const current = status === 'ready' && loaded?.revision === revision && loaded.request === request ? loaded.value : null;
  useEffect(() => {
    if (status !== 'ready') {
      setLoaded(undefined);
      return;
    }
    let disposed = false;
    const settle = (value: ReadState) => { if (!disposed) setLoaded({ revision, request, value }); };
    void readObservedStewardship(projectId, path).then(
      (readback) => settle(readback.projectId === projectId ? { kind: 'ready', readback } : { kind: 'missing' }),
      () => settle({ kind: 'missing' }),
    );
    return () => { disposed = true; };
  }, [path, projectId, request, revision, status]);
  const readback = current?.kind === 'ready' ? current.readback : undefined;
  const files = [...new Set(scope)].map((file) => ({ file, owner: readback && exactStewardFor(file, readback, projectId) }));
  const onlyOwner = files[0]?.owner?.id;
  const ownerSummary = onlyOwner && files.every((entry) => entry.owner?.id === onlyOwner) ? onlyOwner : null;

  return <details className="desk-run-source desk-steward-trace">
    <summary>{t('desk.fileAccountability')}{ownerSummary ? <> · <strong>{ownerSummary}</strong></> : null}</summary>
    <p>{t('desk.fileAccountabilityNote')}</p>
    <h3>{t('desk.registeredOwners')}</h3>
    {readback ? <>
      <p className="desk-graph-note">{t('desk.ownershipManifest')} · {t('m2.registry')} v{readback.ownershipVersion} · #{readback.revision}</p>
      <dl>{files.map(({ file, owner }) => <div key={file}><dt><code>{file}</code></dt>
        <dd>{owner ? <><strong>{owner.id}</strong> · {t(`m2.${owner.kind}`)}</> : t('desk.noExactOwner')}</dd></div>)}</dl>
    </> : <p role="status">{t(status === 'ready' && !current ? 'desk.loadingOwnership' : 'desk.ownershipUnavailable')}</p>}
    {status === 'ready' && <button type="button" disabled={!current} onClick={() => setRequest((previous) => previous + 1)}>
      {t('desk.refreshOwnership')}
    </button>}
    {observedRun && <>
      <h3>{t('desk.runFileEvidence')}</h3>
      {allocation ? <p>{t('desk.worktreeRecorded')} <code>{allocation.worktreeId}</code> · {t('desk.attempt')} #{allocation.attempt}
        {' · '}TaskStarted #{allocation.sequence}</p> : <p>{t('desk.noWorktreeReceipt')}</p>}
      <p>{t('desk.noLinkedWriteLease')}</p>
    </>}
  </details>;
}
