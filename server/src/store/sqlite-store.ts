import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  apply,
  emptyLedger,
  flattenPremiseGroups,
  normalizePremiseGroups,
  replayOps,
  summarizeLedger,
  type Ledger,
  type LedgerOp,
  type LedgerSummary,
} from "../../../core/src/ops.js";
import type {
  ClaimKind,
  EvidenceStatus,
  OptId,
  ToolClass,
} from "../../../core/src/ledger.js";
import { prepareEvidenceDisplay } from "../anchors/verify.js";
import {
  isCorruptedObjectDefault,
  serializeScriptParamDefault,
} from "../runner/param-utils.js";
import type {
  AnchorSpec,
  AnchorWitness,
  AnnotationStance,
  AnnotationTargetType,
  ArtifactRecord,
  CanvasViewKind,
  CanvasViewRecord,
  CanvasViewSpec,
  ChatMessageRecord,
  ClaimMeta,
  EigeniusProofSpec,
  EigeniusPromotionRecord,
  EigeniusImportRecord,
  EvidenceMeta,
  HydratedClaim,
  HydratedEvidence,
  PromotionTargetType,
  RepairMode,
  ScriptParamSpec,
  ScriptRecord,
  ScriptRunRecord,
  Settings,
  UserAnnotationRecord,
  Workspace,
  WorkspaceSnapshot,
} from "../types.js";

const DEFAULT_SETTINGS: Settings = {
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  theme: "system",
  apiKeys: {},
  blockedServers: [],
  blockedTools: [],
  requireScriptApproval: false,
};

export interface RecordEvidenceInput {
  toolClass: ToolClass;
  status: EvidenceStatus;
  derivedFrom: number[];
  toolName: string;
  args: Record<string, unknown>;
  contentText: string;
  codeText?: string;
  runtime?: "mcp" | "quickjs" | "python-docker";
  artifacts?: ArtifactRecord[];
}

export interface AssertClaimInput {
  claimedKind: ClaimKind;
  evidenceId: OptId;
  anchorVerified: boolean;
  hasLocator: boolean;
  premises?: number[];
  premiseGroups?: number[][];
  statement: string;
  reasoning?: string;
  anchor?: AnchorSpec;
  witness?: AnchorWitness;
  sourceIds?: string[];
  turnId?: string;
}

export interface SupersedeClaimInput extends AssertClaimInput {
  oldClaimId: number;
}

/**
 * Server-authoritative, event-sourced SQLite LedgerStore.
 *
 * Every epistemic state transition is appended to `ledger_ops` and applied
 * strictly through the LemmaScript/Dafny-verified `apply()` state machine.
 */
export class SqliteLedgerStore {
  private db: DatabaseSync;
  private ledgerCache = new Map<string, Ledger>();

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repair_mode TEXT NOT NULL DEFAULT 'assisted',
        max_repair_rounds INTEGER NOT NULL DEFAULT 2,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ledger_ops (
        workspace_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        op_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, seq),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS evidence_blobs (
        workspace_id TEXT NOT NULL,
        evidence_id INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        content_text TEXT NOT NULL,
        pretty_text TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        is_json INTEGER NOT NULL,
        code_text TEXT,
        runtime TEXT,
        artifacts_json TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, evidence_id),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS claim_meta (
        workspace_id TEXT NOT NULL,
        claim_id INTEGER NOT NULL,
        statement TEXT NOT NULL,
        reasoning TEXT,
        anchor_json TEXT,
        witness_json TEXT,
        source_ids_json TEXT,
        turn_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, claim_id),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls_json TEXT,
        claim_ids_json TEXT,
        script_run_id TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS scripts (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        params_json TEXT NOT NULL,
        source_ts TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS script_runs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        script_id TEXT,
        source_ts TEXT NOT NULL,
        params_json TEXT NOT NULL,
        status TEXT NOT NULL,
        output_json TEXT,
        error TEXT,
        evidence_ids_json TEXT NOT NULL,
        claim_ids_json TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS canvas_views (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        slug TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        spec_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_canvas_views_ws_slug
        ON canvas_views (workspace_id, slug) WHERE slug IS NOT NULL;

      CREATE TABLE IF NOT EXISTS user_annotations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        stance TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        resolution TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS eigenius_promotions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        layer_id TEXT NOT NULL,
        resource_iri TEXT NOT NULL,
        task_id TEXT,
        verdict TEXT,
        notes TEXT,
        proof_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS eigenius_imports (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        head_layer TEXT NOT NULL,
        roots_json TEXT NOT NULL,
        evidence_id INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        graph_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);

    try {
      this.db.exec(`ALTER TABLE eigenius_promotions ADD COLUMN proof_json TEXT;`);
    } catch {
      // Column already exists
    }
  }

  // -------------------------------------------------------------------------
  // Workspaces
  // -------------------------------------------------------------------------

  createWorkspace(
    name: string,
    opts?: { id?: string; repairMode?: RepairMode; maxRepairRounds?: number }
  ): Workspace {
    const id = opts?.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const repairMode: RepairMode = opts?.repairMode ?? "assisted";
    const maxRepairRounds =
      opts?.maxRepairRounds ?? (repairMode === "strict" ? 0 : 2);

    this.db
      .prepare(
        `INSERT INTO workspaces (id, name, repair_mode, max_repair_rounds, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, name, repairMode, maxRepairRounds, now, now);

    this.ledgerCache.set(id, emptyLedger());
    return { id, name, repairMode, maxRepairRounds, createdAt: now, updatedAt: now };
  }

  listWorkspaces(): Workspace[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, repair_mode, max_repair_rounds, created_at, updated_at
         FROM workspaces ORDER BY updated_at DESC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      repairMode: r.repair_mode as RepairMode,
      maxRepairRounds: Number(r.max_repair_rounds),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  getWorkspace(id: string): Workspace | null {
    const r = this.db
      .prepare(
        `SELECT id, name, repair_mode, max_repair_rounds, created_at, updated_at
         FROM workspaces WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      name: String(r.name),
      repairMode: r.repair_mode as RepairMode,
      maxRepairRounds: Number(r.max_repair_rounds),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  updateWorkspace(
    id: string,
    patch: { name?: string; repairMode?: RepairMode; maxRepairRounds?: number }
  ): Workspace | null {
    const cur = this.getWorkspace(id);
    if (!cur) return null;
    const nextName = patch.name ?? cur.name;
    const nextMode = patch.repairMode ?? cur.repairMode;
    const nextRounds =
      patch.maxRepairRounds ??
      (patch.repairMode !== undefined
        ? patch.repairMode === "strict"
          ? 0
          : 2
        : cur.maxRepairRounds);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE workspaces SET name = ?, repair_mode = ?, max_repair_rounds = ?, updated_at = ? WHERE id = ?`
      )
      .run(nextName, nextMode, nextRounds, now, id);
    return {
      ...cur,
      name: nextName,
      repairMode: nextMode,
      maxRepairRounds: nextRounds,
      updatedAt: now,
    };
  }

  deleteWorkspace(id: string): void {
    this.db.prepare(`DELETE FROM workspaces WHERE id = ?`).run(id);
    this.ledgerCache.delete(id);
  }

  private touchWorkspace(workspaceId: string): void {
    this.db
      .prepare(`UPDATE workspaces SET updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), workspaceId);
  }

  // -------------------------------------------------------------------------
  // Event-Sourced Verified Ledger Operations
  // -------------------------------------------------------------------------

  getLedgerOps(workspaceId: string): LedgerOp[] {
    const rows = this.db
      .prepare(
        `SELECT op_json FROM ledger_ops WHERE workspace_id = ? ORDER BY seq ASC`
      )
      .all(workspaceId) as Array<{ op_json: string }>;
    return rows.map(r => JSON.parse(r.op_json) as LedgerOp);
  }

  getLedger(workspaceId: string): Ledger {
    const cached = this.ledgerCache.get(workspaceId);
    if (cached) return cached;
    const ledger = replayOps(this.getLedgerOps(workspaceId));
    this.ledgerCache.set(workspaceId, ledger);
    return ledger;
  }

  /**
   * Append a verified LedgerOp to SQLite and update the materialized Ledger.
   * Exposed directly so MBT tests can drive the real SQLite store!
   */
  dispatchOp(workspaceId: string, op: LedgerOp): Ledger {
    const cur = this.getLedger(workspaceId);
    const next = apply(cur, op);
    const seqRow = this.db
      .prepare(
        `SELECT COALESCE(MAX(seq), -1) + 1 AS next_seq FROM ledger_ops WHERE workspace_id = ?`
      )
      .get(workspaceId) as { next_seq: number };
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO ledger_ops (workspace_id, seq, op_json, created_at) VALUES (?, ?, ?, ?)`
      )
      .run(workspaceId, seqRow.next_seq, JSON.stringify(op), now);
    this.ledgerCache.set(workspaceId, next);
    this.touchWorkspace(workspaceId);
    return next;
  }

  recordEvidence(
    workspaceId: string,
    input: RecordEvidenceInput
  ): { evidenceId: number; ledger: Ledger; meta: EvidenceMeta } {
    const now = new Date().toISOString();
    const { isJson, prettyText } = prepareEvidenceDisplay(input.contentText);
    const contentHash = crypto
      .createHash("sha256")
      .update(input.contentText)
      .digest("hex");

    const op: LedgerOp = {
      tag: "record_evidence",
      toolClass: input.toolClass,
      status: input.status,
      derivedFrom: input.derivedFrom,
    };

    const ledger = this.dispatchOp(workspaceId, op);
    const evidenceId = ledger.evidence.length - 1;

    this.db
      .prepare(
        `INSERT INTO evidence_blobs (
           workspace_id, evidence_id, tool_name, args_json, content_text,
           pretty_text, content_hash, is_json, code_text, runtime, artifacts_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        workspaceId,
        evidenceId,
        input.toolName,
        JSON.stringify(input.args),
        input.contentText,
        prettyText,
        contentHash,
        isJson ? 1 : 0,
        input.codeText ?? null,
        input.runtime ?? "mcp",
        input.artifacts ? JSON.stringify(input.artifacts) : null,
        now
      );

    const meta: EvidenceMeta = {
      evidenceId,
      toolName: input.toolName,
      args: input.args,
      contentText: input.contentText,
      prettyText,
      contentHash,
      isJson,
      ...(input.codeText ? { codeText: input.codeText } : {}),
      runtime: input.runtime ?? "mcp",
      ...(input.artifacts ? { artifacts: input.artifacts } : {}),
      createdAt: now,
    };

    return { evidenceId, ledger, meta };
  }

  retractEvidence(workspaceId: string, evidenceId: number): Ledger {
    return this.dispatchOp(workspaceId, { tag: "retract_evidence", evidenceId });
  }

  assertClaim(
    workspaceId: string,
    input: AssertClaimInput
  ): { claimId: number; ledger: Ledger; meta: ClaimMeta } {
    const now = new Date().toISOString();
    const op: LedgerOp = {
      tag: "assert_claim",
      claimedKind: input.claimedKind,
      evidenceId: input.evidenceId,
      anchorVerified: input.anchorVerified,
      hasLocator: input.hasLocator,
      premiseGroups: normalizePremiseGroups(input.premises, input.premiseGroups),
    };
    const ledger = this.dispatchOp(workspaceId, op);
    const claimId = ledger.claims.length - 1;

    this.insertClaimMeta(workspaceId, claimId, input, now);
    return {
      claimId,
      ledger,
      meta: {
        claimId,
        statement: input.statement,
        ...(input.reasoning ? { reasoning: input.reasoning } : {}),
        ...(input.anchor ? { anchor: input.anchor } : {}),
        ...(input.witness ? { witness: input.witness } : {}),
        ...(input.sourceIds ? { sourceIds: input.sourceIds } : {}),
        ...(input.turnId ? { turnId: input.turnId } : {}),
        createdAt: now,
      },
    };
  }

  supersedeClaim(
    workspaceId: string,
    input: SupersedeClaimInput
  ): { claimId: number; ledger: Ledger; meta: ClaimMeta } {
    const now = new Date().toISOString();
    const op: LedgerOp = {
      tag: "supersede_claim",
      oldClaimId: input.oldClaimId,
      claimedKind: input.claimedKind,
      evidenceId: input.evidenceId,
      anchorVerified: input.anchorVerified,
      hasLocator: input.hasLocator,
      premiseGroups: normalizePremiseGroups(input.premises, input.premiseGroups),
    };
    const ledger = this.dispatchOp(workspaceId, op);
    const claimId = ledger.claims.length - 1;

    this.insertClaimMeta(workspaceId, claimId, input, now);
    return {
      claimId,
      ledger,
      meta: {
        claimId,
        statement: input.statement,
        ...(input.reasoning ? { reasoning: input.reasoning } : {}),
        ...(input.anchor ? { anchor: input.anchor } : {}),
        ...(input.witness ? { witness: input.witness } : {}),
        ...(input.sourceIds ? { sourceIds: input.sourceIds } : {}),
        ...(input.turnId ? { turnId: input.turnId } : {}),
        createdAt: now,
      },
    };
  }

  retractClaim(workspaceId: string, claimId: number): Ledger {
    return this.dispatchOp(workspaceId, { tag: "retract_claim", claimId });
  }

  private insertClaimMeta(
    workspaceId: string,
    claimId: number,
    input: AssertClaimInput,
    now: string
  ): void {
    this.db
      .prepare(
        `INSERT INTO claim_meta (
           workspace_id, claim_id, statement, reasoning, anchor_json,
           witness_json, source_ids_json, turn_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        workspaceId,
        claimId,
        input.statement,
        input.reasoning ?? null,
        input.anchor ? JSON.stringify(input.anchor) : null,
        input.witness ? JSON.stringify(input.witness) : null,
        input.sourceIds ? JSON.stringify(input.sourceIds) : null,
        input.turnId ?? null,
        now
      );
  }

  getEvidenceMeta(workspaceId: string, evidenceId: number): EvidenceMeta | null {
    const r = this.db
      .prepare(
        `SELECT * FROM evidence_blobs WHERE workspace_id = ? AND evidence_id = ?`
      )
      .get(workspaceId, evidenceId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return this.mapEvidenceMetaRow(r);
  }

  private mapEvidenceMetaRow(r: Record<string, unknown>): EvidenceMeta {
    return {
      evidenceId: Number(r.evidence_id),
      toolName: String(r.tool_name),
      args: JSON.parse(String(r.args_json)),
      contentText: String(r.content_text),
      prettyText: String(r.pretty_text),
      contentHash: String(r.content_hash),
      isJson: Number(r.is_json) === 1,
      ...(r.code_text ? { codeText: String(r.code_text) } : {}),
      runtime: (r.runtime as EvidenceMeta["runtime"]) || "mcp",
      ...(r.artifacts_json
        ? { artifacts: JSON.parse(String(r.artifacts_json)) }
        : {}),
      createdAt: String(r.created_at),
    };
  }

  private getAllEvidenceMeta(workspaceId: string): Map<number, EvidenceMeta> {
    const rows = this.db
      .prepare(
        `SELECT * FROM evidence_blobs WHERE workspace_id = ? ORDER BY evidence_id ASC`
      )
      .all(workspaceId) as Array<Record<string, unknown>>;
    const map = new Map<number, EvidenceMeta>();
    for (const r of rows) {
      const m = this.mapEvidenceMetaRow(r);
      map.set(m.evidenceId, m);
    }
    return map;
  }

  private getAllClaimMeta(workspaceId: string): Map<number, ClaimMeta> {
    const rows = this.db
      .prepare(
        `SELECT * FROM claim_meta WHERE workspace_id = ? ORDER BY claim_id ASC`
      )
      .all(workspaceId) as Array<Record<string, unknown>>;
    const map = new Map<number, ClaimMeta>();
    for (const r of rows) {
      const m: ClaimMeta = {
        claimId: Number(r.claim_id),
        statement: String(r.statement),
        ...(r.reasoning ? { reasoning: String(r.reasoning) } : {}),
        ...(r.anchor_json ? { anchor: JSON.parse(String(r.anchor_json)) } : {}),
        ...(r.witness_json ? { witness: JSON.parse(String(r.witness_json)) } : {}),
        ...(r.source_ids_json
          ? { sourceIds: JSON.parse(String(r.source_ids_json)) }
          : {}),
        ...(r.turn_id ? { turnId: String(r.turn_id) } : {}),
        createdAt: String(r.created_at),
      };
      map.set(m.claimId, m);
    }
    return map;
  }

  // -------------------------------------------------------------------------
  // Messages, Scripts & Script Runs
  // -------------------------------------------------------------------------

  appendMessage(msg: Omit<ChatMessageRecord, "id" | "createdAt"> & { id?: string }): ChatMessageRecord {
    const id = msg.id || crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO messages (id, workspace_id, turn_id, role, content, tool_calls_json, claim_ids_json, script_run_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        msg.workspaceId,
        msg.turnId,
        msg.role,
        msg.content,
        msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
        msg.claimIds ? JSON.stringify(msg.claimIds) : null,
        msg.scriptRunId ?? null,
        now
      );
    this.touchWorkspace(msg.workspaceId);
    return { ...msg, id, createdAt: now };
  }

  getMessages(workspaceId: string): ChatMessageRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC`
      )
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      turnId: String(r.turn_id),
      role: r.role as "user" | "assistant",
      content: String(r.content),
      ...(r.tool_calls_json
        ? { toolCalls: JSON.parse(String(r.tool_calls_json)) }
        : {}),
      ...(r.claim_ids_json
        ? { claimIds: JSON.parse(String(r.claim_ids_json)) }
        : {}),
      ...(r.script_run_id ? { scriptRunId: String(r.script_run_id) } : {}),
      createdAt: String(r.created_at),
    }));
  }

  saveScript(input: {
    id?: string;
    workspaceId: string;
    name: string;
    description: string;
    params: ScriptParamSpec[];
    sourceTs: string;
  }): ScriptRecord {
    const id = input.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const existing = this.db
      .prepare(`SELECT created_at FROM scripts WHERE id = ?`)
      .get(id) as { created_at: string } | undefined;
    const createdAt = existing?.created_at || now;
    this.db
      .prepare(
        `INSERT INTO scripts (id, workspace_id, name, description, params_json, source_ts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           params_json = excluded.params_json,
           source_ts = excluded.source_ts,
           updated_at = excluded.updated_at`
      )
      .run(
        id,
        input.workspaceId,
        input.name,
        input.description,
        JSON.stringify(input.params),
        input.sourceTs,
        createdAt,
        now
      );
    this.touchWorkspace(input.workspaceId);
    return {
      id,
      workspaceId: input.workspaceId,
      name: input.name,
      description: input.description,
      params: input.params,
      sourceTs: input.sourceTs,
      createdAt,
      updatedAt: now,
    };
  }

  getScripts(workspaceId: string): ScriptRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM scripts WHERE workspace_id = ? ORDER BY updated_at DESC`
      )
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      name: String(r.name),
      description: String(r.description),
      params: JSON.parse(String(r.params_json)),
      sourceTs: String(r.source_ts),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  recordScriptRun(run: Omit<ScriptRunRecord, "id" | "createdAt"> & { id?: string }): ScriptRunRecord {
    const id = run.id || crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO script_runs (
           id, workspace_id, script_id, source_ts, params_json, status,
           output_json, error, evidence_ids_json, claim_ids_json, duration_ms, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        run.workspaceId,
        run.scriptId ?? null,
        run.sourceTs,
        JSON.stringify(run.params),
        run.status,
        run.outputJson ?? null,
        run.error ?? null,
        JSON.stringify(run.evidenceIds),
        JSON.stringify(run.claimIds),
        run.durationMs,
        now
      );
    this.touchWorkspace(run.workspaceId);
    return { ...run, id, createdAt: now };
  }

  getScriptRuns(workspaceId: string): ScriptRunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM script_runs WHERE workspace_id = ? ORDER BY created_at DESC`
      )
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      ...(r.script_id ? { scriptId: String(r.script_id) } : {}),
      sourceTs: String(r.source_ts),
      params: JSON.parse(String(r.params_json)),
      status: r.status as "success" | "error",
      ...(r.output_json ? { outputJson: String(r.output_json) } : {}),
      ...(r.error ? { error: String(r.error) } : {}),
      evidenceIds: JSON.parse(String(r.evidence_ids_json)),
      claimIds: JSON.parse(String(r.claim_ids_json)),
      durationMs: Number(r.duration_ms),
      createdAt: String(r.created_at),
    }));
  }

  // -------------------------------------------------------------------------
  // Canvas Views & Two-Way User Annotations
  // -------------------------------------------------------------------------

  publishView(input: {
    id?: string;
    workspaceId: string;
    slug?: string;
    kind: CanvasViewKind;
    title: string;
    description?: string;
    spec: CanvasViewSpec;
  }): CanvasViewRecord {
    const now = new Date().toISOString();
    let existing: { id: string; created_at: string } | undefined;
    if (input.slug) {
      existing = this.db
        .prepare(
          `SELECT id, created_at FROM canvas_views WHERE workspace_id = ? AND slug = ?`
        )
        .get(input.workspaceId, input.slug) as
        | { id: string; created_at: string }
        | undefined;
    } else if (input.id) {
      existing = this.db
        .prepare(`SELECT id, created_at FROM canvas_views WHERE id = ?`)
        .get(input.id) as { id: string; created_at: string } | undefined;
    }

    const id = existing?.id || input.id || crypto.randomUUID();
    const createdAt = existing?.created_at || now;

    this.db
      .prepare(
        `INSERT INTO canvas_views (id, workspace_id, slug, kind, title, description, spec_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           slug = excluded.slug,
           kind = excluded.kind,
           title = excluded.title,
           description = excluded.description,
           spec_json = excluded.spec_json,
           updated_at = excluded.updated_at`
      )
      .run(
        id,
        input.workspaceId,
        input.slug ?? null,
        input.kind,
        input.title,
        input.description ?? null,
        JSON.stringify(input.spec),
        createdAt,
        now
      );

    this.touchWorkspace(input.workspaceId);
    return {
      id,
      workspaceId: input.workspaceId,
      ...(input.slug ? { slug: input.slug } : {}),
      kind: input.kind,
      title: input.title,
      ...(input.description ? { description: input.description } : {}),
      spec: input.spec,
      createdAt,
      updatedAt: now,
    };
  }

  getViews(workspaceId: string): CanvasViewRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM canvas_views WHERE workspace_id = ? ORDER BY updated_at DESC, rowid DESC`
      )
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      ...(r.slug ? { slug: String(r.slug) } : {}),
      kind: r.kind as CanvasViewKind,
      title: String(r.title),
      ...(r.description ? { description: String(r.description) } : {}),
      spec: JSON.parse(String(r.spec_json)) as CanvasViewSpec,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  deleteView(workspaceId: string, viewId: string): void {
    this.db
      .prepare(`DELETE FROM canvas_views WHERE workspace_id = ? AND id = ?`)
      .run(workspaceId, viewId);
    this.touchWorkspace(workspaceId);
  }

  addAnnotation(input: {
    workspaceId: string;
    targetType: AnnotationTargetType;
    targetId: string;
    stance: AnnotationStance;
    body: string;
  }): UserAnnotationRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO user_annotations (id, workspace_id, target_type, target_id, stance, body, status, resolution, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?)`
      )
      .run(
        id,
        input.workspaceId,
        input.targetType,
        input.targetId,
        input.stance,
        input.body,
        now,
        now
      );
    this.touchWorkspace(input.workspaceId);
    return {
      id,
      workspaceId: input.workspaceId,
      targetType: input.targetType,
      targetId: input.targetId,
      stance: input.stance,
      body: input.body,
      status: "open",
      createdAt: now,
      updatedAt: now,
    };
  }

  resolveAnnotation(
    workspaceId: string,
    annotationId: string,
    resolution?: string
  ): UserAnnotationRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE user_annotations SET status = 'addressed', resolution = ?, updated_at = ?
         WHERE workspace_id = ? AND id = ?`
      )
      .run(resolution ?? null, now, workspaceId, annotationId);
    const r = this.db
      .prepare(
        `SELECT * FROM user_annotations WHERE workspace_id = ? AND id = ?`
      )
      .get(workspaceId, annotationId) as Record<string, unknown> | undefined;
    if (!r) return null;
    this.touchWorkspace(workspaceId);
    return this.mapAnnotationRow(r);
  }

  deleteAnnotation(workspaceId: string, annotationId: string): void {
    this.db
      .prepare(
        `DELETE FROM user_annotations WHERE workspace_id = ? AND id = ?`
      )
      .run(workspaceId, annotationId);
    this.touchWorkspace(workspaceId);
  }

  getAnnotations(workspaceId: string): UserAnnotationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM user_annotations WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC`
      )
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map(r => this.mapAnnotationRow(r));
  }

  private mapAnnotationRow(r: Record<string, unknown>): UserAnnotationRecord {
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      targetType: r.target_type as AnnotationTargetType,
      targetId: String(r.target_id),
      stance: r.stance as AnnotationStance,
      body: String(r.body),
      status: r.status as "open" | "addressed",
      ...(r.resolution ? { resolution: String(r.resolution) } : {}),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // -------------------------------------------------------------------------
  // Eigenius Promotion Provenance Links
  // -------------------------------------------------------------------------

  recordPromotion(
    workspaceId: string,
    opts: {
      targetType: PromotionTargetType;
      targetId: string;
      branch: string;
      layerId: string;
      resourceIri: string;
      taskId?: string;
      verdict?: string;
      notes?: string;
      proof?: EigeniusProofSpec;
    }
  ): EigeniusPromotionRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO eigenius_promotions
         (id, workspace_id, target_type, target_id, branch, layer_id, resource_iri, task_id, verdict, notes, proof_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        workspaceId,
        opts.targetType,
        opts.targetId,
        opts.branch,
        opts.layerId,
        opts.resourceIri,
        opts.taskId ?? null,
        opts.verdict ?? null,
        opts.notes ?? null,
        opts.proof ? JSON.stringify(opts.proof) : null,
        now
      );
    this.touchWorkspace(workspaceId);
    return {
      id,
      workspaceId,
      targetType: opts.targetType,
      targetId: opts.targetId,
      branch: opts.branch,
      layerId: opts.layerId,
      resourceIri: opts.resourceIri,
      ...(opts.taskId ? { taskId: opts.taskId } : {}),
      ...(opts.verdict ? { verdict: opts.verdict } : {}),
      ...(opts.notes ? { notes: opts.notes } : {}),
      ...(opts.proof ? { proof: opts.proof } : {}),
      createdAt: now,
    };
  }

  getPromotions(workspaceId: string): EigeniusPromotionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM eigenius_promotions WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC`
      )
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map(r => {
      let proof: EigeniusProofSpec | undefined;
      if (typeof r.proof_json === "string" && r.proof_json.trim()) {
        try {
          proof = JSON.parse(r.proof_json) as EigeniusProofSpec;
        } catch {
          proof = undefined;
        }
      }
      return {
        id: String(r.id),
        workspaceId: String(r.workspace_id),
        targetType: r.target_type as PromotionTargetType,
        targetId: String(r.target_id),
        branch: String(r.branch),
        layerId: String(r.layer_id),
        resourceIri: String(r.resource_iri),
        ...(r.task_id ? { taskId: String(r.task_id) } : {}),
        ...(r.verdict ? { verdict: String(r.verdict) } : {}),
        ...(r.notes ? { notes: String(r.notes) } : {}),
        ...(proof ? { proof } : {}),
        createdAt: String(r.created_at),
      };
    });
  }

  // -------------------------------------------------------------------------
  // Eigenius → CharmDec kernel imports (read-only views of kernel branches)
  // -------------------------------------------------------------------------

  recordEigeniusImport(
    workspaceId: string,
    opts: { evidenceId: number; graph: EigeniusImportRecord["graph"] }
  ): EigeniusImportRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const { graph } = opts;
    this.db
      .prepare(
        `INSERT INTO eigenius_imports
         (id, workspace_id, branch, head_layer, roots_json, evidence_id, content_hash, graph_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        workspaceId,
        graph.branch,
        graph.headLayer || "",
        JSON.stringify(graph.roots),
        opts.evidenceId,
        graph.contentHash,
        JSON.stringify(graph),
        now
      );
    this.touchWorkspace(workspaceId);
    return {
      id,
      workspaceId,
      branch: graph.branch,
      headLayer: graph.headLayer || "",
      roots: graph.roots,
      evidenceId: opts.evidenceId,
      contentHash: graph.contentHash,
      graph,
      createdAt: now,
    };
  }

  getEigeniusImports(workspaceId: string): EigeniusImportRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM eigenius_imports WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC`)
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      branch: String(r.branch),
      headLayer: String(r.head_layer),
      roots: JSON.parse(String(r.roots_json)) as string[],
      evidenceId: Number(r.evidence_id),
      contentHash: String(r.content_hash),
      graph: JSON.parse(String(r.graph_json)) as EigeniusImportRecord["graph"],
      createdAt: String(r.created_at),
    }));
  }

  // -------------------------------------------------------------------------
  // Hydrated Workspace Snapshot (for UI + API)
  // -------------------------------------------------------------------------

  getWorkspaceSnapshot(workspaceId: string): WorkspaceSnapshot | null {
    const workspace = this.getWorkspace(workspaceId);
    if (!workspace) return null;

    const ledger = this.getLedger(workspaceId);
    const summary: LedgerSummary = summarizeLedger(ledger.claims);
    const evMetaMap = this.getAllEvidenceMeta(workspaceId);
    const clMetaMap = this.getAllClaimMeta(workspaceId);

    const evidence: HydratedEvidence[] = ledger.evidence.map(ev => ({
      ...ev,
      label: `E${ev.id + 1}`,
      meta: evMetaMap.get(ev.id) || {
        evidenceId: ev.id,
        toolName: "unknown",
        args: {},
        contentText: "",
        prettyText: "",
        contentHash: "",
        isJson: false,
        createdAt: workspace.createdAt,
      },
    }));

    const claims: HydratedClaim[] = ledger.claims.map(c => ({
      ...c,
      label: `C${c.id + 1}`,
      premises: flattenPremiseGroups(c.premiseGroups),
      meta: clMetaMap.get(c.id) || {
        claimId: c.id,
        statement: "",
        createdAt: workspace.createdAt,
      },
    }));

    const scriptRuns = this.getScriptRuns(workspaceId);
    const scripts = this.getScripts(workspaceId).map(sc => {
      if (!sc.params.some(p => isCorruptedObjectDefault(p.defaultValue))) {
        return sc;
      }
      const runsForScript = scriptRuns.filter(r => r.scriptId === sc.id);
      return {
        ...sc,
        params: sc.params.map(p => {
          if (!isCorruptedObjectDefault(p.defaultValue)) return p;
          const matchingRun = runsForScript.find(
            r =>
              r.params &&
              p.name in r.params &&
              !isCorruptedObjectDefault(r.params[p.name])
          );
          if (!matchingRun) return p;
          return {
            ...p,
            defaultValue: serializeScriptParamDefault(matchingRun.params[p.name]),
          };
        }),
      };
    });

    return {
      workspace,
      ledger,
      summary,
      evidence,
      claims,
      messages: this.getMessages(workspaceId),
      scripts,
      scriptRuns,
      views: this.getViews(workspaceId),
      annotations: this.getAnnotations(workspaceId),
      promotions: this.getPromotions(workspaceId),
      imports: this.getEigeniusImports(workspaceId),
    };
  }

  // -------------------------------------------------------------------------
  // Global Settings
  // -------------------------------------------------------------------------

  loadSettings(): Settings {
    const row = this.db
      .prepare(`SELECT value_json FROM kv_settings WHERE key = 'settings'`)
      .get() as { value_json: string } | undefined;
    if (!row) return { ...DEFAULT_SETTINGS };
    try {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(row.value_json) };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  saveSettings(settings: Settings): void {
    this.db
      .prepare(
        `INSERT INTO kv_settings (key, value_json) VALUES ('settings', ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
      )
      .run(JSON.stringify(settings));
  }
}
