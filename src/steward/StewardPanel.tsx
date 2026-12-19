import ChangeSetReview from '../changeset/ChangeSetReview';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n/useT';
import { stewardCommand, treePath, type Assignment, type Contract, type Reply, type Source } from './host';
import './steward.css';

type Props = { projectId: string; path: string; onOwnerRegistered?: () => void; onOpenSource?: (sessionId: string, messageId: string) => void; inboxSlot?: HTMLElement | null };
const fields = ['version', 'signature', 'invariants', 'conformanceTest', 'compatibility', 'updateReason'] as const;
type Action = Parameters<typeof stewardCommand>[3];

function values(e: FormEvent<HTMLFormElement>) {
  e.preventDefault();
  const data = new FormData(e.currentTarget);
  return (key: string) => String(data.get(key) ?? '').trim();
}

export default function StewardPanel({ projectId, path, onOwnerRegistered, inboxSlot, onOpenSource }: Props) {
  const t = useT('foyer');
  const [reply, setReply] = useState<Reply | null>(null);
  const [kind, setKind] = useState<Assignment['kind']>('human');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [owner, setOwner] = useState('');
  const [draft, setDraft] = useState<(Source & { attemptId: string }) | null>(null);
  const lock = useRef(false);
  const [reviewTarget, setReviewTarget] = useState<string>();
  const reviewHeading = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!reviewTarget || busy) return;
    reviewHeading.current?.focus();
    setReviewTarget(undefined);
  }, [reviewTarget, busy]);
  const pending = (snapshot: Reply | null) => snapshot?.issues.length === 0
    ? snapshot.manifest.contracts.filter((c) => c.status === 'requested' && c.sourceCommit === snapshot.head) : [];

  const m = reply?.manifest;
  const target = m?.stewards.find((s) => s.id === owner) ?? m?.stewards[1];
  const active = m?.attempts.some((a) => a.status === 'active');
  async function run(action: Action, destination?: Contract) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    if (reply?.capture) setReply({ ...reply, capture: undefined });
    setError('');
    try {
      const next = await stewardCommand(projectId, path, reply, action);
      setReply(next);
      if (destination) {
        const current = pending(next).find((c) => c.id === destination.id && c.revision === destination.revision
          && c.sourceCommit === destination.sourceCommit);
        if (current) setReviewTarget(current.id);
        else setError(t('m2.inboxChanged'));
      }
      if (action.kind === 'register') onOwnerRegistered?.();
      if (action.kind === 'read' && next.source) setDraft({ ...next.source, attemptId: action.attemptId });
      if (action.kind === 'write') setDraft(null);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { lock.current = false; setBusy(false); }
  }
  const register = (e: FormEvent<HTMLFormElement>) => {
    const v = values(e);
    const userId = v('userId'), profileId = v('profileId');
    const assignment: Assignment = kind === 'agent' ? { kind, profileId } : kind === 'human' ? { kind, userId } : { kind, profileId, userId };
    void run({ kind: 'register', steward: { id: v('id'), assignment, responsibility: v('responsibility'), files: v('files').split(/\r?\n/).map((s) => s.trim()).filter(Boolean) } });
  };
  const request = (e: FormEvent<HTMLFormElement>) => {
    const v = values(e);
    void run({ kind: 'request', need: {
      requester: v('requester'), owner: v('owner'), file: v('file'), version: v('version'),
      signature: v('signature'), invariants: v('invariants'), conformanceTest: v('conformanceTest'),
      compatibility: v('compatibility'), updateReason: v('updateReason'),
    } });
  };
  return <section className="desk-panel sm-stewards" aria-label={t('m2.title')}>
    {inboxSlot && createPortal(<div className="sm-stewards">
      <div className="desk-actions"><h3>{t('m2.inboxTitle')}</h3>
        <button type="button" disabled={busy || !!draft} onClick={() => void run({ kind: 'load' })}>
          {t(m ? 'm2.inboxRefresh' : 'm2.inboxLoad')}
        </button>
      </div>
      {error && <p role="status">{t('m2.inboxUnavailable')}</p>}
      {!error && m && (pending(reply).length === 0 ? <p>{t(reply?.issues.length ? 'm2.inboxUnavailable' : 'm2.inboxEmpty')}</p>
        : <ul>{pending(reply).map((c) => <li key={c.id} className="desk-task-detail">
          <p>{c.need.requester} → {c.need.owner} · <code>{c.need.file}</code> @ {c.need.version}</p>
          <button type="button" aria-label={`${t('m2.inboxReview')}: ${c.need.file} @ ${c.need.version}`}
            disabled={busy || !!draft} onClick={() => void run({ kind: 'load' }, c)}>
            {t('m2.inboxReview')}
          </button>
        </li>)}</ul>)}
    </div>, inboxSlot)}
    <div className="desk-actions"><h2>{t('m2.title')}</h2>
      <button disabled={busy || !!draft} onClick={() => void run({ kind: 'load' })}>{t(m ? 'm2.refresh' : 'm2.open')}</button>
      {active && <button disabled={busy || !!draft} onClick={() => void run({ kind: 'inspect' })}>{t('m2.inspect')}</button>}
    </div>
    <p>{t('m2.note')}</p>
    {busy && <small role="status">{t('m2.working')}</small>}
    {error && <p role="alert" className="desk-alert">{error}</p>}
    {reply?.issues.map((issue) => <p className="desk-alert" key={issue}>{issue}</p>)}
    {m && <fieldset disabled={busy || !!draft}>
      <small>HEAD · {reply.head.slice(0, 12)} / {t('m2.registry')} v{m.ownershipVersion}</small>
      <dl className="desk-facts">{m.stewards.map((s) => <div key={s.id}><dt><strong>{s.id}</strong> · {t('m2.' + s.assignment.kind)}<p>{s.responsibility}</p></dt><dd>{s.files.map((f) => <code key={f}>{f}</code>)}</dd></div>)}</dl>
      {!active && <details open={!m.stewards.length}><summary>{t('m2.register')}</summary>
        <form onSubmit={register}>
          <div className="desk-field-grid">
            <label>{t('m2.id')}<input required name="id" /></label>
            <label>{t('m2.role')}<select value={kind} onChange={(e) => setKind(e.target.value as Assignment['kind'])}>
              {['human', 'agent', 'assisted'].map((k) => <option key={k} value={k}>{t('m2.' + k)}</option>)}
            </select></label>
            {kind !== 'agent' && <label>{t('m2.user')}<input required name="userId" /></label>}
            {kind !== 'human' && <label>{t('m2.profile')}<input required name="profileId" /></label>}
          </div>
          <label>{t('m2.responsibility')}<input required name="responsibility" /></label>
          <label>{t('m2.files')}<textarea required rows={2} name="files" /></label>
          <button>{t('m2.register')}</button>
        </form>
      </details>}
      {target && <details><summary>{t('m2.request')}</summary>
        <form onSubmit={request}><div className="desk-field-grid">
          <label>{t('m2.requester')}<select name="requester">{m.stewards.filter((s) => s.id !== target.id).map((s) => <option key={s.id}>{s.id}</option>)}</select></label>
          <label>{t('m2.owner')}<select name="owner" value={target.id} onChange={(e) => setOwner(e.target.value)}>{m.stewards.map((s) => <option key={s.id}>{s.id}</option>)}</select></label>
          <label>{t('m2.file')}<select name="file">{target.files.map((f) => <option key={f}>{f}</option>)}</select></label>
          {fields.map((f) => <label key={f}>{t('m2.' + f)}<input required name={f} /></label>)}
        </div><small>{t('m2.testNote')}</small><button>{t('m2.request')}</button></form>
      </details>}
      {[...m.contracts].reverse().map((c) => {
        const outdatedRequest = c.status === 'requested' && c.sourceCommit !== reply.head;
        return <article key={c.id} className="desk-task-detail">
        <strong className="focus:outline focus:outline-2 focus:outline-offset-2" tabIndex={-1} ref={c.id === reviewTarget ? reviewHeading : undefined}>{c.need.requester} → {c.need.owner} · {c.need.file} @ {c.need.version}</strong> · {t(outdatedRequest ? 'm2.outdatedBaseline' : 'm2.' + c.status)}
        <code>{c.need.signature}</code><p>{c.need.invariants}</p>
        <small>{c.need.conformanceTest} · {c.sourceCommit.slice(0,12)} · {c.need.compatibility} · {c.need.updateReason}</small>
        {(c.status === "active" || c.status === "requested") && <ChangeSetReview path={path} projectId={projectId} inspection={reply} contractId={c.id}
          onOpenSource={onOpenSource} capture={reply.capture} onCapture={outdatedRequest ? undefined : () => void run({ kind: 'capture', contractId: c.id })} />}
        {c.status === 'requested' && !outdatedRequest && <p><button className="desk-primary" onClick={() => void run({ kind: 'bind', contractId: c.id })}>{t('m2.approve')}</button></p>}
        {m.attempts.filter((a) => a.snapshot.changeSetId === c.id).map((a) => <div key={a.snapshot.attemptId}>
          <p><strong>{a.snapshot.stewardId}</strong> · {a.snapshot.attemptId.slice(0, 10)}</p>
          <code>{treePath(path, a.worktree)}</code>
          {a.status === 'active' && <div className="desk-actions">{a.leases.map((file) => <button key={file} onClick={() => void run({ kind: 'read', file, attemptId: a.snapshot.attemptId })}>{file}{a.writtenFiles[file] ? ' ✓' : ''}</button>)}</div>}
          <details><summary>{t('m2.snapshot')}</summary><pre>{JSON.stringify(a.snapshot, null, 2)}</pre></details>
        </div>)}
        {['active', 'requested'].includes(c.status) && <p><button onClick={() => void run({ kind: 'close', contractId: c.id })}>{t('m2.close')}</button></p>}
      </article>; })}
    </fieldset>}
    {draft && <form onSubmit={(e) => {
      e.preventDefault();
      void run({ kind: 'write', attemptId: draft.attemptId, file: draft.file, expectedDigest: draft.digest, content: draft.content });
    }}><label>{draft.file}<textarea rows={12} value={draft.content} disabled={busy} spellCheck={false} onChange={(e) => setDraft({ ...draft, content: e.target.value })} /></label>
      <div className="desk-actions"><button className="desk-primary" disabled={busy}>{t('m2.save')}</button><button disabled={busy} type="button" onClick={() => setDraft(null)}>{t('m2.discard')}</button></div>
    </form>}
  </section>;
}
