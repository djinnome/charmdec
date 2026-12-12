import { useMemo, useState } from "react";
import { Download, CheckCircle2, AlertTriangle, MinusCircle, Loader2 } from "lucide-react";
import { useWorkspaceStore } from "../../stores/workspaceStore.ts";
import { apiPost } from "../../lib/api.ts";
import { STATUS_BADGE, statusLabel } from "../../lib/epistemic-ui.ts";
import type {
  EigeniusImportNode,
  EigeniusImportRecord,
  EigeniusNodeRole,
  HydratedClaim,
} from "../../types.ts";

const ROLE_ORDER: EigeniusNodeRole[] = [
  "conclusion",
  "reasoning",
  "verdict",
  "justification",
  "computation",
  "dataset",
  "literature",
  "resource",
];

const ROLE_BADGE: Record<EigeniusNodeRole, string> = {
  conclusion: "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300",
  reasoning: "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300",
  verdict: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  justification: "bg-violet-500/10 text-violet-700 dark:text-violet-300",
  computation: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  dataset: "bg-sky-500/10 text-sky-700 dark:text-sky-300",
  literature: "bg-zinc-500/10 text-zinc-600 dark:text-zinc-300",
  resource: "bg-zinc-500/10 text-zinc-600 dark:text-zinc-300",
};

type Agreement = "agree" | "disagree" | "kernel-only" | "charmdec-only" | "neither";

/**
 * Positive kernel statuses:
 * - "Holds": an institution verdict.
 * - "Grounded": a committed Conclusion whose grounds certificate the kernel
 *   type-checked at commit.
 * - "Verified": a proof judgement.
 */
const POSITIVE_KERNEL = new Set(["Holds", "Grounded", "Verified"]);

const VERDICT_SOURCE_LABEL: Record<string, string> = {
  "institution-verdict": "institution verdict",
  "grounds-judgement": "kernel-checked grounds (Rule 21)",
  "proof-judgement": "proof judgement",
};

/**
 * Agreement between the kernel's verdict on a resource and the status of the
 * CharmDec claims that cite it: the IV&V reference check (plan step 1.0.5).
 */
export function agreementOf(node: EigeniusImportNode, claims: HydratedClaim[]): Agreement {
  const kernel = node.kernelVerdict ?? (node.role === "verdict" ? undefined : node.verdict);
  const kernelHolds = kernel === undefined ? undefined : POSITIVE_KERNEL.has(kernel);
  const active = claims.filter(c => c.status !== "superseded");
  const certified = active.length === 0 ? undefined : active.every(c => c.status === "certified");
  if (kernelHolds === undefined && certified === undefined) return "neither";
  if (kernelHolds === undefined) return "charmdec-only";
  if (certified === undefined) return "kernel-only";
  return kernelHolds === certified ? "agree" : "disagree";
}

function AgreementCell({ a }: { a: Agreement }) {
  switch (a) {
    case "agree":
      return (
        <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
          <CheckCircle2 size={12} /> agree
        </span>
      );
    case "disagree":
      return (
        <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400 font-semibold">
          <AlertTriangle size={12} /> disagree
        </span>
      );
    case "kernel-only":
      return <span className="text-zinc-500">kernel only</span>;
    case "charmdec-only":
      return <span className="text-zinc-500">no kernel verdict</span>;
    default:
      return (
        <span className="inline-flex items-center gap-1 text-zinc-400">
          <MinusCircle size={12} /> —
        </span>
      );
  }
}

function ImportCard({ rec, claimsByIri }: { rec: EigeniusImportRecord; claimsByIri: Map<string, HydratedClaim[]> }) {
  const focusClaim = useWorkspaceStore(s => s.focusClaim);
  const focusEvidence = useWorkspaceStore(s => s.focusEvidence);
  const g = rec.graph;
  const nodes = [...g.nodes]
    .filter(n => n.role !== "verdict")
    .sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || a.iri.localeCompare(b.iri));
  const disagreements = nodes.filter(n => agreementOf(n, claimsByIri.get(n.iri) || []) === "disagree").length;
  const linked = nodes.filter(n => (claimsByIri.get(n.iri) || []).length > 0).length;

  return (
    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/60 overflow-hidden">
      <div className="px-4 py-3 border-b border-zinc-100 dark:border-zinc-800 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        <span className="font-semibold text-zinc-900 dark:text-zinc-100">branch {rec.branch}</span>
        <span className="font-mono text-zinc-500" title={rec.headLayer}>
          layer {rec.headLayer.slice(0, 12)}…
        </span>
        <button
          type="button"
          onClick={() => focusEvidence(rec.evidenceId)}
          className="font-mono text-indigo-600 dark:text-indigo-400 hover:underline"
          title={`Import snapshot sha256 ${rec.contentHash}`}
        >
          E{rec.evidenceId + 1}
        </button>
        <span className="text-zinc-500">
          {g.counts.total} resources · {g.counts.verdict} verdicts ({g.counts.holds} Holds) · {g.counts.grounded ?? 0} grounded
          conclusions · {linked} linked to claims
        </span>
        {disagreements > 0 && (
          <span className="text-rose-600 dark:text-rose-400 font-semibold">{disagreements} disagreements</span>
        )}
        {g.truncated && <span className="text-amber-600">truncated</span>}
        {g.missing.length > 0 && (
          <span className="text-amber-600" title={g.missing.join("\n")}>
            {g.missing.length} not found
          </span>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-[10px] uppercase tracking-wider text-zinc-400 bg-zinc-50 dark:bg-zinc-900">
            <tr>
              <th className="text-left px-4 py-2 font-semibold">Kernel resource</th>
              <th className="text-left px-2 py-2 font-semibold">Role</th>
              <th className="text-left px-2 py-2 font-semibold">Kernel verdict</th>
              <th className="text-left px-2 py-2 font-semibold">CharmDec claims</th>
              <th className="text-left px-4 py-2 font-semibold">Agreement</th>
            </tr>
          </thead>
          <tbody>
            {nodes.map(n => {
              const cs = claimsByIri.get(n.iri) || [];
              const verdict = n.kernelVerdict ?? n.verdict;
              return (
                <tr key={n.iri} className="border-t border-zinc-100 dark:border-zinc-800 align-top">
                  <td className="px-4 py-2">
                    <div className="font-medium text-zinc-800 dark:text-zinc-200">{n.shortName || n.iri.split(":").pop()}</div>
                    <div className="font-mono text-[10px] text-zinc-400 break-all">{n.iri}</div>
                    {n.description && (
                      <div className="text-[11px] text-zinc-500 mt-0.5 line-clamp-2">{n.description}</div>
                    )}
                  </td>
                  <td className="px-2 py-2">
                    <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${ROLE_BADGE[n.role]}`}>{n.role}</span>
                    {!n.found && <span className="ml-1 text-amber-600 text-[10px]">not found</span>}
                  </td>
                  <td className="px-2 py-2">
                    {verdict ? (
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                          POSITIVE_KERNEL.has(verdict)
                            ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                            : "bg-rose-500/15 text-rose-700 dark:text-rose-300"
                        }`}
                        title={[n.verdictSource ? VERDICT_SOURCE_LABEL[n.verdictSource] : undefined, n.verdictIri]
                          .filter(Boolean)
                          .join(" · ")}
                      >
                        {verdict}
                      </span>
                    ) : (
                      <span className="text-zinc-400">—</span>
                    )}
                  </td>
                  <td className="px-2 py-2">
                    <div className="flex flex-wrap gap-1">
                      {cs.length === 0 && <span className="text-zinc-400">—</span>}
                      {cs.map(c => (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => focusClaim(c.id)}
                          className={`px-1.5 py-0.5 rounded text-[10px] font-mono ${STATUS_BADGE[c.status]}`}
                          title={c.meta.statement}
                        >
                          {c.label} · {statusLabel(c.status)}
                        </button>
                      ))}
                    </div>
                  </td>
                  <td className="px-4 py-2">
                    <AgreementCell a={agreementOf(n, cs)} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** "Imported from Eigenius": view what a kernel branch already holds, next to this ledger. */
export default function EigeniusImportPanel() {
  const snapshot = useWorkspaceStore(s => s.snapshot);
  const refresh = useWorkspaceStore(s => s.refreshActiveSnapshot);
  const [branch, setBranch] = useState("");
  const [roots, setRoots] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const claimsByIri = useMemo(() => {
    const m = new Map<string, HydratedClaim[]>();
    for (const c of snapshot?.claims || []) {
      for (const sid of c.meta.sourceIds || []) {
        if (!sid.startsWith("urn:")) continue;
        m.set(sid, [...(m.get(sid) || []), c]);
      }
    }
    return m;
  }, [snapshot?.claims]);

  if (!snapshot) return null;
  // Newest first; an import whose evidence record was retracted is no longer shown.
  const imports = (snapshot.imports || [])
    .filter(rec => snapshot.evidence[rec.evidenceId]?.status !== "retracted")
    .slice()
    .reverse();

  const suggestedRoots = [...claimsByIri.keys()].filter(i => i.startsWith("urn:eigenius:pub:")).slice(0, 1);

  const runImport = async () => {
    setBusy(true);
    setError(null);
    try {
      const rootList = roots
        .split(/[\s,]+/)
        .map(r => r.trim())
        .filter(Boolean);
      await apiPost(`/workspaces/${snapshot.workspace.id}/eigenius/import`, {
        branch: branch.trim(),
        roots: rootList.length ? rootList : suggestedRoots,
      });
      await refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      try {
        setError((JSON.parse(msg) as { error?: string }).error || msg);
      } catch {
        setError(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Imported from Eigenius</h3>
        <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-3xl leading-relaxed">
          Read-only views of what a kernel branch already holds — conclusions, reasoning sentences,
          computations and verdicts — pinned to the branch head layer and recorded as evidence.
          Rows link to CharmDec claims whose source IDs cite the same IRI, so kernel verdicts and
          ledger statuses can be compared side by side.
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-2 text-xs">
        <label className="flex flex-col gap-1">
          <span className="text-zinc-500">Branch</span>
          <input
            value={branch}
            onChange={e => setBranch(e.target.value)}
            placeholder="wrn-helicase"
            className="px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono w-48"
          />
        </label>
        <label className="flex flex-col gap-1 flex-1 min-w-[16rem]">
          <span className="text-zinc-500">Root IRIs (space/comma separated)</span>
          <input
            value={roots}
            onChange={e => setRoots(e.target.value)}
            placeholder={suggestedRoots[0] || "urn:eigenius:pub:wrn:concl_main"}
            className="px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono"
          />
        </label>
        <button
          type="button"
          onClick={runImport}
          disabled={busy || !branch.trim() || (!roots.trim() && suggestedRoots.length === 0)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 text-white font-medium disabled:opacity-40"
        >
          {busy ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
          Import
        </button>
      </div>
      {error && <div className="text-xs text-rose-600 dark:text-rose-400 font-mono break-all">{error}</div>}
      {imports.length === 0 ? (
        <div className="text-xs text-zinc-400">No kernel imports yet.</div>
      ) : (
        imports.map(rec => <ImportCard key={rec.id} rec={rec} claimsByIri={claimsByIri} />)
      )}
    </section>
  );
}
