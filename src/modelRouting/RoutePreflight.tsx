import { useEffect, useState } from 'react';
import { useT } from '../i18n/useT';
import { evaluateChoices, previewQuota, type Choice, type HostPreflight, type ManualSnapshot } from './preflight';
import { receiptsFor, type UsageReceipt } from './usageReceipt';
import './preflight.css';

export function RoutePreflight({ choices, host, scope, receipts }: {
  scope: string | null;
  receipts: readonly UsageReceipt[];
  choices: readonly Choice[];
  host?: HostPreflight;
}) {
  const t = useT('routing');
  const [group, setGroup] = useState<string[]>([]);
  const [remaining, setRemaining] = useState('');
  const [confidence, setConfidence] = useState(0.7);
  const [snapshots, setSnapshots] = useState<ManualSnapshot[]>([]);
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  const report = evaluateChoices(choices, nowMs, host);
  const valid = group.length > 0 && remaining.trim() !== '' &&
    Number.isFinite(Number(remaining)) && Number(remaining) >= 0 && Number(remaining) <= 100;
  return <section className="route-panel" aria-label={t('title')}>
    <p><strong>{t(report.status)}</strong> · {t('notice')}</p>
    {host && <small>{t(host.provenance === 'synthetic' ? 'synthetic' : 'host')}</small>}
    {!choices.length ? <p>{t('empty')}</p> : <>
      <ul>{report.rows.map(({ choice, evidence, recommended }, index) => {
        const recent = receiptsFor(receipts, scope, choice);
        const snapshot = snapshots.find(s => s.group.includes(choice.id));
        const meter = snapshot && previewQuota(snapshot, nowMs);
        return <li key={choice.id}>
          <div>
            <strong>#{index + 1} · {choice.model}</strong> · {choice.protocol} · {t(choice.subscription ? 'subscription' : 'billingUnknown')}
            {recommended && <strong> · {t('recommend')}</strong>}
          </div>
          {!evidence ? <small>{t('noHost')}</small> : <>
            <small>{t('isolation')}: {evidence.isolation} · {t('cost')}: {evidence.deliveryUsd === null
              ? t('unknown') : '$' + evidence.deliveryUsd.toFixed(4)}</small>
            {!!evidence.rejected.length && <small>{t('blocked')}: {evidence.rejected.join(' · ')}</small>}
            {evidence.quota?.windows.map(w => <small key={w.window}>{w.window} · {t(w.status)} · {w.observation?.source ?? t('unknown')}</small>)}
          </>}
          {!recent.length ? <small>{t('noReceipt')}</small> : <details>
            <summary>{t('receipts', { count: recent.length })}</summary>
            <small>{t('origin')}</small>
            {recent.map((r, i) => <p key={i}>
              <time dateTime={new Date(r.endedAtMs).toISOString()}>{new Date(r.endedAtMs).toLocaleTimeString()}</time>
              {' · '}{t(r.status)} · {r.elapsedMs} ms · {t(r.source)}
              {' · '}{t('tokens')}: {r.input ?? '—'} / {r.output ?? '—'} / {r.cached ?? '—'}
            </p>)}
          </details>}
          {snapshot && meter && <p>
            {t('manual')} · {snapshot.remaining}% · {t(meter.status)} · {t('confidence')} {snapshot.confidence}
            {' · '}<time dateTime={snapshot.observedAt}>{new Date(snapshot.observedAt).toLocaleTimeString()}</time>
            {' · '}{t('linked', { count: snapshot.group.length })}
          </p>}
        </li>;
      })}</ul>
      <details>
        <summary>{t('record')}</summary>
        <p>{t('manualNotice')}</p>
        <form onSubmit={event => {
          event.preventDefault();
          if (!valid) return;
          const now = Date.now();
          const snapshot: ManualSnapshot = { group, remaining: Number(remaining), confidence, observedAt: new Date(now).toISOString() };
          setNowMs(now);
          setSnapshots(old => [snapshot, ...old.map(s => ({ ...s, group: s.group.filter(id => !group.includes(id)) }))
            .filter(s => s.group.length)]);
          setRemaining('');
          setGroup([]);
        }}>
          <fieldset>
            <legend>{t('pool')}</legend>
            {choices.map((choice, index) => <label key={choice.id}>
              <input type="checkbox" checked={group.includes(choice.id)}
                onChange={e => setGroup(e.target.checked ? [...group, choice.id] : group.filter(id => id !== choice.id))} />
              #{index + 1} · {choice.model} · {choice.protocol}
            </label>)}
          </fieldset>
          <label>{t('remaining')}<input type="number" min="0" max="100" step="any" required value={remaining}
            onChange={e => setRemaining(e.target.value)} /></label>
          <label>{t('confidence')}<select value={confidence} onChange={e => setConfidence(Number(e.target.value))}>
            {[0.3, 0.7, 1].map(value => <option key={value} value={value}>{value}</option>)}
          </select></label>
          <button type="submit" disabled={!valid}>{t('save')}</button>
          {!!snapshots.length && <button type="button" onClick={() => setSnapshots([])}>{t('clear')}</button>}
        </form>
      </details>
    </>}
  </section>;
}
