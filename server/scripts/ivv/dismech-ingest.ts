/**
 * IV&V pilot, Test 2: ingest DisMech disease models into CharmDec as an
 * independent evidence audit. Each disorder stands in for one performer model.
 *
 * Per disorder (one Strict Audit workspace each):
 *   E1           dismech__fetch_disorder (sha256-pinned YAML + parsed JSON)
 *   evidence     one `declared` claim per curated evidence item, jsonpath-anchored
 *                to its exact `snippet` in E1 (curation fidelity)
 *   node         one `declared` claim per pathophysiology node; DNF premise groups
 *                = each SUPPORT evidence item alone (any one suffices)
 *   phenotype    one `declared` claim per phenotype, same DNF over its evidence
 *   edge         one `declared` claim per `downstream` edge (target may be a
 *                mechanism or a phenotype); premises = source AND target AND
 *                (edge evidence_1 OR edge evidence_2 …)
 *   source check pubmed__search per PMID (E#); a second `declared` claim anchored
 *                verbatim in the abstract when the snippet is found there
 *   outputs      scorecard table, per-reference fragility (joint what-if retract),
 *                evidence matrix, IV&V findings as annotations, and a brief
 *
 *   npx tsx scripts/ivv/dismech-ingest.ts Lynch_Syndrome Rosacea Gout
 *   MAX_PMIDS=20 SKIP_PUBMED=1 npx tsx scripts/ivv/dismech-ingest.ts Lynch_Syndrome
 */

import { connect, evidenceText, exactQuote, log, type CharmDec } from "./client.js";

interface EvidenceItem {
  reference?: string;
  supports?: string;
  snippet?: string;
  explanation?: string;
  evidence_source?: string;
}
interface Downstream {
  target?: string;
  causal_link_type?: string;
  description?: string;
  evidence?: EvidenceItem[];
}
interface PathoNode {
  name: string;
  description?: string;
  evidence?: EvidenceItem[];
  downstream?: Downstream[];
}
interface Phenotype {
  name: string;
  phenotype_term?: { term?: { id?: string } };
  evidence?: EvidenceItem[];
}
interface Disorder {
  name: string;
  disease_term?: { term?: { id?: string } };
  pathophysiology?: PathoNode[];
  phenotypes?: Phenotype[];
}

const SUPPORTIVE = new Set(["SUPPORT", "PARTIAL"]);
const MAX_PMIDS = Number(process.env.MAX_PMIDS || 40);
const SKIP_PUBMED = process.env.SKIP_PUBMED === "1";

interface Finding {
  target: string; // claim label, or "workspace"
  stance: "note" | "disputed";
  body: string;
}

const trunc = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const idx = (label: string) => Number(label.slice(1)) - 1;

async function ingestDisorder(cd: CharmDec, disorderName: string) {
  const ws = await cd.call<{ workspace: { id: string } }>("charmdec_create_workspace", {
    name: `DisMech ${disorderName.replace(/_/g, " ")} — evidence audit (IV&V Test 2)`,
    repairMode: "strict",
  });
  const workspaceId = ws.workspace.id;
  const e1 = await cd.call<{ label: string; status: string }>("charmdec_call_tool", {
    workspaceId,
    toolName: "dismech__fetch_disorder",
    args: { name: disorderName },
  });
  if (e1.status !== "valid") throw new Error(`fetch_disorder ${disorderName}: ${e1.status}`);
  const payload = JSON.parse(await evidenceText(cd, workspaceId, e1.label)) as {
    sha256: string;
    parsed: Disorder;
  };
  const d = payload.parsed;
  const nodes = d.pathophysiology || [];
  const nodeIndex = new Map(nodes.map((n, i) => [n.name, i]));
  const phenotypes = d.phenotypes || [];
  const phenIndex = new Map(phenotypes.map((p, i) => [p.name, i]));
  const mondo = d.disease_term?.term?.id;
  log(`${disorderName}: ${e1.label} sha256 ${payload.sha256.slice(0, 12)}… · ${nodes.length} pathophysiology nodes`);

  const findings: Finding[] = [];
  type Spec = Record<string, unknown> & { localId: string };
  const claims: Spec[] = [];
  const evClaims: Array<{ localId: string; pmid: string; snippet: string; supportive: boolean; node: string }> = [];

  const evidenceClaim = (path: string, ev: EvidenceItem, about: string, localId: string) => {
    const snippet = (ev.snippet || "").trim();
    const pmid = (ev.reference || "").trim();
    const supportive = SUPPORTIVE.has(String(ev.supports || "").toUpperCase());
    claims.push({
      localId,
      kind: "declared",
      statement: `${pmid || "uncited"} ${supportive ? "supports" : `(${ev.supports || "?"})`} "${about}": ${trunc(snippet, 140)}`,
      evidenceId: e1.label,
      anchor: { type: "jsonpath", path: `${path}.snippet`, expected: snippet },
      reasoning: `DisMech evidence item (${ev.supports || "?"}${ev.evidence_source ? `, ${ev.evidence_source}` : ""}). ${ev.explanation || ""}`.trim(),
      sourceIds: [pmid, ...(mondo ? [mondo] : [])].filter(Boolean),
    });
    evClaims.push({ localId, pmid, snippet, supportive, node: about });
    if (!supportive) {
      findings.push({
        target: localId,
        stance: "disputed",
        body: `Evidence item is tagged ${ev.supports} (not SUPPORT) for "${about}". It is recorded but excluded from the node's premises; the curation should state how this contrary evidence is weighed.`,
      });
    }
    if (!pmid) findings.push({ target: localId, stance: "note", body: `Evidence item for "${about}" has no reference.` });
  };

  // 1. evidence + node claims
  nodes.forEach((n, i) => {
    const support: string[] = [];
    (n.evidence || []).forEach((ev, j) => {
      const id = `ev_n${i}_${j}`;
      evidenceClaim(`$.parsed.pathophysiology[${i}].evidence[${j}]`, ev, n.name, id);
      if (SUPPORTIVE.has(String(ev.supports || "").toUpperCase())) support.push(id);
    });
    claims.push({
      localId: `node_${i}`,
      kind: "declared",
      statement: `Mechanism: ${n.name}`,
      evidenceId: e1.label,
      anchor: { type: "jsonpath", path: `$.parsed.pathophysiology[${i}].name`, expected: n.name },
      ...(support.length ? { premiseGroups: support.map(s => [s]) } : {}),
      reasoning: `${n.description || ""} Supported by ${support.length} curated evidence item(s), any one of which suffices (DNF).`.trim(),
      sourceIds: mondo ? [mondo] : [],
    });
    if (support.length === 0) {
      findings.push({ target: `node_${i}`, stance: "disputed", body: `Mechanism node "${n.name}" has no supporting evidence item: it is asserted by curation alone.` });
    } else if (new Set(support.map(s => evClaims.find(e => e.localId === s)!.pmid)).size === 1) {
      findings.push({ target: `node_${i}`, stance: "note", body: `Mechanism node "${n.name}" rests on a single reference — a single point of failure.` });
    }
  });

  // 1b. phenotype claims (downstream edges may terminate in a phenotype)
  phenotypes.forEach((p, i) => {
    const support: string[] = [];
    (p.evidence || []).forEach((ev, j) => {
      const id = `ev_p${i}_${j}`;
      evidenceClaim(`$.parsed.phenotypes[${i}].evidence[${j}]`, ev, p.name, id);
      if (SUPPORTIVE.has(String(ev.supports || "").toUpperCase())) support.push(id);
    });
    const hp = p.phenotype_term?.term?.id;
    claims.push({
      localId: `phen_${i}`,
      kind: "declared",
      statement: `Phenotype: ${p.name}${hp ? ` (${hp})` : ""}`,
      evidenceId: e1.label,
      anchor: { type: "jsonpath", path: `$.parsed.phenotypes[${i}].name`, expected: p.name },
      ...(support.length ? { premiseGroups: support.map(s => [s]) } : {}),
      reasoning: `Supported by ${support.length} curated evidence item(s), any one of which suffices (DNF).`,
      sourceIds: [hp, mondo].filter((x): x is string => !!x),
    });
  });

  // 2. edge claims
  nodes.forEach((n, i) => {
    (n.downstream || []).forEach((dn, k) => {
      const target = String(dn.target || "");
      const j = nodeIndex.get(target);
      const pj = j === undefined ? phenIndex.get(target) : undefined;
      const edgeEv: string[] = [];
      (dn.evidence || []).forEach((ev, m) => {
        const id = `ev_e${i}_${k}_${m}`;
        evidenceClaim(`$.parsed.pathophysiology[${i}].downstream[${k}].evidence[${m}]`, ev, `${n.name} → ${target}`, id);
        if (SUPPORTIVE.has(String(ev.supports || "").toUpperCase())) edgeEv.push(id);
      });
      const base = [
        `node_${i}`,
        ...(j !== undefined ? [`node_${j}`] : pj !== undefined ? [`phen_${pj}`] : []),
      ];
      const localId = `edge_${i}_${k}`;
      claims.push({
        localId,
        kind: "declared",
        statement: `Causal edge: ${n.name} → ${target}${dn.causal_link_type ? ` (${dn.causal_link_type})` : ""}`,
        evidenceId: e1.label,
        anchor: { type: "jsonpath", path: `$.parsed.pathophysiology[${i}].downstream[${k}].target`, expected: target },
        premiseGroups: edgeEv.length ? edgeEv.map(e => [...base, e]) : [base],
        reasoning: `${dn.description || ""} Requires both endpoint mechanisms${edgeEv.length ? ` and at least one of ${edgeEv.length} edge-level evidence item(s)` : ""}.`.trim(),
        sourceIds: mondo ? [mondo] : [],
      });
      if (j === undefined && pj === undefined) {
        findings.push({ target: localId, stance: "disputed", body: `Edge target "${target}" matches neither a pathophysiology node nor a phenotype name (orphan target; DisMech renders it as a phantom node).` });
      }
      if (edgeEv.length === 0) {
        findings.push({ target: localId, stance: "note", body: `Edge "${n.name} → ${target}" has no edge-level evidence: the causal link is inferred from the two endpoint mechanisms being individually supported.` });
      }
      if (!dn.causal_link_type) {
        findings.push({ target: localId, stance: "note", body: `Edge "${n.name} → ${target}" has no causal_link_type (directness unknown).` });
      }
    });
  });

  const submitted = await cd.call<{ claims: Array<{ label: string; status: string; anchorReason?: string }> }>(
    "charmdec_submit_claims",
    { workspaceId, claims }
  );
  const labelOf = new Map<string, string>();
  submitted.claims.forEach((r, i) => labelOf.set(claims[i].localId, r.label));
  submitted.claims.forEach((r, i) => {
    if (r.anchorReason) {
      findings.push({ target: claims[i].localId, stance: "disputed", body: `Anchor failed against the DisMech YAML: ${r.anchorReason}` });
    }
  });

  // 3. independent source check against PubMed abstracts
  const pmids = [...new Set(evClaims.map(e => e.pmid).filter(p => /^PMID:\d+$/.test(p)))].slice(0, MAX_PMIDS);
  const sourceVerified = new Set<string>();
  const notInAbstract: string[] = [];
  if (!SKIP_PUBMED) {
    const verifyClaims: Spec[] = [];
    for (const pmid of pmids) {
      const num = pmid.slice(5);
      const ev = await cd.call<{ label: string; status: string }>("charmdec_call_tool", {
        workspaceId,
        toolName: "pubmed__search",
        args: { terms: [{ term: `${num}[uid]` }] },
      });
      if (ev.status !== "valid") {
        log(`  ${pmid}: pubmed ${ev.status}`);
        continue;
      }
      const text = await evidenceText(cd, workspaceId, ev.label);
      if (!text.includes(`**PMID:** ${num}`)) continue;
      for (const e of evClaims.filter(x => x.pmid === pmid && x.snippet)) {
        const q = exactQuote(text, e.snippet, e.snippet.length, Math.min(e.snippet.length, 60));
        if (q && q.length === e.snippet.replace(/\s+/g, " ").trim().length) {
          verifyClaims.push({
            localId: `src_${e.localId}`,
            kind: "declared",
            statement: `Source check: ${pmid} abstract contains the curated snippet for "${e.node}"`,
            evidenceId: ev.label,
            anchor: { type: "span", quote: q },
            premises: [labelOf.get(e.localId)!],
            reasoning: "Independent re-fetch of the cited abstract from PubMed; the curated snippet occurs verbatim.",
            sourceIds: [pmid],
          });
          sourceVerified.add(e.localId);
        } else {
          notInAbstract.push(e.localId);
        }
      }
    }
    if (verifyClaims.length) {
      const r = await cd.call<{ claims: Array<{ label: string }> }>("charmdec_submit_claims", { workspaceId, claims: verifyClaims });
      r.claims.forEach((c, i) => labelOf.set(verifyClaims[i].localId, c.label));
    }
    for (const id of notInAbstract) {
      findings.push({
        target: id,
        stance: "note",
        body: "Curated snippet not found verbatim in the PubMed abstract (it may come from full text). Curation-only: not independently source-verified.",
      });
    }
  }

  // 4. final statuses, scorecard, fragility
  const snap = await cd.rest<{
    claims: Array<{ id: number; label: string; status: string; meta: { statement: string } }>;
    summary: Record<string, number>;
  }>("GET", `/api/workspaces/${workspaceId}`);
  const statusOf = (localId: string) => snap.claims[idx(labelOf.get(localId)!)]?.status;

  const scoreRows = nodes.map((n, i) => {
    const evs = evClaims.filter(e => e.node === n.name);
    return {
      id: `node_${i}`,
      cells: {
        mechanism: n.name,
        status: statusOf(`node_${i}`),
        evidence: evs.length,
        supporting: evs.filter(e => e.supportive).length,
        references: new Set(evs.map(e => e.pmid)).size,
        sourceVerified: evs.filter(e => sourceVerified.has(e.localId)).length,
        edgesOut: (n.downstream || []).length,
      },
      claimIds: [labelOf.get(`node_${i}`)!, ...evs.map(e => labelOf.get(e.localId)!)],
    };
  });

  const fragilityRows: Array<Record<string, unknown>> = [];
  for (const pmid of [...new Set(evClaims.map(e => e.pmid).filter(Boolean))]) {
    const ids = evClaims.filter(e => e.pmid === pmid).map(e => idx(labelOf.get(e.localId)!));
    const impact = await cd.rest<{ impactedLabels: string[] }>(
      "GET",
      `/api/workspaces/${workspaceId}/claims/impact?ids=${ids.join(",")}`
    );
    const lost = impact.impactedLabels
      .map(l => snap.claims[idx(l)]?.meta.statement || l)
      .filter(s => s.startsWith("Mechanism:") || s.startsWith("Causal edge:") || s.startsWith("Phenotype:"));
    fragilityRows.push({
      id: pmid,
      cells: { reference: pmid, evidenceItems: ids.length, mechanismsAndEdgesLost: lost.length, lost: lost.join("; ") || "—" },
      claimIds: impact.impactedLabels,
    });
  }
  fragilityRows.sort((a, b) => Number((b.cells as Record<string, number>).mechanismsAndEdgesLost) - Number((a.cells as Record<string, number>).mechanismsAndEdgesLost));
  const spof = fragilityRows.filter(r => Number((r.cells as Record<string, number>).mechanismsAndEdgesLost) > 0);

  await cd.call("charmdec_publish_view", {
    workspaceId,
    kind: "table",
    slug: "ivv-scorecard",
    title: `${d.name}: mechanism evidence scorecard`,
    description: "Per pathophysiology node: ledger status, curated evidence, distinct references, and how many snippets were independently found verbatim in the cited PubMed abstract.",
    spec: {
      columns: [
        { key: "mechanism", label: "Mechanism" },
        { key: "status", label: "Ledger status" },
        { key: "evidence", label: "Evidence items", numeric: true },
        { key: "supporting", label: "Supporting", numeric: true },
        { key: "references", label: "References", numeric: true },
        { key: "sourceVerified", label: "Source-verified", numeric: true },
        { key: "edgesOut", label: "Edges out", numeric: true },
      ],
      rows: scoreRows,
    },
  });
  await cd.call("charmdec_publish_view", {
    workspaceId,
    kind: "table",
    slug: "ivv-fragility",
    title: `${d.name}: evidence fragility (joint what-if retract per reference)`,
    description: "Retract every evidence item citing one reference together; mechanisms and causal edges that lose all support. Non-zero rows are single points of failure.",
    spec: {
      columns: [
        { key: "reference", label: "Reference" },
        { key: "evidenceItems", label: "Items", numeric: true },
        { key: "mechanismsAndEdgesLost", label: "Mechanisms/phenotypes/edges lost", numeric: true },
        { key: "lost", label: "Lost" },
      ],
      rows: fragilityRows,
    },
  });

  const refs = [...new Set(evClaims.map(e => e.pmid).filter(Boolean))].slice(0, 12);
  await cd.call("charmdec_publish_view", {
    workspaceId,
    kind: "matrix",
    slug: "ivv-evidence-matrix",
    title: `${d.name}: mechanisms × references`,
    spec: {
      columns: refs,
      rows: nodes.map(n => ({
        label: n.name,
        cells: Object.fromEntries(
          refs.map(r => {
            const evs = evClaims.filter(e => e.node === n.name && e.pmid === r);
            const polarity = evs.length === 0 ? "gap" : evs.every(e => e.supportive) ? "supports" : evs.some(e => e.supportive) ? "mixed" : "refutes";
            return [r, {
              polarity,
              summary: evs.length ? `${evs.length} item(s)${evs.some(e => sourceVerified.has(e.localId)) ? ", source-verified" : ""}` : "",
              claimIds: evs.map(e => labelOf.get(e.localId)!),
            }];
          })
        ),
      })),
    },
  });

  // 5. findings -> annotations
  for (const f of findings) {
    const label = labelOf.get(f.target);
    if (!label) continue;
    await cd.rest("POST", `/api/workspaces/${workspaceId}/annotations`, {
      targetType: "claim",
      targetId: String(idx(label)),
      stance: f.stance,
      body: `[IV&V] ${f.body}`,
    });
  }

  const nodeStatuses = nodes.map((_, i) => statusOf(`node_${i}`));
  await cd.call("charmdec_publish_view", {
    workspaceId,
    kind: "brief",
    slug: "ivv-brief",
    title: `${d.name}: IV&V evidence brief`,
    spec: {
      sections: [
        {
          heading: "Scope",
          body: `${nodes.length} mechanisms, ${phenotypes.length} phenotypes, ${claims.filter(c => c.localId.startsWith("edge_")).length} causal edges and ${evClaims.length} curated evidence items from DisMech (${payload.sha256.slice(0, 12)}…), audited in Strict Audit mode.`,
        },
        {
          heading: "Curation fidelity",
          body: `${submitted.claims.filter(c => !c.anchorReason).length}/${submitted.claims.length} claims anchored exactly to the curated YAML. ${nodeStatuses.filter(s => s === "certified").length}/${nodes.length} mechanisms certified.`,
        },
        {
          heading: "Independent source check",
          body: SKIP_PUBMED
            ? "Skipped (SKIP_PUBMED=1)."
            : `${sourceVerified.size} of ${evClaims.length} snippets found verbatim in the cited PubMed abstract (${pmids.length} references checked); ${notInAbstract.length} not found in the abstract (curation-only; may be full-text quotes).`,
        },
        {
          heading: "Fragility",
          body: spof.length
            ? `${spof.length} reference(s) are single points of failure: retracting one removes all support for at least one mechanism or edge (see the fragility table).`
            : "No single reference removes all support for any mechanism or edge.",
        },
      ],
      gaps: findings
        .filter(f => f.stance === "disputed")
        .slice(0, 20)
        .map(f => ({ title: labelOf.get(f.target) || f.target, detail: f.body })),
    },
  });

  const result = {
    disorder: d.name,
    workspaceId,
    claims: snap.claims.length,
    summary: snap.summary,
    sourceVerified: sourceVerified.size,
    notInAbstract: notInAbstract.length,
    singlePointsOfFailure: spof.map(r => (r.cells as Record<string, unknown>).reference),
    findings: { disputed: findings.filter(f => f.stance === "disputed").length, notes: findings.filter(f => f.stance === "note").length },
  };
  log(JSON.stringify(result));
  return result;
}

async function main() {
  const disorders = process.argv.slice(2);
  if (disorders.length === 0) disorders.push("Lynch_Syndrome", "Rosacea", "Gout");
  const cd = await connect();
  try {
    const results = [];
    for (const name of disorders) results.push(await ingestDisorder(cd, name));
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await cd.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
