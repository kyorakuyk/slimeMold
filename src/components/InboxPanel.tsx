import { useEffect, useRef, useState } from 'react';
import type { InboxCommand, InboxItem } from '../projectControl/inboxProjection';
import { useT } from '../i18n/useT';

export interface InboxPanelProps {
  items: readonly InboxItem[];
  replayMode: boolean;
  sourceError?: boolean;
  focusRequest?: { item: InboxItem } | null;
  onFocusRequestHandled?: (request: null) => void;
  onLocateNode?: (nodeId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onCommand?: (command: InboxCommand, item: InboxItem, payload?: { result: string }) => Promise<void> | void;
  canExecuteCommand?: (command: InboxCommand, item: InboxItem) => boolean;
}

function actionLabel(t: ReturnType<typeof useT>, command: InboxCommand): string {
  switch (command.kind) {
    case 'recover-worker-run':
      return command.decision === 'retry' ? t('inbox.action.retry') : t('inbox.action.skip');
    case 'cleanup-worker-run':
      return command.action === 'approve'
        ? t('inbox.action.cleanup.approve')
        : t('inbox.action.cleanup.cleanup');
    case 'record-worker-feedback': return t('inbox.feedback.record');
    case 'approve-brief': return t('inbox.action.approveBrief');
    case 'approve-architecture': return t('inbox.action.approveArchitecture');
    case 'approve-task-graph': return t('inbox.action.approveTaskGraph');
    case 'resolve-intervention': return t('inbox.action.submitIntervention');
    case 'cancel-intervention': return t('inbox.action.cancelIntervention');
    case 'open-session': return t('inbox.openSession');
  }
}

function sourceLabel(t: ReturnType<typeof useT>, sourceType: InboxItem['sourceType']): string {
  switch (sourceType) {
    case 'task-feedback': return t('inbox.source.taskFeedback');
    case 'task-blocked': return t('inbox.source.taskBlocked');
    case 'open-question': return t('inbox.source.openQuestion');
    case 'brief-approval': return t('inbox.source.briefApproval');
    case 'architecture-approval': return t('inbox.source.architectureApproval');
    case 'task-graph-approval': return t('inbox.source.taskGraphApproval');
    case 'work-order-preflight': return t('inbox.source.workOrderPreflight');
    case 'intervention': return t('inbox.source.intervention');
    case 'worker-recovery': return t('inbox.source.workerRecovery');
    case 'worker-cleanup': return t('inbox.source.workerCleanup');
  }
}

function actionable(command: InboxCommand): boolean {
  return command.kind !== 'open-session';
}

function waitLabel(t: ReturnType<typeof useT>, waitingDurationMs: number | null): string {
  if (waitingDurationMs === null) return t('inbox.ageUnknown');
  return t('inbox.waitingDuration', { minutes: Math.floor(waitingDurationMs / 60_000) });
}

export default function InboxPanel({
  items,
  replayMode,
  sourceError = false,
  focusRequest,
  onFocusRequestHandled,
  onLocateNode,
  onOpenSession,
  onCommand,
  canExecuteCommand,
}: InboxPanelProps) {
  const t = useT('panels');
  const [expandedInterventions, setExpandedInterventions] = useState<ReadonlySet<string>>(() => new Set());
  const [interventionDrafts, setInterventionDrafts] = useState<Record<string, string>>({});
  const [feedbackDrafts, setFeedbackDrafts] = useState<Record<string, string>>({});
  const [recordingFeedback, setRecordingFeedback] = useState<string | null>(null);
  const recordingFeedbackRef = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const target = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!focusRequest) return;
    if (!sourceError && !replayMode && items.includes(focusRequest.item)) target.current?.focus();
    onFocusRequestHandled?.(null);
  }, [focusRequest, items, onFocusRequestHandled, replayMode, sourceError]);

  return (
    <section
      data-testid="inbox-panel"
      aria-labelledby="inbox-panel-title"
      className="flex min-h-0 flex-1 flex-col"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-sm-line px-3 py-2">
        <h2 id="inbox-panel-title" className="text-[13px] font-semibold text-sm-ink">
          {t('inbox.title')}
        </h2>
        <span
          data-testid="inbox-count"
          aria-label={t('inbox.count', { count: items.length })}
          className="rounded-full bg-sm-bg-deep px-2 py-0.5 text-[11px] text-sm-ink-soft"
        >
          {items.length}
        </span>
      </header>

      {sourceError && (
        <p
          data-testid="inbox-source-error"
          role="alert"
          className="shrink-0 border-b border-sm-line px-3 py-2 text-xs text-err"
        >
          {t('inbox.sourceError')}
        </p>
      )}

      {replayMode && (
        <p
          data-testid="inbox-replay-notice"
          role="status"
          className="shrink-0 border-b border-sm-line bg-sm-bg-soft px-3 py-2 text-xs text-sm-ink-soft"
        >
          {t('inbox.replayDisabled')}
        </p>
      )}

      {actionError && (
        <p data-testid="inbox-action-error" role="alert" className="shrink-0 px-3 py-2 text-xs text-err">
          {t('inbox.actionError')}: {actionError}
        </p>
      )}

      {items.length === 0 ? (
        <p role="status" className="px-4 py-6 text-center text-sm text-sm-ink-faint">
          {t('inbox.empty')}
        </p>
      ) : (
        <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
          {items.map((item) => {
            const interventionExpanded = expandedInterventions.has(item.id);
            const commands = item.availableCommands.filter((command) => (
              actionable(command)
              && Boolean(onCommand)
              && (command.kind !== 'resolve-intervention' && command.kind !== 'cancel-intervention'
                || interventionExpanded)
              && (canExecuteCommand?.(command, item) ?? true)
            ));
            const feedbackCommand = commands.find((command) => command.kind === 'record-worker-feedback');
            const feedbackKey = JSON.stringify([item.projectId, item.sourceEventId]);
            const choice = item.workerFeedback?.choice;
            return (
              <li
                key={item.id}
                ref={item === focusRequest?.item ? target : undefined}
                tabIndex={-1}
                data-testid="inbox-item"
                data-source-type={item.sourceType}
                className="rounded-lg border border-sm-line bg-sm-bg p-3 focus:outline focus:outline-2 focus:-outline-offset-2 focus:outline-sm-ink"
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="text-[10px] font-medium uppercase tracking-wide text-sm-ink-faint">
                    {sourceLabel(t, item.sourceType)}
                  </span>
                  {item.blockedDownstreamTaskCount > 0 && (
                    <span className="rounded-full bg-sm-bg-deep px-2 py-0.5 text-[10px] text-sm-ink-soft">
                      {t('inbox.blockedDownstream', { count: item.blockedDownstreamTaskCount })}
                    </span>
                  )}
                </div>
                <h3
                  data-testid={`inbox-title-${item.id}`}
                  className="mt-1 text-[13px] font-medium text-sm-ink"
                >
                  {item.title}
                </h3>
                {item.summary && <p className="mt-1 text-xs text-sm-ink-soft">{item.summary}</p>}
                <p className="mt-2 text-[11px] text-sm-ink-faint">
                  {waitLabel(t, item.waitingDurationMs)}
                </p>
                {item.options.length > 0 && !feedbackCommand && !choice && (
                  <ul aria-label={t('inbox.options')} className="mt-2 flex flex-wrap gap-1.5">
                    {item.options.map((option) => (
                      <li key={option.id} className="rounded border border-sm-line px-2 py-1 text-[11px] text-sm-ink-soft">
                        {option.label}
                      </li>
                    ))}
                  </ul>
                )}
                {item.recommendation && (
                  <p className="mt-2 text-xs text-sm-ink-soft">
                    <span className="font-medium">{t('inbox.recommendation')}: </span>
                    {item.recommendation}
                  </p>
                )}
                {choice && <p role="status" className="mt-2 text-xs text-sm-ink">
                  {t('inbox.feedback.recorded', { option: choice.optionLabel })}
                </p>}
                {!choice && item.workerFeedback?.expired && <p className="mt-2 text-xs text-sm-ink-soft">
                  {t('inbox.feedback.expired')}
                </p>}
                {item.workerFeedback?.inconsistent && <p role="alert" className="mt-2 text-xs text-err">
                  {t('inbox.feedback.unavailable')}
                </p>}
                {feedbackCommand && (
                  <form className="mt-2 space-y-2" onSubmit={async (event) => {
                    event.preventDefault();
                    const selected = feedbackDrafts[feedbackKey];
                    if (!selected || replayMode || sourceError || recordingFeedbackRef.current) return;
                    recordingFeedbackRef.current = true;
                    setRecordingFeedback(feedbackKey);
                    setActionError(null);
                    try {
                      await onCommand?.(feedbackCommand, item, { result: selected });
                      setFeedbackDrafts((current) => ({ ...current, [feedbackKey]: '' }));
                    } catch (cause) {
                      const code = cause instanceof Error ? cause.message : '';
                      setActionError(t(code === 'feedback-expired' ? 'inbox.feedback.expired'
                        : code === 'feedback-already-recorded' ? 'inbox.feedback.alreadyRecorded'
                          : 'inbox.feedback.unavailable'));
                    } finally {
                      recordingFeedbackRef.current = false;
                      setRecordingFeedback(null);
                    }
                  }}>
                    <p className="text-xs text-sm-ink-soft">{t('inbox.feedback.notice')}</p>
                    <label className="block text-xs text-sm-ink">
                      {t('inbox.feedback.option')}
                      <select
                        className="mt-1 block w-full rounded border border-sm-line bg-sm-bg px-2 py-1"
                        disabled={replayMode || sourceError || recordingFeedback === feedbackKey}
                        required value={feedbackDrafts[feedbackKey] ?? ''}
                        onChange={(event) => {
                          const selected = event.currentTarget.value;
                          setFeedbackDrafts((current) => ({ ...current, [feedbackKey]: selected }));
                        }}
                      >
                        <option value="">{t('inbox.feedback.choose')}</option>
                        {item.options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                      </select>
                    </label>
                    <button type="submit"
                      disabled={replayMode || sourceError || recordingFeedback !== null || !feedbackDrafts[feedbackKey]}
                      className="rounded bg-sm-accent px-2.5 py-1.5 text-xs font-medium text-white disabled:cursor-not-allowed disabled:opacity-50">
                      {t(recordingFeedback === feedbackKey ? 'inbox.feedback.recording' : 'inbox.feedback.record')}
                    </button>
                  </form>
                )}
                {item.intervention && (
                  <div className="mt-3 space-y-2">
                    <button
                      type="button"
                      data-testid={`inbox-expand-${item.id}`}
                      className="text-xs font-medium text-sm-accent underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                      disabled={replayMode}
                      aria-expanded={interventionExpanded}
                      onClick={() => setExpandedInterventions((current) => {
                        const next = new Set(current);
                        if (next.has(item.id)) next.delete(item.id);
                        else next.add(item.id);
                        return next;
                      })}
                    >
                      {t(interventionExpanded ? 'inbox.collapse' : 'inbox.expand')}
                    </button>
                    {interventionExpanded && (
                      <>
                        {item.intervention.typeId && (
                          <p className="text-[11px] font-mono text-sm-ink-faint">{item.intervention.typeId}</p>
                        )}
                        <textarea
                          data-testid={`inbox-answer-${item.id}`}
                          aria-label={t('inbox.intervention.answer')}
                          className="min-h-20 w-full resize-y rounded border border-sm-line bg-sm-bg px-2 py-1.5 text-xs text-sm-ink"
                          value={interventionDrafts[item.id] ?? item.intervention.defaultResult ?? ''}
                          disabled={replayMode}
                          onChange={(event) => {
                            const nextValue = event.currentTarget.value;
                            setInterventionDrafts((current) => ({ ...current, [item.id]: nextValue }));
                          }}
                        />
                      </>
                    )}
                  </div>
                )}
                <div className="mt-3 flex flex-wrap gap-2">
                  {item.graphNodeId && onLocateNode && (
                    <button
                      type="button"
                      data-testid={`inbox-locate-${item.id}`}
                      className="rounded border border-sm-line px-2.5 py-1.5 text-xs text-sm-ink-soft transition-colors hover:bg-sm-bg-soft disabled:cursor-not-allowed disabled:opacity-50"
                      disabled={replayMode}
                      onClick={() => onLocateNode(item.graphNodeId!)}
                    >
                      {t('inbox.locate')}
                    </button>
                  )}
                  {!item.graphNodeId && item.sessionId && onOpenSession && (
                    <button
                      type="button"
                      data-testid={`inbox-open-session-${item.id}`}
                      className="rounded border border-sm-line px-2.5 py-1.5 text-xs text-sm-ink-soft transition-colors hover:bg-sm-bg-soft disabled:cursor-not-allowed disabled:opacity-50"
                      disabled={replayMode}
                      onClick={() => onOpenSession(item.sessionId!)}
                    >
                      {t('inbox.openSession')}
                    </button>
                  )}
                  {!item.graphNodeId && !item.sessionId && (
                    <span className="text-[11px] text-sm-ink-faint">{t('inbox.noGraphTarget')}</span>
                  )}
                  {commands.filter((command) => command.kind !== 'record-worker-feedback').map((command, index) => (
                    <button
                      key={`${command.kind}-${index}`}
                      type="button"
                      data-testid={`inbox-action-${item.id}-${'decision' in command ? command.decision : 'action' in command ? command.action : command.kind}`}
                      className="rounded bg-sm-accent px-2.5 py-1.5 text-xs font-medium text-white transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                      disabled={replayMode}
                      onClick={async () => {
                        setActionError(null);
                        try {
                          if (command.kind === 'resolve-intervention') {
                            await onCommand?.(command, item, { result: interventionDrafts[item.id] ?? item.intervention?.defaultResult ?? '' });
                            return;
                          }
                          await onCommand?.(command, item);
                        } catch (cause) {
                          setActionError(cause instanceof Error ? cause.message : String(cause));
                        }
                      }}
                    >
                      {actionLabel(t, command)}
                    </button>
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
