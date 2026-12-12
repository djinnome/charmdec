import {
  assertClaim,
  emptyLedger,
  recordEvidence,
  retractClaim,
  retractEvidence,
  summarizeLedger,
  supersedeClaim,
  type ClaimKind,
  type EvidenceStatus,
  type Ledger,
  type LedgerSummary,
  type OptId,
  type ToolClass,
} from "./ledger.js";

export function normalizePremiseGroups(
  premises?: number[],
  premiseGroups?: number[][]
): number[][] {
  if (premiseGroups !== undefined) return premiseGroups;
  if (premises && premises.length > 0) return [premises];
  return [];
}

export function flattenPremiseGroups(premiseGroups: number[][]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const grp of premiseGroups) {
    for (const id of grp) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

export type LedgerOp =
  | {
      tag: "record_evidence";
      toolClass: ToolClass;
      status: EvidenceStatus;
      derivedFrom: number[];
    }
  | {
      tag: "retract_evidence";
      evidenceId: number;
    }
  | {
      tag: "assert_claim";
      claimedKind: ClaimKind;
      evidenceId: OptId;
      anchorVerified: boolean;
      hasLocator: boolean;
      /** Legacy conjunctive shorthand (equivalent to `premiseGroups: [premises]`). */
      premises?: number[];
      /** Disjunctive normal form (DNF) premise support groups: `[[a, b], [c]]` = `(a ∧ b) ∨ c`. */
      premiseGroups?: number[][];
    }
  | {
      tag: "supersede_claim";
      oldClaimId: number;
      claimedKind: ClaimKind;
      evidenceId: OptId;
      anchorVerified: boolean;
      hasLocator: boolean;
      /** Legacy conjunctive shorthand (equivalent to `premiseGroups: [premises]`). */
      premises?: number[];
      /** Disjunctive normal form (DNF) premise support groups: `[[a, b], [c]]` = `(a ∧ b) ∨ c`. */
      premiseGroups?: number[][];
    }
  | {
      tag: "retract_claim";
      claimId: number;
    };

export function apply(ledger: Ledger, op: LedgerOp): Ledger {
  switch (op.tag) {
    case "record_evidence":
      return recordEvidence(ledger, op.toolClass, op.status, op.derivedFrom);
    case "retract_evidence":
      return retractEvidence(ledger, op.evidenceId);
    case "assert_claim":
      return assertClaim(
        ledger,
        op.claimedKind,
        op.evidenceId,
        op.anchorVerified,
        op.hasLocator,
        normalizePremiseGroups(op.premises, op.premiseGroups)
      );
    case "supersede_claim":
      return supersedeClaim(
        ledger,
        op.oldClaimId,
        op.claimedKind,
        op.evidenceId,
        op.anchorVerified,
        op.hasLocator,
        normalizePremiseGroups(op.premises, op.premiseGroups)
      );
    case "retract_claim":
      return retractClaim(ledger, op.claimId);
  }
}

export function replayOps(ops: LedgerOp[]): Ledger {
  let ledger = emptyLedger();
  for (const op of ops) {
    ledger = apply(ledger, op);
  }
  return ledger;
}

export function previewRetractEvidenceImpact(
  ledger: Ledger,
  evidenceId: number
): number[] {
  const after = retractEvidence(ledger, evidenceId);
  const impacted: number[] = [];
  for (let i = 0; i < ledger.claims.length; i++) {
    const beforeSt = ledger.claims[i].status;
    const afterSt = after.claims[i].status;
    if ((beforeSt === "certified" || beforeSt === "inferred") && afterSt !== beforeSt) {
      impacted.push(i);
    }
  }
  return impacted;
}

export function previewRetractClaimImpact(
  ledger: Ledger,
  claimId: number
): number[] {
  const after = retractClaim(ledger, claimId);
  const impacted: number[] = [];
  for (let i = 0; i < ledger.claims.length; i++) {
    if (i === claimId) continue;
    const beforeSt = ledger.claims[i].status;
    const afterSt = after.claims[i].status;
    if ((beforeSt === "certified" || beforeSt === "inferred") && afterSt !== beforeSt) {
      impacted.push(i);
    }
  }
  return impacted;
}

/**
 * Joint what-if: retract several claims together (e.g. every claim citing one
 * paper) and report which other active claims change status. With DNF premise
 * groups a joint retraction can fail claims that no single retraction does.
 * Composes the verified `retractClaim`; never mutates the input ledger.
 */
export function previewRetractClaimsImpact(
  ledger: Ledger,
  claimIds: number[]
): number[] {
  const targets = new Set(claimIds.filter(id => id >= 0 && id < ledger.claims.length));
  let after = ledger;
  for (const id of targets) after = retractClaim(after, id);
  const impacted: number[] = [];
  for (let i = 0; i < ledger.claims.length; i++) {
    if (targets.has(i)) continue;
    const beforeSt = ledger.claims[i].status;
    const afterSt = after.claims[i].status;
    if ((beforeSt === "certified" || beforeSt === "inferred") && afterSt !== beforeSt) {
      impacted.push(i);
    }
  }
  return impacted;
}

export {
  emptyLedger,
  summarizeLedger,
  recordEvidence,
  retractEvidence,
  assertClaim,
  supersedeClaim,
  retractClaim,
};
export type { Ledger, LedgerSummary };
