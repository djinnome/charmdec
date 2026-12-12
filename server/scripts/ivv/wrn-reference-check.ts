/**
 * IV&V Test 1B: the WRN reference check.
 *
 * This compares CharmDec's independently anchored WRN claims (Test 1A,
 * `npm run ivv:wrn`) with Hans-Martin Will's Eigenius encoding of the same paper,
 * as loaded on a kernel branch by `eigenius/demo/wrn-helicase/run.sh`.
 *
 * 1. Import (read-only) every Eigenius IRI the claims cite, pinned to the
 *    branch head layer, through `charmdec_import_eigenius`.
 * 2. For each claim, compare its ledger status with the kernel's status for
 *    the cited resource:
 *    - Grounded: a committed Conclusion whose grounds certificate the kernel
 *      type-checked.
 *    - Holds: an institution verdict.
 *    It also counts the kernel-recomputed analyses (plans with a Holds
 *    verdict) the conclusion's certificate rests on.
 * 3. Publish the comparison as a Canvas table and a brief.
 *
 * Usage:
 *   npm run ivv:wrn-ref -- [workspaceId] [branch=wrn-helicase]
 */

import { connect, log } from "./client.js";

interface Node {
  iri: string;
  found: boolean;
  role: string;
  shortName?: string;
  kernelVerdict?: string;
  verdictSource?: string;
}
interface Graph {
  branch: string;
  headLayer: string;
  nodes: Node[];
  edges: Array<{ source: string; target: string; predicate: string }>;
  counts: Record<string, number>;
  missing: string[];
  truncated: boolean;
  contentHash: string;
}
interface Snapshot {
  workspace: { id: string; name: string };
  claims: Array<{ id: number; label: string; status: string; meta: { statement?: string; sourceIds?: string[] } }>;
  imports?: Array<{ id: string; evidenceId: number; graph: Graph }>;
}

const WRN_NS = "urn:eigenius:pub:wrn";
const POSITIVE = new Set(["Holds", "Grounded", "Verified"]);

async function main() {
  const [wsArg, branchArg] = process.argv.slice(2);
  const branch = branchArg || "wrn-helicase";
  const cd = await connect();
  try {
    let workspaceId = wsArg;
    if (!workspaceId) {
      const list = await cd.rest<Array<{ id: string; name: string }>>("GET", "/api/workspaces");
      const ws = list.find(w => w.name.startsWith("WRN Chan 2019 — structured"));
      if (!ws) throw new Error("Structured WRN workspace not found: run `npm run ivv:wrn` first or pass a workspaceId");
      workspaceId = ws.id;
    }
    const before = await cd.rest<Snapshot>("GET", `/api/workspaces/${workspaceId}`);
    const active = before.claims.filter(c => c.status !== "superseded" && c.status !== "retracted");
    const iriOf = new Map<string, string>();
    for (const c of active) {
      const iri = (c.meta.sourceIds || []).find(s => s.startsWith(`${WRN_NS}:`));
      if (iri) iriOf.set(c.label, iri);
    }
    const roots = [...new Set(iriOf.values())].sort();
    log(`importing ${roots.length} Eigenius IRIs from branch ${branch}`);

    const imp = await cd.call<{ importId: string; evidence: string; headLayer: string; contentHash: string }>(
      "charmdec_import_eigenius",
      { workspaceId, branch, roots, maxNodes: 1000, maxDepth: 6 }
    );
    const after = await cd.rest<Snapshot>("GET", `/api/workspaces/${workspaceId}`);
    const rec = (after.imports || []).find(i => i.id === imp.importId);
    if (!rec) throw new Error(`import ${imp.importId} not in snapshot`);
    const g = rec.graph;
    const evidence = `E${rec.evidenceId + 1}`;
    log(`${evidence}: layer ${g.headLayer.slice(0, 12)}…, ${g.counts.total} resources, ${g.counts.holds} Holds, ${g.counts.grounded} Grounded`);

    const nodes = new Map(g.nodes.map(n => [n.iri, n]));
    const out = new Map<string, Set<string>>();
    const inn = new Map<string, Set<string>>();
    for (const e of g.edges) {
      if (!out.has(e.source)) out.set(e.source, new Set());
      if (!inn.has(e.target)) inn.set(e.target, new Set());
      out.get(e.source)!.add(e.target);
      inn.get(e.target)!.add(e.source);
    }
    /** Holds-verdict analysis plans that point at something the resource's certificate cites (<= 3 hops). */
    const recomputesUnder = (iri: string): string[] => {
      const hits = new Set<string>();
      const seen = new Set([iri]);
      let frontier = [iri];
      for (let hop = 0; hop < 3; hop++) {
        const next: string[] = [];
        for (const x of frontier) {
          for (const t of out.get(x) || []) {
            if (seen.has(t)) continue;
            seen.add(t);
            next.push(t);
            for (const s of inn.get(t) || []) {
              const n = nodes.get(s);
              if (n?.role === "computation" && n.kernelVerdict === "Holds") hits.add(s);
            }
          }
        }
        frontier = next;
      }
      return [...hits].sort();
    };

    const tally = { agree: 0, disagree: 0, noKernelStatus: 0, notInKernel: 0 };
    const rows = active
      .filter(c => iriOf.has(c.label))
      .map(c => {
        const iri = iriOf.get(c.label)!;
        const n = nodes.get(iri);
        const kernel = n?.found ? n.kernelVerdict : undefined;
        let agreement: string;
        if (!n?.found) {
          agreement = "not in kernel";
          tally.notInKernel++;
        } else if (!kernel) {
          agreement = "no kernel status";
          tally.noKernelStatus++;
        } else if (POSITIVE.has(kernel) === (c.status === "certified")) {
          agreement = "agree";
          tally.agree++;
        } else {
          agreement = "DISAGREE";
          tally.disagree++;
        }
        const recomputes = n?.found ? recomputesUnder(iri) : [];
        return {
          id: c.label,
          cells: {
            claim: `${c.label} ${c.meta.statement || ""}`.trim(),
            charmdec: c.status,
            kernelResource: iri.slice(WRN_NS.length + 1),
            role: n?.role ?? "—",
            kernel: kernel ?? "—",
            recomputes: recomputes.length,
            agreement,
          },
          claimIds: [c.label],
          evidenceIds: [evidence],
          ...(recomputes.length ? { note: recomputes.map(r => r.split(":").pop()).join(", ") } : {}),
        };
      });
    log("reference check:", JSON.stringify(tally));

    await cd.call("charmdec_publish_view", {
      workspaceId,
      kind: "table",
      slug: "wrn-reference-check",
      title: "WRN reference check: CharmDec claims vs Hans-Martin Will's Eigenius encoding",
      description:
        `Branch ${branch} @ ${g.headLayer.slice(0, 12)}… (import ${evidence}, sha256 ${g.contentHash.slice(0, 12)}…). ` +
        "Grounded means the kernel type-checked the conclusion's grounds certificate at commit (Rule 21). " +
        "Recomputes counts the kernel-recomputed analyses (Holds verdicts) that the certificate rests on.",
      spec: {
        columns: [
          { key: "claim", label: "CharmDec claim" },
          { key: "charmdec", label: "Ledger status" },
          { key: "kernelResource", label: "Eigenius resource" },
          { key: "role", label: "Kernel role" },
          { key: "kernel", label: "Kernel status" },
          { key: "recomputes", label: "Holds recomputes", numeric: true },
          { key: "agreement", label: "Agreement" },
        ],
        rows,
      },
    });

    const withRecompute = rows.filter(r => (r.cells.recomputes as number) > 0).length;
    const capstone = rows.find(r => r.cells.kernelResource === "concl_main");
    await cd.call("charmdec_publish_view", {
      workspaceId,
      kind: "brief",
      slug: "wrn-reference-check-brief",
      title: "WRN reference check: summary",
      spec: {
        sections: [
          {
            heading: "Result",
            body:
              `${tally.agree} of ${rows.length} anchored claims agree with the kernel, and ${tally.disagree} disagree. ` +
              `${tally.noKernelStatus} cite kernel resources that carry no status of their own (literature, datasets, ` +
              `declarations), and ${tally.notInKernel} cite IRIs not on the branch. ` +
              `${withRecompute} claims rest on at least one kernel-recomputed analysis with a Holds verdict.` +
              (capstone ? ` The capstone (${capstone.id}) rests on ${capstone.cells.recomputes}.` : ""),
            claimIds: rows.map(r => r.id),
            evidenceIds: [evidence],
          },
          {
            heading: "What the two sides check",
            body:
              "CharmDec checks that each claim is quoted exactly from the pinned manuscript and that its premise " +
              "structure supports it (Rule 5). Eigenius checks that each conclusion's grounds certificate type-checks " +
              "against the cited declarations and observations, and it recomputes the statistics from chain-resident " +
              "data. Agreement means two independent encodings, one prose-anchored and one kernel-checked, accept " +
              "the same conclusions.",
          },
        ],
        gaps: [
          {
            title: "Kernel results are imported as literature",
            detail:
              "The import evidence is classed `literature`, so a kernel Holds cannot yet certify a `derived` CharmDec " +
              "claim. Whether kernel verdicts should be `compute` is an open question for Nada.",
            evidenceId: rec.evidenceId,
          },
          {
            title: "Not yet bridged or formalized",
            detail:
              "The CharmDec claims are matched to kernel conclusions through `sourceIds`; no Eigenius bridge layer " +
              "links them, and C28 has not been formalized on the CharmDec side (plan §1B steps 3–7).",
          },
        ],
      },
    });

    console.log(
      JSON.stringify(
        { workspaceId, branch, headLayer: g.headLayer, evidence, contentHash: g.contentHash, counts: g.counts, tally, withRecompute },
        null,
        2
      )
    );
  } finally {
    await cd.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
