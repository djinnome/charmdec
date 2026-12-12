import { test } from "node:test";
import assert from "node:assert/strict";
import { SqliteLedgerStore } from "../store/sqlite-store.js";
import { WorkspaceEventBus } from "../events/bus.js";
import {
  VERDICT_QUERY,
  namespaceOf,
  classifyRole,
  importEigeniusIntoWorkspace,
  walkEigeniusBranch,
  type KernelToolCaller,
} from "./import.js";

const HEAD = "ab".repeat(32);
const NS = "urn:eigenius:pub:wrn";

/** Fake kernel shaped like the WRN encoding: conclusion -> premises, verdicts point at subjects. */
function fakeKernel(opts: { mmrVerdict?: string } = {}): KernelToolCaller & { calls: Array<{ name: string; args: Record<string, unknown> }> } {
  const resources: Record<string, Record<string, unknown>> = {
    [`${NS}:concl_main`]: {
      "@id": `${NS}:concl_main`,
      "urn:eigenius:core:is_a": ["urn:eigenius:reasoning:ReasoningSentence"],
      "urn:eigenius:core:short_name": "C-MAIN",
      "urn:eigenius:reasoning:premise": [`${NS}:concl_vivo`, `${NS}:concl_mmr`],
      "urn:eigenius:core:description": "WRN is synthetic lethal in MSI",
    },
    [`${NS}:concl_vivo`]: {
      "@id": `${NS}:concl_vivo`,
      "urn:eigenius:core:is_a": ["urn:eigenius:reasoning:ReasoningSentence"],
      "urn:eigenius:core:short_name": "C-VIVO",
      "urn:eigenius:reasoning:premise": [`${NS}:lit_ceres`],
      "urn:eigenius:prov:was_attributed_to": "urn:eigenius:other:agent",
    },
    [`${NS}:concl_mmr`]: {
      "@id": `${NS}:concl_mmr`,
      "urn:eigenius:core:is_a": ["urn:eigenius:measurements:StatisticalAnalysisResult"],
      "urn:eigenius:core:short_name": "C-MMR",
      "urn:eigenius:measurements:p_value": 5.7e-20,
    },
    [`${NS}:lit_ceres`]: {
      "@id": `${NS}:lit_ceres`,
      "urn:eigenius:core:is_a": ["urn:eigenius:reference:Citation"],
      "urn:eigenius:core:short_name": "L-CERES",
    },
  };
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  return {
    calls,
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === "eigenius__eigenius_list_branches") {
        return { isError: false, text: JSON.stringify({ branches: [{ name: "wrn-helicase", headLayer: HEAD }] }) };
      }
      if (name === "eigenius__eigenius_inspect") {
        const r = resources[String(args.iri)];
        return { isError: false, text: JSON.stringify(r ? { found: true, iri: args.iri, resource: r } : { found: false, iri: args.iri }) };
      }
      if (name === "eigenius__eigenius_query") {
        assert.equal(args.eigenql, VERDICT_QUERY);
        return {
          isError: false,
          text: JSON.stringify({
            rows: [
              { verdict: "urn:eigenius:invocation:1:verdict", subject: `${NS}:concl_main`, ctor: "Holds" },
              { verdict: "urn:eigenius:invocation:2:verdict", subject: `${NS}:concl_mmr`, ctor: opts.mmrVerdict || "Holds" },
              { verdict: "urn:eigenius:invocation:3:verdict", subject: "urn:eigenius:pub:other:x", ctor: "Holds" },
            ],
          }),
        };
      }
      return { isError: true, text: `unexpected tool ${name}` };
    },
  };
}

test("namespaceOf picks the publication / workspace namespace", () => {
  assert.equal(namespaceOf("urn:eigenius:pub:wrn:concl_main"), "urn:eigenius:pub:wrn");
  assert.equal(namespaceOf("urn:eigenius:charmdec:ws-1:claim:c28"), "urn:eigenius:charmdec:ws-1");
  assert.equal(namespaceOf("urn:eigenius:x"), "urn:eigenius");
});

test("classifyRole maps kernel types to IV&V roles", () => {
  assert.equal(classifyRole(["urn:eigenius:institution:Verdict"], "x"), "verdict");
  assert.equal(classifyRole(["urn:eigenius:reasoning:ReasoningSentence"], "x"), "reasoning");
  assert.equal(classifyRole(["urn:eigenius:measurements:StatisticalAnalysisResult"], "x"), "computation");
  assert.equal(classifyRole(["urn:eigenius:reference:Citation"], "x"), "literature");
  assert.equal(classifyRole([], "urn:eigenius:pub:wrn:concl_main"), "conclusion");
});

test("walk follows premises within the namespace, pins reads to the head layer, and attaches verdicts", async () => {
  const kernel = fakeKernel();
  const g = await walkEigeniusBranch(kernel, { branch: "wrn-helicase", roots: [`${NS}:concl_main`] });

  assert.equal(g.headLayer, HEAD);
  assert.deepEqual(g.followPrefixes, [NS]);
  const iris = g.nodes.map(n => n.iri);
  assert.ok(iris.includes(`${NS}:lit_ceres`), "transitive premise reached");
  assert.ok(!iris.includes("urn:eigenius:other:agent"), "out-of-namespace IRIs are not followed");
  assert.ok(g.edges.some(e => e.target === "urn:eigenius:other:agent"), "but are kept as dangling edges");

  const main = g.nodes.find(n => n.iri === `${NS}:concl_main`)!;
  assert.equal(main.role, "reasoning");
  assert.equal(main.kernelVerdict, "Holds");
  assert.equal(g.counts.verdict, 2, "only verdicts about walked subjects are imported");
  assert.equal(g.counts.holds, 2);

  for (const c of kernel.calls.filter(c => c.name !== "eigenius__eigenius_list_branches")) {
    assert.equal(c.args.atLayer, HEAD, `${c.name} must be pinned to the head layer`);
    assert.equal(c.args.branch, undefined);
  }
});

test("a non-Holds verdict on any subject is surfaced (fail-visible)", async () => {
  const g = await walkEigeniusBranch(fakeKernel({ mmrVerdict: "Fails" }), {
    branch: "wrn-helicase",
    roots: [`${NS}:concl_main`],
  });
  assert.equal(g.nodes.find(n => n.iri === `${NS}:concl_mmr`)!.kernelVerdict, "Fails");
  assert.equal(g.counts.holds, 1);
});

test("walk is deterministic and content-addressed", async () => {
  const a = await walkEigeniusBranch(fakeKernel(), { branch: "wrn-helicase", roots: [`${NS}:concl_main`] });
  const b = await walkEigeniusBranch(fakeKernel(), { branch: "wrn-helicase", roots: [`${NS}:concl_main`] });
  assert.equal(a.contentHash, b.contentHash);
  assert.match(a.contentHash, /^[0-9a-f]{64}$/);
});

test("unknown branch fails loudly; missing roots are reported, not invented", async () => {
  await assert.rejects(
    walkEigeniusBranch(fakeKernel(), { branch: "nope", roots: [`${NS}:concl_main`] }),
    /not found/
  );
  const g = await walkEigeniusBranch(fakeKernel(), { branch: "wrn-helicase", roots: [`${NS}:concl_absent`] });
  assert.deepEqual(g.missing, [`${NS}:concl_absent`]);
  assert.equal(g.nodes[0].found, false);
});

test("maxNodes truncates the walk", async () => {
  const g = await walkEigeniusBranch(fakeKernel(), { branch: "wrn-helicase", roots: [`${NS}:concl_main`], maxNodes: 2, includeVerdicts: false });
  assert.equal(g.truncated, true);
  assert.equal(g.nodes.length, 2);
});

test("importEigeniusIntoWorkspace records one literature evidence item and an import record", async () => {
  const store = new SqliteLedgerStore(":memory:");
  const bus = new WorkspaceEventBus();
  const ws = store.createWorkspace("import test");
  const kernel = fakeKernel();
  const mcp = Object.assign(kernel, {
    getToolMetadata: () => ({ toolClass: "literature" as const, effect: "read" as const }),
  });
  const { record, label } = await importEigeniusIntoWorkspace({ store, mcp, bus }, ws.id, {
    branch: "wrn-helicase",
    roots: [`${NS}:concl_main`],
  });
  assert.equal(label, "E1");
  const snap = store.getWorkspaceSnapshot(ws.id)!;
  assert.equal(snap.evidence[0].toolClass, "literature");
  assert.equal(snap.evidence[0].status, "valid");
  assert.equal(snap.evidence[0].meta.toolName, "eigenius__eigenius_inspect");
  assert.equal(snap.imports.length, 1);
  assert.equal(snap.imports[0].contentHash, record.graph.contentHash);
  assert.equal(JSON.parse(snap.evidence[0].meta.contentText).contentHash, record.graph.contentHash);
});

test("import is refused when the eigenius server is blocked in settings", async () => {
  const store = new SqliteLedgerStore(":memory:");
  const ws = store.createWorkspace("blocked");
  store.saveSettings({ ...store.loadSettings(), blockedServers: ["eigenius"] });
  const mcp = Object.assign(fakeKernel(), {
    getToolMetadata: () => ({ toolClass: "literature" as const, effect: "read" as const }),
  });
  await assert.rejects(
    importEigeniusIntoWorkspace({ store, mcp, bus: new WorkspaceEventBus() }, ws.id, {
      branch: "wrn-helicase",
      roots: [`${NS}:concl_main`],
    }),
    /blocked/
  );
});

test("conclusion grounds judgements: nested term premises are walked and the conclusion is Grounded", async () => {
  // Shape of a real Eigenius Conclusion: premises appear only inside the
  // kernel-checked eigenTT term, and the institution verdict sits on the plan.
  const term = (inner: unknown) => ({
    "urn:eigenius:core:is_a": ["urn:eigenius:eigentt:Term-App"],
    "urn:eigenius:eigentt:Term-App-arg": inner,
  });
  const resources: Record<string, Record<string, unknown>> = {
    [`${NS}:concl_main`]: {
      "@id": `${NS}:concl_main`,
      "urn:eigenius:core:is_a": ["urn:eigenius:justification:Conclusion"],
      "urn:eigenius:justification:grounds_judgement": {
        "urn:eigenius:core:is_a": ["urn:eigenius:eigentt:Judgement-holds"],
        "urn:eigenius:eigentt:Judgement-holds-logic": "urn:eigenius:eigentt:logic_kernel",
        "urn:eigenius:eigentt:Judgement-holds-term": term(
          term([
            { "urn:eigenius:eigentt:Term-LitString-value": `${NS}:viab_plan` },
            // A proposition label inside the term, not a committed resource.
            { "urn:eigenius:eigentt:Term-LitString-value": `${NS}:viab_plan_yields_main_effect` },
            // Ontology constants outside the followed namespace are not walked.
            { "urn:eigenius:eigentt:Term-ConstRef-iri": "urn:eigenius:core:Asserts" },
          ])
        ),
      },
    },
    [`${NS}:viab_plan`]: {
      "@id": `${NS}:viab_plan`,
      "urn:eigenius:core:is_a": ["urn:eigenius:statistics:StatisticalAnalysisPlan"],
    },
  };
  const kernel: KernelToolCaller = {
    async callTool(name, args) {
      if (name === "eigenius__eigenius_list_branches") {
        return { isError: false, text: JSON.stringify({ branches: [{ name: "wrn-helicase", headLayer: HEAD }] }) };
      }
      if (name === "eigenius__eigenius_inspect") {
        const r = resources[String(args.iri)];
        return { isError: false, text: JSON.stringify(r ? { found: true, resource: r } : { found: false }) };
      }
      return {
        isError: false,
        text: JSON.stringify({
          rows: [{ verdict: `${NS}:v1`, subject: `${NS}:viab_plan`, ctor: "Holds" }],
        }),
      };
    },
  };
  const g = await walkEigeniusBranch(kernel, { branch: "wrn-helicase", roots: [`${NS}:concl_main`] });
  const main = g.nodes.find(n => n.iri === `${NS}:concl_main`)!;
  assert.equal(main.role, "conclusion");
  assert.equal(main.kernelVerdict, "Grounded");
  assert.equal(main.verdictSource, "grounds-judgement");
  const plan = g.nodes.find(n => n.iri === `${NS}:viab_plan`)!;
  assert.equal(plan.kernelVerdict, "Holds");
  assert.equal(plan.verdictSource, "institution-verdict");
  assert.ok(g.edges.some(e => e.source === `${NS}:concl_main` && e.target === `${NS}:viab_plan`));
  // The label is neither a node, an edge target, nor reported missing.
  assert.ok(!g.nodes.some(n => n.iri.endsWith("_yields_main_effect")));
  assert.ok(!g.edges.some(e => e.target.endsWith("_yields_main_effect")));
  assert.deepEqual(g.missing, []);
  assert.ok(!g.nodes.some(n => n.iri === "urn:eigenius:core:Asserts"));
  assert.equal(g.counts.grounded, 1);
  assert.equal(g.counts.holds, 1);
});

test("verdict subjects that link into the walk (plan -> sample set) are pulled in with their verdict", async () => {
  const resources: Record<string, Record<string, unknown>> = {
    [`${NS}:concl_x`]: {
      "@id": `${NS}:concl_x`,
      "urn:eigenius:core:is_a": ["urn:eigenius:justification:Conclusion"],
      "urn:eigenius:justification:grounds_judgement": {
        "urn:eigenius:core:is_a": ["urn:eigenius:eigentt:Judgement-holds"],
        "urn:eigenius:eigentt:Judgement-holds-term": { "urn:eigenius:eigentt:Term-LitString-value": `${NS}:ss` },
      },
    },
    [`${NS}:ss`]: { "@id": `${NS}:ss`, "urn:eigenius:core:is_a": ["urn:eigenius:measurements:SampleSet"] },
    [`${NS}:plan`]: {
      "@id": `${NS}:plan`,
      "urn:eigenius:core:is_a": ["urn:eigenius:measurements:StatisticalAnalysisPlan"],
      "urn:eigenius:measurements:sample_set": `${NS}:ss`,
    },
    // Has a verdict but no link into the walk: must stay out.
    [`${NS}:other_plan`]: {
      "@id": `${NS}:other_plan`,
      "urn:eigenius:core:is_a": ["urn:eigenius:measurements:StatisticalAnalysisPlan"],
      "urn:eigenius:measurements:sample_set": `${NS}:unrelated_ss`,
    },
  };
  const kernel: KernelToolCaller = {
    async callTool(name, args) {
      if (name === "eigenius__eigenius_list_branches") {
        return { isError: false, text: JSON.stringify({ branches: [{ name: "b", headLayer: HEAD }] }) };
      }
      if (name === "eigenius__eigenius_inspect") {
        assert.equal(args.atLayer, HEAD);
        const r = resources[String(args.iri)];
        return { isError: false, text: JSON.stringify(r ? { found: true, resource: r } : { found: false }) };
      }
      return {
        isError: false,
        text: JSON.stringify({
          rows: [
            // The live kernel keys row fields by generated IRIs.
            {
              "urn:eigenius:core:is_a": ["urn:eigenius:query:gen:abc:row_class"],
              "urn:eigenius:query:gen:abc:row:verdict": `${NS}:v1`,
              "urn:eigenius:query:gen:abc:row:subject": `${NS}:plan`,
              "urn:eigenius:query:gen:abc:row:ctor": "Holds",
            },
            {
              "urn:eigenius:query:gen:abc:row:verdict": `${NS}:v2`,
              "urn:eigenius:query:gen:abc:row:subject": `${NS}:other_plan`,
              "urn:eigenius:query:gen:abc:row:ctor": "Holds",
            },
          ],
        }),
      };
    },
  };
  const g = await walkEigeniusBranch(kernel, { branch: "b", roots: [`${NS}:concl_x`] });
  const plan = g.nodes.find(n => n.iri === `${NS}:plan`)!;
  assert.equal(plan.role, "computation");
  assert.equal(plan.kernelVerdict, "Holds");
  assert.ok(g.edges.some(e => e.source === `${NS}:plan` && e.target === `${NS}:ss`));
  assert.ok(!g.nodes.some(n => n.iri === `${NS}:other_plan`));
  assert.equal(g.counts.holds, 1);
});
