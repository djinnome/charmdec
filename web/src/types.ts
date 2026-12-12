import type {
  ClaimKind,
  ClaimRecord,
  ClaimStatus,
  EvidenceRecord,
  EvidenceStatus,
  Ledger,
  LedgerSummary,
  OptId,
  ToolClass,
} from "../../core/src/ledger.ts";

export type {
  ClaimKind,
  ClaimRecord,
  ClaimStatus,
  EvidenceRecord,
  EvidenceStatus,
  Ledger,
  LedgerSummary,
  OptId,
  ToolClass,
};

export type AnchorSpec =
  | { type: "span"; quote: string }
  | { type: "jsonpath"; path: string; expected?: string }
  | { type: "whole" };

export interface AnchorWitness {
  verified: boolean;
  reason?: string;
  startOffset?: number;
  endOffset?: number;
  resolvedPath?: string;
  matchedText?: string;
}

export interface ArtifactRecord {
  id: string;
  type: string;
  title: string;
  content: string;
  language?: string;
}

export interface EvidenceMeta {
  evidenceId: number;
  toolName: string;
  args: Record<string, unknown>;
  contentText: string;
  prettyText: string;
  contentHash: string;
  isJson: boolean;
  codeText?: string;
  runtime?: "mcp" | "quickjs" | "python-docker";
  artifacts?: ArtifactRecord[];
  createdAt: string;
}

export interface ClaimMeta {
  claimId: number;
  statement: string;
  reasoning?: string;
  anchor?: AnchorSpec;
  witness?: AnchorWitness;
  sourceIds?: string[];
  turnId?: string;
  createdAt: string;
}

export interface HydratedEvidence extends EvidenceRecord {
  label: string;
  meta: EvidenceMeta;
}

export interface HydratedClaim extends ClaimRecord {
  label: string;
  /** Flattened unique union of all claim IDs across `premiseGroups`. */
  premises: number[];
  meta: ClaimMeta;
}

export type RepairMode = "assisted" | "strict";

export interface Workspace {
  id: string;
  name: string;
  repairMode: RepairMode;
  maxRepairRounds: number;
  createdAt: string;
  updatedAt: string;
}

export interface MessageToolCallRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
  result?: string;
  evidenceId?: number;
  isError?: boolean;
  durationMs?: number;
}

export interface ChatMessageRecord {
  id: string;
  workspaceId: string;
  turnId: string;
  role: "user" | "assistant";
  content: string;
  toolCalls?: MessageToolCallRecord[];
  claimIds?: number[];
  scriptRunId?: string;
  createdAt: string;
}

export interface ScriptParamSpec {
  name: string;
  description: string;
  defaultValue?: string;
}

export interface ScriptRecord {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  params: ScriptParamSpec[];
  sourceTs: string;
  createdAt: string;
  updatedAt: string;
}

export interface ScriptRunRecord {
  id: string;
  workspaceId: string;
  scriptId?: string;
  sourceTs: string;
  params: Record<string, unknown>;
  status: "success" | "error";
  outputJson?: string;
  error?: string;
  evidenceIds: number[];
  claimIds: number[];
  durationMs: number;
  createdAt: string;
}

export type CanvasViewKind = "table" | "matrix" | "brief" | "chart";

export interface TableViewSpec {
  columns: Array<{ key: string; label: string; numeric?: boolean }>;
  rows: Array<{
    id?: string;
    cells: Record<string, string | number | boolean | null>;
    evidenceIds?: number[];
    claimIds?: number[];
    note?: string;
  }>;
}

export interface MatrixCellSpec {
  polarity: "supports" | "refutes" | "mixed" | "gap";
  summary: string;
  evidenceIds?: number[];
  claimIds?: number[];
}

export interface MatrixViewSpec {
  columns: string[];
  rows: Array<{
    label: string;
    subtitle?: string;
    cells: Record<string, MatrixCellSpec>;
  }>;
}

export interface BriefViewSpec {
  sections: Array<{
    heading: string;
    body: string;
    claimIds?: number[];
    evidenceIds?: number[];
  }>;
  gaps?: Array<{
    title: string;
    detail: string;
    evidenceId?: number;
  }>;
}

export interface ChartViewSpec {
  chartType: "bar" | "image";
  xLabel?: string;
  yLabel?: string;
  evidenceIds?: number[];
  claimIds?: number[];
  data?: Array<{
    label: string;
    value: number;
    group?: string;
    evidenceId?: number;
    claimId?: number;
  }>;
  imageDataUrl?: string;
}

export type CanvasViewSpec =
  | TableViewSpec
  | MatrixViewSpec
  | BriefViewSpec
  | ChartViewSpec;

export interface CanvasViewRecord {
  id: string;
  workspaceId: string;
  slug?: string;
  kind: CanvasViewKind;
  title: string;
  description?: string;
  spec: CanvasViewSpec;
  createdAt: string;
  updatedAt: string;
}

export type AnnotationTargetType = "evidence" | "claim" | "view" | "workspace";
export type AnnotationStance = "approved" | "disputed" | "note";

export interface UserAnnotationRecord {
  id: string;
  workspaceId: string;
  targetType: AnnotationTargetType;
  targetId: string;
  stance: AnnotationStance;
  body: string;
  status: "open" | "addressed";
  resolution?: string;
  createdAt: string;
  updatedAt: string;
}

export type PromotionTargetType = "evidence" | "claim" | "workspace";

export type JustificationNode =
  | {
      kind: "and" | "or";
      operatorLabel?: string;
      children: JustificationNode[];
    }
  | {
      kind: "claim";
      claimId?: number;
      label: string;
      resourceIri?: string;
      epistemic?: "declared" | "observed" | "derived" | "verified" | "inferred";
    }
  | {
      kind: "rule";
      id: string;
      label: string;
      formula?: string;
      description?: string;
      resourceIri?: string;
    };

export interface EigeniusProofSpec {
  proposition?: string;
  propositionIri?: string;
  queryClass?: string;
  verdictIri?: string;
  sentenceLayerId?: string;
  tree: JustificationNode;
}

export interface EigeniusPromotionRecord {
  id: string;
  workspaceId: string;
  targetType: PromotionTargetType;
  targetId: string;
  branch: string;
  layerId: string;
  resourceIri: string;
  taskId?: string;
  verdict?: string;
  notes?: string;
  proof?: EigeniusProofSpec;
  createdAt: string;
}

export interface WorkspaceSnapshot {
  workspace: Workspace;
  ledger: Ledger;
  summary: LedgerSummary;
  evidence: HydratedEvidence[];
  claims: HydratedClaim[];
  messages: ChatMessageRecord[];
  scripts: ScriptRecord[];
  scriptRuns: ScriptRunRecord[];
  views: CanvasViewRecord[];
  annotations: UserAnnotationRecord[];
  promotions: EigeniusPromotionRecord[];
  /** Read-only kernel snapshots imported from Eigenius (absent on older servers). */
  imports?: EigeniusImportRecord[];
}

export type EigeniusNodeRole =
  | "verdict"
  | "reasoning"
  | "justification"
  | "computation"
  | "dataset"
  | "literature"
  | "conclusion"
  | "resource";

export interface EigeniusImportNode {
  iri: string;
  found: boolean;
  shortName?: string;
  description?: string;
  types: string[];
  role: EigeniusNodeRole;
  verdict?: string;
  kernelVerdict?: string;
  verdictSource?: "institution-verdict" | "grounds-judgement" | "proof-judgement";
  verdictIri?: string;
  attributes: Record<string, unknown>;
  depth: number;
}

export interface EigeniusImportRecord {
  id: string;
  workspaceId: string;
  branch: string;
  headLayer: string;
  roots: string[];
  evidenceId: number;
  contentHash: string;
  graph: {
    branch: string;
    headLayer?: string;
    roots: string[];
    followPrefixes: string[];
    nodes: EigeniusImportNode[];
    edges: Array<{ source: string; target: string; predicate: string }>;
    truncated: boolean;
    missing: string[];
    counts: Record<EigeniusNodeRole, number> & { total: number; holds: number; grounded?: number };
    contentHash: string;
  };
  createdAt: string;
}

export type ProviderName =
  | "anthropic"
  | "bedrock"
  | "openai"
  | "gemini"
  | "vertex"
  | "ollama";

export interface Settings {
  provider: ProviderName;
  model: string;
  theme: "light" | "dark" | "system";
  apiKeys: Partial<Record<ProviderName, string>>;
  googleCloudProject?: string;
  googleCloudLocation?: string;
  blockedServers: string[];
  blockedTools: string[];
  requireScriptApproval: boolean;
  envStatus?: {
    googleCloudProject: string;
    googleCloudLocation: string;
    awsRegion: string;
    hasAnthropicKey: boolean;
    hasOpenaiKey: boolean;
    hasGeminiKey: boolean;
  };
}

export interface McpServerStatus {
  name: string;
  connected: boolean;
  toolClass: ToolClass;
  effect: "read" | "write";
  toolCount: number;
  error?: string;
}

export type WorkbenchTab =
  | "graph"
  | "proofs"
  | "canvas"
  | "eigenius"
  | "claims"
  | "evidence"
  | "scripts";

export type InspectorTarget =
  | { kind: "claim"; id: number }
  | { kind: "inference"; claimId: number }
  | {
      kind: "evidence";
      id: number;
      span?: { startOffset: number; endOffset: number } | null;
    }
  | { kind: "view"; id: string }
  | { kind: "eigenius"; layerId: string };
