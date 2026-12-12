import { test } from "node:test";
import assert from "node:assert/strict";
import {
  apply,
  assertClaim,
  emptyLedger,
  previewRetractClaimImpact,
  previewRetractClaimsImpact,
  previewRetractEvidenceImpact,
  recordEvidence,
  replayOps,
  retractClaim,
  retractEvidence,
  summarizeLedger,
  supersedeClaim,
  type LedgerOp,
} from "../src/ops.js";

test("PMI precision medicine workflow: observed + declared + marked synthesis", () => {
  const ops: LedgerOp[] = [
    // E0: database observation (e.g. variant-domain / ClinVar)
    { tag: "record_evidence", toolClass: "observation", status: "valid", derivedFrom: [] },
    // E1: literature search (PubMed)
    { tag: "record_evidence", toolClass: "literature", status: "valid", derivedFrom: [] },
    // C0: observed proband variant
    {
      tag: "assert_claim",
      claimedKind: "observed",
      evidenceId: { tag: "present", id: 0 },
      anchorVerified: true,
      hasLocator: false,
      premises: [],
    },
    // C1: declared paper assay result
    {
      tag: "assert_claim",
      claimedKind: "declared",
      evidenceId: { tag: "present", id: 1 },
      anchorVerified: true,
      hasLocator: true,
      premises: [],
    },
    // C2: marked clinical inference from C0 & C1
    {
      tag: "assert_claim",
      claimedKind: "marked",
      evidenceId: { tag: "absent" },
      anchorVerified: false,
      hasLocator: false,
      premises: [0, 1],
    },
  ];

  const ledger = replayOps(ops);
  assert.equal(ledger.claims[0].status, "certified");
  assert.equal(ledger.claims[0].effectiveKind, "observed");
  assert.equal(ledger.claims[1].status, "certified");
  assert.equal(ledger.claims[1].effectiveKind, "declared");
  assert.equal(ledger.claims[2].status, "inferred");
  assert.equal(ledger.claims[2].effectiveKind, "marked");

  const summary = summarizeLedger(ledger.claims);
  assert.equal(summary.certified, 2);
  assert.equal(summary.inferred, 1);
  assert.equal(summary.totalActive, 3);
  assert.equal(summary.hasFailures, false);
});

test("anti-laundering: compute tool claimed as observed is reclassified to derived, and unclassified cannot certify observed", () => {
  let l = emptyLedger();
  l = recordEvidence(l, "compute", "valid", []); // E0
  l = recordEvidence(l, "unclassified", "valid", []); // E1
  l = recordEvidence(l, "literature", "valid", []); // E2

  // C0: LLM tries to pass compute output off as `observed`
  l = assertClaim(l, "observed", { tag: "present", id: 0 }, true, false, []);
  assert.equal(l.claims[0].effectiveKind, "derived");
  assert.equal(l.claims[0].status, "certified");

  // C1: unclassified third-party MCP server cannot certify `observed` (fail-closed)
  l = assertClaim(l, "observed", { tag: "present", id: 1 }, true, false, []);
  assert.equal(l.claims[1].effectiveKind, "observed");
  assert.equal(l.claims[1].status, "rejected");

  // C2: literature claimed as observed is reclassified to `declared`
  l = assertClaim(l, "observed", { tag: "present", id: 2 }, true, true, []);
  assert.equal(l.claims[2].effectiveKind, "declared");
  assert.equal(l.claims[2].status, "certified");

  // C3: compute tool claimed as `declared` is rejected
  l = assertClaim(l, "declared", { tag: "present", id: 0 }, true, true, []);
  assert.equal(l.claims[3].status, "rejected");
});

test("epistemic ceiling: derived Python script over inferred premise caps at inferred", () => {
  let l = emptyLedger();
  l = recordEvidence(l, "observation", "valid", []); // E0
  l = recordEvidence(l, "compute", "valid", [0]); // E1 derived from E0

  // C0: certified observed
  l = assertClaim(l, "observed", { tag: "present", id: 0 }, true, false, []);
  // C1: marked inference resting on C0 -> inferred
  l = assertClaim(l, "marked", { tag: "absent" }, false, false, [[0]]);
  // C2: compute-backed derived claim resting on C1 (inferred!) -> MUST cap at inferred
  l = assertClaim(l, "derived", { tag: "present", id: 1 }, true, false, [[1]]);
  // C3: premise-only derived claim (no compute tool) resting on C0 -> capped at inferred
  l = assertClaim(l, "derived", { tag: "absent" }, false, false, [[0]]);

  assert.equal(l.claims[0].status, "certified");
  assert.equal(l.claims[1].status, "inferred");
  assert.equal(l.claims[2].status, "inferred");
  assert.equal(l.claims[3].status, "inferred");
});

test("Rule 5 cascade across derivedFrom evidence chains and claim premises + impact preview", () => {
  let l = emptyLedger();
  l = recordEvidence(l, "observation", "valid", []); // E0
  l = recordEvidence(l, "compute", "valid", [0]); // E1 derived from E0
  l = recordEvidence(l, "compute", "valid", [1]); // E2 derived from E1

  l = assertClaim(l, "observed", { tag: "present", id: 0 }, true, false, []); // C0
  l = assertClaim(l, "derived", { tag: "present", id: 2 }, true, false, []); // C1 (no claim premise, only E2 -> E1 -> E0!)
  l = assertClaim(l, "marked", { tag: "absent" }, false, false, [[1]]); // C2 depends on C1

  assert.equal(l.claims[0].status, "certified");
  assert.equal(l.claims[1].status, "certified");
  assert.equal(l.claims[2].status, "inferred");

  // Preview impact of retracting E0 BEFORE actually retracting
  assert.deepEqual(previewRetractEvidenceImpact(l, 0), [0, 1, 2]);
  assert.deepEqual(previewRetractClaimImpact(l, 1), [2]);

  // Retract E0: E1 and E2 cascade to retracted; C0 & C1 reject; C2 flips to premise_failed!
  const after = retractEvidence(l, 0);
  assert.equal(after.evidence[0].status, "retracted");
  assert.equal(after.evidence[1].status, "retracted");
  assert.equal(after.evidence[2].status, "retracted");
  assert.equal(after.claims[0].status, "rejected");
  assert.equal(after.claims[1].status, "rejected");
  assert.equal(after.claims[2].status, "premise_failed");
});

test("bounded repair via supersedeClaim preserves audit history and flags stale dependents", () => {
  let l = emptyLedger();
  l = recordEvidence(l, "observation", "valid", []); // E0

  // C0: failed anchor -> unverified
  l = assertClaim(l, "observed", { tag: "present", id: 0 }, false, false, []);
  assert.equal(l.claims[0].status, "unverified");

  // Repair: supersede C0 with C1 (verified anchor)
  l = supersedeClaim(l, 0, "observed", { tag: "present", id: 0 }, true, false, []);
  assert.equal(l.claims.length, 2);
  assert.equal(l.claims[0].status, "superseded");
  assert.deepEqual(l.claims[0].supersededBy, { tag: "present", id: 1 });
  assert.equal(l.claims[1].status, "certified");
  assert.deepEqual(l.claims[1].supersedes, { tag: "present", id: 0 });

  // Active summary has 0 failures and 1 superseded (audit trail preserved!)
  const s1 = summarizeLedger(l.claims);
  assert.equal(s1.certified, 1);
  assert.equal(s1.superseded, 1);
  assert.equal(s1.totalActive, 1);
  assert.equal(s1.hasFailures, false);

  // C2 depends on C1 (certified -> inferred)
  l = assertClaim(l, "marked", { tag: "absent" }, false, false, [[1]]);
  assert.equal(l.claims[2].status, "inferred");

  // Later turn supersedes C1 with C3 -> C2 (still citing outdated C1!) MUST flip to premise_failed
  l = supersedeClaim(l, 1, "observed", { tag: "present", id: 0 }, true, false, []);
  assert.equal(l.claims[1].status, "superseded");
  assert.equal(l.claims[2].status, "premise_failed");
  assert.equal(l.claims[3].status, "certified");
});

test("negative controls: empty/error evidence, self-reference, out-of-order premises, retractClaim", () => {
  let l = emptyLedger();
  l = recordEvidence(l, "observation", "empty", []); // E0
  l = recordEvidence(l, "observation", "error", []); // E1
  l = recordEvidence(l, "observation", "valid", []); // E2

  // Empty & error evidence cannot ground claims
  l = assertClaim(l, "observed", { tag: "present", id: 0 }, true, false, []); // C0
  l = assertClaim(l, "observed", { tag: "present", id: 1 }, true, false, []); // C1
  assert.equal(l.claims[0].status, "rejected");
  assert.equal(l.claims[1].status, "rejected");

  // Self-reference (C2 citing 2) and forward ref (C3 citing 99) rejected
  l = assertClaim(l, "observed", { tag: "present", id: 2 }, true, false, [[2]]); // C2
  l = assertClaim(l, "observed", { tag: "present", id: 2 }, true, false, [[99]]); // C3
  assert.equal(l.claims[2].status, "rejected");
  assert.equal(l.claims[3].status, "rejected");

  // Valid C4 + dependent C5, then retract C4 via apply()
  l = apply(l, {
    tag: "assert_claim",
    claimedKind: "observed",
    evidenceId: { tag: "present", id: 2 },
    anchorVerified: true,
    hasLocator: false,
    premises: [],
  }); // C4
  l = apply(l, {
    tag: "assert_claim",
    claimedKind: "marked",
    evidenceId: { tag: "absent" },
    anchorVerified: false,
    hasLocator: false,
    premises: [4],
  }); // C5
  assert.equal(l.claims[4].status, "certified");
  assert.equal(l.claims[5].status, "inferred");

  l = retractClaim(l, 4);
  assert.equal(l.claims[4].status, "retracted");
  assert.equal(l.claims[5].status, "premise_failed");
});

test("disjunctive premiseGroups (DNF): survival under partial retraction, minimal-cut collapse, ceiling, and empty-group rejection", () => {
  let l = emptyLedger();
  l = recordEvidence(l, "compute", "valid", []); // E0 (biochem)
  l = recordEvidence(l, "compute", "valid", []); // E1 (cellular)
  l = recordEvidence(l, "compute", "valid", []); // E2 (hERG)
  l = recordEvidence(l, "compute", "valid", []); // E3 (derived summary)

  l = assertClaim(l, "derived", { tag: "present", id: 0 }, true, false, []); // C0 (certified)
  l = assertClaim(l, "derived", { tag: "present", id: 1 }, true, false, []); // C1 (certified)
  l = assertClaim(l, "derived", { tag: "present", id: 2 }, true, false, []); // C2 (certified)

  // C3: C0 ∨ C1 (disjunctive Sum) -> [[0], [1]]
  l = assertClaim(l, "marked", { tag: "absent" }, false, false, [[0], [1]]);
  // C4: (C0 ∨ C1) ∧ C2 in DNF -> [[0, 2], [1, 2]]
  l = assertClaim(l, "derived", { tag: "present", id: 3 }, true, false, [[0, 2], [1, 2]]);
  // C5: certified primary path [0] OR inferred backup [3] -> [[0], [3]] (stays certified while C0 holds!)
  l = assertClaim(l, "derived", { tag: "present", id: 3 }, true, false, [[0], [3]]);
  // C6: bogus empty fallback group [[0], []] -> MUST be rejected
  l = assertClaim(l, "marked", { tag: "absent" }, false, false, [[0], []]);

  assert.equal(l.claims[3].status, "inferred");
  assert.equal(l.claims[4].status, "certified");
  assert.equal(l.claims[5].status, "certified");
  assert.equal(l.claims[6].status, "rejected");

  // Retract C0 alone:
  // - C3 survives via [1]
  // - C4 survives via [1, 2] (still certified!)
  // - C5 survives via [3], which is inferred -> gracefully downgrades certified -> inferred!
  const afterC0 = retractClaim(l, 0);
  assert.equal(afterC0.claims[3].status, "inferred");
  assert.equal(afterC0.claims[4].status, "certified");
  assert.equal(afterC0.claims[5].status, "inferred");
  assert.deepEqual(previewRetractClaimImpact(l, 0), [5]); // C5 changes certified->inferred; C3 & C4 unaffected!

  // Retract BOTH C0 and C1: now all support groups for C3, C4, and C5 fail!
  const afterC0AndC1 = retractClaim(afterC0, 1);
  assert.equal(afterC0AndC1.claims[3].status, "premise_failed");
  assert.equal(afterC0AndC1.claims[4].status, "premise_failed");
  assert.equal(afterC0AndC1.claims[5].status, "premise_failed");

  // Retract C2 alone: breaks BOTH [0, 2] and [1, 2] -> C4 fails immediately, C3 unaffected!
  const afterC2 = retractClaim(l, 2);
  assert.equal(afterC2.claims[3].status, "inferred");
  assert.equal(afterC2.claims[4].status, "premise_failed");
  assert.deepEqual(previewRetractClaimImpact(l, 2), [4]);
});

test("issue #5: derived claims backed by non-compute evidence are capped at inferred (and require >=1 premise)", () => {
  let l = emptyLedger();
  l = recordEvidence(l, "observation", "valid", []); // E0
  l = recordEvidence(l, "literature", "valid", []); // E1
  l = recordEvidence(l, "unclassified", "valid", []); // E2
  l = recordEvidence(l, "compute", "valid", [0]); // E3

  // C0: certified observed (usable premise)
  l = assertClaim(l, "observed", { tag: "present", id: 0 }, true, false, []);
  assert.equal(l.claims[0].status, "certified");

  // C1–C3: derived citing non-compute evidence with 0 premises -> MUST be rejected (not certified!)
  l = assertClaim(l, "derived", { tag: "present", id: 0 }, true, false, []); // observation
  l = assertClaim(l, "derived", { tag: "present", id: 1 }, true, false, []); // literature
  l = assertClaim(l, "derived", { tag: "present", id: 2 }, true, false, []); // unclassified
  assert.equal(l.claims[1].status, "rejected");
  assert.equal(l.claims[2].status, "rejected");
  assert.equal(l.claims[3].status, "rejected");

  // C4–C6: derived citing non-compute evidence with certified premise C0 and verified anchor -> capped at inferred
  l = assertClaim(l, "derived", { tag: "present", id: 0 }, true, false, [[0]]);
  l = assertClaim(l, "derived", { tag: "present", id: 1 }, true, false, [[0]]);
  l = assertClaim(l, "derived", { tag: "present", id: 2 }, true, false, [[0]]);
  assert.equal(l.claims[4].status, "inferred");
  assert.equal(l.claims[5].status, "inferred");
  assert.equal(l.claims[6].status, "inferred");

  // C7: derived citing non-compute evidence with premise C0 but failed anchor -> unverified
  l = assertClaim(l, "derived", { tag: "present", id: 0 }, false, false, [[0]]);
  assert.equal(l.claims[7].status, "unverified");

  // C8: derived citing compute evidence with verified anchor -> certified
  l = assertClaim(l, "derived", { tag: "present", id: 3 }, true, false, [[0]]);
  assert.equal(l.claims[8].status, "certified");
});

test("issue #6: supersedeClaim preserves link symmetry when old claim is already superseded or out of range", () => {
  let l = emptyLedger();
  l = recordEvidence(l, "observation", "valid", []); // E0

  // C0 -> superseded by C1
  l = assertClaim(l, "observed", { tag: "present", id: 0 }, false, false, []);
  l = supersedeClaim(l, 0, "observed", { tag: "present", id: 0 }, true, false, []);
  assert.deepEqual(l.claims[0].supersededBy, { tag: "present", id: 1 });
  assert.deepEqual(l.claims[1].supersedes, { tag: "present", id: 0 });
  assert.equal(l.claims[0].status, "superseded");
  assert.equal(l.claims[1].status, "certified");

  // Re-superseding already-superseded C0 with C2 must NOT fork the audit chain
  l = supersedeClaim(l, 0, "observed", { tag: "present", id: 0 }, true, false, []);
  assert.deepEqual(l.claims[0].supersededBy, { tag: "present", id: 1 });
  assert.deepEqual(l.claims[1].supersedes, { tag: "present", id: 0 });
  assert.deepEqual(l.claims[2].supersedes, { tag: "absent" });
  assert.deepEqual(l.claims[2].supersededBy, { tag: "absent" });

  // Superseding the current tip C1 with C3 links symmetrically
  l = supersedeClaim(l, 1, "observed", { tag: "present", id: 0 }, true, false, []);
  assert.deepEqual(l.claims[1].supersededBy, { tag: "present", id: 3 });
  assert.deepEqual(l.claims[3].supersedes, { tag: "present", id: 1 });
  assert.equal(l.claims[1].status, "superseded");
  assert.equal(l.claims[3].status, "certified");

  // Out-of-range oldClaimId also keeps links absent and symmetric
  l = supersedeClaim(l, 99, "observed", { tag: "present", id: 0 }, true, false, []);
  assert.deepEqual(l.claims[4].supersedes, { tag: "absent" });
});

test("joint what-if retract catches failures no single retraction shows (DNF redundancy)", () => {
  let l = emptyLedger();
  l = recordEvidence(l, "literature", "valid", []);
  const P = { tag: "present", id: 0 } as const;
  l = assertClaim(l, "declared", P, true, true, []); // C0: paper A evidence
  l = assertClaim(l, "declared", P, true, true, []); // C1: paper B evidence
  l = assertClaim(l, "declared", P, true, true, [[0], [1]]); // C2: node supported by A OR B
  l = assertClaim(l, "declared", P, true, true, [[2]]); // C3: edge out of the node
  assert.equal(l.claims[2].status, "certified");

  assert.deepEqual(previewRetractClaimImpact(l, 0), [], "losing A alone is survivable");
  assert.deepEqual(previewRetractClaimImpact(l, 1), [], "losing B alone is survivable");
  assert.deepEqual(previewRetractClaimsImpact(l, [0, 1]), [2, 3], "losing both fails the node and its edge");
  assert.deepEqual(previewRetractClaimsImpact(l, [0, 0, 99]), [], "duplicates / out-of-range ids are ignored");
  assert.equal(l.claims[2].status, "certified", "preview never mutates the ledger");
});
