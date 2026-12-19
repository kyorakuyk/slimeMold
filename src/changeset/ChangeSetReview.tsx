import { findSourceMessage } from '../projectControl/sourceMessage';
import { useRef, useState } from 'react';
import { persistControlMutation } from '../components/projectSession/persistControlMutation';
import { useT } from '../i18n/useT';
import { useWorkflowStore } from '../store/workflowStore';
import { projectReview, recordScopeApproval, reviewContext, type ReviewScope } from './review';
import ObservationGraph from './ObservationGraph';
import { planIntegration } from './integrationPlan';
import { observeChangeSet } from './observeChangeSet';
import type { BranchCapture } from '../steward/host';
import type { ChangeSet } from './model';

/** ProjectDesk subscribes to the project store; render only the active session.
 * A lock documents scope. It is neither a worktree grant nor merge approval. */
type Props = ReviewScope & { path: string; capture?: BranchCapture; onCapture?: () => void; onOpenSource?: (sessionId: string, messageId: string) => void };
export default function ChangeSetReview({ path, capture, onCapture, onOpenSource, ...scope }: Props) {
  const t = useT('changeset');
  const [chosen, choose] = useState('');
  const [sourceChoice, chooseSource] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const saving = useRef(false);
  const current = useWorkflowStore.getState();
  if (!current.projectControl || current.projectPath !== path || current.projectId !== scope.projectId) return null;
  const context = reviewContext(current.projectControl, scope);
  if (!context) return null;
  const { session, issues, sourceChoices, linkedIssueId, contract } = context;
  const issueId = linkedIssueId || chosen || (issues.length === 1 ? issues[0].id : '');
  const selectionKey = ({ id, content, createdAt }: typeof sourceChoices[number]) =>
    JSON.stringify([scope.projectId, path, session.id, contract.id, contract.revision, contract.sourceCommit,
      issueId, id, content, createdAt]);
  const selectedSource = sourceChoices.find(source => selectionKey(source) === sourceChoice);
  let state: ChangeSet | undefined;
  try { if (issueId && (linkedIssueId || selectedSource)) state = projectReview(current.projectControl, scope, issueId, selectedSource?.id); }
  catch { return <p className="desk-alert">{t('outdated')}</p>; }

  const graph = state && observeChangeSet(state, scope.inspection, capture);

  const integration = state && planIntegration(state, scope.inspection, capture);

  async function lock(shown: ChangeSet) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      const latest = useWorkflowStore.getState();
      if (latest.projectId !== scope.projectId || latest.projectPath !== path
        || latest.projectControl !== current.projectControl) throw new Error(t('outdated'));
      const next = recordScopeApproval(latest.projectControl, scope, shown, crypto.randomUUID(), new Date().toISOString());
      await persistControlMutation(scope.projectId, next, []);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { saving.current = false; setBusy(false); }
  }

  return <details>
    <summary>{t('name')} · {contract.id.slice(0, 10)} / r{contract.revision} · {t(state?.phase ?? 'pick')}</summary>
    <label>{t('issue')}<select value={issueId} disabled={!!linkedIssueId || busy}
      onChange={e => { choose(e.target.value); chooseSource(''); }}>
      <option value="">{t('pick')}</option>
      {issues.map(i => <option key={i.id} value={i.id} disabled={i.status === 'cancelled'}>{i.title} · {i.id}</option>)}
    </select></label>
    {!linkedIssueId && <>
      <label>{t('chooseSource')}<select value={selectedSource ? sourceChoice : ''} disabled={!issueId || busy}
        onChange={e => chooseSource(e.target.value)}>
        <option value="">{t('sourcePlaceholder')}</option>
        {sourceChoices.map(source => <option key={source.id} value={selectionKey(source)}>
          {source.content.slice(0, 100)} · {source.createdAt} · {source.id}
        </option>)}
      </select></label>
      {selectedSource && <p>{t('source')} · {selectedSource.content.slice(0, 300)}</p>}
      {sourceChoices.length === 0 && <p>{t('sourceUnavailable')}</p>}
    </>}
    {state?.contractDecision && <p>{t('recordedSource')} · {state.proposal.sourceTurns.map(source => source.turnId).join(', ')}</p>}
    {state?.phase === 'proposed' && <>
      <p>{t('note')}</p>
      <button type="button" disabled={busy} onClick={() => void lock(state)}>{t('lock')}</button>
    </>}
    {state?.contractDecision && onOpenSource && state.proposal.sourceTurns.map(({ threadId, turnId }, index) => {
      const message = findSourceMessage(current.projectControl!, scope.projectId, threadId, turnId);
      return message
        ? <button key={index} type="button" onClick={() => onOpenSource(threadId, turnId)}>{t('openSource')}</button>
        : <p key={index}>{t('recordedSourceUnavailable')}</p>;
    })}
    {state?.contractDecision && <p>{t('decision')} · {state.contractDecision.id} · {state.contractDecision.approvedAt}</p>}
    {state?.phase === 'working' && (graph
      ? <ObservationGraph graph={graph} />
      : <p className="desk-alert">{t('outdated')}</p>)}
    {graph && onCapture && <p>
      <button type="button" disabled={busy} onClick={onCapture}>{t('capture')}</button>
    </p>}
    {integration && <details>
      <summary>{t('integrationPlan')}</summary>
      <p>{t('integrationPlanNote')}</p>
      <p>{t('sourceCommit')} · <code>{integration.sourceCommit}</code></p>
      <p>{t('receiptId')} · <code>{integration.captureId}</code></p>
      <ul>{integration.checkouts.map(checkout => <li key={checkout.attemptId}>
        <strong>{t(checkout.role)} · {checkout.stewardId}</strong>
        {checkout.files.map(file => <code key={file.path}>{file.path} · {file.postimage}</code>)}
      </li>)}</ul>
    </details>}
    {state && <small>{t('missing')}</small>}
    {error && <p role="alert" className="desk-alert">{error}</p>}
  </details>;
}

