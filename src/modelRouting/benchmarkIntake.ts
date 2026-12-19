import { summarizeBenchmark, type Arm, type CallObservation, type Trial } from './benchmark';

type Fields = Record<string, unknown>;
const arms: readonly Arm[] = ['A', 'B', 'C', 'D'];
const aliases = /^[a-z][a-z0-9-]{0,31}$/;
const sha256 = /^[0-9a-f]{64}$/;
const commitHash = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const unit = (n: number) => n >= 0 && n <= 1;
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const percent = (n: number) => n >= 0 && n <= 100;

function invalid(path: string): never {
  // Paths contain fixed field names and ordinals only. Never print input values.
  throw new RangeError('Invalid Scenario C evidence at ' + path);
}
function fields(value: unknown, path: string, keys: readonly string[], optional: readonly string[] = []): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(path);
  const o = value as Fields;
  if (keys.some(key => !Object.prototype.hasOwnProperty.call(o, key)) || Object.keys(o).some(key => !keys.includes(key) && !optional.includes(key))) {
    return invalid(path);
  }
  return o;
}
function pattern(value: unknown, at: string, regex: RegExp) {
  return typeof value === 'string' && regex.test(value) ? value : invalid(at);
}
function choice<T>(value: unknown, path: string, options: readonly T[]) {
  return options.some(v => v === value) ? value as T : invalid(path);
}
function numeric(value: unknown, path: string, predicate: (v: number) => boolean = n => n >= 0) {
  return typeof value === 'number' && Number.isFinite(value) && predicate(value) ? value : invalid(path);
}
function bool(value: unknown, at: string) {
  return typeof value === 'boolean' ? value : invalid(at);
}
function nullable<T>(value: unknown, load: (v: unknown) => T) {
  return value === null ? null : load(value);
}
function list(value: unknown, at: string, min: number, max: number) {
  return Array.isArray(value) && value.length >= min && value.length <= max ? value : invalid(at);
}
function pathAt(prefix: string, i: number) { return prefix + '[' + (i + 1) + ']'; }

const manifestKeys = ['version', 'kind', 'protocolDigest', 'reviewDigest', 'criteria', 'models', 'cases'] as const;
const criteriaKeys = ['minCases', 'minAcceptanceGainVsB', 'maxAcceptanceGapVsA', 'minStrongCallsReductionVsA'] as const;
const caseKeys = ['taskId', 'baseline', 'briefDigest', 'verifierDigest'] as const;
const modelKeys = ['modelId', 'channelId', 'tier', 'availableTo'] as const;
const trialKeys = ['taskId', 'arm', 'baseline', 'briefDigest', 'verifierDigest', 'executionDigest',
  'isolationDigest', 'evidenceId', 'accepted', 'firstPass', 'reworks', 'humanMs', 'elapsedMs', 'calls', 'quota'] as const;
const usageKeys = ['callId', 'modelId', 'channelId', 'role', 'tier', 'inputTokens', 'outputTokens', 'cachedInputTokens',
  'contextReadBytes', 'cashUsd', 'slotReused', 'contextReused'] as const;
const quotaKeys = ['pool', 'window', 'consumed', 'source', 'evidenceDigest'] as const;

interface BenchmarkCase {
  taskId: string;
  baseline: string;
  briefDigest: string;
  verifierDigest: string;
}
interface CatalogEntry {
  modelId: string;
  channelId: string;
  tier: CallObservation['tier'];
  availableTo: readonly Arm[];
}
function loadManifest(value: unknown) {
  const m = fields(value, 'manifest', manifestKeys);
  choice(m.version, 'manifest.version', [1] as const);
  const kind = choice(m.kind, 'manifest.kind', ['synthetic', 'observed'] as const);
  const protocol = pattern(m.protocolDigest, 'manifest.protocolDigest', sha256);
  const review = pattern(m.reviewDigest, 'manifest.reviewDigest', sha256);
  if (review === protocol) invalid('manifest.reviewDigest');
  const c = fields(m.criteria, 'manifest.criteria', criteriaKeys);
  const criteria = {
    minCases: numeric(c.minCases, 'manifest.criteria.minCases', n => count(n) && n > 0),
    minAcceptanceGainVsB: numeric(c.minAcceptanceGainVsB, 'manifest.criteria.minAcceptanceGainVsB', unit),
    maxAcceptanceGapVsA: numeric(c.maxAcceptanceGapVsA, 'manifest.criteria.maxAcceptanceGapVsA', unit),
    minStrongCallsReductionVsA: numeric(c.minStrongCallsReductionVsA, 'manifest.criteria.minStrongCallsReductionVsA', unit),
  };
  const cases: BenchmarkCase[] = list(m.cases, 'manifest.cases', criteria.minCases, 200).map((raw, i) => {
    const at = pathAt('manifest.cases', i);
    const e = fields(raw, at, caseKeys);
    return {
      taskId: pattern(e.taskId, at + '.taskId', aliases), baseline: pattern(e.baseline, at + '.baseline', commitHash),
      briefDigest: pattern(e.briefDigest, at + '.briefDigest', sha256),
      verifierDigest: pattern(e.verifierDigest, at + '.verifierDigest', sha256),
    };
  });
  const models: CatalogEntry[] = list(m.models, 'manifest.models', 2, 64).map((raw, i) => {
    const at = pathAt('manifest.models', i);
    const e = fields(raw, at, modelKeys);
    const availableTo = list(e.availableTo, at + '.availableTo', 1, 4).map(v => choice(v, at + '.availableTo', arms));
    if (new Set(availableTo).size !== availableTo.length) invalid(at + '.availableTo');
    const tier = choice(e.tier, at + '.tier', ['strong', 'economy'] as const);
    if ((tier === 'strong' && availableTo.includes('B')) || (tier === 'economy' && availableTo.includes('A'))) {
      invalid(at + '.availableTo');
    }
    return {
      modelId: pattern(e.modelId, at + '.modelId', aliases), channelId: pattern(e.channelId, at + '.channelId', aliases),
      tier, availableTo,
    };
  });
  if (new Set(cases.map(e => e.taskId)).size !== cases.length ||
      new Set(cases.map(e => JSON.stringify([e.baseline, e.briefDigest, e.verifierDigest]))).size !== cases.length) {
    invalid('manifest.cases');
  }
  if (new Set(models.map(e => JSON.stringify([e.modelId, e.channelId]))).size !== models.length ||
    arms.some(arm => !models.some(e => e.availableTo.includes(arm))) ||
    ['strong', 'economy'].some(tier => !models.some(e => e.tier === tier && e.availableTo.includes('C')))) {
    invalid('manifest.models');
  }
  return { kind, protocol, criteria, cases, models };
}

function loadCalls(value: unknown, at: string, arm: Arm, models: readonly CatalogEntry[]): CallObservation[] {
  return list(value, at, 1, 200).map((entry, i) => {
    const location = pathAt(at, i);
    const o = fields(entry, location, usageKeys, arm === 'D' ? ['routeEvidenceId'] : []);
    const tier = choice(o.tier, location + '.tier', ['strong', 'economy'] as const);
    const modelId = pattern(o.modelId, location + '.modelId', aliases);
    const channelId = pattern(o.channelId, location + '.channelId', aliases);
    const role = choice(o.role, location + '.role', ['contract', 'implementation', 'other'] as const);
    if (!models.some(e => e.modelId === modelId && e.channelId === channelId && e.tier === tier && e.availableTo.includes(arm)) ||
      ((arm === 'A' || arm === 'B') && role === 'contract')) invalid(location + '.pair');
    // Reject unknown fields rather than carrying through payloads/keys.
    return {
      callId: pattern(o.callId, location + '.callId', sha256),
      ...(arm === 'D' ? { routeEvidenceId: pattern(o.routeEvidenceId, location + '.routeEvidenceId', sha256) } : {}),
      role, tier, modelId, channelId,
      inputTokens: nullable(o.inputTokens, v => numeric(v, location + '.inputTokens', count)),
      outputTokens: nullable(o.outputTokens, v => numeric(v, location + '.outputTokens', count)),
      cachedInputTokens: nullable(o.cachedInputTokens, v => numeric(v, location + '.cachedInputTokens', count)),
      contextReadBytes: nullable(o.contextReadBytes, v => numeric(v, location + '.contextReadBytes', count)),
      cashUsd: nullable(o.cashUsd, v => numeric(v, location + '.cashUsd')),
      slotReused: nullable(o.slotReused, v => bool(v, location + '.slotReused')),
      contextReused: nullable(o.contextReused, v => bool(v, location + '.contextReused')),
    };
  });
}

function loadQuota(value: unknown, at: string) {
  return nullable(value, v => list(v, at, 0, 64).map((raw, i) => {
    const location = pathAt(at, i);
    const o = fields(raw, location, quotaKeys);
    // Unknown/estimated account consumption is not a measured percentage.
    choice(o.source, location + '.source', ['official', 'manual-attributed'] as const);
    pattern(o.evidenceDigest, location + '.evidenceDigest', sha256);
    return {
      pool: pattern(o.pool, location + '.pool', aliases), window: pattern(o.window, location + '.window', aliases),
      consumed: numeric(o.consumed, location + '.consumed', percent),
    };
  }));
}

export function evaluateBenchmarkLedger(input: unknown) {
  const envelope = fields(input, 'ledger', ['manifest', 'run']);
  const manifest = loadManifest(envelope.manifest);
  const runType = ['kind', 'protocolDigest', 'trials'] as const;
  const run = fields(envelope.run, 'run', manifest.kind === 'observed' ? [...runType, 'authorizationDigest'] : runType);
  if (run.kind !== manifest.kind || run.protocolDigest !== manifest.protocol) invalid('run.provenance');
  if (manifest.kind === 'observed') {
    const grant = pattern(run.authorizationDigest, 'run.authorizationDigest', sha256);
    if (grant === manifest.protocol) invalid('run.authorizationDigest');
  }
  const caseIndex = new Map(manifest.cases.map((t, i) => [t.taskId, i]));
  const rows = new Map<number, Map<Arm, Trial>>();
  const digests = new Set<string>();
  const callIds = new Set<string>();
  const routes = new Set<string>();
  const rowCount = list(run.trials, 'run.trials', 0, manifest.cases.length * 4);
  for (const [i, raw] of rowCount.entries()) {
    const at = pathAt('run.trials', i);
    const row = fields(raw, at, trialKeys);
    const taskId = pattern(row.taskId, at + '.taskId', aliases);
    const caseNo = caseIndex.get(taskId);
    if (caseNo === undefined) return invalid(at + '.taskId');
    const baseline = manifest.cases[caseNo];
    if (row.baseline !== baseline.baseline || row.briefDigest !== baseline.briefDigest ||
        row.verifierDigest !== baseline.verifierDigest) invalid(at + '.baseline');
    const arm = choice(row.arm, at + '.arm', arms);
    const byArm = rows.get(caseNo) ?? new Map<Arm, Trial>();
    if (byArm.has(arm)) invalid(at + '.arm');
    for (const key of ['executionDigest', 'isolationDigest', 'evidenceId'] as const) {
      const id = pattern(row[key], at + '.' + key, sha256);
      if (digests.has(id)) invalid(at + '.' + key);
      digests.add(id);
    }
    const calls = loadCalls(row.calls, at + '.calls', arm, manifest.models);
    for (const call of calls) {
      if (callIds.has(call.callId)) invalid(at + '.calls.callId');
      callIds.add(call.callId);
      if (call.routeEvidenceId) {
        if (routes.has(call.routeEvidenceId)) invalid(at + '.calls.routeEvidenceId');
        routes.add(call.routeEvidenceId);
      }
    }
    const trial: Trial = {
      kind: manifest.kind, taskId, baseline: baseline.baseline, arm, evidenceId: row.evidenceId as string,
      accepted: bool(row.accepted, at + '.accepted'), firstPass: bool(row.firstPass, at + '.firstPass'),
      reworks: numeric(row.reworks, at + '.reworks', count),
      humanMs: nullable(row.humanMs, value => numeric(value, at + '.humanMs')),
      elapsedMs: numeric(row.elapsedMs, at + '.elapsedMs'), calls, quota: loadQuota(row.quota, at + '.quota'),
    };
    // Partial ledgers must not wait for a fourth arm to detect a malformed trial.
    // Trial-specific checks mirror invariants not expressible by the schema.
    if (trial.firstPass && (!trial.accepted || trial.reworks !== 0)) invalid(at + '.firstPass');
    const firstImplementation = calls.findIndex(c => c.role === 'implementation');
    const contract = calls.findIndex(c => c.role === 'contract' && c.tier === 'strong');
    if (firstImplementation < 0 ||
      (arm === 'C' && (contract < 0 || contract >= firstImplementation ||
        calls.some(c => c.role === 'implementation' && c.tier !== 'economy')))) invalid(at + '.strategy');
    if (calls.some(c => c.inputTokens !== null && c.cachedInputTokens !== null && c.cachedInputTokens > c.inputTokens)) {
      invalid(at + '.calls.cachedInputTokens');
    }
    const meters = trial.quota ?? [];
    if (new Set(meters.map(q => JSON.stringify([q.pool, q.window]))).size !== meters.length) invalid(at + '.quota');
    rows.set(caseNo, byArm.set(arm, trial));
  }
  const missing = manifest.cases.flatMap((_, i) => arms.filter(arm => !rows.get(i)?.has(arm))
    .map(arm => ({ caseNumber: i + 1, arm })));
  const shared = {
    kind: manifest.kind, caseCount: manifest.cases.length, provided: rowCount.length, missing,
    attestation: 'unverified-by-this-tool' as const, criteria: manifest.criteria,
  };
  if (missing.length) return { ...shared, status: 'incomplete' as const, metrics: null, effects: null };
  const summary = summarizeBenchmark([...rows.values()].flatMap(byArm => [...byArm.values()]));
  // Never export raw trial IDs, notes, paths, hashes, model names or account identifiers.
  // Meter names are operator-selected aliases and removed from portable output too.
  const trials = [...rows.values()].flatMap(byArm => [...byArm.values()]);
  const slots = new Map<string, { poolNumber: number; windowNumber: number }>();
  const poolOrder = new Map<string, number>();
  const trialByOrder = trials.sort((x, y) => caseIndex.get(x.taskId)! - caseIndex.get(y.taskId)! ||
    arms.indexOf(x.arm) - arms.indexOf(y.arm));
  const meterKey = (pool: string, window: string) => JSON.stringify([pool, window]);
  for (const trial of trialByOrder) for (const { pool, window } of trial.quota ?? []) {
    const poolNumber = poolOrder.get(pool) ?? poolOrder.size + 1;
    poolOrder.set(pool, poolNumber);
    const key = meterKey(pool, window);
    const windowNumber = 1 + [...slots.values()].filter(w => w.poolNumber === poolNumber).length;
    if (!slots.has(key)) slots.set(key, { poolNumber, windowNumber });
  }
  const metrics = summary.arms.map(({ evidenceIds: _evidenceIds, quota: _quota, ...rest }) => {
    const armRows = trials.filter(t => t.arm === rest.arm);
    return {
      ...rest, quotaRowsWithMeasurements: armRows.filter(t => !!t.quota?.length).length,
      quota: [...slots].map(([key, slot]) => {
        const readings = armRows.map(t => t.quota?.find(q => meterKey(q.pool, q.window) === key)?.consumed);
        const observed = readings.filter((n): n is number => n !== undefined);
        return {
          ...slot, observedCases: observed.length,
          consumedPercentagePoints: observed.length === armRows.length
            ? observed.reduce((sum, n) => sum + n, 0) : null,
        };
      }),
    };
  });
  const [a, b, c] = metrics;
  const pairedWithC = (other: Arm) => {
    const counts = { bothAccepted: 0, cOnly: 0, otherOnly: 0, bothRejected: 0 };
    for (const byArm of rows.values()) {
      const cAccepted = byArm.get('C')!.accepted;
      const otherAccepted = byArm.get(other)!.accepted;
      if (cAccepted && otherAccepted) counts.bothAccepted++;
      else if (cAccepted) counts.cOnly++;
      else if (otherAccepted) counts.otherOnly++;
      else counts.bothRejected++;
    }
    return counts;
  };
  const acceptanceGainVsB = c.acceptanceRate - b.acceptanceRate;
  const acceptanceGapVsA = a.acceptanceRate - c.acceptanceRate;
  const reduction = a.strongCalls > 0 ? 1 - c.strongCalls / a.strongCalls : null;
  // Small decimal roundoff should not change pre-registered thresholds at equality.
  const within = 1e-12;
  const meetsPointThresholds = acceptanceGainVsB + within >= manifest.criteria.minAcceptanceGainVsB &&
    acceptanceGapVsA - within <= manifest.criteria.maxAcceptanceGapVsA &&
    reduction !== null && reduction + within >= manifest.criteria.minStrongCallsReductionVsA;
  return {
    ...shared, status: 'comparison-ready' as const, metrics,
    effects: {
      acceptanceGainVsB, acceptanceGapVsA, strongCallsReductionVsA: reduction,
      pairedVsA: pairedWithC('A'), pairedVsB: pairedWithC('B'),
      meetsPointThresholds, statisticalConclusion: 'not-evaluated' as const,
    },
  };
}
