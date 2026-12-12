/**
 * Shared MCP client for the IV&V pilot protocol scripts.
 *
 * Every pilot step goes through CharmDec's own MCP endpoint (the same surface an
 * external agent uses), so the scripts exercise the verified ledger exactly as
 * an IV&V reviewer's agent would. Requires `npm run dev` (server on :3002).
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const CHARMDEC_URL = process.env.CHARMDEC_URL || "http://localhost:3002";

export interface CharmDec {
  call<T = Record<string, unknown>>(tool: string, args: Record<string, unknown>): Promise<T>;
  rest<T = unknown>(method: "GET" | "POST", path: string, body?: unknown): Promise<T>;
  close(): Promise<void>;
}

export async function connect(): Promise<CharmDec> {
  const client = new Client({ name: "charmdec-ivv-pilot", version: "0.1.0" }, { capabilities: {} });
  const headers: Record<string, string> = {};
  if (process.env.CHARMDEC_MCP_TOKEN) headers.Authorization = `Bearer ${process.env.CHARMDEC_MCP_TOKEN}`;
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${CHARMDEC_URL}/mcp`), { requestInit: { headers } })
  );
  return {
    async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
      const res = (await client.callTool({ name: tool, arguments: args })) as {
        content?: Array<{ type: string; text?: string }>;
        isError?: boolean;
      };
      const text = (res.content || []).map(c => c.text || "").join("\n");
      if (res.isError) throw new Error(`${tool} failed: ${text.slice(0, 1500)}`);
      try {
        return JSON.parse(text) as T;
      } catch {
        return { text } as unknown as T;
      }
    },
    async rest<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
      const r = await fetch(`${CHARMDEC_URL}${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const json = (await r.json()) as T;
      if (!r.ok) throw new Error(`${method} ${path} -> ${r.status}: ${JSON.stringify(json).slice(0, 800)}`);
      return json;
    },
    close: () => client.close(),
  };
}

/** Read a whole evidence record's text through charmdec_inspect_evidence pages. */
export async function evidenceText(cd: CharmDec, workspaceId: string, evidenceId: string): Promise<string> {
  let out = "";
  for (let offset = 0; ; ) {
    const page = await cd.call<{ text?: string; slice?: string; content?: string; totalLength?: number }>(
      "charmdec_inspect_evidence",
      { workspaceId, evidenceId, offset, limit: 20000 }
    );
    const chunk = page.slice ?? page.content ?? page.text ?? "";
    out += chunk;
    offset += chunk.length;
    if (!chunk || (page.totalLength !== undefined && offset >= page.totalLength) || chunk.length < 20000) break;
  }
  return out;
}

/**
 * Longest prefix of `sentence` (min 40 chars) that occurs verbatim in `haystack`,
 * so span anchors are exact rather than fuzzy. Returns undefined if none.
 */
export function exactQuote(haystack: string, sentence: string, maxLen = 160, minLen = 40): string | undefined {
  const s = sentence.replace(/\s+/g, " ").trim();
  for (let len = Math.min(maxLen, s.length); len >= minLen; len -= 4) {
    const q = s.slice(0, len).trimEnd();
    if (q.length >= minLen && haystack.includes(q)) return q;
  }
  return undefined;
}

export function log(...args: unknown[]): void {
  console.log("[ivv]", ...args);
}
