import type { EvidenceRecord } from '../dev/evidence';
import type { Decision } from '../projectControl/types';
import type { Attempt, Contract, ExecutionSnapshot, Reply } from '../steward/host';

/** The Rust host owns approvals, records and worktree identities. This projection
 * never accepts a model summary as proof or grants write / merge privileges. */
export type ChangeSetPhase =
  | 'proposed' | 'locked' | 'working' | 'integrating' | 'blocked'
  | 'review' | 'approved' | 'merged' | 'archived' | 'stale';

export type Inspection = Pick<Reply, 'manifest' | 'head'>;
export type ContractIdentity = Omit<Contract, 'status'>;
export type Binding = Pick<Attempt, 'snapshot' | 'worktree' | 'targetIdentity' | 'leases'>;
export interface Proposal {
  projectId: string;
  sessionId: string;
  issueId: string;
  /** Provenance for the two independent investigations, not their full prompts. */
  sourceTurns: { threadId: string; turnId: string }[];
  contract: ContractIdentity;
  ownershipVersion: number;
}

export interface BranchProof {
  snapshot: ExecutionSnapshot;
  worktree: string;
  targetIdentity: string;
  writtenFiles: Record<string, string>;
  suitePath: string;
  suiteHash: string;
  isolation: 'host-file' | 'external-worktree' | 'sandbox';
  /** Missing read visibility must never be rendered as "no cross-boundary reads". */
  sourceAccess: 'verified' | 'unverified' | 'temporary';
  readFiles: string[] | null;
  transientReadDecisionId?: string;
  result: EvidenceRecord;
}

/** Records are supplied by the host journal, never from an agent-authored DTO.
 * M2 native attempt IDs are opaque: their bindings live on BranchProof.snapshot,
 * not in the unrelated legacy Worker lineage inside EvidenceRecord. */
export interface DeliveryRun {
  id: string;
  projectId: string;
  changeSetId: string;
  revision: number;
  candidateCommit: string;
  candidateWorktree: string;
  /** Digest of the suite from the immutable contract commit. */
  contractSuiteHash: string;
  /** Content ID of a separately authenticated independent verifier report.
   * Receipt IDs supplied by a candidate are never accepted without host proof. */
  regressionReceiptId?: string;
  branches: { fake: BranchProof; real: BranchProof };
  checks: {
    diff: EvidenceRecord;
    stubsRemoved: EvidenceRecord;
    integration: EvidenceRecord;
    typecheck: EvidenceRecord;
    regression: EvidenceRecord;
  };
}

export interface MergeReceipt {
  id: string;
  projectId: string;
  changeSetId: string;
  revision: number;
  decisionId: string;
  runId: string;
  baseCommit: string;
  candidateCommit: string;
  mergedCommit: string;
}

export interface ChangeSet {
  phase: ChangeSetPhase;
  proposal: Proposal;
  contractDecision?: Decision;
  bindings?: [Binding, Binding];
  runs: DeliveryRun[];
  failedChecks: string[];
  mergeDecision?: Decision;
  receipt?: MergeReceipt;
  staleReason?: string;
  archiveReason?: string;
}

export type Action =
  | { type: 'lock'; decision: Decision; humanId: string }
  | { type: 'start'; inspection: Inspection }
  | { type: 'integrate'; inspection: Inspection }
  | { type: 'verify'; inspection: Inspection; run: DeliveryRun }
  | { type: 'approve'; inspection: Inspection; decision: Decision; humanId: string }
  /** The inspection is the pre-merge CAS check persisted with the host receipt. */
  | { type: 'recordMerge'; inspection: Inspection; receipt: MergeReceipt }
  | { type: 'archive'; reason: string }
  | { type: 'inspect'; inspection: Inspection };

