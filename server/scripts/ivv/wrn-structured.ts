/**
 * IV&V pilot, Test 1A: rebuild the WRN (Chan et al. 2019) workspace with the
 * argument structure of Hans-Martin Will's Eigenius encoding.
 *
 *   E1  wrn-corpus__fetch_manuscript   (sha256-pinned PMC6580861 text)
 *   E2  wrn-corpus__fetch_argument_dag (the encoding's argument nodes + warrant lanes)
 *
 * Each argument node becomes a `declared` claim span-anchored verbatim to E1.
 * Each warrant lane becomes one DNF premise group (lane.requires), so a node
 * supported by two independent lanes survives the loss of one. A node with any
 * lane that has no requirements is grounded on its own evidence (no premises).
 *
 * The script then runs non-destructive What-If Retract previews to show Rule 5
 * propagating through the argument, and publishes a reference-check table.
 *
 *   npx tsx scripts/ivv/wrn-structured.ts            # creates a new workspace
 *   WORKSPACE_ID=<id> npx tsx scripts/ivv/wrn-structured.ts   # reuse one
 */

import { connect, evidenceText, exactQuote, log } from "./client.js";

const PMC = "6580861";

interface Lane {
  id: string;
  label?: string;
  requires: string[];
}
interface ArgNode {
  id: string;
  code: string;
  title: string;
  stage: string;
  warrant: string;
  tier: string;
  rejected: boolean;
  chain_anchor: string;
  premise: string;
  lanes: Lane[];
  units: Array<{ unit_curie: string; locator: string; prose: string }>;
}
interface Dag {
  pmc_id: string;
  pmid: string;
  doi: string;
  argument_nodes: ArgNode[];
  units?: Array<{ id: string; prose: string; loc: string }>;
}

/** Topological order over lane.requires (Kahn); throws on a cycle. */
function topoOrder(nodes: ArgNode[]): ArgNode[] {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const indeg = new Map(nodes.map(n => [n.id, 0]));
  const out = new Map<string, string[]>(nodes.map(n => [n.id, []]));
  for (const n of nodes) {
    const reqs = new Set(n.lanes.flatMap(l => l.requires));
    for (const r of reqs) {
      if (!byId.has(r)) throw new Error(`${n.id} requires unknown node ${r}`);
      indeg.set(n.id, (indeg.get(n.id) || 0) + 1);
      out.get(r)!.push(n.id);
    }
  }
  const queue = nodes.filter(n => indeg.get(n.id) === 0).map(n => n.id);
  const order: ArgNode[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(byId.get(id)!);
    for (const nxt of out.get(id)!) {
      indeg.set(nxt, indeg.get(nxt)! - 1);
      if (indeg.get(nxt) === 0) queue.push(nxt);
    }
  }
  if (order.length !== nodes.length) throw new Error("argument DAG has a cycle");
  return order;
}

async function main() {
  const cd = await connect();
  try {
    let workspaceId = process.env.WORKSPACE_ID;
    if (!workspaceId) {
      const ws = await cd.call<{ workspace?: { id: string }; id?: string }>("charmdec_create_workspace", {
        name: "WRN Chan 2019 — structured (IV&V Test 1)",
        repairMode: "strict",
      });
      workspaceId = ws.workspace?.id || ws.id;
      if (!workspaceId) throw new Error(`unexpected create_workspace response: ${JSON.stringify(ws)}`);
      log("created workspace", workspaceId);
    }

    const e1 = await cd.call<{ label: string; status: string }>("charmdec_call_tool", {
      workspaceId,
      toolName: "wrn-corpus__fetch_manuscript",
      args: { pmc_id: PMC },
    });
    const e2 = await cd.call<{ label: string; status: string }>("charmdec_call_tool", {
      workspaceId,
      toolName: "wrn-corpus__fetch_argument_dag",
      args: { pmc_id: PMC },
    });
    if (e1.status !== "valid" || e2.status !== "valid") throw new Error(`evidence not valid: ${e1.status}/${e2.status}`);
    log("evidence", e1.label, "(manuscript)", e2.label, "(argument DAG)");

    const manuscript = await evidenceText(cd, workspaceId, e1.label);
    const dag = JSON.parse(await evidenceText(cd, workspaceId, e2.label)) as Dag;
    const fullProse = new Map((dag.units || []).map(u => [u.id, u.prose]));
    const order = topoOrder(dag.argument_nodes);

    const claims = order.map(n => {
      const candidates = n.units.map(u => fullProse.get(u.unit_curie) || u.prose.replace(/\.\.\.$|…$/, ""));
      let quote: string | undefined;
      for (const c of candidates) {
        quote = exactQuote(manuscript, c);
        if (quote) break;
      }
      const groundedLane = n.lanes.find(l => l.requires.length === 0);
      const premiseGroups = groundedLane ? undefined : n.lanes.map(l => l.requires);
      return {
        localId: n.id,
        kind: "declared",
        statement: n.title,
        evidenceId: e1.label,
        anchor: quote ? { type: "span", quote } : { type: "span", quote: candidates[0]?.slice(0, 80) || n.title },
        ...(premiseGroups ? { premiseGroups } : {}),
        reasoning:
          `Eigenius ${n.tier} (${n.code}, ${n.stage}). ${n.premise ? `Premise: ${n.premise}. ` : ""}` +
          (premiseGroups
            ? `Warrant lanes (DNF): ${n.lanes.map(l => `${l.id}=[${l.requires.join(", ")}]`).join(" | ")}.`
            : `Grounded on its own evidence (lane ${groundedLane!.id} has no prerequisites).`) +
          (n.rejected ? " Records a REJECTED alternative explanation." : ""),
        sourceIds: [`PMID:${dag.pmid}`, `DOI:${dag.doi}`, n.code, n.chain_anchor],
      };
    });

    const unanchored = claims.filter(c => !exactQuote(manuscript, String((c.anchor as { quote: string }).quote)));
    if (unanchored.length) log("WARNING: no verbatim quote found for", unanchored.map(c => c.localId).join(", "));

    const submitted = await cd.call<{ claims: Array<{ label: string; status: string; anchorReason?: string }> }>(
      "charmdec_submit_claims",
      { workspaceId, claims }
    );
    const labelOf = new Map<string, string>();
    submitted.claims.forEach((r, i) => labelOf.set(claims[i].localId, r.label));
    for (const [i, r] of submitted.claims.entries()) {
      if (r.anchorReason) log(`anchor not verified for ${claims[i].localId}: ${r.anchorReason}`);
    }

    // Final statuses come from the ledger (Rule 5 recomputes after every op).
    const snap = await cd.rest<{
      claims: Array<{ id: number; label: string; status: string; premiseGroups: number[][]; meta: { statement: string } }>;
    }>("GET", `/api/workspaces/${workspaceId}`);
    const byStatus: Record<string, number> = {};
    for (const c of snap.claims) byStatus[c.status] = (byStatus[c.status] || 0) + 1;
    log("claims", snap.claims.length, JSON.stringify(byStatus),
      "with premises:", snap.claims.filter(c => c.premiseGroups.length > 0).length);

    // ---- Rule 5 what-if previews (non-destructive) ----
    const idOf = (localId: string) => Number(labelOf.get(localId)!.slice(1)) - 1;
    const probes = [
      "invivo_xenograft_lme4",
      "helicase_required",
      "dd_achilles",
      "msi_classification_and_omics",
    ];
    const rows: Array<Record<string, unknown>> = [];
    for (const p of probes) {
      const impact = await cd.rest<{ impactedLabels: string[] }>(
        "GET",
        `/api/workspaces/${workspaceId}/claims/${idOf(p)}/impact`
      );
      const names = impact.impactedLabels.map(l => snap.claims.find(c => c.label === l)?.meta.statement || l);
      log(`what-if retract ${labelOf.get(p)} (${p}) ->`, impact.impactedLabels.length, "claims fail:", impact.impactedLabels.join(" "));
      rows.push({
        id: p,
        cells: {
          retracted: `${labelOf.get(p)} ${p}`,
          impacted: impact.impactedLabels.length,
          capstoneFails: impact.impactedLabels.includes(labelOf.get("main_synthesis")!),
          claims: names.join("; "),
        },
        claimIds: [labelOf.get(p)!, ...impact.impactedLabels],
      });
    }

    await cd.call("charmdec_publish_view", {
      workspaceId,
      kind: "table",
      slug: "wrn-rule5-sensitivity",
      title: "WRN evidence sensitivity (Rule 5 what-if retract)",
      description:
        "Non-destructive What-If Retract of single argument nodes: which downstream claims lose support. " +
        "C-WRN survives losing one screen because its two warrant lanes are independent premise groups.",
      spec: {
        columns: [
          { key: "retracted", label: "Retracted node" },
          { key: "impacted", label: "# claims failing", numeric: true },
          { key: "capstoneFails", label: "Capstone fails?" },
          { key: "claims", label: "Failing claims" },
        ],
        rows,
      },
    });

    console.log(JSON.stringify({ workspaceId, evidence: [e1.label, e2.label], claims: byStatus, labels: Object.fromEntries(labelOf) }, null, 2));
  } finally {
    await cd.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
