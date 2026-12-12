import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { SqliteLedgerStore } from "../store/sqlite-store.js";
import type { MCPManager } from "../mcp/manager.js";
import type { WorkspaceEventBus } from "../events/bus.js";
import {
  hasSourceLocator,
  parseJsonPath,
  resolveJsonPath,
  verifyAnchor,
} from "../anchors/verify.js";
import {
  executeEpistemicScript,
  isEmptyToolOutput,
} from "../runner/quickjs-runner.js";
import { serializeScriptParamDefault } from "../runner/param-utils.js";
import {
  previewRetractEvidenceImpact,
  summarizeLedger,
} from "../../../core/src/ops.js";
import { buildEigeniusPromotionBundle } from "../eigenius/export.js";
import { importEigeniusIntoWorkspace } from "../eigenius/import.js";
import type {
  AnchorSpec,
  CanvasViewKind,
  CanvasViewSpec,
  ClaimKind,
  EvidenceStatus,
  OptId,
  PromotionTargetType,
  RepairMode,
} from "../types.js";

function parseIndex(raw: unknown, prefix: "E" | "C"): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^\[|\]$/g, "");
  const m = new RegExp(`^${prefix}(\\d+)$`, "i").exec(trimmed);
  if (m) {
    const n = Number.parseInt(m[1], 10);
    return n >= 1 ? n - 1 : null;
  }
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  return null;
}

function normalizeIdList(raw: unknown, prefix: "E" | "C"): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: number[] = [];
  for (const item of raw) {
    const idx = parseIndex(item, prefix);
    if (idx !== null) out.push(idx);
  }
  return out;
}

/**
 * Normalize human-friendly `E1`/`C1` strings inside view specs into 0-based
 * numeric indices so agents can pass either `["E1", "E2"]` or `[0, 1]`.
 */
function normalizeViewSpec(kind: CanvasViewKind, spec: unknown): CanvasViewSpec {
  const s = (spec || {}) as Record<string, unknown>;
  if (kind === "table" && Array.isArray(s.rows)) {
    return {
      columns: Array.isArray(s.columns) ? s.columns : [],
      rows: s.rows.map((r: Record<string, unknown>) => ({
        ...(r.id ? { id: String(r.id) } : {}),
        cells: (r.cells as Record<string, string | number | boolean | null>) || {},
        ...(r.evidenceIds
          ? { evidenceIds: normalizeIdList(r.evidenceIds, "E") }
          : {}),
        ...(r.claimIds ? { claimIds: normalizeIdList(r.claimIds, "C") } : {}),
        ...(r.note ? { note: String(r.note) } : {}),
      })),
    };
  }
  if (kind === "matrix" && Array.isArray(s.rows)) {
    return {
      columns: Array.isArray(s.columns) ? s.columns.map(String) : [],
      rows: s.rows.map((r: Record<string, unknown>) => {
        const rawCells = (r.cells as Record<string, Record<string, unknown>>) || {};
        const normCells: Record<
          string,
          {
            polarity: "supports" | "refutes" | "mixed" | "gap";
            summary: string;
            evidenceIds?: number[];
            claimIds?: number[];
          }
        > = {};
        for (const [rawKey, cell] of Object.entries(rawCells)) {
          const k = rawKey.replace(/^"(.*)"$/, "$1");
          normCells[k] = {
            polarity:
              (cell.polarity as "supports" | "refutes" | "mixed" | "gap") || "gap",
            summary: String(cell.summary || ""),
            ...(cell.evidenceIds
              ? { evidenceIds: normalizeIdList(cell.evidenceIds, "E") }
              : {}),
            ...(cell.claimIds
              ? { claimIds: normalizeIdList(cell.claimIds, "C") }
              : {}),
          };
        }
        return {
          label: String(r.label || ""),
          ...(r.subtitle ? { subtitle: String(r.subtitle) } : {}),
          cells: normCells,
        };
      }),
    };
  }
  if (kind === "brief") {
    const sections = Array.isArray(s.sections)
      ? s.sections.map((sec: Record<string, unknown>) => ({
          heading: String(sec.heading || ""),
          body: String(sec.body || ""),
          ...(sec.evidenceIds
            ? { evidenceIds: normalizeIdList(sec.evidenceIds, "E") }
            : {}),
          ...(sec.claimIds
            ? { claimIds: normalizeIdList(sec.claimIds, "C") }
            : {}),
        }))
      : [];
    const gaps = Array.isArray(s.gaps)
      ? s.gaps.map((g: Record<string, unknown>) => {
          const evIdx = parseIndex(g.evidenceId, "E");
          return {
            title: String(g.title || ""),
            detail: String(g.detail || ""),
            ...(evIdx !== null ? { evidenceId: evIdx } : {}),
          };
        })
      : undefined;
    return { sections, ...(gaps ? { gaps } : {}) };
  }
  // chart
  const data = Array.isArray(s.data)
    ? s.data.map((d: Record<string, unknown>) => {
        const evIdx = parseIndex(d.evidenceId, "E");
        const clIdx = parseIndex(d.claimId, "C");
        return {
          label: String(d.label || ""),
          value: Number(d.value || 0),
          ...(d.group ? { group: String(d.group) } : {}),
          ...(evIdx !== null ? { evidenceId: evIdx } : {}),
          ...(clIdx !== null ? { claimId: clIdx } : {}),
        };
      })
    : undefined;
  return {
    chartType: (s.chartType as "bar" | "image") || (s.imageDataUrl ? "image" : "bar"),
    ...(s.xLabel ? { xLabel: String(s.xLabel) } : {}),
    ...(s.yLabel ? { yLabel: String(s.yLabel) } : {}),
    ...(s.evidenceIds ? { evidenceIds: normalizeIdList(s.evidenceIds, "E") } : {}),
    ...(s.claimIds ? { claimIds: normalizeIdList(s.claimIds, "C") } : {}),
    ...(data ? { data } : {}),
    ...(s.imageDataUrl ? { imageDataUrl: String(s.imageDataUrl) } : {}),
  };
}

export interface CharmDecMcpDeps {
  store: SqliteLedgerStore;
  mcp: MCPManager;
  bus: WorkspaceEventBus;
}

export const CHARMDEC_MCP_TOOL_LIST = [
  {
    name: "charmdec_list_workspaces",
    description:
      "List all CharmDec investigation workspaces with evidence/claim counts and count of open user notes/disputes.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "charmdec_create_workspace",
    description: "Create a new CharmDec investigation workspace.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        repairMode: { type: "string", enum: ["assisted", "strict"] },
      },
      required: ["name"],
    },
  },
  {
    name: "charmdec_get_workspace",
    description:
      "Inspect the full programmatic state of a workspace: Dafny-verified ledger summary, evidence inventory (including failed/empty gaps), active claims, published Canvas views, and open user annotations/disputes.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "Workspace ID (omit to inspect the most recently updated workspace)",
        },
        includeSuperseded: { type: "boolean" },
      },
    },
  },
  {
    name: "charmdec_list_tools",
    description:
      "List connected biomedical/scientific MCP servers and tools with their declared epistemic toolClass (`observation`, `literature`, `compute`) and `effect`.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Optional server name filter" },
      },
    },
  },
  {
    name: "charmdec_call_tool",
    description:
      "Execute a connected biomedical MCP tool and record the result directly in the workspace's verified Ledger as E1, E2, ... (with automatic error/empty detection and live UI broadcast).",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        toolName: {
          type: "string",
          description: "Qualified tool name like 'medik__get-everything' or 'pubmed__search'",
        },
        args: { type: "object" },
        derivedFrom: {
          type: "array",
          items: { type: "string" },
          description: "Optional upstream evidence labels like ['E1']",
        },
      },
      required: ["workspaceId", "toolName"],
    },
  },
  {
    name: "charmdec_inspect_evidence",
    description:
      "Inspect a stored evidence record (E1, E2, ...) by exact JSONPath or character slice, including derivation code and retract impact preview.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        evidenceId: { type: "string", description: "e.g. 'E1' or 0" },
        jsonpath: { type: "string", description: "Optional JSONPath like '$.results[0]'" },
        offset: { type: "number" },
        limit: { type: "number" },
      },
      required: ["workspaceId", "evidenceId"],
    },
  },
  {
    name: "charmdec_run_script",
    description:
      "Run a sandboxed TypeScript Epistemic Code-Mode script in QuickJS-WASM (`export async function run(ctx, params)`) with ctx.observe, ctx.declare, ctx.derive, ctx.derivePython, and ctx.claim. Updates the live UI automatically.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        sourceTs: { type: "string" },
        params: { type: "object" },
        saveAs: {
          type: "object",
          properties: {
            name: { type: "string" },
            description: { type: "string" },
          },
        },
      },
      required: ["workspaceId", "sourceTs"],
    },
  },
  {
    name: "charmdec_submit_claims",
    description:
      "Submit or supersede structured claims anchored to workspace evidence (E#) and/or prior claims (C#). Mechanically verified by the Dafny-proven ledger core and broadcast live to the UI.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        claims: {
          type: "array",
          items: {
            type: "object",
            properties: {
              localId: { type: "string" },
              kind: { type: "string", enum: ["observed", "declared", "derived", "marked"] },
              statement: { type: "string" },
              evidenceId: { type: "string" },
              anchor: {
                type: "object",
                properties: {
                  type: { type: "string", enum: ["span", "jsonpath", "whole"] },
                  quote: { type: "string" },
                  path: { type: "string" },
                  expected: { type: "string" },
                },
                required: ["type"],
              },
              premises: {
                type: "array",
                items: { type: "string" },
                description:
                  "Conjunctive upstream premises (all required; shorthand for premiseGroups: [premises]).",
              },
              premiseGroups: {
                type: "array",
                items: { type: "array", items: { type: "string" } },
                description:
                  "Optional disjunctive normal form (DNF) support groups: [['C1'], ['C2']] means C1 ∨ C2; [['C1', 'C3'], ['C2', 'C3']] means (C1 ∨ C2) ∧ C3. Each group must be non-empty.",
              },
              reasoning: { type: "string" },
              sourceIds: { type: "array", items: { type: "string" } },
              supersedes: { type: "string" },
            },
            required: ["kind", "statement"],
          },
        },
      },
      required: ["workspaceId", "claims"],
    },
  },
  {
    name: "charmdec_publish_view",
    description:
      "Publish or update (via `slug`) a rich interactive visual view on the workspace Canvas: `table` (sortable evidence-linked rows), `matrix` (hypotheses × evidence dimensions with supports/refutes/mixed/gap), `brief` (structured synthesis + explicit coverage gaps), or `chart` (grounded bar chart or image). Broadcasts live to the user's browser!",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        slug: {
          type: "string",
          description: "Optional stable slug (e.g. 'drug-candidates') to update an existing view in place",
        },
        kind: { type: "string", enum: ["table", "matrix", "brief", "chart"] },
        title: { type: "string" },
        description: { type: "string" },
        spec: {
          type: "object",
          description:
            "View spec matching `kind`. Evidence/claim refs accept either ['E1','E2']/['C1'] or 0-based indices.",
        },
      },
      required: ["workspaceId", "kind", "title", "spec"],
    },
  },
  {
    name: "charmdec_retract",
    description:
      "Retract an evidence item (`E#`) or claim (`C#`), cascading Rule 5 across the verified ledger and updating the live UI.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        evidenceId: { type: "string" },
        claimId: { type: "string" },
      },
      required: ["workspaceId"],
    },
  },
  {
    name: "charmdec_resolve_annotation",
    description:
      "Mark a user's note, question, or dispute annotation as addressed after responding to or acting on it.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        annotationId: { type: "string" },
        resolution: { type: "string" },
      },
      required: ["workspaceId", "annotationId"],
    },
  },
  {
    name: "charmdec_prepare_promotion",
    description:
      "Prepare a programmatic Eigenius promotion bundle from verified CharmDec claims and their backing evidence. Emits strict Eigon-JSON conforming to Eigenius's bootstrap `prov` and `reference` ontologies (ready for `eigenius_load`), plus a clean prose document ready for `eigenius_formalize_document`, plus a manifest mapping `E#`/`C#` to minted IRIs.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "Workspace ID (omit to use the most recently updated workspace)",
        },
        claimIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of claims to promote (e.g. ['C1', 'C5', 'C7']). Omit to promote all certified non-disputed claims.",
        },
        includeInferred: {
          type: "boolean",
          description: "Include `inferred` claims in addition to `certified` (default: false)",
        },
        includeDisputed: {
          type: "boolean",
          description:
            "Include claims with an open `disputed` reviewer annotation (default: false)",
        },
        namespace: {
          type: "string",
          description: "Optional Eigenius IRI prefix (default: urn:eigenius:charmdec:<wsSlug>)",
        },
        docId: {
          type: "string",
          description: "Optional docId for `eigenius_formalize_document`",
        },
        ontologyMode: {
          type: "string",
          enum: ["reflection", "prov"],
          description:
            "Target Eigenius bootstrap ontology ('reflection' for ObservedResource/DeclaredResource, 'prov' for prov:Agent/Activity/Source). Default: 'reflection'.",
        },
      },
    },
  },
  {
    name: "charmdec_import_eigenius",
    description:
      "Import (read-only) what an Eigenius kernel branch already holds into a workspace: walks IRI-valued predicates from `roots` via eigenius_inspect, pinned to the branch head layer, and records the deterministic graph (conclusions, reasoning sentences, verdicts, computations, literature) as one evidence record E# plus a kernel view in the Eigenius tab, cross-linked to claims whose sourceIds cite the same IRIs. Claims can anchor to kernel facts with jsonpath anchors into that E#.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        branch: { type: "string", description: "Eigenius branch to read (e.g. 'wrn-helicase')" },
        roots: {
          type: "array",
          items: { type: "string" },
          description: "Root resource IRIs to start from (e.g. ['urn:eigenius:pub:wrn:concl_main'])",
        },
        followPrefixes: {
          type: "array",
          items: { type: "string" },
          description: "Only follow IRIs with these prefixes (default: the roots' namespaces)",
        },
        maxNodes: { type: "number", description: "Max resources to inspect (default 150, max 1000)" },
        maxDepth: { type: "number", description: "Max BFS depth (default 8)" },
        query: {
          type: "string",
          description: "Optional EigenQL query; every urn:eigenius IRI in its result is added as a root (e.g. to pick up verdict resources that point at conclusions)",
        },
      },
      required: ["workspaceId", "branch"],
    },
  },
  {
    name: "charmdec_record_promotion",
    description:
      "Record Eigenius kernel commit/formalization provenance (`branch`, `layerId`, `resourceIri`, optional `verdict`/`taskId`) back onto CharmDec claims/evidence so they display an Eigenius badge live on the Evidence Graph and Side Inspector.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        branch: {
          type: "string",
          description: "Eigenius branch name (e.g. 'main' or 'doc-tmprss2')",
        },
        layerId: {
          type: "string",
          description: "Content-addressed Eigenius LayerId returned by eigenius_load / task",
        },
        entries: {
          type: "array",
          items: {
            type: "object",
            properties: {
              targetType: {
                type: "string",
                enum: ["evidence", "claim", "workspace"],
              },
              targetId: {
                type: "string",
                description: "'E1'/'C1', 0-based index string, or 'workspace'",
              },
              resourceIri: { type: "string" },
              verdict: {
                type: "string",
                description: "e.g. 'loaded', 'formalized', 'verified', 'cut'",
              },
              taskId: { type: "string" },
              notes: { type: "string" },
              proof: {
                type: "object",
                description:
                  "Optional structured Eigenius ReasoningSentence / JustificationTerm proof tree ({ proposition, propositionIri, queryClass, verdictIri, sentenceLayerId, tree }).",
              },
            },
            required: ["targetType", "targetId", "resourceIri"],
          },
        },
      },
      required: ["workspaceId", "branch", "layerId", "entries"],
    },
  },
] as const;

export function createCharmDecMcpServer(deps: CharmDecMcpDeps): Server {
  const { store, mcp, bus } = deps;

  const server = new Server(
    { name: "charmdec", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...CHARMDEC_MCP_TOOL_LIST],
  }));

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const { name, arguments: rawArgs } = request.params;
    const args = (rawArgs || {}) as Record<string, unknown>;

    const ok = (payload: unknown) => ({
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    });
    const fail = (message: string) => ({
      isError: true,
      content: [{ type: "text", text: message }],
    });

    const resolveWorkspaceId = (): string | null => {
      if (typeof args.workspaceId === "string" && args.workspaceId.trim()) {
        return args.workspaceId.trim();
      }
      const list = store.listWorkspaces();
      return list.length > 0 ? list[0].id : null;
    };

    try {
      switch (name) {
        case "charmdec_list_workspaces": {
          const list = store.listWorkspaces().map(ws => {
            const snap = store.getWorkspaceSnapshot(ws.id);
            const openAnnotations =
              snap?.annotations.filter(a => a.status === "open").length ?? 0;
            return {
              ...ws,
              evidenceCount: snap?.evidence.length ?? 0,
              activeClaimCount: snap?.summary.totalActive ?? 0,
              viewCount: snap?.views.length ?? 0,
              openAnnotations,
            };
          });
          return ok({ workspaces: list });
        }

        case "charmdec_create_workspace": {
          const ws = store.createWorkspace(String(args.name || "Untitled"), {
            repairMode: (args.repairMode as RepairMode) || "assisted",
          });
          bus.emitChange(ws.id, "workspace_created");
          return ok({ workspace: ws });
        }

        case "charmdec_get_workspace": {
          const wsId = resolveWorkspaceId();
          if (!wsId) return fail("No workspaces exist yet.");
          const snap = store.getWorkspaceSnapshot(wsId);
          if (!snap) return fail(`Workspace not found: ${wsId}`);

          const includeSup = Boolean(args.includeSuperseded);
          const evidence = snap.evidence.map(e => ({
            label: e.label,
            id: e.id,
            toolName: e.meta.toolName,
            toolClass: e.toolClass,
            status: e.status,
            runtime: e.meta.runtime,
            derivedFrom: e.derivedFrom.map(d => `E${d + 1}`),
            contentLength: e.meta.prettyText.length,
            preview: e.meta.prettyText.slice(0, 240),
          }));
          const claims = snap.claims
            .filter(c => includeSup || c.status !== "superseded")
            .map(c => ({
              label: c.label,
              id: c.id,
              effectiveKind: c.effectiveKind,
              claimedKind: c.claimedKind,
              status: c.status,
              statement: c.meta.statement,
              evidence:
                c.evidenceId.tag === "present" ? `E${c.evidenceId.id + 1}` : null,
              premises: c.premises.map(p => `C${p + 1}`),
              ...(c.premiseGroups.length > 0
                ? {
                    premiseGroups: c.premiseGroups.map(g =>
                      g.map(p => `C${p + 1}`)
                    ),
                  }
                : {}),
              anchorVerified: c.anchorVerified,
              anchorReason: c.meta.witness?.reason,
              sourceIds: c.meta.sourceIds,
            }));

          const failedOrEmptyEvidence = evidence.filter(
            e => e.status === "error" || e.status === "empty" || e.status === "retracted"
          );
          const openAnnotations = snap.annotations.filter(a => a.status === "open");

          return ok({
            workspace: snap.workspace,
            summary: snap.summary,
            evidence,
            failedOrEmptyEvidence,
            claims,
            views: snap.views.map(v => ({
              id: v.id,
              slug: v.slug,
              kind: v.kind,
              title: v.title,
              updatedAt: v.updatedAt,
            })),
            openAnnotations,
            allAnnotationsCount: snap.annotations.length,
            promotions: snap.promotions,
          });
        }

        case "charmdec_list_tools": {
          const filter = typeof args.server === "string" ? args.server.trim() : "";
          const servers = mcp
            .getStatus()
            .filter(s => !filter || s.name === filter);
          const tools = mcp
            .getTools()
            .filter(t => !filter || t.name.startsWith(`${filter}__`))
            .map(t => ({
              name: t.name,
              description: t.description,
              ...mcp.getToolMetadata(t.name),
            }));
          return ok({ servers, tools });
        }

        case "charmdec_call_tool": {
          const wsId = resolveWorkspaceId();
          if (!wsId) return fail("Workspace ID is required.");
          const toolName = String(args.toolName || "");
          const toolArgs = (args.args as Record<string, unknown>) || {};
          const derivedFrom = normalizeIdList(args.derivedFrom, "E") || [];

          const settings = store.loadSettings();
          const sepIdx = toolName.indexOf("__");
          const serverName = sepIdx === -1 ? "" : toolName.slice(0, sepIdx);
          if (
            settings.blockedTools.includes(toolName) ||
            (serverName && settings.blockedServers.includes(serverName))
          ) {
            return fail(`Tool "${toolName}" is blocked in settings.`);
          }

          const meta = mcp.getToolMetadata(toolName);
          const res = await mcp.callTool(toolName, toolArgs);
          const status: EvidenceStatus = res.isError
            ? "error"
            : res.isEmpty || isEmptyToolOutput(res.text)
              ? "empty"
              : "valid";

          const rec = store.recordEvidence(wsId, {
            toolClass: meta.toolClass,
            status,
            derivedFrom,
            toolName,
            args: toolArgs,
            contentText: res.text,
            runtime: "mcp",
            artifacts: res.artifacts,
          });
          bus.emitChange(wsId, `evidence_recorded:E${rec.evidenceId + 1}`);

          return ok({
            evidenceId: rec.evidenceId,
            label: `E${rec.evidenceId + 1}`,
            toolName,
            toolClass: meta.toolClass,
            status,
            contentLength: rec.meta.prettyText.length,
            preview: rec.meta.prettyText.slice(0, 2000),
          });
        }

        case "charmdec_inspect_evidence": {
          const wsId = resolveWorkspaceId();
          if (!wsId) return fail("Workspace ID is required.");
          const evIdx = parseIndex(args.evidenceId, "E");
          if (evIdx === null) return fail(`Invalid evidenceId: ${String(args.evidenceId)}`);
          const meta = store.getEvidenceMeta(wsId, evIdx);
          const ledger = store.getLedger(wsId);
          if (!meta || evIdx >= ledger.evidence.length) {
            return fail(`Evidence E${evIdx + 1} not found`);
          }
          const evRec = ledger.evidence[evIdx];

          let jsonpathValue: unknown = undefined;
          let jsonpathFound: boolean | undefined = undefined;
          if (typeof args.jsonpath === "string" && args.jsonpath.trim()) {
            const segs = parseJsonPath(args.jsonpath);
            if (!segs) return fail(`Invalid jsonpath: ${args.jsonpath}`);
            const parsed = JSON.parse(meta.contentText);
            const resolved = resolveJsonPath(parsed, segs);
            jsonpathFound = resolved.found;
            jsonpathValue = resolved.value;
          }

          const offset = Math.max(0, Number(args.offset || 0));
          const limit = Math.min(20_000, Math.max(100, Number(args.limit || 4000)));
          const slice = meta.prettyText.slice(offset, offset + limit);

          return ok({
            label: `E${evIdx + 1}`,
            id: evIdx,
            toolName: meta.toolName,
            toolClass: evRec.toolClass,
            status: evRec.status,
            runtime: meta.runtime,
            derivedFrom: evRec.derivedFrom.map(d => `E${d + 1}`),
            contentHash: meta.contentHash,
            codeText: meta.codeText,
            retractImpactClaims: previewRetractEvidenceImpact(ledger, evIdx).map(
              id => `C${id + 1}`
            ),
            ...(jsonpathFound !== undefined
              ? { jsonpathFound, jsonpathValue }
              : {
                  offset,
                  totalLength: meta.prettyText.length,
                  slice,
                }),
          });
        }

        case "charmdec_run_script": {
          const wsId = resolveWorkspaceId();
          if (!wsId) return fail("Workspace ID is required.");
          const sourceTs = String(args.sourceTs || "");
          const params = (args.params as Record<string, unknown>) || {};
          const saveAs = args.saveAs as
            | { name?: string; description?: string }
            | undefined;

          const execRes = await executeEpistemicScript(store, mcp, {
            workspaceId: wsId,
            sourceTs,
            params,
          });

          let scriptId: string | undefined;
          if (saveAs?.name) {
            const saved = store.saveScript({
              workspaceId: wsId,
              name: saveAs.name,
              description: saveAs.description || "",
              params: Object.keys(params).map(k => ({
                name: k,
                description: k,
                defaultValue: serializeScriptParamDefault(params[k]),
              })),
              sourceTs,
            });
            scriptId = saved.id;
          }

          const run = store.recordScriptRun({
            workspaceId: wsId,
            scriptId,
            sourceTs,
            params,
            status: execRes.status,
            outputJson:
              execRes.output !== undefined
                ? JSON.stringify(execRes.output)
                : undefined,
            error: execRes.error,
            evidenceIds: execRes.evidenceIds,
            claimIds: execRes.claimIds,
            durationMs: execRes.durationMs,
          });
          bus.emitChange(wsId, `script_run:${run.id}`);

          return ok({
            runId: run.id,
            status: execRes.status,
            evidenceCreated: execRes.evidenceIds.map(id => `E${id + 1}`),
            claimsCreated: execRes.claimIds.map(id => `C${id + 1}`),
            output: execRes.output,
            error: execRes.error,
            durationMs: execRes.durationMs,
          });
        }

        case "charmdec_submit_claims": {
          const wsId = resolveWorkspaceId();
          if (!wsId) return fail("Workspace ID is required.");
          const rawClaims = Array.isArray(args.claims)
            ? (args.claims as Array<Record<string, unknown>>)
            : [];

          const ws = store.getWorkspace(wsId);
          const hasSupersede = rawClaims.some(
            item =>
              item.supersedes !== undefined &&
              item.supersedes !== null &&
              String(item.supersedes).trim() !== ""
          );
          if (hasSupersede && ws && (ws.repairMode === "strict" || ws.maxRepairRounds <= 0)) {
            return fail(
              "Superseding claim repairs are forbidden in Strict Audit mode (maxRepairRounds = 0)."
            );
          }

          if (hasSupersede) {
            const currentLedger = store.getLedger(wsId);
            const supersededInBatch = new Set<number>();
            for (const item of rawClaims) {
              if (
                item.supersedes === undefined ||
                item.supersedes === null ||
                String(item.supersedes).trim() === ""
              ) {
                continue;
              }
              const oldIdx = parseIndex(item.supersedes, "C");
              if (oldIdx === null || oldIdx < 0 || oldIdx >= currentLedger.claims.length) {
                return fail(
                  `Cannot supersede non-existent claim: ${String(item.supersedes)}`
                );
              }
              const existing = currentLedger.claims[oldIdx];
              if (existing.supersededBy.tag === "present") {
                const replacementLabel = `C${existing.supersededBy.id + 1}`;
                return fail(
                  `Claim C${oldIdx + 1} was already superseded by ${replacementLabel}; supersede ${replacementLabel} instead.`
                );
              }
              if (supersededInBatch.has(oldIdx)) {
                return fail(
                  `Claim C${oldIdx + 1} cannot be superseded more than once in the same batch.`
                );
              }
              supersededInBatch.add(oldIdx);
            }
          }

          const localMap = new Map<string, number>();
          const submitted: Array<Record<string, unknown>> = [];

          for (const item of rawClaims) {
            const evIdx = parseIndex(item.evidenceId, "E");
            const evOpt: OptId =
              evIdx !== null ? { tag: "present", id: evIdx } : { tag: "absent" };

            let anchorVerified = false;
            let witness = undefined;
            let matchedText = "";

            if (evOpt.tag === "present") {
              const evMeta = store.getEvidenceMeta(wsId, evOpt.id);
              if (evMeta) {
                const anchorSpec = (item.anchor as AnchorSpec) || { type: "whole" };
                witness = verifyAnchor(
                  evMeta.contentText,
                  evMeta.prettyText,
                  anchorSpec
                );
                anchorVerified = witness.verified;
                matchedText = witness.matchedText || "";
              }
            }

            const resolvePremiseRef = (p: unknown): number => {
              if (typeof p === "string" && localMap.has(p)) {
                return localMap.get(p)!;
              }
              const idx = parseIndex(p, "C");
              return idx !== null ? idx : -1;
            };

            let premiseGroups: number[][] | undefined;
            if (Array.isArray(item.premiseGroups)) {
              premiseGroups = (item.premiseGroups as unknown[]).map(grp =>
                Array.isArray(grp) ? grp.map(resolvePremiseRef) : []
              );
            }
            const premises: number[] = Array.isArray(item.premises)
              ? (item.premises as unknown[]).map(resolvePremiseRef)
              : [];

            const sourceIds = Array.isArray(item.sourceIds)
              ? item.sourceIds.map(String)
              : undefined;
            const locatorOk = hasSourceLocator(
              sourceIds,
              matchedText,
              String(item.statement || "")
            );
            const oldIdx = parseIndex(item.supersedes, "C");

            const saved =
              oldIdx !== null
                ? store.supersedeClaim(wsId, {
                    oldClaimId: oldIdx,
                    claimedKind: item.kind as ClaimKind,
                    evidenceId: evOpt,
                    anchorVerified,
                    hasLocator: locatorOk,
                    premises,
                    ...(premiseGroups !== undefined ? { premiseGroups } : {}),
                    statement: String(item.statement || ""),
                    reasoning: item.reasoning ? String(item.reasoning) : undefined,
                    anchor: item.anchor as AnchorSpec | undefined,
                    witness,
                    sourceIds,
                  })
                : store.assertClaim(wsId, {
                    claimedKind: item.kind as ClaimKind,
                    evidenceId: evOpt,
                    anchorVerified,
                    hasLocator: locatorOk,
                    premises,
                    ...(premiseGroups !== undefined ? { premiseGroups } : {}),
                    statement: String(item.statement || ""),
                    reasoning: item.reasoning ? String(item.reasoning) : undefined,
                    anchor: item.anchor as AnchorSpec | undefined,
                    witness,
                    sourceIds,
                  });

            if (typeof item.localId === "string" && item.localId) {
              localMap.set(item.localId, saved.claimId);
            }
            const rec = saved.ledger.claims[saved.claimId];
            submitted.push({
              label: `C${saved.claimId + 1}`,
              claimId: saved.claimId,
              claimedKind: rec.claimedKind,
              effectiveKind: rec.effectiveKind,
              status: rec.status,
              anchorReason: witness && !witness.verified ? witness.reason : undefined,
            });
          }

          bus.emitChange(wsId, "claims_submitted");
          const summary = summarizeLedger(store.getLedger(wsId).claims);
          return ok({ claims: submitted, summary });
        }

        case "charmdec_publish_view": {
          const wsId = resolveWorkspaceId();
          if (!wsId) return fail("Workspace ID is required.");
          const kind = args.kind as CanvasViewKind;
          const title = String(args.title || "Untitled View");
          const description = args.description ? String(args.description) : undefined;
          const slug = args.slug ? String(args.slug) : undefined;
          const spec = normalizeViewSpec(kind, args.spec);

          const view = store.publishView({
            workspaceId: wsId,
            slug,
            kind,
            title,
            description,
            spec,
          });
          bus.emitChange(wsId, `view_published:${view.id}`);
          return ok({ view });
        }

        case "charmdec_retract": {
          const wsId = resolveWorkspaceId();
          if (!wsId) return fail("Workspace ID is required.");
          const evIdx = parseIndex(args.evidenceId, "E");
          const clIdx = parseIndex(args.claimId, "C");
          if (evIdx === null && clIdx === null) {
            return fail("Provide either evidenceId (e.g. 'E1') or claimId (e.g. 'C1').");
          }
          if (evIdx !== null) store.retractEvidence(wsId, evIdx);
          if (clIdx !== null) store.retractClaim(wsId, clIdx);
          bus.emitChange(wsId, "retracted");
          return ok({ summary: summarizeLedger(store.getLedger(wsId).claims) });
        }

        case "charmdec_resolve_annotation": {
          const wsId = resolveWorkspaceId();
          if (!wsId) return fail("Workspace ID is required.");
          const ann = store.resolveAnnotation(
            wsId,
            String(args.annotationId || ""),
            args.resolution ? String(args.resolution) : undefined
          );
          if (!ann) return fail("Annotation not found.");
          bus.emitChange(wsId, `annotation_resolved:${ann.id}`);
          return ok({ annotation: ann });
        }

        case "charmdec_prepare_promotion": {
          const wsId = resolveWorkspaceId();
          if (!wsId) return fail("Workspace ID is required.");
          const snap = store.getWorkspaceSnapshot(wsId);
          if (!snap) return fail(`Workspace ${wsId} not found.`);

          const claimIds = args.claimIds
            ? normalizeIdList(args.claimIds, "C")
            : undefined;
          const bundle = buildEigeniusPromotionBundle(snap, {
            claimIds,
            includeInferred: Boolean(args.includeInferred),
            includeDisputed: Boolean(args.includeDisputed),
            namespace:
              typeof args.namespace === "string" && args.namespace.trim()
                ? args.namespace.trim()
                : undefined,
            docId:
              typeof args.docId === "string" && args.docId.trim()
                ? args.docId.trim()
                : undefined,
            ontologyMode:
              args.ontologyMode === "prov" || args.ontologyMode === "reflection"
                ? args.ontologyMode
                : undefined,
          });
          return ok(bundle);
        }

        case "charmdec_import_eigenius": {
          const wsId = resolveWorkspaceId();
          if (!wsId) return fail("Workspace ID is required.");
          const roots = Array.isArray(args.roots) ? (args.roots as unknown[]).map(String) : [];
          const { record, label } = await importEigeniusIntoWorkspace({ store, mcp, bus }, wsId, {
            branch: String(args.branch || ""),
            roots,
            followPrefixes: Array.isArray(args.followPrefixes)
              ? (args.followPrefixes as unknown[]).map(String)
              : undefined,
            maxNodes: typeof args.maxNodes === "number" ? args.maxNodes : undefined,
            maxDepth: typeof args.maxDepth === "number" ? args.maxDepth : undefined,
            query: typeof args.query === "string" ? args.query : undefined,
          });
          const g = record.graph;
          return ok({
            importId: record.id,
            evidence: label,
            branch: g.branch,
            headLayer: g.headLayer,
            contentHash: g.contentHash,
            counts: g.counts,
            truncated: g.truncated,
            missing: g.missing,
            nodes: g.nodes.map((n, i) => ({
              index: i,
              iri: n.iri,
              shortName: n.shortName,
              role: n.role,
              verdict: n.verdict,
              kernelVerdict: n.kernelVerdict,
              verdictSource: n.verdictSource,
              found: n.found,
            })),
          });
        }

        case "charmdec_record_promotion": {
          const wsId = resolveWorkspaceId();
          if (!wsId) return fail("Workspace ID is required.");
          const branch = String(args.branch || "main").trim() || "main";
          const layerId = String(args.layerId || "").trim();
          const entries = Array.isArray(args.entries)
            ? (args.entries as Array<Record<string, unknown>>)
            : [];
          if (!layerId || entries.length === 0) {
            return fail("layerId and non-empty entries array are required.");
          }

          const ledger = store.getLedger(wsId);
          const validatedEntries: Array<{
            targetType: PromotionTargetType;
            targetId: string;
            resourceIri: string;
            taskId?: string;
            verdict?: string;
            notes?: string;
            proof?: import("../types.js").EigeniusProofSpec;
          }> = [];

          for (const entry of entries) {
            const targetType = String(entry.targetType || "claim") as PromotionTargetType;
            const resourceIri = String(entry.resourceIri || "").trim();
            if (!resourceIri) {
              return fail("Each promotion entry requires a non-empty resourceIri.");
            }

            let normalizedTargetId = String(entry.targetId ?? "").trim();
            if (targetType === "claim") {
              const idx = parseIndex(normalizedTargetId, "C");
              if (idx === null || idx < 0 || idx >= ledger.claims.length) {
                return fail(`Promotion target claim does not exist: ${normalizedTargetId}`);
              }
              normalizedTargetId = String(idx);
            } else if (targetType === "evidence") {
              const idx = parseIndex(normalizedTargetId, "E");
              if (idx === null || idx < 0 || idx >= ledger.evidence.length) {
                return fail(`Promotion target evidence does not exist: ${normalizedTargetId}`);
              }
              normalizedTargetId = String(idx);
            } else if (targetType === "workspace") {
              normalizedTargetId = normalizedTargetId || "workspace";
            } else {
              return fail(`Invalid promotion targetType: ${String(entry.targetType)}`);
            }

            validatedEntries.push({
              targetType,
              targetId: normalizedTargetId,
              resourceIri,
              taskId: entry.taskId ? String(entry.taskId) : undefined,
              verdict: entry.verdict ? String(entry.verdict) : undefined,
              notes: entry.notes ? String(entry.notes) : undefined,
              proof:
                entry.proof && typeof entry.proof === "object"
                  ? (entry.proof as import("../types.js").EigeniusProofSpec)
                  : undefined,
            });
          }

          const recorded = validatedEntries.map(entry =>
            store.recordPromotion(wsId, {
              targetType: entry.targetType,
              targetId: entry.targetId,
              branch,
              layerId,
              resourceIri: entry.resourceIri,
              taskId: entry.taskId,
              verdict: entry.verdict,
              notes: entry.notes,
              proof: entry.proof,
            })
          );

          bus.emitChange(wsId, `eigenius_promoted:${layerId.slice(0, 12)}`);
          return ok({ recordedCount: recorded.length, promotions: recorded });
        }

        default:
          return fail(`Unknown CharmDec MCP tool: ${name}`);
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  return server;
}
