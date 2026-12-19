import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ArrowUpRight, GitFork, MessageSquare, Plus, Search, Workflow } from 'lucide-react';
import { getChannel } from '../agents/llmChannel';
import { useWorkflowStore } from '../store/workflowStore';
import { useT } from '../i18n/useT';
import { isTauri } from '../platform/env';
import { createThreadWorkspace, foyerThreads, searchFoyerThreads, type FoyerReply, type FoyerThread } from './threadWorkspace';
import { ParallelReview } from './ParallelReview';
import { MAX_PARALLEL, originalTurn, suggestLanes } from './chiefPlan';
import { RoutePreflight } from '../modelRouting/RoutePreflight';
import { toChoice, type HostPreflight } from '../modelRouting/preflight';
import { usageReceipt, type UsageReceipt } from '../modelRouting/usageReceipt';
import type { LLMResponse } from '../types/agent';
import './foyer.css';

const turnElementId = (threadId: string, turnId: string) => `foyer-${threadId}-${turnId}`;

export function FoyerSwitch({ open, onToggle, onSettings }: {
  open: boolean; onToggle: () => void; onSettings: () => void;
}) {
  const t = useT('foyer');
  return <div className="foyer-switch">
    <button type="button" onClick={onToggle}>
      {open ? <Workflow size={15} /> : <MessageSquare size={15} />}
      {t(open ? 'back' : 'open')}
    </button>
    {open && isTauri && <button type="button" onClick={onSettings}>{t('settings')}</button>}
  </div>;
}

export default function FoyerWorkspace({ projectId, store = foyerThreads, hostPreflight }: {
  hostPreflight?: HostPreflight;
  projectId: string | null; store?: ReturnType<typeof createThreadWorkspace>;
}) {
  const t = useT('foyer');
  const chief = useT('chief');
  const routing = useT('routing');
  const [preflight, setPreflight] = useState(false);
  const [receipts, setReceipts] = useState<UsageReceipt[]>([]);
  const agents = useWorkflowStore((s) => s.agents);
  const globalAgents = useWorkflowStore((s) => s.globalAgents);
  const models = useMemo(() => Array.from(new Map([...globalAgents, ...agents].map((agent) => [agent.id, agent])).values())
    .filter((agent) => agent.enabled !== false && agent.model.trim() && ['openai', 'anthropic', 'ollama'].includes(agent.protocol)), [agents, globalAgents]);
  const [demo, setDemo] = useState<ReturnType<typeof createThreadWorkspace>>();
  const workspace = demo ?? store;
  const scope = demo ? null : projectId;
  const { threads, persistenceFailed } = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
  const list = threads.filter((thread) => thread.projectId === scope);
  const [selected, setSelected] = useState<string>();
  const [modelId, setModelId] = useState('');
  const [query, setQuery] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [review, setReview] = useState<{ threadId: string; brief: string }>();
  const [target, setTarget] = useState<{ thread: string; turn: string }>();
  const thread = list.find((item) => item.id === selected) ?? list.at(-1);
  const last = thread?.turns.at(-1);
  const draft = thread ? drafts[thread.id] ?? '' : '';
  const parts = useMemo(() => suggestLanes(draft).length, [draft]);
  const agent = isTauri && models.find((m) => m.id === modelId);
  const reply: FoyerReply | undefined = demo ? {
    label: t('sample.label'),
    send: async () => t('sample.reply'),
  } : agent ? {
    label: agent.model,
    send: async (messages, signal, onToken) => {
      const start = Date.now();
      let response: LLMResponse | undefined;
      try {
        response = await getChannel('frontend').chat({ agent, messages, signal, onToken });
        return response.text;
      } finally {
        const status = signal.aborted ? 'stopped' : response ? 'received' : 'failed';
        const receipt = usageReceipt(scope, toChoice(agent), status, start, Date.now(), response?.usage);
        setReceipts(previous => [receipt, ...previous].slice(0, 32));
      }
    },
  } : undefined;
  const running = list.filter((item) => item.turns.at(-1)?.state === 'running').length;
  const hits = useMemo(() => searchFoyerThreads(threads, scope, query), [threads, scope, query]);
  const title = (item: FoyerThread) => item.title || t('untitled');

  useEffect(() => {
    if (!target || target.thread !== thread?.id) return;
    const card = document.getElementById(turnElementId(target.thread, target.turn));
    card?.scrollIntoView?.({ block: 'nearest' });
    card?.focus({ preventScroll: true });
    setTarget(undefined);
  }, [target, thread?.id]);

  function open(threadId: string, turnId?: string) {
    setReview(undefined);
    setSelected(threadId);
    if (turnId) setTarget({ thread: threadId, turn: turnId });
  }

  async function startDemo() {
    if (demo) return;
    let sequence = 0;
    const sample = createThreadWorkspace({ read: () => null, write: () => undefined }, () => `demo-${++sequence}`);
    const one = sample.create(null);
    const two = sample.create(null);
    const fake = (key: string): FoyerReply => ({ label: t('sample.label'), send: async () => t(key) });
    await Promise.all([
      sample.send(null, one, t('sample.first'), fake('sample.firstAnswer')),
      sample.send(null, two, t('sample.second'), fake('sample.secondAnswer')),
    ]);
    setQuery('');
    setDemo(sample);
    open(one);
  }

  return (
    <section className="foyer" aria-label={t('title')}>
      <aside className="foyer-nav">
        <header>
          <small>{t(demo ? 'sample.label' : 'eyebrow')}</small>
          <h1>{t('title')}</h1>
          {running > 0 && <p className="foyer-running">{t('running', { count: running })}</p>}
        </header>
        <button type="button" className="foyer-primary" onClick={() => open(workspace.create(scope))}><Plus size={16} />{t('new')}</button>
        <label className="foyer-search"><Search size={16} /><input aria-label={t('search')} placeholder={t('search')} value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        <nav aria-label={t('threads')} className="foyer-list">
          {query.trim() ? (
            hits.length ? hits.map(({ thread: item, turn, excerpt }) => (
              <button type="button" key={`${item.id}:${turn?.id ?? ''}`} onClick={() => open(item.id, turn?.id)}>
                <strong>{title(item)}</strong><small>{excerpt}</small>
              </button>
            )) : <p>{t('noResults')}</p>
          ) : [...list].reverse().map((item) => (
            <button type="button" key={item.id} aria-current={item.id === thread?.id} onClick={() => open(item.id)}>
              <strong>{item.origin && <GitFork size={13} />}{title(item)}</strong>
              <small>{item.turns.length ? t(`state.${item.turns.at(-1)?.state}`) : t('emptyThread')}</small>
            </button>
          ))}
        </nav>
        <button type="button" onClick={() => demo ? (setReview(undefined), setDemo(undefined), setQuery('')) : void startDemo()}>{t(demo ? 'sample.exit' : 'sample.open')}</button>
      </aside>
      <main className={`foyer-main${thread && !thread.turns.length && !review && !preflight ? ' foyer-main-start' : ''}`}>
        {persistenceFailed && <p role="alert" className="foyer-warning">{t('persistence')}</p>}
        {demo && <p className="foyer-warning">{t('sample.notice')}</p>}
        {thread && review && thread.id === review.threadId && reply ?
          <ParallelReview brief={review.brief} threads={list} projectId={scope} model={reply.label}
            cancel={() => setReview(undefined)} start={(lanes) => {
              const batch = workspace.dispatch(scope, review.brief, lanes, reply, thread.id);
              if (!batch) return;
              setDrafts((old) => ({ ...old, [thread.id]: '' }));
              setQuery('');
              open(batch.ids[0]);
            }} /> : !thread ? <div className="foyer-empty foyer-start">
            <div className="foyer-start-mark" aria-hidden="true"><MessageSquare size={23} strokeWidth={1.6} /></div>
            <h2>{t('welcome')}</h2><p>{t('welcomeBody')}</p>
            <button type="button" className="foyer-primary" onClick={() => open(workspace.create(scope))}><Plus size={16} />{t('new')}</button>
          </div> : <>
          <header className="foyer-thread">
            <div>{(thread.origin || thread.turns.length > 0) && <small>{t(thread.origin ? 'branch' : 'conversation')}</small>}<h2>{title(thread)}</h2></div>
            {thread.origin && list.some((item) => item.id === thread.origin?.threadId) && <button type="button" onClick={() => thread.origin && open(thread.origin.threadId, thread.origin.turnId)}>{t('source')}<ArrowUpRight size={15} /></button>}
            {isTauri && !demo && <button type="button" aria-expanded={preflight}
              onClick={() => setPreflight(!preflight)}>{routing(preflight ? 'close' : 'title')}</button>}
          </header>
          {isTauri && !demo && preflight && <RoutePreflight
            key={JSON.stringify([scope, models.map(toChoice)])} choices={models.map(toChoice)}
            scope={scope} receipts={receipts} host={hostPreflight?.scope === scope ? hostPreflight : undefined} />}
          <div className="foyer-transcript">
            {!thread.turns.length && <div className="foyer-start">
              <div className="foyer-start-mark" aria-hidden="true"><MessageSquare size={23} strokeWidth={1.6} /></div>
              <h2>{t('startTitle')}</h2><p>{t('emptyPrompt')}</p>
            </div>}
            {thread.turns.map((turn) => {
              const original = originalTurn(list, thread, turn.id);
              return <article tabIndex={-1} id={turnElementId(thread.id, turn.id)} key={turn.id}>
              {turn.dispatch && <details>
                <summary>{chief('brief', { index: turn.dispatch.index, count: turn.dispatch.count })}</summary>
                <p>{turn.dispatch.brief}</p>
              </details>}
              <small>{t('you')}</small><p>{turn.prompt}</p>
              <small>{turn.model} · {t(`state.${turn.state}`)}</small>
              {turn.answer && <p>{turn.answer}</p>}
              {original && <button type="button" onClick={() => open(original.threadId, original.turnId)}>
                {chief('origin')}<ArrowUpRight size={14} />
              </button>}
              {turn.state === 'complete' && <button type="button" onClick={() => {
                const fork = workspace.fork(scope, thread.id, turn.id);
                if (fork) open(fork);
              }}><GitFork size={14} />{t('fork')}</button>}
            </article>; })}
          </div>
          <form className="foyer-compose" onSubmit={(e) => {
            e.preventDefault();
            if (!reply || !draft.trim() || last?.state === 'running') return;
            void workspace.send(scope, thread.id, draft, reply);
            setDrafts((old) => ({ ...old, [thread.id]: '' }));
          }}>
            <label className="foyer-compose-input">
              <span className="sr-only">{t('prompt')}</span>
              <textarea rows={2} placeholder={t('placeholder')} value={draft} onChange={(e) => setDrafts((old) => ({ ...old, [thread.id]: e.target.value }))} />
            </label>
            <div className="foyer-compose-actions">
              {!demo && isTauri && <select aria-label={t('chooseModel')} value={agent ? modelId : ''} onChange={(e) => setModelId(e.target.value)}>
                <option value="">{t('chooseModel')}</option>
                {models.map((model) => <option key={model.id} value={model.id}>{model.name} · {model.model}</option>)}
              </select>}
              {parts > 1 && parts <= MAX_PARALLEL && <button type="button" disabled={!reply}
                onClick={() => setReview({ threadId: thread.id, brief: draft })}>{chief('split')}</button>}
              {parts > MAX_PARALLEL && <small>{chief('limit', { count: MAX_PARALLEL })}</small>}
              {last?.state === 'running' ? <button type="button" onClick={() => workspace.pause(scope, thread.id)}>{t('pause')}</button> :
                <>
                  {last && ['paused', 'interrupted', 'failed'].includes(last.state) && <button type="button" disabled={!reply} onClick={() => reply && void workspace.retry(scope, thread.id, reply)}>{t('retry')}</button>}
                  <button type="submit" className="foyer-primary" disabled={!reply || !draft.trim()}>{t('send')}</button>
                </>}
            </div>
            {!demo && <small>{t(!isTauri ? 'browserOnly' : last?.state === 'paused' ? 'pauseNotice' : 'localNotice')}</small>}
          </form>
        </>}
      </main>
    </section>
  );
}
