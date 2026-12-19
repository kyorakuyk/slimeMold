/** Identity of one in-memory human intervention; never persists as action authority. */
export interface InterventionAddress {
  projectId: string | null;
  requestId: string;
  wfId: string;
  runId: number;
  nodeId: string;
}
