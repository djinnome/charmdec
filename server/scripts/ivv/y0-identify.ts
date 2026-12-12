/**
 * IV&V pilot, Test 3: causal identification (y0) as an IV&V check.
 *
 * For each case:
 *   1. Compile an ADMG from CERTIFIED claims in a workspace (DisMech edge claims
 *      "Causal edge: A → B", or WRN claims mapped by their Eigenius code).
 *   2. Record each latent-confounding assumption (A <-> B) as a `marked` claim
 *      over the claims that motivate it — visible, disputable, capped at
 *      `inferred` by the ledger, and therefore capping anything derived from it.
 *   3. Call y0__identify_effect (compute class) with derivedFrom = the workspace's
 *      source evidence; the verdict becomes compute evidence E#.
 *   4. Submit a `derived` claim "P(Y | do(X)) is (un)identifiable …" anchored by
 *      jsonpath to $.verdict, with premises = the edge claims used + assumptions.
 *   5. What-if retract an edge to show Rule 5 failing the identifiability claim,
 *      and publish a brief with estimands, hedges and the experiment each hedge
 *      calls for.
 *
 *   npx tsx scripts/ivv/y0-identify.ts
 */

import { connect, log, type CharmDec } from "./client.js";

interface Snapshot {
  workspace: { id: string; name: string };
  evidence: Array<{ id: number; label: string; meta: { toolName: string } }>;
  claims: Array<{
    id: number;
    label: string;
    status: string;
    effectiveKind: string;
    meta: { statement: string; sourceIds?: string[] };
  }>;
}

interface Scenario {
  name: string;
  /** Latent confounding hypotheses: [A, B, rationale, motivating claim selectors]. */
  latent: Array<{ a: string; b: string; why: string; motivatedBy: string[] }>;
  treatments: string[];
  outcomes: string[];
  conditions?: string[];
}

interface Case {
  workspacePrefix: string;
  title: string;
  /** Either compile all certified DisMech edge claims, or explicit edges mapped to claims by sourceIds code. */
  edges: "dismech" | Array<{ from: string; to: string; claim: string }>;
  scenarios: Scenario[];
  /** Edge claim selector to what-if retract (Rule 5 demo). */
  probeEdge?: string;
}

const CASES: Case[] = [
  {
    workspacePrefix: "WRN Chan 2019 — structured",
    title: "WRN dependency in MSI cancers (Chan et al. 2019)",
    edges: [
      { from: "dMMR", to: "MSI", claim: "C-MMR" },
      { from: "Lineage", to: "MSI", claim: "D-LIN" },
      { from: "MSI", to: "WRN_dependency", claim: "C-WRN" },
    ],
    scenarios: [
      {
        name: "Curated edges only (no latent confounding)",
        latent: [],
        treatments: ["MSI"],
        outcomes: ["WRN_dependency"],
      },
      {
        name: "Lineage-level confounding of MSI and WRN dependency",
        latent: [
          {
            a: "MSI",
            b: "WRN_dependency",
            why: "Predominant MSI lineages (colorectal, endometrial, gastric) carry higher indel loads, so unmeasured lineage biology can drive both MSI status and dependency.",
            motivatedBy: ["D-LIN", "D-REFINE"],
          },
        ],
        treatments: ["MSI"],
        outcomes: ["WRN_dependency"],
      },
      {
        name: "Intervene on MMR instead (Chan's chromosome 3+5 restoration / MLH1 knockout)",
        latent: [
          {
            a: "MSI",
            b: "WRN_dependency",
            why: "Same lineage confounding as above.",
            motivatedBy: ["D-LIN", "D-REFINE"],
          },
        ],
        treatments: ["dMMR"],
        outcomes: ["WRN_dependency"],
      },
    ],
    probeEdge: "C-WRN",
  },
  {
    workspacePrefix: "DisMech Lynch Syndrome — evidence audit",
    title: "Lynch syndrome: MMR loss → checkpoint-blockade sensitivity",
    edges: "dismech",
    scenarios: [
      {
        name: "Curated chain only (no latent confounding)",
        latent: [],
        treatments: ["DNA_Mismatch_Repair_Deficiency"],
        outcomes: ["Immune_Checkpoint_Blockade_Sensitivity"],
      },
      {
        name: "Tumor mutational burden confounds MSI and ICB response",
        latent: [
          {
            a: "Microsatellite_Instability",
            b: "Immune_Checkpoint_Blockade_Sensitivity",
            why: "Tumor mutational burden / tumor-intrinsic immune context plausibly affects both the MSI phenotype and response to PD-1 blockade beyond the curated neoantigen path.",
            motivatedBy: ["Mechanism: Microsatellite Instability", "Mechanism: Immune Checkpoint Blockade Sensitivity"],
          },
        ],
        treatments: ["DNA_Mismatch_Repair_Deficiency"],
        outcomes: ["Immune_Checkpoint_Blockade_Sensitivity"],
      },
      {
        name: "Host confounding of MMR status and ICB response, plus TMB confounding",
        latent: [
          {
            a: "Microsatellite_Instability",
            b: "Immune_Checkpoint_Blockade_Sensitivity",
            why: "As above.",
            motivatedBy: ["Mechanism: Microsatellite Instability", "Mechanism: Immune Checkpoint Blockade Sensitivity"],
          },
          {
            a: "DNA_Mismatch_Repair_Deficiency",
            b: "Immune_Checkpoint_Blockade_Sensitivity",
            why: "Germline / host immune background can affect both the second-hit MMR loss and the anti-tumor T-cell response.",
            motivatedBy: ["Mechanism: DNA Mismatch Repair Deficiency", "Mechanism: Immune Checkpoint Blockade Sensitivity"],
          },
        ],
        treatments: ["DNA_Mismatch_Repair_Deficiency"],
        outcomes: ["Immune_Checkpoint_Blockade_Sensitivity"],
      },
    ],
    probeEdge: "Causal edge: Neoantigen Generation and Immune Activation → Immune Checkpoint Blockade Sensitivity",
  },
];

const varName = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

function findClaim(snap: Snapshot, selector: string) {
  return (
    snap.claims.find(c => (c.meta.sourceIds || []).includes(selector)) ||
    snap.claims.find(c => c.meta.statement === selector) ||
    snap.claims.find(c => c.meta.statement.startsWith(selector))
  );
}

async function runCase(cd: CharmDec, spec: Case) {
  const list = await cd.rest<Array<{ id: string; name: string; updatedAt: string }>>("GET", "/api/workspaces");
  const ws = list
    .filter(w => w.name.startsWith(spec.workspacePrefix))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (!ws) throw new Error(`No workspace named "${spec.workspacePrefix}…" — run the Test 1/2 scripts first.`);
  const workspaceId = ws.id;
  let snap = await cd.rest<Snapshot>("GET", `/api/workspaces/${workspaceId}`);
  log(`${spec.title}: workspace ${workspaceId.slice(0, 8)} (${snap.workspace.name})`);

  // 1. compile the ADMG from certified claims
  const directed: Array<[string, string]> = [];
  const edgeClaims = new Map<string, string>(); // "A->B" -> claim label
  if (spec.edges === "dismech") {
    for (const c of snap.claims) {
      const m = /^Causal edge: (.+?) → (.+?)(?: \([A-Z_]+\))?$/.exec(c.meta.statement);
      if (!m || c.status !== "certified") continue;
      const e: [string, string] = [varName(m[1]), varName(m[2])];
      directed.push(e);
      edgeClaims.set(`${e[0]}->${e[1]}`, c.label);
    }
  } else {
    for (const e of spec.edges) {
      const c = findClaim(snap, e.claim);
      if (!c) throw new Error(`claim ${e.claim} not found`);
      if (c.status !== "certified") {
        log(`  skipping ${e.from}→${e.to}: ${c.label} is ${c.status}`);
        continue;
      }
      directed.push([e.from, e.to]);
      edgeClaims.set(`${e.from}->${e.to}`, c.label);
    }
  }
  log(`  ADMG: ${directed.length} directed edges from certified claims`);
  const sourceEvidence = snap.evidence.filter(e => !e.meta.toolName.startsWith("y0__")).slice(0, 1).map(e => e.label);

  const results: Array<Record<string, unknown>> = [];
  for (const sc of spec.scenarios) {
    // 2. assumptions as marked claims (reuse identical ones)
    const assumptionLabels: string[] = [];
    for (const l of sc.latent) {
      const statement = `Assumption: an unmeasured common cause confounds ${l.a.replace(/_/g, " ")} and ${l.b.replace(/_/g, " ")}`;
      snap = await cd.rest<Snapshot>("GET", `/api/workspaces/${workspaceId}`);
      const existing = snap.claims.find(c => c.meta.statement === statement && c.status !== "superseded");
      if (existing) {
        assumptionLabels.push(existing.label);
        continue;
      }
      const premises = l.motivatedBy.map(sel => findClaim(snap, sel)?.label).filter((x): x is string => !!x);
      const r = await cd.call<{ claims: Array<{ label: string }> }>("charmdec_submit_claims", {
        workspaceId,
        claims: [{ kind: "marked", statement, premises, reasoning: l.why, sourceIds: ["ivv:latent-confounding"] }],
      });
      assumptionLabels.push(r.claims[0].label);
    }

    // 3. identification as compute evidence
    const relevant = new Set([...sc.treatments, ...sc.outcomes, ...(sc.conditions || [])]);
    const missing = [...relevant].filter(v => !directed.some(e => e.includes(v)));
    if (missing.length) throw new Error(`${sc.name}: variables not in compiled graph: ${missing.join(", ")}`);
    const bidirected = sc.latent.map(l => [l.a, l.b]);
    const ev = await cd.call<{ label: string; status: string; preview: string }>("charmdec_call_tool", {
      workspaceId,
      toolName: "y0__identify_effect",
      args: { directed, bidirected, treatments: sc.treatments, outcomes: sc.outcomes, ...(sc.conditions ? { conditions: sc.conditions } : {}) },
      derivedFrom: sourceEvidence,
    });
    const out = JSON.parse(ev.preview.length < 1990 ? ev.preview : (await cd.call<{ slice: string }>("charmdec_inspect_evidence", { workspaceId, evidenceId: ev.label, limit: 20000 })).slice) as {
      verdict: string;
      estimand: string | null;
      proposition: string;
      hedge?: { F: string[][]; F_prime: string[][]; explanation: string };
    };

    // 4. derived identifiability claim
    const usedEdges = [...edgeClaims.values()];
    const statement =
      out.verdict === "Identifiable"
        ? `${out.proposition.replace(/^Identifiable\((.*)\)$/, "$1")} is identifiable from observational data: ${out.estimand}`
        : `${out.proposition.replace(/^Identifiable\((.*)\)$/, "$1")} is NOT identifiable from observational data (hedge ${JSON.stringify(out.hedge?.F)})`;
    const r = await cd.call<{ claims: Array<{ label: string; status: string }> }>("charmdec_submit_claims", {
      workspaceId,
      claims: [
        {
          kind: "derived",
          statement: `[${sc.name}] ${statement}`,
          evidenceId: ev.label,
          anchor: { type: "jsonpath", path: "$.verdict", expected: out.verdict },
          premises: [...usedEdges, ...assumptionLabels],
          reasoning: `y0 ${out.verdict} over the ADMG compiled from certified edge claims ${usedEdges.join(", ")}${assumptionLabels.length ? ` plus latent-confounding assumptions ${assumptionLabels.join(", ")}` : " (assumes no latent confounding)"}.${out.hedge ? ` ${out.hedge.explanation}` : ""}`,
          sourceIds: ["ivv:identification", "y0"],
        },
      ],
    });
    const label = r.claims[0].label;
    log(`  [${sc.name}] ${out.verdict}${out.estimand ? `: ${out.estimand}` : ""} -> ${label} (${r.claims[0].status})`);
    results.push({ scenario: sc.name, verdict: out.verdict, estimand: out.estimand, hedge: out.hedge, evidence: ev.label, claim: label, status: r.claims[0].status, assumptions: assumptionLabels });
  }

  // 5. Rule 5: retracting an edge fails the identifiability results built on it
  snap = await cd.rest<Snapshot>("GET", `/api/workspaces/${workspaceId}`);
  let probe: Record<string, unknown> | undefined;
  if (spec.probeEdge) {
    const edge = findClaim(snap, spec.probeEdge);
    if (edge) {
      const impact = await cd.rest<{ impactedLabels: string[] }>("GET", `/api/workspaces/${workspaceId}/claims/${edge.id}/impact`);
      const idClaims = impact.impactedLabels.filter(l => results.some(x => x.claim === l));
      probe = { edge: edge.label, statement: edge.meta.statement, identificationClaimsFailing: idClaims };
      log(`  what-if retract ${edge.label} -> identification claims failing: ${idClaims.join(" ") || "none"}`);
    }
  }

  await cd.call("charmdec_publish_view", {
    workspaceId,
    kind: "brief",
    slug: "ivv-identification",
    title: `${spec.title}: causal identification (y0)`,
    spec: {
      sections: [
        {
          heading: "Graph",
          body: `ADMG compiled from ${directed.length} certified edge claims: ${directed.map(e => `${e[0]} → ${e[1]}`).join("; ")}.`,
          claimIds: [...edgeClaims.values()],
        },
        ...results.map(x => ({
          heading: `${x.scenario}: ${x.verdict}`,
          body:
            x.verdict === "Identifiable"
              ? `Estimand: ${x.estimand}. Ledger status ${x.status}${(x.assumptions as string[]).length ? " — capped by the latent-confounding assumption it depends on" : ""}.`
              : `${(x.hedge as { explanation: string }).explanation} Ledger status ${x.status}.`,
          claimIds: [x.claim as string, ...(x.assumptions as string[])],
          evidenceIds: [x.evidence as string],
        })),
        ...(probe
          ? [
              {
                heading: "Evidence sensitivity",
                body: `Retracting ${probe.edge} (${probe.statement}) fails identification claim(s) ${(probe.identificationClaimsFailing as string[]).join(", ") || "none"} (What-If Retract, Rule 5).`,
                claimIds: [probe.edge as string, ...(probe.identificationClaimsFailing as string[])],
              },
            ]
          : []),
      ],
      gaps: results
        .filter(x => x.verdict !== "Identifiable")
        .map(x => ({ title: `Recommended experiment — ${x.scenario}`, detail: (x.hedge as { explanation: string }).explanation })),
    },
  });
  return { case: spec.title, workspaceId, results, probe };
}

async function main() {
  const cd = await connect();
  try {
    const out = [];
    for (const c of CASES) out.push(await runCase(cd, c));
    console.log(JSON.stringify(out, null, 2));
  } finally {
    await cd.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
