import { useState } from 'react';
import { useT } from '../i18n/useT';
import { lanePrefix, MAX_PARALLEL, suggestLanes, type Lane } from './chiefPlan';
import type { FoyerThread } from './threadWorkspace';

interface Props {
  brief: string;
  threads: readonly FoyerThread[];
  projectId: string | null;
  model: string;
  cancel(): void;
  start(lanes: Lane[]): void;
}

export function ParallelReview({ brief, threads, projectId, model, start, cancel }: Props) {
  const t = useT('chief');
  const [lanes, setLanes] = useState(() => suggestLanes(brief));
  const history = threads.filter((item) => item.projectId === projectId)
    .flatMap((thread) => thread.turns.filter((turn) => turn.state === 'complete')
      .map((turn) => ({ thread, turn, key: JSON.stringify([thread.id, turn.id]) }))).reverse();
  const revise = (index: number, change: Partial<Lane>) =>
    setLanes((old) => old.map((lane, i) => index === i ? { ...lane, ...change } : lane));
  const valid = lanes.every((lane) => lane.prompt.trim() && lanePrefix(threads, projectId, lane.source));
  return <section className="foyer-review" aria-label={t('review')}>
    <header><h2>{t('review')}</h2><button type="button" onClick={cancel}>{t('back')}</button></header>
    <p>{t('notice', { model, count: lanes.length })}</p>
    <div className="foyer-lanes">
      {lanes.map(({ prompt, source }, i) => <fieldset key={i}>
        <legend>{t('lane', { n: i + 1 })}</legend>
        <textarea rows={2} aria-label={t('lane', { n: i + 1 })} value={prompt}
          onChange={(e) => revise(i, { prompt: e.target.value })} />
        <select aria-label={t('context', { n: i + 1 })}
          value={typeof source === 'string' ? source : JSON.stringify([source.threadId, source.turnId])}
          onChange={(e) => {
            const key = e.target.value;
            const selected = history.find((item) => item.key === key);
            revise(i, { source: selected ? { threadId: selected.thread.id, turnId: selected.turn.id }
              : key === 'fresh' ? 'fresh' : 'choose' });
          }}>
          <option value="choose" disabled>{t('choose')}</option>
          <option value="fresh">{t('fresh')}</option>
          {history.map(({ thread, turn, key }, rank) => <option key={key} value={key}>
            #{history.length - rank} · {turn.createdAt.slice(0, 10)} · {thread.title} · {turn.answer.slice(0, 60)}
          </option>)}
        </select>
        {typeof source === 'object' && <small>{t('prefix', { count: lanePrefix(threads, projectId, source)?.length })}</small>}
      </fieldset>)}
    </div>
    <footer><button type="button" className="foyer-primary" disabled={!valid || lanes.length > MAX_PARALLEL}
      onClick={() => start(lanes)}>{t('launch', { count: lanes.length })}</button></footer>
  </section>;
}
