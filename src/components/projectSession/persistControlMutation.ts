import type { DomainEvent } from '../../domain/contracts';
import { recordProjectEvents } from '../../projectControl/eventBuffer';
import type { ProjectControlSnapshot } from '../../projectControl/types';
import { useWorkflowStore } from '../../store/workflowStore';

export async function persistControlMutation(
  projectId: string,
  snapshot: ProjectControlSnapshot,
  events: readonly DomainEvent[],
): Promise<void> {
  const store = useWorkflowStore.getState();
  if (store.projectId !== projectId) throw new Error('Project changed before saving');
  if (snapshot.sessions.some((session) => session.projectId !== projectId)
      || events.some((event) => event.streamId !== projectId)) throw new Error('Project control belongs to another project');
  recordProjectEvents(projectId, events);
  store.setProjectControl(snapshot);
  if (store.projectPath) await store.saveProject({ projectId, projectPath: store.projectPath });
}
