# CharmDec

[![LemmaScript verified](https://img.shields.io/github/actions/workflow/status/CHARM-BDF/charmdec/verify.yml?branch=main&label=LemmaScript%20verified)](https://github.com/CHARM-BDF/charmdec/actions/workflows/verify.yml)

An evidence-first, MCP-connected visual research workbench backed by a **LemmaScript** epistemic ledger ([LemmaScript](https://github.com/midspiral/LemmaScript)), a **Quint**-verified multi-turn protocol ([lemmascript-quint](https://github.com/midspiral/lemmascript-quint)), and **Eigenius** ([eigenius.io](https://eigenius.io)) formal reasoning.

Connect your external coding/research agent (Antigravity, Claude Code, Cursor, etc.) to CharmDec via **MCP** so the agent can programmatically query biomedical tools, run sandboxed derivations, submit verified claims, read/resolve your annotations, and push live interactive views (**Tables, Evidence Matrices, Research Briefs, and Charts**) directly to your browser canvas.

See [DESIGN.md](DESIGN.md) for the full architecture and verification boundary.

## Key Capabilities

- **MCP-Connected Live Canvas (`server/src/mcp-server/`, `web/src/components/workbench/CanvasTab.tsx`):** Exposes CharmDec itself as an MCP server over **Streamable HTTP** (`http://localhost:3002/mcp`) and **stdio** (`npm run mcp`). Agents publish structured `table`, `matrix`, `brief`, and `chart` views that stream to the browser in real time over SSE, with live Rule 5 broken-backing detection whenever an underlying `E#` or `C#` fails or is retracted.
- **Two-Way Human ↔ Agent Annotations:** Approve, dispute, or leave notes on any evidence item, claim, canvas view, or workspace directly in the UI. The connected agent sees open annotations via `charmdec_get_workspace` and resolves them via `charmdec_resolve_annotation`.
- **Persistent Cross-Turn Epistemic Ledger (`core/`, `server/src/store/`):** Server-authoritative event-sourced SQLite store (`node:sqlite`) where every evidence record (`E1, E2, …`) and claim (`C1, C2, …`) passes through the Dafny-verified `apply()` state machine.
- **Epistemic Code-Mode (`server/src/runner/`):** Run TypeScript scripts in **QuickJS-WASM** (zero ambient authority, 64 MB memory cap, CPU interrupt guard, fresh capability-free isolate per `ctx.derive`) plus hardened networkless Docker Python (`ctx.derivePython`) with read-only JSON inputs.
- **Exact Anchor Verification & Bounded Repair (`server/src/anchors/`, `server/src/chat/`):** Structured `submit_claims` tool with deterministic `span`, `jsonpath`, and `whole` anchors. Switch per workspace between **Assisted** mode (bounded `SupersedeClaim` repairs with full audit trail) and **Strict Audit** mode (0 retries).
- **Shared MCP Submodule (`mcp-servers/`):** Consumes [`CHARM-BDF/charm-mcp-servers`](https://github.com/CHARM-BDF/charm-mcp-servers) with declarative `registry.json` tool classes (`observation`, `literature`, `compute`, fail-closed `unclassified`) and `effect: "read"`.
- **Full-Width Visual Workbench + Collapsible Chat Drawer (`web/`):** Retractable left sidebar (`⌘B`), interactive Evidence Graph, minimalist **Gentzen `Proofs` tab** for natural-deduction derivations and Eigenius verdicts, non-destructive **What-If Retract simulator** (powered by the Dafny-verified ledger core), Canvas Notebook, dedicated **Eigenius** kernel sync tab, Claims, error-filtered Evidence inspector with exact span highlighting, **Protocol Runner + Batch Sweeps** (auto-publishing deterministic Notebook tables), and an optional collapsible right-hand built-in chat drawer (supports Vertex AI including `claude-sonnet-5-5`, Anthropic, Bedrock, OpenAI, Gemini, and Ollama).
- **Eigenius Kernel Integration (`server/src/eigenius/`, `web/src/components/workbench/EigeniusTab.tsx`, `ProofsTab.tsx`):** Programmatically export verified claims, evidence, and literature citations as ontology-compliant Eigon-JSON (`reflection` or `prov` bootstrap ontologies), commit them to [Eigenius](https://github.com/eigenius/eigenius) over MCP, and mirror committed layers, structured proof trees, and kernel-checked `ReasoningSentence` / `InstitutionVerdict` verdicts (`Verdict: Holds`) directly onto CharmDec's Evidence Graph, Proofs tab, Side Inspector, and Eigenius tab.

## Quick Start

```bash
# 1. Initialize shared MCP servers submodule (if not cloned with --recursive)
git submodule update --init

# 2. Install server, web, and Node biomedical MCP server dependencies
npm run install:all
(cd mcp-servers && npm run install:all)

# 3. (Optional) Configure built-in chat provider credentials in server/.env
#    For Google Vertex AI: run `gcloud auth application-default login` and set GOOGLE_CLOUD_PROJECT
#    Or set ANTHROPIC_API_KEY / OPENAI_API_KEY / GOOGLE_API_KEY

# 4. Run server (:3002, REST + SSE + Streamable HTTP MCP) and web UI (:5174)
npm run dev
```

Open http://localhost:5174.

## Connecting an External AI Agent via MCP

### Option A: Streamable HTTP (Recommended — live updates straight into the open browser)

While `npm run dev` (or `npm run dev:server`) is running, CharmDec serves its MCP endpoint at:

```text
http://localhost:3002/mcp
```

**Claude Code:**
```bash
claude mcp add --transport http charmdec http://localhost:3002/mcp
```

**JSON MCP config (Antigravity / Cursor / Claude Desktop):**
```json
{
  "mcpServers": {
    "charmdec": {
      "url": "http://localhost:3002/mcp"
    }
  }
}
```

### Option B: Stdio MCP (Direct SQLite access without running the HTTP server)

```bash
npm run mcp
```

### Exposed CharmDec MCP Tools

| Tool | Purpose |
| --- | --- |
| `charmdec_list_workspaces` | List workspaces with ledger health & open annotation counts |
| `charmdec_create_workspace` | Create a new workspace (auto-switches connected browser) |
| `charmdec_get_workspace` | Read full verified ledger summary, claims, evidence, views, and open human annotations |
| `charmdec_list_tools` | Inspect connected biomedical MCP servers & available tools |
| `charmdec_call_tool` | Run any biomedical MCP tool and record verified `E#` evidence |
| `charmdec_inspect_evidence` | Read exact pretty payload & offsets of `E#` for exact anchor verification |
| `charmdec_run_script` | Execute sandboxed QuickJS-WASM `EvidenceCtx` TypeScript script |
| `charmdec_submit_claims` | Submit structured claims with `span`/`jsonpath`/`whole` anchors into the Dafny-verified ledger |
| `charmdec_publish_view` | Publish or upsert (`slug`) a live `table`, `matrix`, `brief`, or `chart` view on the Canvas |
| `charmdec_retract` | Retract an evidence record or claim (cascading Rule 5 across the ledger & live views) |
| `charmdec_resolve_annotation` | Mark a human reviewer note/dispute as addressed with an explanation |
| `charmdec_prepare_promotion` | Export verified claims, evidence, and citations as Eigenius-ready Eigon-JSON (`reflection` or `prov`) + formalization manifest |
| `charmdec_record_promotion` | Record Eigenius commit provenance (`branch`, `layerId`, `resourceIri`, `verdict`) back onto CharmDec so layers & verdicts appear live in the UI |
| `charmdec_import_eigenius` | Read-only import of what an Eigenius branch already holds. Walks from root IRIs, pinned to the branch head layer, and pulls in conclusions, reasoning sentences, computations and kernel verdicts. The result is recorded as one evidence record, shown in the Eigenius tab next to the CharmDec claims that cite the same IRIs |

## Using CharmDec with Eigenius

CharmDec acts as the **fast, evidence-first investigation workbench** (tool calling, exact span anchoring, interactive tables/matrices, and artifact filtering), while **Eigenius** acts as the **long-lived typed knowledge graph and formal reasoning kernel** (immutable content-addressed layers, EigenQL queries, and EigenTT-checked `ReasoningSentence` proofs).

### 1. Run Eigenius (from the `namin/eigenius` `charmdec` branch for now)

Until the MCP Streamable HTTP `405` fix and CBOR tag `27182` (`EIGENIUS_JSON_TAG`) fix are merged upstream, run Eigenius from the [`charmdec` branch of `namin/eigenius`](https://github.com/namin/eigenius/tree/charmdec):

```bash
git clone -b charmdec https://github.com/namin/eigenius.git
cd eigenius
docker compose up --build -d
```

> If you already have an Eigenius checkout, switch to the `charmdec` branch and rebuild the orchestrator:
> ```bash
> git remote add namin https://github.com/namin/eigenius.git
> git fetch namin charmdec
> git checkout -B charmdec namin/charmdec
> docker compose up --build -d --no-deps orchestrator
> ```

Once running:
- Eigenius MCP endpoint: `http://localhost:8080/mcp`
- Eigenius Notebooks UI: `http://localhost:8080/notebooks/`

### 2. Connect Both MCP Servers to Your Agent

Add both `charmdec` and `eigenius` to your MCP client config (Antigravity, Cursor, Claude Code, etc.):

```json
{
  "mcpServers": {
    "charmdec": {
      "url": "http://localhost:3002/mcp"
    },
    "eigenius": {
      "url": "http://localhost:8080/mcp"
    }
  }
}
```

### 3. Investigation → Promotion → Formal Verification Loop

1. **Investigate in CharmDec:** Run biomedical MCP tools (`charmdec_call_tool`), anchor claims verbatim (`charmdec_submit_claims`), and publish visual summaries (`charmdec_publish_view`). Disputed or artifact claims stay isolated in the CharmDec ledger.
2. **Export & Promote to Eigenius:** Call `charmdec_prepare_promotion` (defaults to `ontologyMode: "reflection"` to match the seeded Docker kernel; pass `claimIds` to exclude noisy/artifact claims) and load the returned `eigonJsonString` into Eigenius with `eigenius_load`.
3. **Record Provenance Back in CharmDec:** Pass the returned Eigenius `branch`, `layerId`, and promoted `entries` to `charmdec_record_promotion`.
4. **Formalize Synthesis Claims (Optional):** Commit `DeclarationTrace` witnesses + a domain bridge rule (`reflection:canonical_proposition`) followed by a `urn:eigenius:reasoning:ReasoningSentence` carrying a `JustifiedBy` certificate. Eigenius's AutoOnLoad `qc_validate_justification` gate type-checks the proof in EigenTT and mints a `Verdict: Holds` audit layer; record that layer with `verdict: "holds"` via `charmdec_record_promotion`.

### 4. Inspecting Eigenius Live Inside CharmDec

- **Evidence Graph (`Eigenius Kernel` column):** Committed Eigenius layers appear on the right connected by curved `promotes` edges from promoted claims/evidence (indigo for `Loaded`, emerald green for `Verified · Holds`). Hover any Eigenius layer node to trace its full upstream provenance back to raw `E#` tool payloads.
- **Side Peek Layer Inspector:** Click any Eigenius layer node (or any claim's Eigenius badge) to inspect the branch, full copyable `layerId`, verdict, linked `C#`/`E#` resources with Eigenius URNs, a ready-to-copy **EigenQL** query, and a link to `http://localhost:8080/notebooks/`.
- **`Eigenius` Workbench Tab:** Shows committed layers, kernel verdict counts, promoted resources, copyable EigenQL snippets, and a **Not Yet Promoted / Excluded** section highlighting artifacts kept out of Eigenius and synthesis claims ready for formalization.

## IV&V Pilot Protocols (`server/scripts/ivv/`)

These scripts reproduce the IV&V pilot through CharmDec's own MCP endpoint, using the same surface an external agent uses. Run them with `npm run dev` up and the `wrn-corpus`, `dismech`, `pubmed` and `y0` servers connected.

```bash
cd server
npm run ivv:wrn                                   # Test 1A: WRN argument with DNF premise groups + Rule 5 what-if
npm run ivv:dismech -- Lynch_Syndrome Rosacea Gout  # Test 2: DisMech evidence audits (Strict Audit)
npm run ivv:y0                                    # Test 3: y0 identification over certified edge claims
scripts/ivv/load-wrn-chain.sh && npm run ivv:wrn-ref  # Test 1B: load the Eigenius WRN chain, then the reference check
```

- **Test 1A** rebuilds the WRN argument from Hans-Martin Will's Eigenius encoding: 28 span-anchored claims, with warrant lanes as DNF premise groups. It then publishes a Rule 5 sensitivity table.
- **Test 2** audits each disorder in its own workspace:
  - It anchors every curated snippet by `jsonpath`, and re-checks each against the PubMed abstract.
  - It publishes a scorecard, a per-reference fragility table (joint what-if retract via `GET /api/workspaces/:id/claims/impact?ids=…`), a mechanisms × references matrix and a brief.
  - It records its findings as annotations.
- **Test 1B** compares the Test 1A claims with Hans-Martin Will's Eigenius encoding of the same paper:
  - `load-wrn-chain.sh` loads the encoding onto its own kernel branch.
  - `ivv:wrn-ref` imports that branch read-only and publishes a claim-by-claim agreement table. It compares each CharmDec ledger status with the kernel's status: **Holds** for an institution verdict, **Grounded** for a conclusion whose grounds certificate the kernel checked at commit.
- **Test 3** compiles certified edge claims into an ADMG and records each `y0__identify_effect` verdict as `compute` evidence. The verdict backs a `derived` claim whose premises are the edges used plus `marked` latent-confounding assumptions, so a result that depends on an assumption is capped at `inferred`.

## Verification & Testing

```bash
# Run the full verification & test suite (same as GitHub Actions CI)
npm run verify:all

# Or run individual stages:
npm run verify:dafny         # LemmaScript check over LemmaScript-files.txt (Dafny)
npm run verify:quint:emit    # Emit Quint contracts from core/src/ledger.ts
npm run verify:quint:sim     # 500-trace Quint simulation over full protocol (DNF premises, retract, supersession)
npm run verify:quint:tlc     # Exhaustive TLC model check (Safety invariant)
npm run verify:quint:mutate  # Contract mutation adequacy
npm run test:core
npm run test:mbt
npm run typecheck:server
npm run test:server
npm run build:web
```
