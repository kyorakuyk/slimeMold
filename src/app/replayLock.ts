let replayLocked = false;

export function setReplayLocked(locked: boolean): void {
  replayLocked = locked;
}

export function isReplayLocked(): boolean {
  return replayLocked;
}
