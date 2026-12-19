import { GitBranch } from 'lucide-react';
import { useMemo } from 'react';
import { useT } from '../i18n/useT';
import type { ProjectTask } from '../projectControl/types';
import type { WorkerRunObservation } from './workerRunObservation';

export type GraphTask = Pick<ProjectTask, 'id' | 'dependsOn' | 'title'> & {
  status: ProjectTask['status'] | 'manual-ready' | 'manual-blocked' | 'manual-verified';
};

const stepX = 228;
const stepY = 91;
const width = 183;
const height = 67;

export function layoutWorkGraph(tasks: readonly Pick<GraphTask, 'id' | 'dependsOn'>[]) {
  const map = new Map(tasks.map((task) => [task.id, task]));
  const levels = new Map<string, number>();
  const waiting = new Set(map.keys());
  let progressed = true;
  let unresolved = false;
  while (waiting.size && progressed) {
    progressed = false;
    for (const id of waiting) {
      const deps = map.get(id)?.dependsOn ?? [];
      if (deps.some((dep) => !map.has(dep))) unresolved = true;
      if (deps.some((dep) => map.has(dep) && !levels.has(dep))) continue;
      const level = Math.max(-1, ...deps.map((dep) => levels.get(dep) ?? -1)) + 1;
      levels.set(id, level);
      waiting.delete(id);
      progressed = true;
    }
  }
  const columnCount = Math.max(0, ...levels.values()) + 1;
  const nextRow = new Map<number, number>();
  const points = new Map(tasks.map((task) => {
    const col = levels.get(task.id) ?? columnCount;
    const row = nextRow.get(col) ?? 0;
    nextRow.set(col, row + 1);
    return [task.id, { x: 16 + col * stepX, y: 16 + row * stepY }] as const;
  }));
  return { points, width: Math.max(1, columnCount + (waiting.size ? 1 : 0)) * stepX - 14,
    height: Math.max(1, ...nextRow.values()) * stepY + 8, irregular: unresolved || !!waiting.size };
}

export default function WorkGraph({ tasks, observations, selected, onSelect }: {
  tasks: GraphTask[]; observations?: ReadonlyMap<string, WorkerRunObservation>; selected?: string; onSelect: (id: string) => void;
}) {
  const t = useT('foyer');
  const layout = useMemo(() => layoutWorkGraph(tasks), [tasks]);
  return <>
    {layout.irregular && <p role="status">{t('desk.graphIncomplete')}</p>}
    <div className={`desk-graph-scroll${observations ? ' desk-run-graph' : ''}`} role="group" aria-label={t('desk.readOnlyGraph')}>
      <div className="desk-graph" style={{ width: layout.width, height: layout.height }}>
        <svg width={layout.width} height={layout.height} aria-hidden="true">
          {tasks.flatMap((target) => target.dependsOn.map((source) => {
            const a = layout.points.get(source);
            const b = layout.points.get(target.id);
            if (!a || !b) return null;
            const left = a.x + width, right = b.x;
            const ay = a.y + height / 2, by = b.y + height / 2;
            const bend = Math.max((right - left) / 2, 18);
            return <path key={`${source}/${target.id}`} className={selected === source || selected === target.id ? 'active' : ''}
              d={`M ${left} ${ay} C ${left + bend} ${ay} ${right - bend} ${by} ${right} ${by}`} />;
          }))}
        </svg>
        {tasks.map((task) => {
          const position = layout.points.get(task.id);
          if (!position) return null;
          const status = observations?.get(task.id)?.status ?? task.status;
          return <button type="button" key={task.id} className="desk-graph-node" data-status={status} aria-pressed={task.id === selected}
            title={task.title} style={{ left: position.x, top: position.y, width, height }} onClick={() => onSelect(task.id)}>
            <strong><GitBranch size={15} />{task.title}</strong><span>{t(`desk.status.${status}`)}</span>
          </button>;
        })}
      </div>
    </div>
  </>;
}
