import { describe, expect, it } from 'vitest';
import { evaluateBenchmarkLedger } from './benchmarkIntake';
import { makeSyntheticLedger } from './benchmarkIntakeFixture';

const digest = (n: number) => n.toString(16).padStart(64, '0');

describe('Scenario C evidence intake', () => {
  it('returns a sanitized, synthetic descriptive comparison', () => {
    const ledger = makeSyntheticLedger();
    const report = evaluateBenchmarkLedger(ledger);
    expect(report).toMatchObject({
      kind: 'synthetic', status: 'comparison-ready', missing: [], caseCount: 1, provided: 4,
      attestation: 'unverified-by-this-tool', effects: {
        acceptanceGainVsB: 1, acceptanceGapVsA: 0, strongCallsReductionVsA: 0.5,
        pairedVsA: { bothAccepted: 1, cOnly: 0, otherOnly: 0, bothRejected: 0 },
        pairedVsB: { bothAccepted: 0, cOnly: 1, otherOnly: 0, bothRejected: 0 },
        meetsPointThresholds: true, statisticalConclusion: 'not-evaluated',
      },
    });
    if (!report.metrics) throw new Error('missing metrics');
    expect(report.metrics[0].cashUsd).toBe(0.2);
    expect(report.metrics[1].cashUsd).toBeNull();
    expect(report.metrics[0].quota).toEqual([{ poolNumber: 1, windowNumber: 1, observedCases: 0, consumedPercentagePoints: null }]);
    expect(report.metrics[1].quota).toEqual([{ poolNumber: 1, windowNumber: 1, observedCases: 1, consumedPercentagePoints: 1 }]);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toMatch(/formatting-fixture|example-cash|pool-example|rolling-example|a{40}|evidenceIds/);
  });

  it('never computes a favorable comparison from selected completed arms', () => {
    const ledger = makeSyntheticLedger();
    ledger.run.trials = ledger.run.trials.filter(t => t.arm === 'C');
    expect(evaluateBenchmarkLedger(ledger)).toMatchObject({
      status: 'incomplete', metrics: null, effects: null, missing: [
        { caseNumber: 1, arm: 'A' }, { caseNumber: 1, arm: 'B' }, { caseNumber: 1, arm: 'D' },
      ],
    });
    ledger.run.trials = [];
    expect(evaluateBenchmarkLedger(ledger).missing).toHaveLength(4);
  });

  it('rejects unapproved pair tiers, changed blind baseline/verifier, duplicate arms or reuse', () => {
    const attempt = makeSyntheticLedger();
    attempt.run.trials[0].baseline = 'b'.repeat(40);
    expect(() => evaluateBenchmarkLedger(attempt)).toThrow('.baseline');

    const changed = makeSyntheticLedger();
    changed.run.trials[3].verifierDigest = digest(333);
    expect(() => evaluateBenchmarkLedger(changed)).toThrow('.baseline');

    const duplicates = makeSyntheticLedger();
    duplicates.run.trials.push(duplicates.run.trials[0]);
    expect(() => evaluateBenchmarkLedger(duplicates)).toThrow();

    const recycled = makeSyntheticLedger();
    recycled.run.trials[2].isolationDigest = recycled.run.trials[0].isolationDigest;
    expect(() => evaluateBenchmarkLedger(recycled)).toThrow('.isolationDigest');

    const unapproved = makeSyntheticLedger();
    unapproved.run.trials[3].calls[0].channelId = 'not-approved';
    expect(() => evaluateBenchmarkLedger(unapproved)).toThrow('.pair');
  });

  it('rejects invalid strategy even if ledger is partial', () => {
    const c = makeSyntheticLedger();
    c.run.trials = [c.run.trials[2]];
    c.run.trials[0].calls.reverse();
    expect(() => evaluateBenchmarkLedger(c)).toThrow('.strategy');

    const d = makeSyntheticLedger();
    const wrong = d.run.trials[3].calls[0];
    d.run.trials[3].calls = [{ ...wrong, routeEvidenceId: '' }];
    expect(() => evaluateBenchmarkLedger(d)).toThrow('.routeEvidenceId');
  });

  it('does not convert synthetic into observed or attest authorization digests', () => {
    const original = makeSyntheticLedger();
    const manifest = { ...original.manifest, kind: 'observed' };
    expect(() => evaluateBenchmarkLedger({ ...original, manifest })).toThrow();
    expect(() => evaluateBenchmarkLedger({ manifest, run: { ...original.run, kind: 'observed' } })).toThrow();
    expect(evaluateBenchmarkLedger({
      manifest, run: { ...original.run, kind: 'observed', authorizationDigest: digest(109) },
    })).toMatchObject({ kind: 'observed', attestation: 'unverified-by-this-tool' });
  });

  it('reports malformed fields without disclosing input values', () => {
    const ledger = makeSyntheticLedger();
    const row = ledger.run.trials[0];
    const bad = { ...ledger, run: { ...ledger.run, trials: [{ ...row, apiKey: 'private-secret' }] } };
    expect(() => evaluateBenchmarkLedger(bad)).toThrow(/^Invalid Scenario C evidence at run\.trials\[1\]$/);
    const invalidMetric = makeSyntheticLedger();
    invalidMetric.run.trials[0].calls[0].cachedInputTokens = 101;
    expect(() => evaluateBenchmarkLedger(invalidMetric)).toThrow('.cachedInputTokens');
  });

  it('reports shared meter data as unknown until every case has an explicit reading for it', () => {
    const ledger = makeSyntheticLedger();
    const alternate = makeSyntheticLedger();
    const id = 'different-fixture';
    const briefDigest = digest(220);
    ledger.manifest.cases.push({ ...alternate.manifest.cases[0], taskId: id, briefDigest });
    for (const [i, trial] of alternate.run.trials.entries()) {
      ledger.run.trials.push({
        ...trial, taskId: id, briefDigest, isolationDigest: digest(230 + i), evidenceId: digest(240 + i),
        executionDigest: digest(250 + i), quota: null,
        calls: trial.calls.map((c, j) => ({ ...c, callId: digest(260 + 10 * i + j),
          ...(trial.arm === 'D' ? { routeEvidenceId: digest(310) } : {}) })),
      });
    }
    const report = evaluateBenchmarkLedger(ledger);
    expect(report.metrics?.[2].quota[0]).toEqual({
      poolNumber: 1, windowNumber: 1, observedCases: 1, consumedPercentagePoints: null,
    });
    expect(report.metrics?.[2].quotaRowsWithMeasurements).toBe(1);
    expect(report.status).toBe('comparison-ready');
  });
});
