# Plan: CharmDec IV&V pilot (WRN, DisMech, y0 identification)

**Goal.** Show that CharmDec can visualize the independent verification and validation of the evidence behind each scientific claim in a disease model, as required for IGoR TA1 IV&V. The plan has three tests:

- **Test 1:** a reference case with a known answer (WRN in Eigenius, encoded by Hans-Martin Will).
- **Test 2:** curated disease models with no reference answer (Monarch DisMech).
- **Test 3:** causal identification (y0) as an extra IV&V check.

**Branches.**
- `charmdec`: `feat/wrn-dismech-ivv-pilot`
- `mcp-servers` (`CHARM-BDF/charm-mcp-servers`): `feat/wrn-corpus-and-dismech-mcp`
- Eigenius (for Test 1 loading and the Test 3 institution): work off the `charmdec` branch of `namin/eigenius`

## Status (2026-12-12)

Legend: ✅ done and verified · 🟡 partial · ⛔ blocked · ⬜ not started

| Task | Status | Where / result |
|---|---|---|
| Test 0: intake servers (`wrn-corpus`, `dismech`) | ✅ | `mcp-servers/`. `dismech` now also returns `parsed` YAML for `jsonpath` anchors |
| 1.0.1 Kernel as an evidence source | ✅ | HTTP (`url`) registry entries plus `excludeTools` in `server/src/mcp/manager.ts`. The `eigenius` entry is read-only. Tests in `manager.test.ts` |
| 1.0.2 Tool classes for kernel results | 🟡 | Everything from Eigenius is classed `literature` for now. `compute` for kernel verdicts is an open question for Nada. The import separates the source of each kernel status: Holds (institution verdict), Grounded (conclusion grounds judgement, checked at commit) and Verified (proof judgement) |
| 1.0.3 Native "Import from Eigenius" | 🟡 | `charmdec_import_eigenius` MCP tool, `POST /api/workspaces/:id/eigenius/import`, and an import panel in the Eigenius tab. The walk is pinned to the head layer and recorded as one content-hashed E#. It follows premises nested in eigenTT certificates and pulls in verdict subjects (analysis plans) that link into the walk. Tested live against `wrn-helicase`. Not yet rendered in the Proofs tab or the Evidence Graph |
| 1.0.4 Cross-link to CharmDec claims | ✅ | The panel matches kernel IRIs to claim `sourceIds` |
| 1.0.5 Agreement view | ✅ | Panel agreement labels, plus the Canvas table `wrn-reference-check` and the brief `wrn-reference-check-brief` from `npm run ivv:wrn-ref` |
| 1A Argument structure in the ledger | ✅ | `npm run ivv:wrn` builds 28 certified claims (23 with DNF premise groups) and a Rule 5 sensitivity table |
| 1B.1 Load Hans-Martin's chain | ✅ | `server/scripts/ivv/load-wrn-chain.sh` loads to branch `wrn-helicase` (layer `a8b342b5…`). The kernel gave 22 Holds verdicts and no others; the recomputes reproduce Q = 4.8e-24 (Achilles) |
| 1B.2–7 Bridge, formalize C28, record back | ⬜ | Waiting on the ontology-mode answer from Hans-Martin and Nada |
| 1C Reference check | ✅ | `npm run ivv:wrn-ref`: 23 of 28 claims map to kernel conclusions, and all 23 agree (certified ↔ Grounded), with 0 disagreements. 15 claims rest on Holds recomputes (C28 on 11). The other 5 cite resources with no kernel status |
| 2A–2C DisMech protocol, 3 disorders, outputs | ✅ | `npm run ivv:dismech -- Lynch_Syndrome Rosacea Gout`: scorecard, fragility, matrix, brief and annotations |
| 2D WRN → Lynch candidate edge | ⬜ | Needs cross-workspace citation (question 4 for Nada) |
| 3A y0 institution in Eigenius (Rust) | ⬜ | Stand-in: the `y0-mcp` compute server (ID/IDC with hedge witness, 8 tests) |
| 3B–3D Compile graph, run identification, cases | ✅ | `npm run ivv:y0`: WRN and Lynch, with Rule 5 failing identification claims when an edge is retracted |
| Composition check (§2.3.2) | ⬜ | |

Known test caveat: the server MBT test needs the Quint CLI (`spawnSync quint ENOENT` locally). CI installs it.

---

## Test 0: Land the intake (prerequisite)

| # | Task | Done when |
|---|---|---|
| 0.1 | Commit `wrn-corpus-mcp`, `dismech-mcp` and `registry.json` on the submodule branch; open a PR to `charm-mcp-servers` | PR open; `npm run install:all` builds both |
| 0.2 | Document the env vars (`EIGENIUS_WRN_DIR`, `WRN_CORPUS_PATH`, `WRN_READER_BUNDLE_PATH`, `DISMECH_ROOT`) in `mcp-servers/README.md` | A fresh clone can run both servers |
| 0.3 | Bump the submodule pointer in `charmdec`; commit `promotions/wrn-chan2019/` and this plan; open the PR (`pr-message-ivv-pilot.md`) | PR open, `verify:all` green |
| 0.4 | Clean up the ledger: resolve the duplicate C1 annotations; record the never-loaded `reflection` bundle as superseded | No stale `prepared-pending` promotion remains |

---

## Test 1: WRN reference case (Chan et al. 2019)

**Question.** Does CharmDec reproduce the argument structure in Hans-Martin's encoding, so that we can trust it where no reference answer exists?

### 1.0 Import from Eigenius into CharmDec (view what Eigenius already holds)

**Why.** CharmDec currently never reads from the Eigenius kernel. Its Eigenius tab, the Evidence Graph's Eigenius column and the Proofs tab render only CharmDec's own `charmdec_record_promotion` records. The only references to :8080 are links to the Notebooks UI. CharmDec's MCP client (`server/src/mcp/`) supports only stdio servers, so Eigenius (HTTP MCP) can't be added to `registry.json` as is. As a result, Hans-Martin's WRN encoding cannot be seen in CharmDec even once it is in the kernel. For IV&V this is the core capability: viewing a performer's model that already lives in Eigenius.

**Prerequisite.** Load Hans-Martin's WRN chain into the kernel (step 1B.1, moved earlier). Today `urn:eigenius:pub:wrn:concl_main` is `found: false`.

| # | Task | Done when |
|---|---|---|
| 1.0.1 | **Kernel as an evidence source.** Add Streamable-HTTP client support to `server/src/mcp/` (registry entry with `url` instead of `command`), or ship a small stdio→HTTP shim in `mcp-servers/eigenius-mcp/` | `eigenius__eigenius_inspect` / `eigenius__eigenius_query` / `eigenius__eigenius_layer_topology` callable via `charmdec_call_tool` and recorded as E# |
| 1.0.2 | **Tool classes for kernel results.** Kernel-recomputed `StatisticalAnalysisResult` / `ProgramTrace` witnesses → `compute`. CiTO literature warrants → `literature`. Proof and verdict resources: decide with Nada whether a kernel verdict is `compute` or needs a new class | A kernel-recomputed WRN statistic certifies as `derived`, not `declared` |
| 1.0.3 | **Native "Import from Eigenius" action.** Given a branch and root IRI (e.g. `concl_main`), walk its premises to read the conclusions, `ReasoningSentence`s, `JustifiedBy` trees and `Verdict` layers. Render them in the Eigenius and Proofs tabs and the Evidence Graph as read-only kernel nodes with `Holds` badges, distinct from CharmDec's own claims | Hans-Martin's WRN argument is visible in CharmDec with kernel verdicts, without re-entering anything |
| 1.0.4 | **Cross-link.** Match imported kernel nodes to CharmDec claims through the `urn:eigenius:pub:wrn:concl_*` IRIs already in each claim's `sourceIds` | The Side Inspector shows "CharmDec C28 ↔ kernel `concl_main` (Holds)" |
| 1.0.5 | **Agreement view.** Publish a Canvas `matrix`: kernel node × (kernel verdict, CharmDec status, anchor verified, agreement). This replaces and extends 1C | Disagreements are listed as findings |

**Order.** 1.0.1–1.0.2 are a small change that makes the import possible through the agent. 1.0.3–1.0.4 build the native viewer. Do 1.0.1–1.0.2 first, then 1A, so CharmDec's own structured claims can be compared against the imported kernel argument.

### 1A. Restore the argument structure in the ledger

1. **Read the DAG.** Get `argument_nodes`, `argument_edges` and `lanes[].requires` from `wrn-corpus__fetch_argument_dag` (E2).
2. **Map nodes to claims.**
   - Leaf nodes (screens, assays, literature warrants) stay `declared` and span-anchored to E1.
   - Interior nodes and the capstone become `marked` claims, or `derived` claims if backed by compute.
   - Each warrant lane becomes one premise group: a node with lanes `L1 | L2` gives `premiseGroups: [[…L1.requires], […L2.requires]]`.
     - C6 "WRN Selectively Essential in MSI" has 2 lanes.
     - C28 has the 6-premise synthesis (C-VAL, C-VIVO, D-HELICASE, C-MECH, C-MMR, C-PARALOG).
3. **Write a protocol script** (`ctx.claim` in a Protocol Runner script) that does this deterministically from E2. Hand-entering it would not be reproducible.
   - **Use a fresh workspace.** Assisted-mode supersession allows only 2 repair rounds, which is too few for 28 claims. Name the new workspace "WRN Chan 2019 — structured".
4. **Rejected alternatives.** "Not a telomeric defect" and "Not paralog loss / POLE" must not become supporting premises unless the DAG lists them as one. Represent them faithfully: either as `declared` claims that C28 lists as premises, if the lane lists them, or as standalone claims.

**Done when:**
- The Evidence Graph matches the Eigenius Epistemic Reader DAG node-for-node.
- What-If Retract on C15 (in-vivo KM12) or C14 (K577M) shows C28 → `premise-failed`.
- Retracting one lane of C6 leaves C6 `inferred` or certified through the other lane.

### 1B. What's needed to promote WRN to Eigenius properly

**Step 1 done (2026-12-12).** `server/scripts/ivv/load-wrn-chain.sh` builds the R worker image with `docker build` (because `eigenius env build` needs `buildah`), creates the branch, and runs a branch-aware copy of `run.sh`. It loaded to `wrn-helicase`, and the kernel gave 22 Holds verdicts and nothing else. The script was put together from the steps that were run by hand; it has not yet been run end to end in one go. `npm run ivv:wrn-ref` then imports the branch and publishes the reference check.

What was done earlier only provenance-loaded the claims: 28 `prov:Source`s, with no bridge to the existing encoding and no verdicts. A full promotion needs these steps:

1. **Load Hans-Martin's WRN chain on its own branch** (e.g. `wrn-helicase`) using `eigenius/demo/wrn-helicase/run.sh`.
   - Prerequisites:
     - `bash experiments/publications/wrn-helicase/data/fetch.sh` (pinned data slices, including the 187 MB Achilles matrix)
     - the R image (`demo/wrn-helicase/build-r-image.sh`)
     - a Docker daemon for the R substrate
   - Check the result with `eigenius_inspect urn:eigenius:pub:wrn:concl_main`. This currently returns `found: false` on our kernel.
2. **Pick the ontology mode.**
   - The running kernel is `prov`-seeded and has no `reflection` layer, which is why the `reflection` bundle could not load.
   - Either keep `prov`, or load the `reflection` ontology first if bridging to the WRN chain needs `DeclaredResource` / `ObservedResource`.
   - **Ask Hans-Martin and Nada which one.**
3. **Re-export from the structured workspace (1A)** with `charmdec_prepare_promotion`.
   - Use `includeInferred: true` so the interior `marked` claims and the capstone come along.
   - Include E2 (the DAG) as backing evidence.
4. **Load the bundle as a child of the WRN chain head.** Use `eigenius_load`, branching from `wrn-helicase` rather than `main`, so the `concl_*` IRIs are in an ancestor layer.
5. **Bridge.** Add a small layer that links each CharmDec claim IRI (`urn:eigenius:charmdec:<ws>:claim:cN`) to its `urn:eigenius:pub:wrn:concl_*` / `dd_*` resource. The `sourceIds` already carry the mapping. Use the predicate Eigenius recommends; candidates are `reflection:canonical_proposition` or an `owl:sameAs`-style link.
6. **Formalize C28.**
   - Commit the `DeclarationTrace` witnesses, the domain bridge rule, and a `ReasoningSentence` with a `JustifiedBy` certificate whose premises are the bridged conclusions.
   - AutoOnLoad `qc_validate_justification` should emit `Verdict: Holds`.
   - Start with C28; then do C6 (statistics recompute) and C15 (wrapped R lme4).
7. **Record back** with `charmdec_record_promotion`, passing `verdict: "holds"`, the `proof` tree and the new `layerId`. Then mark the earlier `7e3c8162…` layer superseded in the notes.

**Done when:** C28 shows emerald `Verified · Holds` on the Evidence Graph, and the Proofs tab renders the kernel proof tree. Hovering the Eigenius layer traces back to E1 and E2.

### 1C. Write up the reference check

Publish a Canvas `matrix` with rows for the 28 headline nodes and these columns:
- CharmDec status
- Eigenius warrant tier (literature / linked-external / reproduced-external / kernel-recomputed)
- kernel verdict
- agreement (✓/✗)

Report any disagreements as findings, both for CharmDec and for us.

---

## Test 2: DisMech disease models (each disorder stands in for a performer model)

**Question.** For a curated disease model, which mechanism edges are actually supported by their cited evidence, which are only inferred, and how fragile is the model to any single reference?

### 2A. Ingestion protocol (scripted, reusable for performers)

1. `dismech__fetch_disorder` → evidence E# (sha256-pinned YAML).
2. For each `evidence:` item, submit a `declared` claim anchored by `span` to its `snippet`. Use the `jsonpath` anchor into the YAML; this checks that the snippet is quoted faithfully within DisMech itself.
3. **Cross-check against the original source.** Fetch the PMID abstract or full text (`pubmed` MCP, or the DisMech `references_cache` / `signed_excerpts`) as separate evidence, and anchor the same snippet there.
   - A claim certified against both the DisMech YAML and the original source is **verified**.
   - A claim certified only against DisMech is **curation-only**.
4. Each causal edge (`downstream[].target`) becomes a `marked` claim whose premises are the evidence claims on that node and edge. A pathophysiology node with several `supports` items becomes premise groups.
5. Phenotype, treatment (`target_mechanisms`, INHIBITS/ACTIVATES) and `computational_models` links become claims over the edge claims. This lets What-If Retract on a reference reach treatments and model predictions.
6. Edges with `REFUTE` evidence get an annotation (dispute), not a premise.
7. **Run in Strict Audit mode.** This is independent review, so no repairs are allowed.

### 2B. Disorders

| Disorder | Why |
|---|---|
| Lynch Syndrome (already started) | Links to WRN (MSI); has a DNF structure (coding-variant route vs EPCAM route) |
| Rosacea | Has an executable Boolean model (`models/rosacea_innate_boolean`) whose rules cite curated edges, so we can check model ↔ evidence alignment |
| One SBML/ODE disorder (e.g. urate homeostasis / gout, or `hpt_feedback_axis`) | Tests the link from evidence to a quantitative model through `dismech-perturb` |

### 2C. IV&V outputs per disorder

- **Scorecard.** A Canvas `table` from the ledger summary: certified, verified (both sources), curation-only, inferred, unverified, premise-failed.
- **Evidence matrix.** A Canvas `matrix` of mechanisms × evidence items marked supports / refutes / gap, plus coverage gaps: orphan targets, disconnected phenotypes, edges with no evidence.
- **Fragility.** For each reference, how many edges, treatments and model predictions fail if it is retracted. List the single points of failure.
- **Findings.** Annotations on specific claims, each with a recommendation: replace the paraphrase, add a source, downgrade directness, or add a confounder (this feeds Test 3).

### 2D. WRN → Lynch feedback

Propose the candidate edge `Microsatellite Instability → WRN dependency (synthetic lethality)` in the Lynch workspace. It would be a `marked` claim whose premises are the certified WRN claims. These are cited from the Test 1 workspace, since CharmDec workspaces don't share ledgers; the proposal is exported as evidence. This shows IV&V feeding a validated edge back into the model, and it would be drafted as a DisMech curation PR.

**Done when:** three disorders are ingested with scorecards, matrices and findings published; at least one finding is confirmed or refuted against the original source; and the WRN → Lynch candidate edge is drafted.

---

## Test 3: y0 identification as an IV&V check (SOW §2.3.3; composition, §2.3.2)

**Question.** For each causal claim a model makes (e.g. "inhibiting X improves phenotype Y"), is the effect identifiable from the evidence and data the performer has? If not, what experiment would make it identifiable?

### 3A. Build the y0 institution (Eigenius side, `crates/eigenius-y0`)

| # | Task |
|---|---|
| 3A.1 | Add `eigenius-y0` and `eigenius-y0-worker` to the workspace `Cargo.toml`; get them building and tested |
| 3A.2 | Implement `decode_identification_query` (`causal:IdentificationQuery` → `Y0Request`: ADMG nodes, directed edges, bidirected edges, treatments, outcomes, conditions, assumptions) |
| 3A.3 | Implement `emit_identifiability_verdict` (`IdentifiabilityVerdict` as a DerivedResource: `verdict_ctor`, `estimand`, `engine`, `y0_version`) |
| 3A.4 | Implement the hedge witness in the worker (`_hedge_edges`). Catch `Unidentifiable` from `identify_outcomes(strict=True)` and return the districts as the witness |
| 3A.5 | Register at `startup::register` and load `ontologies/causal/causal.esl`. Check that `eigenius_list_institutions` lists `urn:eigenius:causal:causal_institution` (it now lists only Lean and MeasurementStatistics) |
| 3A.6 | **Design decision (ask Hans-Martin and Nada):** a full institution with an extract comorphism into reasoning, so that an `Identifiable` verdict can be a premise of a `ReasoningSentence`; or the D60 wrapped-program pattern (an OCI image running y0 under a `ProgramTrace → IsDerivedAs`). The second is faster to stand up; the first is the long-term design |
| 3A.7 | Golden tests on y0's examples (napkin, front-door, back-door) plus one non-identifiable hedge case |

### 3B. Compile a mechanism graph from CharmDec claims

1. **Write a protocol script** (`ctx.derivePython`, networkless Docker, with y0 installed). Its input is the workspace's edge claims (Test 2 step 4). Its output is an `NxMixedGraph`:
   - Directed edges come from certified or inferred edge claims.
   - Bidirected edges come from curation cues: a shared upstream regulator not modeled, `INDIRECT_UNKNOWN_INTERMEDIATES`, a known batch or lineage effect, or an explicit IV&V annotation.
   - Treatments and genes are marked `intervenable`; which nodes are `observed` comes from the declared data.
2. Record the graph as `compute` evidence `derivedFrom` the edge-claim evidence.

### 3C. Run identification and surface the verdict in CharmDec

1. Query `P(outcome | do(treatment))`, through the y0 institution (3A) or directly with y0 inside `derivePython` while 3A is in progress.
2. Record the verdict as `compute` evidence, then make a `derived` claim: "Effect of do(X) on Y is identifiable: <estimand>" or "not identifiable: hedge <districts>". Its premises are the edge claims used.
3. **Rule 5 check.** Retracting an edge claim or its reference flips the identifiability claim to `premise-failed`. Shown live in What-If Retract.
4. When the institution exists, promote the verdict and record `verdict: "holds"` (Identifiable) so it shows in the Proofs tab.
5. **Hedge → recommended experiment.** Publish a `brief` that names the confounded district and the minimal fix: measure a mediator, add an instrument, run the intervention, or use surrogate or transported data (`trso`). This is the SOW deliverable "what experiment would make it recoverable".

### 3D. Cases

| Case | Query | Expected |
|---|---|---|
| WRN (Test 1 workspace) | `P(viability \| do(WRN=KO))` in MSI vs MSS, with lineage confounding MSI and dependency (C9) | Observational screens alone: the effect of MSI on dependency is confounded. The MMR-restoration (Ch3+5) and MLH1-KO interventions (C26, C27) make the MMR effect identifiable. **We expect the y0 verdict to reproduce why Chan et al. needed those experiments** |
| Lynch (Test 2) | `P(Immune Checkpoint Blockade Sensitivity \| do(MMR loss))` through MSI → neoantigens | Identifiable via front-door if MSI and neoantigens are observed; hedge if tumor mutational burden is a latent confounder |
| Rosacea (Test 2) | `P(papulopustular phenotype \| do(NLRP3 inhibition))` | Compare against the Boolean model's intervention scan. **Disagreement is an IV&V finding** |
| Composition | Join two DisMech modules (`conforms_to`) and re-run | Flag verdicts that flip from Identifiable to Unidentifiable (§2.3.2) |

**Done when:**
- The institution is registered.
- The four cases have run, with verdicts visible in CharmDec as derived claims.
- Retracting an edge cascades to the identifiability claim.
- At least one hedge brief names a concrete experiment.

---

## Sequencing

1. **Week 1:**
   - Test 0
   - load the WRN chain (1B.1)
   - 1.0.1–1.0.2 (Eigenius as an evidence source)
   - 1A (structured WRN workspace)
   - start 3A.1–3A.2
   - 1.0.3–1.0.4 (native import viewer) run alongside weeks 1–2
2. **Week 2:**
   - 1B.2–1B.7 (bridge, formalize C28)
   - 2A protocol script
   - Lynch re-ingest in Strict Audit mode
   - 3A.3–3A.5
3. **Week 3:**
   - Rosacea and the ODE disorder (2B/2C)
   - 3B/3C on the WRN and Lynch cases
   - 1C reference-check matrix
4. **Week 4:**
   - the composition case (3D)
   - 2D (WRN → Lynch edge)
   - write up for IGoR: how the same protocol scripts apply to performer models

## Open questions

- **For Hans-Martin:** which bridge predicate and ontology mode should link CharmDec claims to `concl_*`? Is `reflection` or `prov` the right base when the promotion will later carry causal structure?
- **For Nada:**
  - Is pulling from Eigenius into CharmDec (importing an existing branch's conclusions, proofs and verdicts) on the roadmap, or is the agent meant to always be the bridge? How should kernel verdicts be classed in the ledger (`compute` or a new class)?
  - Is a cross-workspace citation pattern planned, given that the WRN → Lynch link currently goes through exported evidence?
  - Should a full IV&V review raise the 2-round cap on assisted repairs, or should it always use fresh, scripted workspaces?
  - What's the preferred way to attach an Eigenius `InstitutionVerdict` as `compute` backing for a CharmDec claim?
- **For us:**
  - Which bidirected-edge cues in DisMech are principled enough to use automatically, and which need a curator?
  - What data declaration (observed variables) should performers supply so that identification is meaningful?
