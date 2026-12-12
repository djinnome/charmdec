/**
 * Eigenius → CharmDec import: view what the kernel already holds.
 *
 * CharmDec's promotion path is one-way (CharmDec → Eigenius). This module adds
 * the reverse read path: starting from root IRIs on a kernel branch, it walks
 * IRI-valued predicates through the read-only `eigenius__eigenius_inspect`
 * tool (Streamable HTTP MCP, see registry.json) and returns a deterministic,
 * content-addressed graph of kernel resources — conclusions, reasoning
 * sentences, verdicts, computations, literature — pinned to the branch head
 * layer at import time.
 *
 * Epistemics: the whole walk is recorded as ONE evidence record whose tool class
 * comes from registry.json for `eigenius__eigenius_inspect` (currently
 * `literature`: the kernel attests). Claims can then anchor to specific kernel
 * facts with `jsonpath` anchors such as `$.nodes[3].verdict`. Classifying kernel
 * re-computations as `compute` is deliberately NOT done here: that would bypass
 * the registry's fail-closed tool classes (an open design question).
 */

import crypto from "node:crypto";
import type { SqliteLedgerStore } from "../store/sqlite-store.js";
import type { WorkspaceEventBus } from "../events/bus.js";
import type { ToolMetadata } from "../runner/quickjs-runner.js";
import type { EigeniusImportRecord } from "../types.js";

export interface KernelToolCaller {
  callTool(
    qualifiedToolName: string,
    args: Record<string, unknown>
  ): Promise<{ text: string; isError: boolean }>;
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
  /** Normalized verdict string when the resource carries one (e.g. "Holds"). */
  verdict?: string;
  /** For a verdict's subject (e.g. a conclusion): the verdict reached about it. */
  kernelVerdict?: string;
  /**
   * Where `kernelVerdict` comes from:
   * - `institution-verdict`: an `institution:Verdict` whose subject is this resource.
   * - `grounds-judgement`: a committed `justification:Conclusion` whose
   *   `grounds_judgement` is `holds(kernel, c, Grounds(P))`. Eigenius type-checks that
   *   certificate at commit (Rule 21), so a committed one means "the kernel checked
   *   that these grounds ground P". It does not say that P is proved. Reported as "Grounded".
   * - `proof-judgement`: a `proof_judgement` `holds(L, t, P)`. Reported as "Verified".
   */
  verdictSource?: "institution-verdict" | "grounds-judgement" | "proof-judgement";
  verdictIri?: string;
  /** Scalar / non-followed predicate values (truncated for display). */
  attributes: Record<string, unknown>;
  depth: number;
}

export interface EigeniusImportEdge {
  source: string;
  target: string;
  predicate: string;
}

export interface EigeniusImportGraph {
  branch: string;
  headLayer?: string;
  roots: string[];
  followPrefixes: string[];
  nodes: EigeniusImportNode[];
  edges: EigeniusImportEdge[];
  truncated: boolean;
  missing: string[];
  counts: Record<EigeniusNodeRole, number> & { total: number; holds: number; grounded: number };
  contentHash: string;
}

export interface EigeniusImportOptions {
  branch: string;
  roots: string[];
  /** Only follow IRIs with one of these prefixes (default: namespaces of the roots). */
  followPrefixes?: string[];
  /** Stop after this many inspected resources (default 150, max 1000). */
  maxNodes?: number;
  /** Maximum BFS depth from the roots (default 8). */
  maxDepth?: number;
  /** Optional EigenQL query; every `urn:` IRI in its result is added as an extra root. */
  query?: string;
  /**
   * Also fetch kernel verdicts (`institution:Verdict`) whose `verdict_subject` is
   * a walked resource (default true). Verdicts point AT their subject, so a
   * forward walk from a conclusion never reaches them.
   */
  includeVerdicts?: boolean;
}

export const VERDICT_QUERY =
  'MATCH "urn:eigenius:institution:Verdict"(?v) { "urn:eigenius:institution:verdict_subject": ?s, "urn:eigenius:core:ctor_name": ?c } RETURN [] { verdict: ?v, subject: ?s, ctor: ?c }';

/** Predicates never followed (types/vocabulary, not argument structure). */
const NON_STRUCTURAL_PREDICATES = new Set([
  "urn:eigenius:core:is_a",
  "@id",
  "@type",
]);

const IRI_RE = /^urn:[A-Za-z0-9][A-Za-z0-9-]*:[^\s"'<>]+$/;
const IRI_SCAN_RE = /urn:eigenius:[A-Za-z0-9_\-.~:@+/#]+/g;

export function namespaceOf(iri: string): string {
  // Publication / workspace namespace = the first four URN segments:
  //   urn:eigenius:pub:wrn:concl_main                -> urn:eigenius:pub:wrn
  //   urn:eigenius:charmdec:<ws-slug>:claim:c28      -> urn:eigenius:charmdec:<ws-slug>
  const parts = iri.split(":");
  if (parts.length <= 2) return iri;
  return parts.slice(0, Math.min(4, parts.length - 1)).join(":");
}

export function classifyRole(types: string[], iri: string): EigeniusNodeRole {
  const t = types.map(x => x.toLowerCase());
  const has = (...needles: string[]) => t.some(x => needles.some(n => x.includes(n)));
  if (has("verdict")) return "verdict";
  if (has("justification:conclusion")) return "conclusion";
  if (has("reasoningsentence")) return "reasoning";
  if (has("justif", "declarationtrace", "certificate")) return "justification";
  if (has("statisticalanalysis", "analysisplan", "programtrace", "derivedresource", "taskoutput", "runtimescript")) {
    return "computation";
  }
  if (has("sampleset", "dataset", "pinnedexternalfile", "observedresource")) return "dataset";
  if (has("citation", "reference", "cito")) return "literature";
  if (/:concl_|:conclusion/i.test(iri)) return "conclusion";
  return "resource";
}

const VERDICT_CTORS = /^(holds|fails|refuted|unknown|unidentifiable|identifiable|assumptionnothonored)$/i;

export function extractVerdict(resource: Record<string, unknown>, role?: EigeniusNodeRole): string | undefined {
  // Kernel verdicts (urn:eigenius:institution:Verdict) carry their outcome as the
  // inductive constructor name, e.g. core:ctor_name = "Holds".
  if (role === "verdict") {
    const ctor = resource["urn:eigenius:core:ctor_name"];
    if (typeof ctor === "string" && ctor.trim()) return ctor.trim();
  }
  for (const [k, v] of Object.entries(resource)) {
    const key = k.toLowerCase();
    if (!/verdict|holds|outcome|status|ctor_name/.test(key)) continue;
    const s = typeof v === "string" ? v : Array.isArray(v) && typeof v[0] === "string" ? String(v[0]) : undefined;
    if (!s) continue;
    const tail = s.split(/[:#/]/).pop() || s;
    if (VERDICT_CTORS.test(tail)) {
      return tail.charAt(0).toUpperCase() + tail.slice(1);
    }
  }
  return undefined;
}

function firstString(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return firstString(v[0]);
  if (v && typeof v === "object" && typeof (v as { "@id"?: unknown })["@id"] === "string") {
    return (v as { "@id": string })["@id"];
  }
  return undefined;
}

function iriValues(v: unknown): string[] {
  if (typeof v === "string") return IRI_RE.test(v) ? [v] : [];
  if (Array.isArray(v)) return v.flatMap(iriValues);
  if (v && typeof v === "object" && typeof (v as { "@id"?: unknown })["@id"] === "string") {
    return iriValues((v as { "@id": string })["@id"]);
  }
  return [];
}

/**
 * IRIs referenced inside a nested value (an eigenTT proof term, for instance) rather
 * than as a top-level IRI-valued predicate. Eigenius conclusions cite their premises
 * (analysis plans, sample sets, bridges, literature) as string literals and ConstRefs
 * inside `grounds_judgement`, so a top-level-only walk stops at the conclusion.
 */
export function nestedIriRefs(v: unknown, accept: (iri: string) => boolean, out = new Set<string>()): Set<string> {
  if (typeof v === "string") {
    if (IRI_RE.test(v) && accept(v)) out.add(v);
  } else if (Array.isArray(v)) {
    for (const x of v) nestedIriRefs(x, accept, out);
  } else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === "urn:eigenius:core:is_a") continue;
      nestedIriRefs(x, accept, out);
    }
  }
  return out;
}

function isA(v: unknown, cls: string): boolean {
  if (!v || typeof v !== "object") return false;
  return iriValues((v as Record<string, unknown>)["urn:eigenius:core:is_a"]).includes(cls);
}

/** "Grounded" / "Verified" from a conclusion's kernel-checked judgement slots. */
export function judgementStatus(
  resource: Record<string, unknown>
): { verdict: string; source: "grounds-judgement" | "proof-judgement" } | undefined {
  const proof = resource["urn:eigenius:justification:proof_judgement"];
  if (isA(proof, "urn:eigenius:eigentt:Judgement-holds")) return { verdict: "Verified", source: "proof-judgement" };
  const grounds = resource["urn:eigenius:justification:grounds_judgement"];
  if (isA(grounds, "urn:eigenius:eigentt:Judgement-holds")) return { verdict: "Grounded", source: "grounds-judgement" };
  return undefined;
}

function truncateValue(v: unknown): unknown {
  if (typeof v === "string") return v.length > 600 ? `${v.slice(0, 600)}…` : v;
  if (Array.isArray(v)) return v.slice(0, 20).map(truncateValue);
  if (v && typeof v === "object") {
    const s = JSON.stringify(v);
    return s.length > 600 ? `${s.slice(0, 600)}…` : v;
  }
  return v;
}

function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {}
    }
    return undefined;
  }
}

/**
 * Read a RETURN field from an EigenQL row. The kernel keys row fields by a
 * generated IRI (`urn:eigenius:query:gen:<hash>:row:<name>`), not the bare name.
 */
export function rowField(row: Record<string, unknown>, name: string): unknown {
  if (name in row) return row[name];
  const suffix = `:row:${name}`;
  for (const [k, v] of Object.entries(row)) if (k.endsWith(suffix)) return v;
  return undefined;
}

async function headLayerOf(mcp: KernelToolCaller, branch: string): Promise<string | undefined> {
  const res = await mcp.callTool("eigenius__eigenius_list_branches", {});
  if (res.isError) return undefined;
  const parsed = parseJsonText(res.text) as { branches?: Array<{ name?: string; headLayer?: string }> } | undefined;
  return parsed?.branches?.find(b => b.name === branch)?.headLayer;
}

/**
 * Walk the kernel from `roots` and return a deterministic import graph.
 * Throws if the kernel is unreachable or the branch does not exist.
 */
export async function walkEigeniusBranch(
  mcp: KernelToolCaller,
  opts: EigeniusImportOptions
): Promise<EigeniusImportGraph> {
  const branch = opts.branch.trim();
  if (!branch) throw new Error("branch is required");
  const maxNodes = Math.min(Math.max(opts.maxNodes ?? 150, 1), 1000);
  const maxDepth = Math.min(Math.max(opts.maxDepth ?? 8, 0), 32);

  const headLayer = await headLayerOf(mcp, branch);
  if (!headLayer) {
    throw new Error(
      `Eigenius branch "${branch}" not found (or kernel unreachable via eigenius__eigenius_list_branches).`
    );
  }

  const roots = [...new Set(opts.roots.map(r => r.trim()).filter(Boolean))];
  if (opts.query && opts.query.trim()) {
    const q = await mcp.callTool("eigenius__eigenius_query", { eigenql: opts.query, atLayer: headLayer });
    if (q.isError) throw new Error(`EigenQL query failed: ${q.text.slice(0, 400)}`);
    for (const m of q.text.match(IRI_SCAN_RE) || []) roots.push(m);
  }
  const uniqueRoots = [...new Set(roots)];
  if (uniqueRoots.length === 0) throw new Error("at least one root IRI (or a query returning IRIs) is required");

  const followPrefixes =
    opts.followPrefixes && opts.followPrefixes.length > 0
      ? opts.followPrefixes
      : [...new Set(uniqueRoots.map(namespaceOf))];
  const shouldFollow = (iri: string) => followPrefixes.some(p => iri.startsWith(p));

  const nodes = new Map<string, EigeniusImportNode>();
  const edges: EigeniusImportEdge[] = [];
  const missing: string[] = [];
  const queue: Array<{ iri: string; depth: number }> = uniqueRoots.map(iri => ({ iri, depth: 0 }));
  const seen = new Set(uniqueRoots);
  /** IRIs reached only through a nested term; dropped silently if not a resource. */
  const termOnly = new Set<string>();
  let truncated = false;

  while (queue.length > 0) {
    if (nodes.size >= maxNodes) {
      truncated = true;
      break;
    }
    const { iri, depth } = queue.shift()!;
    // Pin every read to the head layer captured above so the import is a
    // consistent, content-addressed snapshot even if the branch advances mid-walk.
    const res = await mcp.callTool("eigenius__eigenius_inspect", { iri, atLayer: headLayer });
    const parsed = res.isError ? undefined : (parseJsonText(res.text) as { found?: boolean; resource?: Record<string, unknown> } | undefined);
    if (!parsed || parsed.found === false || !parsed.resource) {
      if (termOnly.has(iri)) continue; // a proposition label inside a term, not a resource
      missing.push(iri);
      nodes.set(iri, { iri, found: false, types: [], role: "resource", attributes: {}, depth });
      continue;
    }
    const resource = parsed.resource;
    const types = iriValues(resource["urn:eigenius:core:is_a"]);
    const attributes: Record<string, unknown> = {};
    for (const [pred, value] of Object.entries(resource)) {
      if (pred === "@id" || pred === "urn:eigenius:core:is_a") continue;
      if (pred === "urn:eigenius:core:short_name" || pred === "urn:eigenius:core:description") continue;
      const targets = NON_STRUCTURAL_PREDICATES.has(pred) ? [] : iriValues(value);
      if (targets.length > 0) {
        for (const target of targets) {
          if (target === iri) continue;
          edges.push({ source: iri, target, predicate: pred });
          termOnly.delete(target); // referenced directly: report it if missing
          if (shouldFollow(target) && !seen.has(target) && depth < maxDepth) {
            seen.add(target);
            queue.push({ iri: target, depth: depth + 1 });
          }
        }
      } else {
        attributes[pred] = truncateValue(value);
        if (value && typeof value === "object") {
          for (const target of nestedIriRefs(value, shouldFollow)) {
            if (target === iri) continue;
            edges.push({ source: iri, target, predicate: pred });
            if (!seen.has(target) && depth < maxDepth) {
              seen.add(target);
              termOnly.add(target);
              queue.push({ iri: target, depth: depth + 1 });
            }
          }
        }
      }
    }
    const role = classifyRole(types, iri);
    const verdict = extractVerdict(resource, role);
    const judgement = judgementStatus(resource);
    nodes.set(iri, {
      iri,
      found: true,
      ...(typeof resource["urn:eigenius:core:short_name"] === "string"
        ? { shortName: resource["urn:eigenius:core:short_name"] as string }
        : {}),
      ...(typeof resource["urn:eigenius:core:description"] === "string"
        ? { description: truncateValue(resource["urn:eigenius:core:description"]) as string }
        : {}),
      types,
      role,
      ...(verdict ? { verdict } : {}),
      ...(judgement ? { kernelVerdict: judgement.verdict, verdictSource: judgement.source } : {}),
      attributes,
      depth,
    });
    termOnly.delete(iri);
  }
  if (queue.length > 0) truncated = true;

  // Verdicts point AT their subject (institution:verdict_subject -> conclusion).
  // Fetch them in one pinned query and attach each to its walked subject.
  if (opts.includeVerdicts !== false) {
    const vq = await mcp.callTool("eigenius__eigenius_query", { eigenql: VERDICT_QUERY, atLayer: headLayer });
    const probed = new Set<string>();
    const parsedRows = vq.isError ? undefined : (parseJsonText(vq.text) as { rows?: unknown[] } | undefined);
    for (const row of parsedRows?.rows || []) {
      const r = row as Record<string, unknown>;
      const v = firstString(rowField(r, "verdict"));
      const subj = firstString(rowField(r, "subject"));
      const ctor = firstString(rowField(r, "ctor"));
      if (!v || !subj || !ctor) continue;
      if (!nodes.has(subj) && shouldFollow(subj) && !probed.has(subj)) {
        probed.add(subj);
        // A verdict subject the forward walk did not reach can still sit on the
        // argument: an analysis plan, for example, points AT the sample set a
        // conclusion cites. Pull it in only if it links directly into the walk.
        if (nodes.size >= maxNodes) {
          truncated = true;
        } else {
          const sres = await mcp.callTool("eigenius__eigenius_inspect", { iri: subj, atLayer: headLayer });
          const sp = sres.isError
            ? undefined
            : (parseJsonText(sres.text) as { found?: boolean; resource?: Record<string, unknown> } | undefined);
          const resource = sp?.found !== false ? sp?.resource : undefined;
          if (resource) {
            const links: EigeniusImportEdge[] = [];
            const attributes: Record<string, unknown> = {};
            for (const [pred, value] of Object.entries(resource)) {
              if (NON_STRUCTURAL_PREDICATES.has(pred)) continue;
              const targets = iriValues(value).filter(t => t !== subj && nodes.get(t)?.found);
              if (targets.length > 0) targets.forEach(target => links.push({ source: subj, target, predicate: pred }));
              else if (pred !== "urn:eigenius:core:short_name" && pred !== "urn:eigenius:core:description") {
                attributes[pred] = truncateValue(value);
              }
            }
            if (links.length > 0) {
              const types = iriValues(resource["urn:eigenius:core:is_a"]);
              nodes.set(subj, {
                iri: subj,
                found: true,
                ...(typeof resource["urn:eigenius:core:short_name"] === "string"
                  ? { shortName: resource["urn:eigenius:core:short_name"] as string }
                  : {}),
                types,
                role: classifyRole(types, subj),
                attributes,
                depth: Math.min(...links.map(l => nodes.get(l.target)!.depth)) + 1,
              });
              edges.push(...links);
            }
          }
        }
      }
      const subject = nodes.get(subj);
      if (!subject || !subject.found) continue;
      if (!nodes.has(v)) {
        nodes.set(v, {
          iri: v,
          found: true,
          shortName: `${ctor} · ${subject.shortName || subj.split(":").pop()}`,
          types: ["urn:eigenius:institution:Verdict"],
          role: "verdict",
          verdict: ctor,
          attributes: { "urn:eigenius:core:ctor_name": ctor },
          depth: subject.depth + 1,
        });
      }
      edges.push({ source: v, target: subj, predicate: "urn:eigenius:institution:verdict_subject" });
    }
  }

  // Keep only edges whose source was inspected; targets outside the walk stay as
  // dangling references (rendered as external links), which is informative.
  const sortedNodes = [...nodes.values()].sort((a, b) => a.iri.localeCompare(b.iri));
  const seenEdge = new Set<string>();
  const sortedEdges = edges
    .filter(e => nodes.has(e.source))
    // Drop edges to term labels that turned out not to be resources.
    .filter(e => !(termOnly.has(e.target) && !nodes.has(e.target)))
    .filter(e => {
      const k = `${e.source}|${e.predicate}|${e.target}`;
      if (seenEdge.has(k)) return false;
      seenEdge.add(k);
      return true;
    })
    .sort((a, b) =>
      a.source.localeCompare(b.source) || a.predicate.localeCompare(b.predicate) || a.target.localeCompare(b.target)
    );

  for (const e of sortedEdges) {
    if (!/verdict_subject$/.test(e.predicate)) continue;
    const v = nodes.get(e.source);
    const subject = nodes.get(e.target);
    if (v?.verdict && subject && subject.role !== "verdict") {
      // A subject with several verdicts shows the non-Holds one (fail-visible).
      // An institution verdict outranks a judgement-derived status, and a subject
      // with several verdicts shows the non-Holds one (fail-visible).
      if (subject.verdictSource !== "institution-verdict" || v.verdict !== "Holds") {
        subject.kernelVerdict = v.verdict;
        subject.verdictSource = "institution-verdict";
        subject.verdictIri = v.iri;
      }
    }
  }

  const counts = {
    verdict: 0,
    reasoning: 0,
    justification: 0,
    computation: 0,
    dataset: 0,
    literature: 0,
    conclusion: 0,
    resource: 0,
    total: sortedNodes.length,
    holds: 0,
    grounded: 0,
  };
  for (const n of sortedNodes) {
    counts[n.role] += 1;
    if (n.role === "verdict" && n.verdict === "Holds") counts.holds += 1;
    if (n.verdictSource === "grounds-judgement" || n.verdictSource === "proof-judgement") counts.grounded += 1;
  }

  const body = {
    branch,
    headLayer,
    roots: uniqueRoots,
    followPrefixes,
    nodes: sortedNodes,
    edges: sortedEdges,
    truncated,
    missing: missing.sort(),
    counts,
  };
  const contentHash = crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return { ...body, contentHash };
}

// ---------------------------------------------------------------------------
// Workspace integration (shared by the MCP tool and the REST endpoint)
// ---------------------------------------------------------------------------


export interface ImportDeps {
  store: SqliteLedgerStore;
  mcp: KernelToolCaller & { getToolMetadata(name: string): ToolMetadata };
  bus: WorkspaceEventBus;
}

export const EIGENIUS_IMPORT_TOOL = "eigenius__eigenius_inspect";

/**
 * Walk a kernel branch and persist it into a workspace: one evidence record
 * (tool class from registry.json for `eigenius__eigenius_inspect`) holding the
 * deterministic graph JSON, plus an import record the UI renders.
 */
export async function importEigeniusIntoWorkspace(
  deps: ImportDeps,
  workspaceId: string,
  opts: EigeniusImportOptions
): Promise<{ record: EigeniusImportRecord; label: string }> {
  const { store, mcp, bus } = deps;
  const settings = store.loadSettings();
  if (settings.blockedServers.includes("eigenius") || settings.blockedTools.includes(EIGENIUS_IMPORT_TOOL)) {
    throw new Error("The eigenius MCP server (or eigenius_inspect) is blocked in settings.");
  }
  const graph = await walkEigeniusBranch(mcp, opts);
  const meta = mcp.getToolMetadata(EIGENIUS_IMPORT_TOOL);
  const rec = store.recordEvidence(workspaceId, {
    toolClass: meta.toolClass,
    status: graph.nodes.some(n => n.found) ? "valid" : "empty",
    derivedFrom: [],
    toolName: EIGENIUS_IMPORT_TOOL,
    args: {
      mode: "charmdec_import_eigenius",
      branch: graph.branch,
      headLayer: graph.headLayer,
      roots: graph.roots,
      followPrefixes: graph.followPrefixes,
    },
    contentText: JSON.stringify(graph),
    runtime: "mcp",
  });
  const record = store.recordEigeniusImport(workspaceId, { evidenceId: rec.evidenceId, graph });
  const label = `E${rec.evidenceId + 1}`;
  bus.emitChange(workspaceId, `eigenius_imported:${graph.branch}:${label}`);
  return { record, label };
}
