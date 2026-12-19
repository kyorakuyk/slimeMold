import { describe, expect, it } from 'vitest';
import { startProjectSessionCommand } from '../projectControl/commands';
import { parseProjectControlSnapshot } from '../projectControl/persistence';
import { readManualPlan, readReview, readStrategy, saveManualPlan, saveReview, saveStrategy, verifyManualTask } from './projectBrief';

function setup() {
  const projectId = 'one';
  const sessionId = 'session';
  const now = '2026-12-14T00:00:00.000Z';
  const { snapshot } = startProjectSessionCommand({ projectId, sessionId, issueId: 'issue', now, goal: 'Build the foyer', projectName: 'SlimeMold' });
  const stamp = (id: string) => ({ projectId, sessionId, now, id });
  const strategy = { participation: 'collaborative', approach: 'spiral', criteria: 'Show dependencies' } as const;
  return { snapshot, stamp, strategy, sessionId };
}

describe('project desk manual lifecycle', () => {
  it('saves a strategy, enforces step dependencies, records evidence, and survives project roundtrip', () => {
    const { snapshot, stamp, strategy, sessionId } = setup();
    const baseline = saveStrategy(snapshot, stamp('strategy'), strategy);
    expect(saveStrategy(baseline, stamp('unused'), strategy)).toBe(baseline);
    const planned = saveManualPlan(baseline, stamp('plan'), 'strategy', 'Build\nVerify');
    expect(() => verifyManualTask(planned, stamp('not-yet'), 'plan', 1)).toThrow();
    expect(() => saveReview(planned, stamp('not-yet'), 'strategy', 'manual evidence')).toThrow();
    const first = verifyManualTask(planned, stamp('first'), 'plan', 0);
    expect(() => verifyManualTask(first, stamp('stale'), 'plan', 1)).toThrow();
    const done = verifyManualTask(first, stamp('second'), 'first', 1);
    const accepted = saveReview(done, stamp('review'), 'strategy', 'Browser: exact note path');
    const restored = parseProjectControlSnapshot(JSON.parse(JSON.stringify(accepted)));
    expect(readStrategy(restored, sessionId)?.value).toEqual(strategy);
    expect(readManualPlan(restored, sessionId)?.value.verified).toEqual([0, 1]);
    expect(readReview(restored, sessionId)?.value).toEqual({ strategyId: 'strategy', planId: 'second', evidence: 'Browser: exact note path' });
    expect(restored.sessions[0].status).toBe('clarifying');
    expect(restored.taskGraphs ?? []).toHaveLength(0);
  });

  it('never applies to a different project and invalidates sign-off if criteria or a plan change', () => {
    const { snapshot, stamp, strategy, sessionId } = setup();
    expect(() => saveStrategy(snapshot, { ...stamp('x'), projectId: 'two' }, strategy)).toThrow();
    const baseline = saveStrategy(snapshot, stamp('strategy'), strategy);
    expect(() => saveManualPlan(baseline, stamp('dup'), 'strategy', 'same\nsame')).toThrow();
    const planned = saveManualPlan(baseline, stamp('plan'), 'strategy', 'Verify');
    const done = verifyManualTask(planned, stamp('done'), 'plan', 0);
    const approved = saveReview(done, stamp('review'), 'strategy', 'Evidence');
    expect(readReview(saveManualPlan(approved, stamp('replacement'), 'strategy', 'Check again'), sessionId)).toBeUndefined();
    const changed = saveStrategy(approved, stamp('revised'), { ...strategy, criteria: 'Check keyboard access' });
    expect(readReview(changed, sessionId)).toBeUndefined();
    expect(readManualPlan(changed, sessionId)).toBeUndefined();
    expect(() => saveReview(changed, stamp('old'), 'strategy', 'Evidence')).toThrow();
  });
});
