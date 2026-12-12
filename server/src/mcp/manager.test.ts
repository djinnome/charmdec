import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  MCPManager,
  expandEnvTemplate,
  isToolExcluded,
  resolveToolMetadataFromRegistry,
} from "./manager.js";

/** Minimal stateless Streamable HTTP MCP server mimicking the Eigenius orchestrator. */
async function startFakeKernel(): Promise<{ url: string; close: () => Promise<void>; calls: string[] }> {
  const calls: string[] = [];
  const httpServer = http.createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));

    const server = new Server({ name: "fake-eigenius", version: "0.0.1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        { name: "eigenius_inspect", description: "Inspect a resource", inputSchema: { type: "object", properties: { iri: { type: "string" } } } },
        { name: "eigenius_load", description: "Load a layer (mutates kernel)", inputSchema: { type: "object", properties: {} } },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
      calls.push(request.params.name);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ found: true, iri: (request.params.arguments as { iri?: string })?.iri }),
          },
        ],
      };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () => new Promise(resolve => httpServer.close(() => resolve())),
  };
}

test("expandEnvTemplate substitutes ${VAR} and ${VAR:-default}", () => {
  assert.equal(expandEnvTemplate("${HOST:-localhost}:8080", {}), "localhost:8080");
  assert.equal(expandEnvTemplate("${HOST:-localhost}:8080", { HOST: "kernel" }), "kernel:8080");
  assert.equal(expandEnvTemplate("x${MISSING}y", {}), "xy");
});

test("isToolExcluded matches globs case-insensitively", () => {
  const entry = { url: "http://x", toolClass: "literature" as const, effect: "read" as const, excludeTools: ["eigenius_load", "eigenius_run_*"] };
  assert.equal(isToolExcluded(entry, "eigenius_load"), true);
  assert.equal(isToolExcluded(entry, "EIGENIUS_RUN_PROGRAM"), true);
  assert.equal(isToolExcluded(entry, "eigenius_inspect"), false);
});

test("MCPManager connects to a Streamable HTTP MCP server, hides excluded tools, and refuses to call them", async () => {
  const kernel = await startFakeKernel();
  try {
    const mcp = new MCPManager("/tmp/nonexistent", {
      version: 1,
      servers: {
        eigenius: {
          url: kernel.url,
          toolClass: "literature",
          effect: "read",
          excludeTools: ["eigenius_load"],
          toolOverrides: { "eigenius_inspect": { toolClass: "literature" } },
        },
      },
    });
    await mcp.connectAll();

    const status = mcp.getStatus().find(s => s.name === "eigenius");
    assert.ok(status?.connected, `expected connected, got ${JSON.stringify(status)}`);

    const toolNames = mcp.getTools().map(t => t.name);
    assert.deepEqual(toolNames, ["eigenius__eigenius_inspect"]);

    const ok = await mcp.callTool("eigenius__eigenius_inspect", { iri: "urn:eigenius:pub:wrn:concl_main" });
    assert.equal(ok.isError, false);
    assert.match(ok.text, /concl_main/);

    const blocked = await mcp.callTool("eigenius__eigenius_load", {});
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /excluded/);
    assert.deepEqual(kernel.calls, ["eigenius_inspect"], "excluded tool must never reach the server");

    assert.equal(
      resolveToolMetadataFromRegistry(mcp.getRegistry(), "eigenius__eigenius_inspect").toolClass,
      "literature"
    );
    await mcp.disconnectAll();
  } finally {
    await kernel.close();
  }
});

test("registry entry with neither command nor url records a connection error", async () => {
  const mcp = new MCPManager("/tmp/nonexistent", {
    version: 1,
    servers: { broken: { toolClass: "literature", effect: "read" } },
  });
  await mcp.connectAll();
  const status = mcp.getStatus().find(s => s.name === "broken");
  assert.equal(status?.connected, false);
  assert.match(status?.error || "", /command.*url/);
});
