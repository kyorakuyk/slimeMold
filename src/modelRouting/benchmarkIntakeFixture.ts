/** Fictional task and values, never an empirical trial. Runbook: SCENARIO_C.md. */
import type { Arm, CallObservation } from './benchmark';

const digest = (n: number) => n.toString(16).padStart(64, '0');
const protocol = digest(1);
const baseline = 'a'.repeat(40);
const brief = digest(40);
const verifier = digest(41);
export function makeSyntheticLedger() {
  const manifest = {
    version: 1, kind: 'synthetic', protocolDigest: protocol, reviewDigest: digest(2),
    criteria: { minCases: 1, minAcceptanceGainVsB: 0.2, maxAcceptanceGapVsA: 0.1, minStrongCallsReductionVsA: 0.5 },
    cases: [{ taskId: 'formatting-fixture', baseline, briefDigest: brief, verifierDigest: verifier }],
    models: [
      { modelId: 'strong', channelId: 'example-cash', tier: 'strong', availableTo: ['A', 'C', 'D'] },
      { modelId: 'economy', channelId: 'example-subscription', tier: 'economy', availableTo: ['B', 'C', 'D'] },
    ],
  };
  const call = (n: number, tier: CallObservation['tier'], role: CallObservation['role'] = 'implementation') => ({
    callId: digest(n), modelId: tier, channelId: tier === 'strong' ? 'example-cash' : 'example-subscription',
    tier, role, inputTokens: 100, outputTokens: 30, cachedInputTokens: null, contextReadBytes: 240,
    cashUsd: tier === 'strong' ? 0.1 : null, slotReused: false, contextReused: false,
  });
  const trial = (arm: Arm, i: number, calls: CallObservation[]) => ({
    taskId: 'formatting-fixture', arm, baseline, briefDigest: brief, verifierDigest: verifier,
    executionDigest: digest(60 + i), isolationDigest: digest(70 + i), evidenceId: digest(80 + i),
    accepted: arm !== 'B', firstPass: arm !== 'B', reworks: 0, humanMs: null, elapsedMs: 1500,
    calls, quota: arm === 'B' || arm === 'C'
      ? [{ pool: 'pool-example', window: 'rolling-example', consumed: 1, source: 'manual-attributed', evidenceDigest: digest(90 + i) }]
      : null,
  });
  return {
    manifest, run: {
      kind: 'synthetic', protocolDigest: protocol,
      trials: [
        trial('A', 0, [call(10, 'strong'), call(11, 'strong')]),
        trial('B', 1, [call(12, 'economy')]),
        trial('C', 2, [call(13, 'strong', 'contract'), call(14, 'economy')]),
        trial('D', 3, [{ ...call(15, 'economy'), routeEvidenceId: digest(101) }]),
      ],
    },
  };
}
