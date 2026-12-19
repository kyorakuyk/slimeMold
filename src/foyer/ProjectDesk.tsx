import type { InboxItem } from '../projectControl/inboxProjection';
import { feedbackInboxTarget } from './feedbackInboxTarget';
import StewardPanel from '../steward/StewardPanel';
import { useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ArrowUpRight, CheckCircle2, Circle, ClipboardCheck, FolderOpen, Plus } from 'lucide-react';
import { persistControlMutation } from '../components/projectSession/persistControlMutation';
import { useT } from '../i18n/useT';
import { openProjectFile, pushRecentProject, saveLastSession } from '../io/projectIO';
import { isTauri } from '../platform/env';
import { startProjectSessionCommand } from '../projectControl/commands';
import { hasActiveWorkerRun, subscribeWorkerRunActivity } from '../projectControl/workerRunRuntime';
import { useWorkflowStore } from '../store/workflowStore';
import { approaches, modes, readManualPlan, readReview, readStrategy, saveManualPlan, saveReview, saveStrategy, verifyManualTask, type ProjectStrategy } from './projectBrief';
import WorkGraph, { type GraphTask } from './WorkGraph';
import TaskStewardship from './TaskStewardship';
import { observeWorkerRun } from './workerRunObservation';
import { useWorkerRunObservationEvents } from './useWorkerRunObservationEvents';
import './projectDesk.css';

interface DeskProps {
  onSession: (sessionId: string) => void;
  onOpenSource?: (sessionId: string, messageId: string) => void;
  onCreateProject: () => void;
  inbox?: ReactNode;
  inboxItems?: readonly InboxItem[];
  onFocusInboxItem?: (item: InboxItem) => void;
}

const seq = ['scope', 'plan', 'work', 'review'];
const defaults: ProjectStrategy = { participation: 'collaborative', approach: 'iterative', criteria: '' };

export default function ProjectDesk({ onSession, onCreateProject, inbox, inboxItems, onFocusInboxItem, onOpenSource }: DeskProps) {
  const t = useT('foyer');
  const tb = useT('beginner');
  const state = useWorkflowStore();
  const { projectControl, projectId, projectName, projectPath, projectDirty, workerRuns, workerRunEvidence } = state;
  const session = projectControl.sessions.find((s) => s.id === projectControl.activeSessionId && s.projectId === projectId);
  const brief = projectControl.briefs.find((b) => b.sessionId === session?.id && b.id === session?.briefId);
  const graph = projectControl.taskGraphs?.find((g) => g.id === session?.taskGraphId && g.sessionId === session.id);
  const run = workerRuns.filter((r) => r.projectId === projectId && r.taskGraphId === graph?.id && r.taskGraphVersion === graph?.graphVersion)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId))[0];
  const dispatcherActive = useSyncExternalStore(subscribeWorkerRunActivity,
    () => !!projectId && !!run && hasActiveWorkerRun(projectId, run.runId), () => false);
  const { events, unavailable } = useWorkerRunObservationEvents(projectId, projectPath, !!run);
  const observations = useMemo(() => projectId && graph && run
    ? observeWorkerRun({ projectId, graph, run, events, dispatcherActive }) : undefined,
  [projectId, graph, run, events, dispatcherActive]);
  const strategy = session && readStrategy(projectControl, session.id);
  const manual = session && readManualPlan(projectControl, session.id);
  const review = session && readReview(projectControl, session.id);
  const [goal, setGoal] = useState('');
  const [editing, setEditing] = useState<ProjectStrategy>();
  const [evidence, setEvidence] = useState('');
  const [planText, setPlanText] = useState<string>();
  const [taskId, setTaskId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [ownershipRevision, setOwnershipRevision] = useState(0);
  const lock = useRef(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const form = editing ?? strategy?.value ?? defaults;
  const done = [
    !!strategy,
    graph?.approval === 'approved' || !!manual,
    (!!manual && manual.value.verified.length === manual.value.tasks.length) || run?.status === 'succeeded' || session?.status === 'delivered' || session?.status === 'operating',
    !!review,
  ];
  const manualNodes: GraphTask[] = manual?.value.tasks.map((title, index) => ({
    id: 'manual-' + index,
    title,
    dependsOn: index > 0 ? ['manual-' + (index - 1)] : [],
    status: manual.value.verified.includes(index) ? 'manual-verified'
      : index === 0 || manual.value.verified.includes(index - 1) ? 'manual-ready' : 'manual-blocked',
  })) ?? [];
  const focusedManual = !graph && manualNodes.find((node) => node.id === taskId);
  const task = graph?.tasks.find((item) => item.id === taskId)
    ?? ['waiting-feedback', 'execution-unconfirmed', 'blocked', 'waiting-prerequisites']
      .map((status) => graph?.tasks.find((item) => observations?.get(item.id)?.status === status))
      .find((candidate) => candidate !== undefined);
  const observation = task && observations?.get(task.id);
  const pendingDecision = !unavailable && inboxItems && onFocusInboxItem && projectId && graph && run && task
    ? feedbackInboxTarget(inboxItems, { projectId, taskGraphId: graph.id, graphVersion: graph.graphVersion,
      runId: run.runId, taskId: task.id, observation }) : undefined;
  const runtimeTask = task && run?.tasks[task.id];
  const proof = runtimeTask ? workerRunEvidence.filter((item) => runtimeTask.evidenceIds.includes(item.id)) : [];
  const [contractInbox, setContractInbox] = useState<HTMLDivElement | null>(null);
  const nativeProject = isTauri && projectId && projectPath;

  async function safe(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { lock.current = false; setBusy(false); }
  }

  function start() {
    void safe(async () => {
      let current = useWorkflowStore.getState();
      if (current.projectId !== projectId || current.projectControl.sessions.length || !goal.trim()) return;
      const title = (projectId && current.projectName) || goal.trim().split('\n')[0].slice(0, 64);
      if (!projectId) {
        current.newProject(title);
        current = useWorkflowStore.getState();
      }
      const currentId = current.projectId;
      if (!currentId) throw new Error(t('desk.createFailed'));
      const id = crypto.randomUUID();
      const fresh = startProjectSessionCommand({
        projectId: currentId, projectName: title, goal: goal.trim(), sessionId: id,
        issueId: 'issue-' + id, now: new Date().toISOString(),
      });
      const old = current.projectControl;
      const snapshot = currentId === projectId
        ? { ...old, activeSessionId: id, sessions: [...old.sessions, ...fresh.snapshot.sessions], issues: [...old.issues, ...fresh.snapshot.issues] }
        : fresh.snapshot;
      await persistControlMutation(currentId, snapshot, currentId === projectId
        ? fresh.events.filter((event) => event.eventType !== 'ProjectCreated') : fresh.events);
      setGoal('');
    });
  }

  function open() {
    void safe(async () => {
      const before = useWorkflowStore.getState();
      if (before.projectDirty) throw new Error(t('desk.saveFirst'));
      const file = await openProjectFile();
      if (!file) return;
      const after = useWorkflowStore.getState();
      if (before.projectId !== after.projectId || before.projectPath !== after.projectPath || after.projectDirty) {
        throw new Error(t('desk.changed'));
      }
      if (!after.openProject(file, file.path)) throw new Error(t('desk.openFailed'));
      const saved = useWorkflowStore.getState();
      if (isTauri) {
        saveLastSession({ path: file.path, activeId: saved.activeWfId || undefined });
        pushRecentProject({ name: file.name, path: file.path, openedAt: new Date().toISOString() });
      }
    });
  }

  function write(kind: 'strategy' | 'review' | 'plan' | 'verify', index?: number) {
    void safe(async () => {
      if (!projectId || !session) return;
      const current = useWorkflowStore.getState();
      if (current.projectId !== projectId) throw new Error(t('desk.changed'));
      const stamp = { projectId, sessionId: session.id, id: crypto.randomUUID(), now: new Date().toISOString() };
      const snapshot = kind === 'strategy' ? saveStrategy(current.projectControl, stamp, form)
        : kind === 'plan' ? saveManualPlan(current.projectControl, stamp, strategy?.decision.id ?? '', planText ?? '')
        : kind === 'verify' ? verifyManualTask(current.projectControl, stamp, manual?.decision.id ?? '', index ?? -1)
        : saveReview(current.projectControl, stamp, strategy?.decision.id ?? '', evidence);
      if (current.projectControl !== snapshot || current.projectDirty) await persistControlMutation(projectId, snapshot, []);
      if (kind === 'strategy') setEditing(undefined);
      if (kind === 'plan') setPlanText(undefined);
      if (kind === 'review') setEvidence('');
      setNotice(t('desk.saved'));
    });
  }

  return <main className="foyer-desk" aria-label={t('desk.title')}>
    <div className="desk-layout">
      <header className="desk-mast">
        <div><p className="desk-kicker">{t('desk.kicker')}</p><h1>{projectId ? projectName : t('desk.title')}</h1>
          <p>{session ? tb(`session.status.${session.status}`) : t('desk.subtitle')}</p></div>
        <div className="desk-actions">
          {isTauri && <button type="button" disabled={busy || projectDirty} onClick={open}><FolderOpen size={16} />{t('desk.open')}</button>}
          {!projectId && isTauri && <button type="button" disabled={busy} onClick={onCreateProject}><Plus size={16} />{t('desk.createWithTemplate')}</button>}
          {projectId && isTauri && <button type="button" disabled={busy || (!!projectPath && !projectDirty)} onClick={() => void safe(async () => {
            const m = useWorkflowStore.getState();
            if (m.projectId !== projectId) throw new Error(t('desk.changed'));
            const path = await m.saveProject(m.projectPath ? { projectId, projectPath: m.projectPath } : undefined);
            if (path) setNotice(t('desk.saved'));
          })}>{t('desk.save')}</button>}
        </div>
      </header>
      {error && <p role="alert" className="desk-alert">{error}</p>}
      {notice && <p role="status" className="desk-notice">{notice}</p>}
      {!isTauri && <p className="desk-notice">{t('desk.browserStorage')}</p>}
      {isTauri && projectDirty && <p className="desk-notice">{t('desk.saveFirst')}</p>}
      <nav aria-label={t('desk.steps')} className="desk-steps">{seq.map((step, idx) => (
        <a key={step} href={`#desk-${step}`} aria-label={t(`desk.step.${step}`)}>
          {done[idx] ? <CheckCircle2 size={19} /> : <Circle size={19} />}<span>{t(`desk.step.${step}`)}</span>
        </a>
      ))}</nav>
      {!session ? <section className="desk-panel" id="desk-scope">
        <h2>{t('desk.intake')}</h2>
        {projectControl.sessions.length > 0 ? <div className="desk-actions">{projectControl.sessions.filter((s) => s.projectId === projectId).map((s) =>
          <button type="button" key={s.id} onClick={() => onSession(s.id)}>{s.messages[0]?.content || tb(`session.status.${s.status}`)} <ArrowUpRight size={14} /></button>)}</div> :
          <form onSubmit={(e) => { e.preventDefault(); start(); }}>
            <label>{t('desk.goal')}<textarea rows={3} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder={t('desk.goalPlaceholder')} /></label>
            <button className="desk-primary" disabled={!goal.trim() || busy} type="submit">{t('desk.start')}</button>
          </form>}
      </section> : <>
        <div className="desk-columns">
          <section id="desk-scope" className="desk-panel">
            <p className="desk-kicker">01 / {t('desk.step.scope')}</p><h2>{t('desk.strategy')}</h2>
            <p>{brief?.goal || session.messages.find((item) => item.role === 'user')?.content}</p>
            <form onSubmit={(e) => { e.preventDefault(); write('strategy'); }}>
              <div className="desk-field-grid">
                <label>{t('desk.participation')}<select value={form.participation} onChange={(e) => setEditing({ ...form, participation: e.target.value as ProjectStrategy['participation'] })}>
                  {modes.map((mode) => <option key={mode} value={mode}>{t(`desk.mode.${mode}`)}</option>)}
                </select></label>
                <label>{t('desk.approach')}<select value={form.approach} onChange={(e) => setEditing({ ...form, approach: e.target.value as ProjectStrategy['approach'] })}>
                  {approaches.map((approach) => <option key={approach} value={approach}>{t(`desk.approach.${approach}`)}</option>)}
                </select></label>
              </div>
              <label>{t('desk.criteria')}<textarea rows={3} value={form.criteria} onChange={(e) => setEditing({ ...form, criteria: e.target.value })} placeholder={t('desk.criteriaPlaceholder')} /></label>
              <button type="submit" className="desk-primary" disabled={!form.criteria.trim() || busy}>{t('desk.saveStrategy')}</button>
              <small>{t('desk.strategyNotice')}</small>
            </form>
          </section>
          <section id="desk-plan" className="desk-panel">
            <p className="desk-kicker">02 / {t('desk.step.plan')}</p><h2>{t('desk.lead')}</h2>
            <p>{t('desk.leadNote')}</p>
            <dl className="desk-facts">
              <div><dt>{t('desk.requirements')}</dt><dd>{t(brief?.approval === 'approved' ? 'desk.approved' : brief ? 'desk.pending' : 'desk.notRecorded')}</dd></div>
              <div><dt>{t('desk.graph')}</dt><dd>{t(graph?.approval === 'approved' ? 'desk.approved' : graph ? 'desk.pending' : 'desk.notRecorded')}</dd></div>
            </dl>
            {isTauri && <button type="button" onClick={() => onSession(session.id)}>{t('desk.openLead')} <ArrowUpRight size={16} /></button>}
            {strategy && <form onSubmit={(e) => { e.preventDefault(); write('plan'); }}>
              <label>{t('desk.manualPlan')}<textarea rows={3}
                value={planText ?? manual?.value.tasks.join('\n') ?? ''}
                onChange={(e) => setPlanText(e.target.value)} placeholder={t('desk.planExample')} /></label>
              <small>{t('desk.manualOnly')}</small>
              <button type="submit" disabled={busy || !planText?.trim()}>{t('desk.savePlan')}</button>
            </form>}
          </section>
        </div>
        <section id="desk-work" className="desk-panel">
          <p className="desk-kicker">03 / {t('desk.step.work')}</p><h2>{t('desk.flow')}</h2>
          <p>{t(run ? 'desk.runRecorded' : 'desk.noRun')}</p>
          {run && <p className="desk-graph-note">{t('desk.plannedEdges')}</p>}
          {run && unavailable && <p role="status" className="desk-notice">{t('desk.runEventsUnavailable')}</p>}
          {!graph && manualNodes.length > 0 && <WorkGraph tasks={manualNodes} selected={taskId} onSelect={setTaskId} />}
          {focusedManual && <p role="status">{focusedManual.title}: {t('desk.dependencies')} {manualNodes.find((node) => focusedManual.dependsOn.includes(node.id))?.title ?? t('desk.none')}</p>}
          {manual && <ol className="desk-manual-tasks" aria-label={t('desk.manualPlan')}>{manual.value.tasks.map((item, idx) => {
            const verified = manual.value.verified.includes(idx);
            const ready = idx === 0 || manual.value.verified.includes(idx - 1);
            return <li key={item}>
              <span className="desk-node-index">{String(idx + 1).padStart(2, '0')}</span><div><strong>{item}</strong><small>{t(verified ? 'desk.humanVerified' : ready ? 'desk.nextManual' : 'desk.waitPrevious')}</small></div>
              <button type="button" disabled={verified || !ready || busy} onClick={() => write('verify', idx)}>{t('desk.verifyStep')}</button>
            </li>;
          })}</ol>}
          {graph && <WorkGraph tasks={graph.tasks} observations={observations} selected={task?.id} onSelect={setTaskId} />}
          {task && <div className="desk-task-detail" role="region" aria-label={t('desk.taskDetail')}>
            <strong>{task.title}</strong>
            {observation && <p className="desk-run-status">{t(`desk.status.${observation.status}`)}</p>}
            {observation?.status === 'execution-unconfirmed' && <p>{t('desk.executionUnconfirmed')}</p>}
            {observation?.status === 'waiting-feedback' && (observation.feedback ? <>
              <p><strong>{t('desk.waitingOn')}:</strong> {observation.feedback.recipient?.title ?? t('desk.recipientUnknown')}</p>
              <p>{observation.feedback.question}</p>
              {pendingDecision && <button className="desk-inbox-jump" type="button"
                onClick={() => onFocusInboxItem?.(pendingDecision)}>{t('desk.openDecision')}</button>}
            </> : <p>{t('desk.feedbackDetailUnavailable')}</p>)}
            {!!observation?.waitingOn.length && <p><strong>{t('desk.waitingOn')}:</strong> {observation.waitingOn.map((item) => item.title).join(', ')}</p>}
            <p>{task.description}</p>
            <p>{t('desk.taskModule')}: {task.moduleId}</p>
            {task.scope.length > 0 && <p>{t('desk.taskScope')}: {task.scope.join(', ')}</p>}
            <p>{t('desk.dependencies')}: {task.dependsOn.map((id) => graph?.tasks.find((item) => item.id === id)?.title ?? id).join(', ') || t('desk.none')}</p>
            {observation?.source && <details className="desk-run-source">
              <summary>{t('desk.sourceEvent')}</summary>
              <p>{observation.source.eventType} #{observation.source.sequence} · <time dateTime={observation.source.occurredAt}>{observation.source.occurredAt}</time></p>
              <code>{observation.source.eventId}</code>
            </details>}
            {isTauri && projectId && projectPath && task.scope.length > 0 &&
              <TaskStewardship key={JSON.stringify([projectId, projectPath])} projectId={projectId} path={projectPath}
                scope={task.scope} observedRun={!!run} allocation={observation?.allocation} revision={ownershipRevision} />}
            {task.acceptanceCriteria.length > 0 && <ul>{task.acceptanceCriteria.map((c, idx) => <li key={idx}>{c}</li>)}</ul>}
            {!!proof.length && <ul>{proof.map((item) => <li key={item.id}>{item.summary}</li>)}</ul>}
            {runtimeTask?.error && <p role="alert">{runtimeTask.error}</p>}
          </div>}
        </section>
        <section id="desk-review" className="desk-panel">
          <p className="desk-kicker">04 / {t('desk.step.review')}</p><h2><ClipboardCheck size={21} />{t('desk.manualReview')}</h2>
          <p>{t('desk.manualNotice')}</p>
          {!strategy ? <p>{t('desk.noCriteria')}</p> : <>
            <blockquote>{strategy.value.criteria}</blockquote>
            {review && <p role="status"><strong>{t('desk.reviewRecorded')}:</strong> {review.value.evidence}</p>}
            <form onSubmit={(e) => { e.preventDefault(); write('review'); }}>
              <label>{t('desk.evidence')}<textarea rows={3} value={evidence} onChange={(e) => setEvidence(e.target.value)} placeholder={t('desk.evidencePlaceholder')} /></label>
              <button className="desk-primary" type="submit" disabled={!evidence.trim() || busy || (!!manual && manual.value.verified.length !== manual.value.tasks.length)}>{t('desk.recordReview')}</button>
            </form>
          </>}
        </section>
      </>}
      {isTauri && projectId && projectPath && <StewardPanel key={JSON.stringify([projectId, projectPath])} projectId={projectId} path={projectPath}
        onOpenSource={onOpenSource} inboxSlot={contractInbox} onOwnerRegistered={() => setOwnershipRevision((current) => current + 1)} />}
      {(inbox || nativeProject) && <section className="desk-panel" aria-label={t('desk.inbox')}>{inbox}{nativeProject && <div ref={setContractInbox} />}</section>}
    </div>
  </main>;
}
