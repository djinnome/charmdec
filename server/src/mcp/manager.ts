import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ToolDefinition } from "../llm/types.js";
import type { ToolExecutor, ToolMetadata } from "../runner/quickjs-runner.js";
import { isEmptyToolOutput } from "../runner/quickjs-runner.js";
import type { ArtifactRecord, ToolClass } from "../types.js";

export interface RegistryServerEntry {
  dir?: string;
  /** stdio transport: command + args spawn a local server process. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * Streamable HTTP transport: connect to an already-running MCP endpoint
   * (e.g. the Eigenius orchestrator at http://localhost:8080/mcp) instead of
   * spawning a process. `${VAR}` / `${VAR:-default}` are expanded from the
   * environment so hosts can be overridden without editing the registry.
   */
  url?: string;
  headers?: Record<string, string>;
  /**
   * Glob patterns for upstream tools that must never be exposed or executed
   * through CharmDec (e.g. kernel-mutating `eigenius_load`). Fail-closed:
   * excluded tools are neither listed nor callable.
   */
  excludeTools?: string[];
  toolClass: ToolClass;
  effect: "read" | "write";
  description?: string;
  toolOverrides?: Record<string, Partial<ToolMetadata>>;
}

export interface McpRegistry {
  version: number;
  servers: Record<string, RegistryServerEntry>;
}

export interface ServerStatus {
  name: string;
  connected: boolean;
  toolClass: ToolClass;
  effect: "read" | "write";
  toolCount: number;
  error?: string;
}

interface ConnectedServer {
  name: string;
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  tools: ToolDefinition[];
  entry: RegistryServerEntry;
}

/** Expand `${VAR}` and `${VAR:-default}` from the given environment. */
export function expandEnvTemplate(
  value: string,
  env: Record<string, string | undefined> = process.env
): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, dflt?: string) => {
    const v = env[name];
    return v !== undefined && v !== "" ? v : dflt ?? "";
  });
}

export function isToolExcluded(entry: RegistryServerEntry, rawTool: string): boolean {
  return (entry.excludeTools || []).some(p => matchGlob(p, rawTool));
}

function matchGlob(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(value);
}

/**
 * Detect error envelopes formatted as plain text, Markdown (`**Error:** ...`),
 * or JSON (`{"error": "..."}`) when an MCP server doesn't set `isError: true`.
 */
export function isErrorToolOutput(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  // Strip leading Markdown emphasis/heading/blockquote/list markers
  const normalized = trimmed
    .replace(/^[\s>*_#`-]+/, "")
    .replace(/\*\*/g, "")
    .toLowerCase();

  if (
    normalized.startsWith("error:") ||
    normalized.startsWith("error calling") ||
    normalized.startsWith("execution failed:") ||
    (normalized.length < 600 &&
      (/^(status|title):\s*error\b/i.test(normalized) ||
        /\nerror:\s*\S/i.test(normalized)) &&
      /\berror:\s*\S/i.test(normalized))
  ) {
    return true;
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (
        typeof parsed.error === "string" &&
        parsed.error.trim().length > 0 &&
        parsed.results === undefined &&
        parsed.data === undefined
      ) {
        return true;
      }
    } catch {
      // ignore non-JSON
    }
  }

  return false;
}

/**
 * Resolves a tool's epistemic class & effect strictly from declarative
 * `registry.json` metadata — failing closed to `unclassified` for unknown servers.
 */
export function resolveToolMetadataFromRegistry(
  registry: McpRegistry,
  qualifiedToolName: string
): ToolMetadata {
  const sepIdx = qualifiedToolName.indexOf("__");
  if (sepIdx === -1) {
    return { toolClass: "unclassified", effect: "read" };
  }
  const serverName = qualifiedToolName.slice(0, sepIdx);
  const rawTool = qualifiedToolName.slice(sepIdx + 2);
  const entry = registry.servers[serverName];
  if (!entry) {
    return { toolClass: "unclassified", effect: "read" };
  }

  let toolClass: ToolClass = entry.toolClass;
  let effect: "read" | "write" = entry.effect;

  if (entry.toolOverrides) {
    for (const [pattern, override] of Object.entries(entry.toolOverrides)) {
      if (matchGlob(pattern, rawTool)) {
        if (override.toolClass) toolClass = override.toolClass;
        if (override.effect) effect = override.effect;
      }
    }
  }

  return { toolClass, effect };
}

export class MCPManager implements ToolExecutor {
  private registry: McpRegistry;
  private mcpRootDir: string;
  private servers = new Map<string, ConnectedServer>();
  private errors = new Map<string, string>();

  constructor(mcpRootDir: string, registry?: McpRegistry) {
    this.mcpRootDir = mcpRootDir;
    if (registry) {
      this.registry = registry;
    } else {
      const regPath = path.join(mcpRootDir, "registry.json");
      if (fs.existsSync(regPath)) {
        this.registry = JSON.parse(fs.readFileSync(regPath, "utf-8")) as McpRegistry;
      } else {
        this.registry = { version: 1, servers: {} };
      }
    }
  }

  getRegistry(): McpRegistry {
    return this.registry;
  }

  getToolMetadata(toolName: string): ToolMetadata {
    return resolveToolMetadataFromRegistry(this.registry, toolName);
  }

  async connectAll(enabledServers?: string[]): Promise<void> {
    const entries = Object.entries(this.registry.servers).filter(
      ([name]) => !enabledServers || enabledServers.includes(name)
    );
    await Promise.allSettled(
      entries.map(([name, entry]) => this.connectServer(name, entry))
    );
  }

  async connectServer(name: string, entry: RegistryServerEntry): Promise<void> {
    try {
      await this.disconnectServer(name);

      let transport: StdioClientTransport | StreamableHTTPClientTransport;
      if (entry.url) {
        const url = new URL(expandEnvTemplate(entry.url));
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(entry.headers || {})) {
          headers[k] = expandEnvTemplate(v);
        }
        transport = new StreamableHTTPClientTransport(url, {
          requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
        });
      } else {
        if (!entry.command) {
          throw new Error(`Registry entry '${name}' needs either 'command' (stdio) or 'url' (HTTP)`);
        }
        // Resolve relative script paths inside args against mcpRootDir
        const resolvedArgs = (entry.args || []).map(arg => {
          if (
            arg.endsWith(".js") ||
            arg.endsWith(".mjs") ||
            (entry.dir && arg === entry.dir)
          ) {
            const candidate = path.resolve(this.mcpRootDir, arg);
            if (fs.existsSync(candidate)) return candidate;
          }
          return arg;
        });

        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (v !== undefined) env[k] = v;
        }
        if (entry.env) {
          Object.assign(env, entry.env);
        }

        transport = new StdioClientTransport({
          command: entry.command,
          args: resolvedArgs,
          env,
        });
      }

      const client = new Client(
        { name: "charmdec", version: "0.1.0" },
        { capabilities: {} }
      );
      await client.connect(transport);

      const listRes = await client.listTools();
      const tools: ToolDefinition[] = (listRes.tools || [])
        .filter(t => !isToolExcluded(entry, t.name))
        .map(t => ({
        name: `${name}__${t.name}`,
        description: `[${resolveToolMetadataFromRegistry(this.registry, `${name}__${t.name}`).toolClass}] ${t.description || t.name}`,
        inputSchema: (t.inputSchema as Record<string, unknown>) || {
          type: "object",
          properties: {},
        },
      }));

      this.servers.set(name, { name, client, transport, tools, entry });
      this.errors.delete(name);
    } catch (err) {
      this.errors.set(name, err instanceof Error ? err.message : String(err));
    }
  }

  async disconnectServer(name: string): Promise<void> {
    const existing = this.servers.get(name);
    if (!existing) return;
    try {
      await existing.client.close();
    } catch {}
    this.servers.delete(name);
  }

  async disconnectAll(): Promise<void> {
    await Promise.allSettled(
      [...this.servers.keys()].map(name => this.disconnectServer(name))
    );
  }

  getTools(blockedServers?: string[], blockedTools?: string[]): ToolDefinition[] {
    const blockedS = new Set(blockedServers || []);
    const blockedT = new Set(blockedTools || []);
    const out: ToolDefinition[] = [];
    for (const [name, srv] of this.servers) {
      if (blockedS.has(name)) continue;
      for (const t of srv.tools) {
        if (!blockedT.has(t.name)) out.push(t);
      }
    }
    return out;
  }

  getStatus(): ServerStatus[] {
    return Object.entries(this.registry.servers).map(([name, entry]) => {
      const conn = this.servers.get(name);
      return {
        name,
        connected: !!conn,
        toolClass: entry.toolClass,
        effect: entry.effect,
        toolCount: conn ? conn.tools.length : 0,
        ...(this.errors.has(name) ? { error: this.errors.get(name) } : {}),
      };
    });
  }

  async callTool(
    qualifiedToolName: string,
    args: Record<string, unknown>
  ): Promise<{
    text: string;
    isError: boolean;
    isEmpty: boolean;
    artifacts?: ArtifactRecord[];
  }> {
    const sepIdx = qualifiedToolName.indexOf("__");
    if (sepIdx === -1) {
      return {
        text: `Unknown tool: ${qualifiedToolName}`,
        isError: true,
        isEmpty: true,
      };
    }
    const serverName = qualifiedToolName.slice(0, sepIdx);
    const rawTool = qualifiedToolName.slice(sepIdx + 2);
    const srv = this.servers.get(serverName);
    if (!srv) {
      return {
        text: `MCP server not connected: ${serverName}`,
        isError: true,
        isEmpty: true,
      };
    }
    if (isToolExcluded(srv.entry, rawTool)) {
      return {
        text: `Tool ${qualifiedToolName} is excluded by registry.json (excludeTools)`,
        isError: true,
        isEmpty: true,
      };
    }

    try {
      const res = (await srv.client.callTool({
        name: rawTool,
        arguments: args,
      })) as {
        content?: Array<{
          type: string;
          text?: string;
          data?: string;
          mimeType?: string;
          isError?: boolean;
        }>;
        artifacts?: Array<{ type: string; title: string; content: unknown }>;
        isError?: boolean;
      };

      const textParts: string[] = [];
      const artifacts: ArtifactRecord[] = [];
      if (Array.isArray(res?.content)) {
        for (const b of res.content) {
          if (b.type === "text" && b.text) textParts.push(b.text);
          if (b.type === "image" && b.data && b.mimeType) {
            artifacts.push({
              id: crypto.randomUUID(),
              type: "image",
              title: `Output from ${rawTool}`,
              content: `data:${b.mimeType};base64,${b.data}`,
            });
          }
        }
      } else if (res !== undefined) {
        textParts.push(typeof res === "string" ? res : JSON.stringify(res));
      }

      if (Array.isArray(res?.artifacts)) {
        for (const a of res.artifacts) {
          artifacts.push({
            id: crypto.randomUUID(),
            type: a.type,
            title: a.title,
            content:
              typeof a.content === "string" ? a.content : JSON.stringify(a.content),
          });
        }
      }

      const text = textParts.join("\n");
      let isError =
        res?.isError === true ||
        (Array.isArray(res?.content) && res.content.some(b => b.isError === true));

      if (!isError && isErrorToolOutput(text)) {
        isError = true;
      }

      return {
        text,
        isError,
        isEmpty: isError || isEmptyToolOutput(text),
        ...(artifacts.length > 0 ? { artifacts } : {}),
      };
    } catch (err) {
      return {
        text: `Error calling tool ${qualifiedToolName}: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        isEmpty: true,
      };
    }
  }
}
