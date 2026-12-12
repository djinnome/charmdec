import fs from "node:fs";
import path from "node:path";
import express from "express";
import cors from "cors";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  previewRetractClaimImpact,
  previewRetractClaimsImpact,
  previewRetractEvidenceImpact,
} from "../../core/src/ops.js";
import type { SqliteLedgerStore } from "./store/sqlite-store.js";
import type { MCPManager } from "./mcp/manager.js";
import { LLMService, scrubKeys } from "./llm/index.js";
import { ChatOrchestrator } from "./chat/orchestrator.js";
import { executeEpistemicScript } from "./runner/quickjs-runner.js";
import { WorkspaceEventBus } from "./events/bus.js";
import { createCharmDecMcpServer } from "./mcp-server/create-server.js";
import { importEigeniusIntoWorkspace } from "./eigenius/import.js";
import type {
  AnnotationStance,
  AnnotationTargetType,
  CanvasViewKind,
  CanvasViewSpec,
  EigeniusProofSpec,
  ProviderName,
  RepairMode,
  ScriptParamSpec,
} from "./types.js";

const DEFAULT_MODELS: Record<ProviderName, string[]> = {
  vertex: [
    "gemini-4-carbon",
    "gemini-4-neon",
    "gemini-4-argon",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.5-flash-lite",
    "claude-fable-5-2",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-opus-4-8",
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
    "openai/gpt-oss-120b-maas",
    "openai/gpt-oss-20b-maas",
  ],
  anthropic: [
    "claude-fable-5-2",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-opus-4-8",
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
  ],
  bedrock: [
    "global.anthropic.claude-fable-5-2",
    "global.anthropic.claude-opus-5-5",
    "global.anthropic.claude-sonnet-5-5",
    "global.anthropic.claude-haiku-5-5",
    "global.anthropic.claude-opus-4-8",
    "global.anthropic.claude-sonnet-4-6",
  ],
  openai: ["gpt-5.5", "gpt-5.5-pro", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-4.1"],
  gemini: [
    "gemini-4-carbon",
    "gemini-4-neon",
    "gemini-4-argon",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash",
  ],
  ollama: ["llama3.2", "qwen2.5-coder"],
};

export interface AppDeps {
  store: SqliteLedgerStore;
  mcp: MCPManager;
  bus?: WorkspaceEventBus;
  llmService?: LLMService;
  /** Optional directory containing built frontend assets (e.g. `web/dist`). */
  webDistDir?: string;
  /** Optional bearer token required on `/mcp` (`Authorization: Bearer <token>`). */
  mcpToken?: string;
}

export function createApp(deps: AppDeps): express.Express {
  const { store, mcp } = deps;
  const bus = deps.bus ?? new WorkspaceEventBus();
  const llmService = deps.llmService ?? new LLMService();
  const orchestrator = new ChatOrchestrator(store, mcp);
  const mcpToken = deps.mcpToken?.trim() || "";

  const app = express();
  app.set("trust proxy", 1);
  app.use(cors());
  app.use(express.json({ limit: "10mb" }));

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, name: "charmdec-server", mcpEndpoint: "/mcp" });
  });

  // -------------------------------------------------------------------------
  // Streamable HTTP MCP Server (`/mcp`) — connects Antigravity / Claude Code
  // directly to CharmDec's verified SQLite Ledger, biomedical MCP tools,
  // QuickJS-WASM runner, and live browser Canvas!
  // -------------------------------------------------------------------------

  app.post("/mcp", async (req, res) => {
    if (mcpToken) {
      const auth = req.headers.authorization || "";
      if (auth !== `Bearer ${mcpToken}`) {
        res.status(401).json({
          jsonrpc: "2.0",
          error: { code: -32001, message: "Unauthorized: valid Bearer token required" },
          id: null,
        });
        return;
      }
    }
    try {
      const mcpServer = createCharmDecMcpServer({ store, mcp, bus });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on("close", () => {
        transport.close().catch(() => {});
        mcpServer.close().catch(() => {});
      });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
          id: null,
        });
      }
    }
  });

  // Stateless Streamable HTTP MCP: reject GET/DELETE cleanly with 405 so remote
  // MCP clients never hang waiting on an unsupported SSE GET stream.
  app.all("/mcp", (_req, res) => {
    res.setHeader("Allow", "POST");
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method Not Allowed: stateless /mcp endpoint accepts POST only",
      },
      id: null,
    });
  });

  // -------------------------------------------------------------------------
  // Live SSE Event Streams (Server -> Browser real-time sync)
  // -------------------------------------------------------------------------

  app.get("/api/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    const unsub = bus.subscribeGlobal(ev => {
      res.write(`event: workspace_changed\ndata: ${JSON.stringify(ev)}\n\n`);
    });
    const ping = setInterval(() => {
      res.write(`: ping\n\n`);
    }, 20_000);

    req.on("close", () => {
      clearInterval(ping);
      unsub();
    });
  });

  app.get("/api/workspaces/:id/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const wsId = req.params.id;
    res.write(`event: connected\ndata: ${JSON.stringify({ workspaceId: wsId })}\n\n`);
    const unsub = bus.subscribeWorkspace(wsId, ev => {
      res.write(`event: snapshot_updated\ndata: ${JSON.stringify(ev)}\n\n`);
    });
    const ping = setInterval(() => {
      res.write(`: ping\n\n`);
    }, 20_000);

    req.on("close", () => {
      clearInterval(ping);
      unsub();
    });
  });

  // -------------------------------------------------------------------------
  // Workspaces & Hydrated Ledger Snapshots
  // -------------------------------------------------------------------------

  app.get("/api/workspaces", (_req, res) => {
    res.json(store.listWorkspaces());
  });

  app.post("/api/workspaces", (req, res) => {
    const { name = "Untitled Investigation", repairMode } = req.body as {
      name?: string;
      repairMode?: RepairMode;
    };
    const ws = store.createWorkspace(name, { repairMode });
    bus.emitChange(ws.id, "workspace_created");
    res.status(201).json(store.getWorkspaceSnapshot(ws.id));
  });

  app.get("/api/workspaces/:id", (req, res) => {
    const snap = store.getWorkspaceSnapshot(req.params.id);
    if (!snap) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    res.json(snap);
  });

  app.patch("/api/workspaces/:id", (req, res) => {
    const { name, repairMode, maxRepairRounds } = req.body as {
      name?: string;
      repairMode?: RepairMode;
      maxRepairRounds?: number;
    };
    const updated = store.updateWorkspace(req.params.id, {
      name,
      repairMode,
      maxRepairRounds,
    });
    if (!updated) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    res.json(updated);
  });

  app.delete("/api/workspaces/:id", (req, res) => {
    store.deleteWorkspace(req.params.id);
    res.status(204).end();
  });

  // -------------------------------------------------------------------------
  // Evidence & Claim Retraction + Pure Verified Impact Preview
  // -------------------------------------------------------------------------

  app.get("/api/workspaces/:id/evidence/:evidenceId/impact", (req, res) => {
    const ws = store.getWorkspace(req.params.id);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    const evId = Number.parseInt(req.params.evidenceId, 10);
    const ledger = store.getLedger(ws.id);
    const impactedClaimIds = previewRetractEvidenceImpact(ledger, evId);
    res.json({
      evidenceId: evId,
      impactedClaimIds,
      impactedLabels: impactedClaimIds.map(id => `C${id + 1}`),
    });
  });

  app.post("/api/workspaces/:id/evidence/:evidenceId/retract", (req, res) => {
    const ws = store.getWorkspace(req.params.id);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    const evId = Number.parseInt(req.params.evidenceId, 10);
    store.retractEvidence(ws.id, evId);
    bus.emitChange(ws.id, `evidence_retracted:E${evId + 1}`);
    res.json(store.getWorkspaceSnapshot(ws.id));
  });

  // Joint what-if retract of several claims: /claims/impact?ids=0,3,7
  app.get("/api/workspaces/:id/claims/impact", (req, res) => {
    const ws = store.getWorkspace(req.params.id);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    const ids = String(req.query.ids || "")
      .split(",")
      .map(s => Number.parseInt(s, 10))
      .filter(n => Number.isFinite(n));
    const impactedClaimIds = previewRetractClaimsImpact(store.getLedger(ws.id), ids);
    res.json({
      claimIds: ids,
      impactedClaimIds,
      impactedLabels: impactedClaimIds.map(id => `C${id + 1}`),
    });
  });

  app.get("/api/workspaces/:id/claims/:claimId/impact", (req, res) => {
    const ws = store.getWorkspace(req.params.id);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    const claimId = Number.parseInt(req.params.claimId, 10);
    const ledger = store.getLedger(ws.id);
    const impactedClaimIds = previewRetractClaimImpact(ledger, claimId);
    res.json({
      claimId,
      impactedClaimIds,
      impactedLabels: impactedClaimIds.map(id => `C${id + 1}`),
    });
  });

  app.post("/api/workspaces/:id/claims/:claimId/retract", (req, res) => {
    const ws = store.getWorkspace(req.params.id);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    const claimId = Number.parseInt(req.params.claimId, 10);
    store.retractClaim(ws.id, claimId);
    bus.emitChange(ws.id, `claim_retracted:C${claimId + 1}`);
    res.json(store.getWorkspaceSnapshot(ws.id));
  });

  // -------------------------------------------------------------------------
  // Canvas Views & Two-Way User Annotations
  // -------------------------------------------------------------------------

  app.post("/api/workspaces/:id/views", (req, res) => {
    const ws = store.getWorkspace(req.params.id);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    const { id, slug, kind, title, description, spec } = req.body as {
      id?: string;
      slug?: string;
      kind: CanvasViewKind;
      title: string;
      description?: string;
      spec: CanvasViewSpec;
    };
    if (!kind || !title || !spec) {
      res.status(400).json({ error: "kind, title, and spec are required" });
      return;
    }
    const view = store.publishView({
      id,
      workspaceId: ws.id,
      slug,
      kind,
      title,
      description,
      spec,
    });
    bus.emitChange(ws.id, `view_published:${view.id}`);
    res.status(201).json(view);
  });

  app.delete("/api/workspaces/:id/views/:viewId", (req, res) => {
    store.deleteView(req.params.id, req.params.viewId);
    bus.emitChange(req.params.id, `view_deleted:${req.params.viewId}`);
    res.status(204).end();
  });

  app.post("/api/workspaces/:id/annotations", (req, res) => {
    const ws = store.getWorkspace(req.params.id);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    const { targetType, targetId, stance = "note", body } = req.body as {
      targetType: AnnotationTargetType;
      targetId: string;
      stance?: AnnotationStance;
      body: string;
    };
    if (!targetType || targetId === undefined || !body?.trim()) {
      res.status(400).json({ error: "targetType, targetId, and body are required" });
      return;
    }
    const ann = store.addAnnotation({
      workspaceId: ws.id,
      targetType,
      targetId: String(targetId),
      stance,
      body: body.trim(),
    });
    bus.emitChange(ws.id, `annotation_added:${ann.id}`);
    res.status(201).json(ann);
  });

  app.patch("/api/workspaces/:id/annotations/:annotationId", (req, res) => {
    const { resolution } = req.body as { resolution?: string };
    const updated = store.resolveAnnotation(
      req.params.id,
      req.params.annotationId,
      resolution
    );
    if (!updated) {
      res.status(404).json({ error: "Annotation not found" });
      return;
    }
    bus.emitChange(req.params.id, `annotation_resolved:${updated.id}`);
    res.json(updated);
  });

  app.delete("/api/workspaces/:id/annotations/:annotationId", (req, res) => {
    store.deleteAnnotation(req.params.id, req.params.annotationId);
    bus.emitChange(req.params.id, `annotation_deleted:${req.params.annotationId}`);
    res.status(204).end();
  });

  // -------------------------------------------------------------------------
  // Eigenius Promotion Links
  // -------------------------------------------------------------------------

  app.get("/api/workspaces/:id/promotions", (req, res) => {
    res.json(store.getPromotions(req.params.id));
  });

  app.post("/api/workspaces/:id/promotions", (req, res) => {
    const ws = store.getWorkspace(req.params.id);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    const { targetType, targetId, branch, layerId, resourceIri, taskId, verdict, notes, proof } =
      req.body as {
        targetType: "evidence" | "claim" | "workspace";
        targetId: string;
        branch: string;
        layerId: string;
        resourceIri: string;
        taskId?: string;
        verdict?: string;
        notes?: string;
        proof?: EigeniusProofSpec;
      };
    if (!targetType || !targetId || !branch || !layerId || !resourceIri) {
      res.status(400).json({
        error: "targetType, targetId, branch, layerId, and resourceIri are required",
      });
      return;
    }
    const rec = store.recordPromotion(ws.id, {
      targetType,
      targetId,
      branch,
      layerId,
      resourceIri,
      taskId,
      verdict,
      notes,
      proof,
    });
    bus.emitChange(ws.id, `eigenius_promoted:${layerId.slice(0, 12)}`);
    res.status(201).json(rec);
  });

  // Eigenius → CharmDec read-only kernel import
  app.post("/api/workspaces/:id/eigenius/import", async (req, res) => {
    const ws = store.getWorkspace(req.params.id);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    const body = (req.body || {}) as {
      branch?: string;
      roots?: string[];
      followPrefixes?: string[];
      maxNodes?: number;
      maxDepth?: number;
      query?: string;
    };
    try {
      const { record, label } = await importEigeniusIntoWorkspace({ store, mcp, bus }, ws.id, {
        branch: String(body.branch || ""),
        roots: Array.isArray(body.roots) ? body.roots.map(String) : [],
        followPrefixes: Array.isArray(body.followPrefixes) ? body.followPrefixes.map(String) : undefined,
        maxNodes: typeof body.maxNodes === "number" ? body.maxNodes : undefined,
        maxDepth: typeof body.maxDepth === "number" ? body.maxDepth : undefined,
        query: typeof body.query === "string" ? body.query : undefined,
      });
      res.status(201).json({ ...record, evidenceLabel: label });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // -------------------------------------------------------------------------
  // Epistemic Code-Mode Scripts (Save & Direct Replay)
  // -------------------------------------------------------------------------

  app.post("/api/workspaces/:id/scripts", (req, res) => {
    const ws = store.getWorkspace(req.params.id);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    const { id, name, description = "", params = [], sourceTs } = req.body as {
      id?: string;
      name: string;
      description?: string;
      params?: ScriptParamSpec[];
      sourceTs: string;
    };
    if (!name || !sourceTs) {
      res.status(400).json({ error: "name and sourceTs are required" });
      return;
    }
    const saved = store.saveScript({
      id,
      workspaceId: ws.id,
      name,
      description,
      params,
      sourceTs,
    });
    res.status(201).json(saved);
  });

  app.post("/api/workspaces/:id/scripts/run", async (req, res) => {
    const ws = store.getWorkspace(req.params.id);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }
    const { scriptId, sourceTs, params = {} } = req.body as {
      scriptId?: string;
      sourceTs?: string;
      params?: Record<string, unknown>;
    };

    let code = sourceTs;
    if (!code && scriptId) {
      const found = store.getScripts(ws.id).find(s => s.id === scriptId);
      code = found?.sourceTs;
    }
    if (!code) {
      res.status(400).json({ error: "sourceTs or valid scriptId is required" });
      return;
    }

    const execRes = await executeEpistemicScript(store, mcp, {
      workspaceId: ws.id,
      sourceTs: code,
      params,
    });

    const run = store.recordScriptRun({
      workspaceId: ws.id,
      scriptId,
      sourceTs: code,
      params,
      status: execRes.status,
      outputJson:
        execRes.output !== undefined ? JSON.stringify(execRes.output) : undefined,
      error: execRes.error,
      evidenceIds: execRes.evidenceIds,
      claimIds: execRes.claimIds,
      durationMs: execRes.durationMs,
    });

    bus.emitChange(ws.id, `script_run:${run.id}`);
    res.json({
      run,
      snapshot: store.getWorkspaceSnapshot(ws.id),
    });
  });

  // -------------------------------------------------------------------------
  // Chat SSE Streaming (Multi-Turn Persistent Ledger)
  // -------------------------------------------------------------------------

  app.post("/api/workspaces/:id/chat", async (req, res) => {
    const ws = store.getWorkspace(req.params.id);
    if (!ws) {
      res.status(404).json({ error: "Workspace not found" });
      return;
    }

    const { message, provider, model, apiKey, blockedServers, blockedTools } =
      req.body as {
        message: string;
        provider?: ProviderName;
        model?: string;
        apiKey?: string;
        blockedServers?: string[];
        blockedTools?: string[];
      };

    if (!message || !message.trim()) {
      res.status(400).json({ error: "message is required" });
      return;
    }

    const settings = store.loadSettings();
    const activeProvider = provider ?? settings.provider;
    const activeModel = model ?? settings.model;
    const effectiveKey = apiKey?.trim() || settings.apiKeys[activeProvider];

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    try {
      const llmProvider = llmService.createProvider(activeProvider, {
        apiKey: effectiveKey,
        googleCloudProject: settings.googleCloudProject,
        googleCloudLocation: settings.googleCloudLocation,
      });
      const mcpTools = mcp.getTools(
        blockedServers ?? settings.blockedServers,
        blockedTools ?? settings.blockedTools
      );

      for await (const event of orchestrator.runTurn({
        workspaceId: ws.id,
        userMessage: message,
        provider: llmProvider,
        model: activeModel,
        mcpTools,
      })) {
        res.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
      }
      res.end();
    } catch (err) {
      const safeErr = scrubKeys(err instanceof Error ? err.message : String(err));
      res.write(`event: error\ndata: ${JSON.stringify({ error: safeErr })}\n\n`);
      res.end();
    }
  });

  // -------------------------------------------------------------------------
  // MCP Status & Settings
  // -------------------------------------------------------------------------

  app.get("/api/mcp/status", (_req, res) => {
    res.json({
      servers: mcp.getStatus(),
      tools: mcp.getTools().map(t => ({
        name: t.name,
        description: t.description,
        ...mcp.getToolMetadata(t.name),
      })),
    });
  });

  app.post("/api/mcp/reconnect", async (_req, res) => {
    await mcp.connectAll();
    res.json({ servers: mcp.getStatus() });
  });

  app.get("/api/settings", (_req, res) => {
    const settings = store.loadSettings();
    res.json({
      ...settings,
      envStatus: {
        googleCloudProject: process.env.GOOGLE_CLOUD_PROJECT || "",
        googleCloudLocation: process.env.GOOGLE_CLOUD_LOCATION || "global",
        awsRegion: process.env.AWS_REGION || "",
        hasAnthropicKey: Boolean(process.env.ANTHROPIC_API_KEY),
        hasOpenaiKey: Boolean(process.env.OPENAI_API_KEY),
        hasGeminiKey: Boolean(process.env.GOOGLE_API_KEY),
      },
    });
  });

  app.put("/api/settings", (req, res) => {
    const { envStatus: _ignored, ...incoming } = req.body || {};
    const merged = { ...store.loadSettings(), ...incoming };
    store.saveSettings(merged);
    res.json({
      ...merged,
      envStatus: {
        googleCloudProject: process.env.GOOGLE_CLOUD_PROJECT || "",
        googleCloudLocation: process.env.GOOGLE_CLOUD_LOCATION || "global",
        awsRegion: process.env.AWS_REGION || "",
        hasAnthropicKey: Boolean(process.env.ANTHROPIC_API_KEY),
        hasOpenaiKey: Boolean(process.env.OPENAI_API_KEY),
        hasGeminiKey: Boolean(process.env.GOOGLE_API_KEY),
      },
    });
  });

  app.get("/api/models", (_req, res) => {
    res.json(DEFAULT_MODELS);
  });

  // -------------------------------------------------------------------------
  // Production static frontend serving (`web/dist`) — single-port hosting
  // -------------------------------------------------------------------------
  if (deps.webDistDir && fs.existsSync(path.join(deps.webDistDir, "index.html"))) {
    app.use(express.static(deps.webDistDir));
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api") || req.path === "/mcp") {
        next();
        return;
      }
      res.sendFile(path.join(deps.webDistDir!, "index.html"));
    });
  }

  return app;
}
