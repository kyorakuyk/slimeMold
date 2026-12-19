import { Fragment, useId, useState } from 'react';
import { useT } from '../i18n/useT';
import type { ObservedChange } from './observeChangeSet';
import './observationGraph.css';

/** Selecting a steward changes the local lens only: no project mutation, host
 * reads or worker dispatch. Never infer token usage from a digest or leases. */
export default function ObservationGraph({ graph }: { graph: ObservedChange }) {
  const t = useT('changeset');
  const panel = useId();
  const [picked, pick] = useState('');
  const { nodes, proposal, receipt } = graph;
  const { contract: c } = proposal;
  const { attempt, steward, proof } = nodes.find(n => n.attempt.snapshot.attemptId === picked) ?? nodes[0];
  const { snapshot: s } = attempt;
  const { assignment } = steward;

  return <figure className="cs-observation" aria-label={t('graph')}>
    <figcaption>
      <strong>{t('graph')}</strong> · {t('manifest')} r{graph.revision}
      <small>{t('projection')}</small>
    </figcaption>
    <div className="cs-contour">
      <div className="cs-pair">
        {nodes.map(({ attempt: a, role, steward: node, proof: diff }) => (
          <button type="button" key={a.snapshot.attemptId} className="cs-node"
            aria-pressed={steward.id === node.id} aria-controls={panel}
            onClick={() => pick(a.snapshot.attemptId)}>
            <small>{t(role)}</small>
            <strong>{node.id}</strong>
            <span>{node.responsibility}</span>
            <small>{t('leases')} · {a.leases.length}</small>
            {diff && <small>{t('diff')} · {diff.diffBytes} B</small>}
          </button>
        ))}
        <svg className="cs-edge" viewBox="0 0 80 48" aria-hidden="true" focusable="false">
          <path d="M0 12 C42 12 38 36 77 36 M68 29 L77 36 68 43" />
        </svg>
      </div>
      <div className="cs-contract">{t('dependency')} · {c.need.file} @ {c.need.version}</div>
    </div>
    <section id={panel} aria-label={t('lens')}>
      <strong>{t('lens')} · {steward.id}</strong>
      <dl>
        <dt>{t('assignment')}</dt><dd>{t(assignment.kind)} · {[
          'userId' in assignment && assignment.userId, 'profileId' in assignment && assignment.profileId,
        ].filter(Boolean).join(' / ')}</dd>
        <dt>{t('leases')}</dt><dd>{attempt.leases.join(', ')}</dd>
        <dt>{t('reads')}</dt><dd>{attempt.readFiles.join(', ') || t('unrecorded')}</dd>
        <dt>{t('writes')}</dt><dd>{Object.keys(attempt.writtenFiles).join(', ') || t('unrecorded')}</dd>
        <dt>{t('cross')}</dt><dd>{t('unverified')}</dd>
        <dt>{t('cache')}</dt><dd>{t('unknown')}</dd>
        <dt>{t('tokens')}</dt><dd>{t('noBreakdown')}</dd>
      </dl>
      <details>
        <summary>{t('lineage')}</summary>
        <dl>
          <dt>{t('recordedSource')}</dt><dd>{proposal.sourceTurns.map(x => x.threadId + ' / ' + x.turnId).join(', ')}</dd>
          <dt>{t('task')}</dt><dd>{s.taskExecutionId}</dd>
          <dt>{t('attempt')}</dt><dd>{s.attemptId}</dd>
          <dt>{t('tree')}</dt><dd>{attempt.worktree}</dd>
          <dt>{t('sourceCommit')}</dt><dd>{s.sourceCommit}</dd>
          <dt>{t('policy')}</dt><dd>{s.policyVersion}</dd>
          <dt>{t('ownership')}</dt><dd>{s.ownershipVersion}</dd>
          <dt>{t('context')}</dt><dd>{s.contextDigest}</dd>
        </dl>
        <small>{t('digestScope')}</small>
      </details>
      {proof && receipt ? <details>
        <summary>{t('diff')} · {proof.diffBytes} B</summary>
        <small>{t('receipt')}</small>
        <dl>
          <dt>{t('receiptId')}</dt><dd>{receipt.id}</dd>
          <dt>{t('command')}</dt><dd>{proof.command}</dd>
          <dt>{t('diffHash')}</dt><dd>{proof.diffHash}</dd>
          <dt>{t('suite')}</dt><dd>{c.need.conformanceTest} · {receipt.observation.suiteHash}</dd>
          {Object.entries(proof.observedFiles).map(([file, hash]) => (
            <Fragment key={file}><dt>{file}</dt><dd>{hash}</dd></Fragment>
          ))}
        </dl>
      </details> : <small>{t('noReceipt')}</small>}
    </section>
  </figure>;
}
