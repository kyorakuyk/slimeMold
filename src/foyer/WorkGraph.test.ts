import { describe, expect, it } from 'vitest';
import { layoutWorkGraph } from './WorkGraph';

describe('read-only work graph layout', () => {
  it('lays out production dependencies from left to right, regardless of input order', () => {
    const layout = layoutWorkGraph([{ id: 'c', dependsOn: ['b'] }, { id: 'a', dependsOn: [] }, { id: 'b', dependsOn: ['a'] }]);
    expect(layout.irregular).toBe(false);
    expect(layout.points.get('a')!.x).toBeLessThan(layout.points.get('b')!.x);
    expect(layout.points.get('b')!.x).toBeLessThan(layout.points.get('c')!.x);
  });
  it('retains every task with invalid dependencies without getting stuck', () => {
    const layout = layoutWorkGraph([{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }, { id: 'c', dependsOn: ['missing'] }]);
    expect(layout.irregular).toBe(true);
    expect(layout.points.size).toBe(3);
    expect(layout.points.get('a')!.y).not.toEqual(layout.points.get('b')!.y);
  });
});
