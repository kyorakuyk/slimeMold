import { afterEach, describe, expect, it } from 'vitest';
import { isReplayLocked, setReplayLocked } from './replayLock';

afterEach(() => setReplayLocked(false));

describe('replay write lock', () => {
  it('exposes a synchronous app-scoped replay lock without reading workflow state', () => {
    expect(isReplayLocked()).toBe(false);
    setReplayLocked(true);
    expect(isReplayLocked()).toBe(true);
    setReplayLocked(false);
    expect(isReplayLocked()).toBe(false);
  });
});
