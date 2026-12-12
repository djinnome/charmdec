import { useMemo, useState } from "react";
import {
  Layers,
  CheckCircle2,
  Sparkles,
  AlertTriangle,
  Copy,
  Check,
  ExternalLink,
  ShieldCheck,
  Database,
  ArrowUpRight,
} from "lucide-react";
import { useWorkspaceStore } from "../../stores/workspaceStore.ts";
import {
  buildEigenqlQuery,
  formatVerdictLabel,
  groupPromotionsByLayer,
  isVerifiedVerdict,
  verdictBadgeStyle,
} from "../../lib/eigenius-ui.ts";
import { KIND_BADGE, STATUS_BADGE, statusLabel } from "../../lib/epistemic-ui.ts";
import EigeniusImportPanel from "./EigeniusImportPanel.tsx";

export default function EigeniusTab() {
  const snapshot = useWorkspaceStore(s => s.snapshot);
  const focusClaim = useWorkspaceStore(s => s.focusClaim);
  const focusEvidence = useWorkspaceStore(s => s.focusEvidence);
  const inspectEigeniusLayer = useWorkspaceStore(s => s.inspectEigeniusLayer);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyText = (key: string, value: string) => {
    navigator.clipboard?.writeText(value);
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey(cur => (cur === key ? null : cur));
    }, 1500);
  };

  const layers = useMemo(
    () => groupPromotionsByLayer(snapshot?.promotions),
    [snapshot?.promotions]
  );

  const promotedClaimIds = useMemo(() => {
    const s = new Set<number>();
    for (const p of snapshot?.promotions || []) {
      if (p.targetType === "claim") {
        const n = Number(p.targetId);
        if (Number.isFinite(n)) s.add(n);
      }
    }
    return s;
  }, [snapshot?.promotions]);

  const promotedEvIds = useMemo(() => {
    const s = new Set<number>();
    for (const p of snapshot?.promotions || []) {
      if (p.targetType === "evidence") {
        const n = Number(p.targetId);
        if (Number.isFinite(n)) s.add(n);
      }
    }
    return s;
  }, [snapshot?.promotions]);

  const verifiedLayerCount = useMemo(
    () => layers.filter(l => isVerifiedVerdict(l.topVerdict)).length,
    [layers]
  );

  if (!snapshot) return null;

  const claimsById = new Map(snapshot.claims.map(c => [c.id, c]));
  const evById = new Map(snapshot.evidence.map(e => [e.id, e]));

  const activeClaims = snapshot.claims.filter(
    c => c.status !== "superseded" && c.status !== "retracted"
  );
  const unpromotedClaims = activeClaims.filter(c => !promotedClaimIds.has(c.id));

  return (
    <div className="h-full overflow-y-auto px-6 py-5">
      <div className="max-w-5xl mx-auto space-y-6">
        {/* Header & KPI Strip */}
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 pb-4 border-b border-zinc-200 dark:border-zinc-800">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 flex items-center justify-center">
                <Layers size={15} />
              </div>
              <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
                Eigenius Kernel Sync
              </h2>
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-2xl leading-relaxed">
              Verified claims and evidence from this CharmDec ledger committed as typed
              resources and formal reasoning layers in Eigenius. Click any item to inspect
              without leaving this view.
            </p>
          </div>

          <a
            href="http://localhost:8080/notebooks/"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 flex-shrink-0 self-start"
          >
            <span>Open Eigenius Notebooks</span>
            <ExternalLink size={12} />
          </a>
        </div>

        {/* Quiet Stats Row */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/60 p-3">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
              Committed Layers
            </div>
            <div className="mt-1 text-lg font-semibold font-mono text-zinc-900 dark:text-zinc-100">
              {layers.length}
            </div>
          </div>
          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/60 p-3">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
              Promoted Claims
            </div>
            <div className="mt-1 text-lg font-semibold font-mono text-indigo-600 dark:text-indigo-400">
              {promotedClaimIds.size}
              <span className="text-xs font-normal text-zinc-400">
                {" "}
                / {activeClaims.length}
              </span>
            </div>
          </div>
          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/60 p-3">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
              Promoted Evidence
            </div>
            <div className="mt-1 text-lg font-semibold font-mono text-zinc-900 dark:text-zinc-100">
              {promotedEvIds.size}
            </div>
          </div>
          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/60 p-3">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
              Kernel Verdicts
            </div>
            <div className="mt-1 text-lg font-semibold font-mono text-emerald-600 dark:text-emerald-400">
              {verifiedLayerCount}
              <span className="text-xs font-normal text-zinc-400"> verified</span>
            </div>
          </div>
        </div>

        {/* Eigenius → CharmDec: read-only kernel imports */}
        <EigeniusImportPanel />

        {/* Empty State */}
        {layers.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-700 bg-white/70 dark:bg-zinc-900/40 p-8 text-center space-y-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 flex items-center justify-center mx-auto">
              <Layers size={20} />
            </div>
            <div className="space-y-1 max-w-md mx-auto">
              <h3 className="text-sm font-semibold text-zinc-800 dark:text-zinc-100">
                Nothing promoted to Eigenius yet
              </h3>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
                Ask your MCP agent to promote verified claims from this workspace into
                Eigenius via <code className="font-mono">charmdec_prepare_promotion</code>{" "}
                and <code className="font-mono">eigenius_load</code>. Committed layers
                and kernel verdicts will appear here and directly on the Evidence Graph.
              </p>
            </div>
          </div>
        ) : (
          /* Committed Layers */
          <div className="space-y-4">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Committed Eigenius Layers
            </div>

            {layers.map(layer => {
              const eigenql = buildEigenqlQuery(layer);
              const claimEntries = layer.entries.filter(e => e.targetType === "claim");
              const evEntries = layer.entries.filter(e => e.targetType === "evidence");
              const verified = isVerifiedVerdict(layer.topVerdict);

              return (
                <div
                  key={layer.layerId}
                  className={`rounded-2xl border bg-white dark:bg-zinc-900/70 shadow-sm overflow-hidden ${
                    verified
                      ? "border-emerald-200 dark:border-emerald-900/80"
                      : "border-zinc-200 dark:border-zinc-800"
                  }`}
                >
                  {/* Layer Card Header */}
                  <div className="px-4 py-3 border-b border-zinc-100 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900 flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <span className="inline-flex items-center gap-1.5 font-mono text-xs font-bold text-zinc-900 dark:text-zinc-100">
                        <Layers
                          size={13}
                          className={
                            verified
                              ? "text-emerald-600 dark:text-emerald-400"
                              : "text-indigo-600 dark:text-indigo-400"
                          }
                        />
                        {layer.branch}
                      </span>
                      <span
                        className={`text-[10px] font-semibold uppercase px-2 py-0.5 rounded-full border ${verdictBadgeStyle(layer.topVerdict)}`}
                      >
                        {formatVerdictLabel(layer.topVerdict)}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyText(`id:${layer.layerId}`, layer.layerId)}
                        title="Copy full Layer ID"
                        className="inline-flex items-center gap-1 font-mono text-[11px] text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 px-1.5 py-0.5 rounded hover:bg-zinc-200/60 dark:hover:bg-zinc-800"
                      >
                        <span>{layer.layerId.slice(0, 16)}…</span>
                        {copiedKey === `id:${layer.layerId}` ? (
                          <Check size={11} className="text-emerald-500" />
                        ) : (
                          <Copy size={11} />
                        )}
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => inspectEigeniusLayer(layer.layerId)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                    >
                      <span>Inspect layer</span>
                      <ArrowUpRight size={12} />
                    </button>
                  </div>

                  <div className="p-4 space-y-4">
                    {layer.notes && (
                      <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">
                        {layer.notes}
                      </p>
                    )}

                    {/* Promoted Claims Table */}
                    {claimEntries.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                          Claims in this layer ({claimEntries.length})
                        </div>
                        <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80 rounded-xl border border-zinc-200/80 dark:border-zinc-800 overflow-hidden">
                          {claimEntries.map(entry => {
                            const cid = Number(entry.targetId);
                            const claim = claimsById.get(cid);
                            return (
                              <button
                                key={entry.id}
                                type="button"
                                onClick={() => focusClaim(cid, false)}
                                className="w-full text-left px-3 py-2.5 hover:bg-zinc-50 dark:hover:bg-zinc-800/60 transition-colors flex items-start justify-between gap-3"
                              >
                                <div className="min-w-0 space-y-1">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <CheckCircle2
                                      size={12}
                                      className={
                                        isVerifiedVerdict(entry.verdict)
                                          ? "text-emerald-500"
                                          : "text-indigo-500"
                                      }
                                    />
                                    <span className="font-mono text-xs font-bold text-zinc-900 dark:text-zinc-100">
                                      {claim ? claim.label : `C${cid + 1}`}
                                    </span>
                                    {claim && (
                                      <span
                                        className={`text-[9px] font-semibold uppercase px-1.5 py-0.2 rounded ${KIND_BADGE[claim.effectiveKind]}`}
                                      >
                                        {claim.effectiveKind}
                                      </span>
                                    )}
                                    <span className="font-mono text-[10px] text-zinc-400 truncate max-w-[320px]">
                                      {entry.resourceIri}
                                    </span>
                                  </div>
                                  {claim && (
                                    <p className="text-xs text-zinc-700 dark:text-zinc-200 leading-snug line-clamp-2">
                                      {claim.meta.statement}
                                    </p>
                                  )}
                                </div>
                                <span
                                  className={`text-[9px] font-semibold uppercase px-1.5 py-0.5 rounded-full border flex-shrink-0 ${verdictBadgeStyle(entry.verdict)}`}
                                >
                                  {formatVerdictLabel(entry.verdict)}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Promoted Evidence Chips */}
                    {evEntries.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                          Evidence sources in this layer ({evEntries.length})
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                          {evEntries.map(entry => {
                            const eid = Number(entry.targetId);
                            const ev = evById.get(eid);
                            return (
                              <button
                                key={entry.id}
                                type="button"
                                onClick={() => focusEvidence(eid, null)}
                                title={entry.resourceIri}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900 hover:border-indigo-400 text-xs transition-colors"
                              >
                                <Database size={11} className="text-indigo-500" />
                                <span className="font-mono font-bold text-zinc-800 dark:text-zinc-100">
                                  {ev ? ev.label : `E${eid + 1}`}
                                </span>
                                {ev && (
                                  <span className="font-mono text-[10px] text-zinc-500 truncate max-w-[160px]">
                                    {ev.meta.toolName}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Copyable EigenQL Query */}
                    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950/60 overflow-hidden">
                      <div className="px-3 py-1.5 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between text-[10px] text-zinc-500">
                        <span className="font-semibold uppercase tracking-wider">
                          EigenQL Query
                        </span>
                        <button
                          type="button"
                          onClick={() => copyText(`ql:${layer.layerId}`, eigenql)}
                          className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 font-medium hover:underline"
                        >
                          {copiedKey === `ql:${layer.layerId}` ? (
                            <Check size={10} />
                          ) : (
                            <Copy size={10} />
                          )}
                          {copiedKey === `ql:${layer.layerId}` ? "Copied" : "Copy"}
                        </button>
                      </div>
                      <pre className="p-3 text-[11px] font-mono leading-relaxed overflow-x-auto text-zinc-700 dark:text-zinc-300">
                        {eigenql}
                      </pre>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Unpromoted / Excluded Claims Section */}
        {unpromotedClaims.length > 0 && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Not Yet Promoted / Excluded ({unpromotedClaims.length})
              </span>
            </div>

            <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/60 divide-y divide-zinc-100 dark:divide-zinc-800/80 overflow-hidden">
              {unpromotedClaims.map(c => {
                const isSynthesis = c.status === "inferred";
                const isCertifiedExcluded = c.status === "certified";
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => focusClaim(c.id, false)}
                    className="w-full text-left px-4 py-3 hover:bg-zinc-50 dark:hover:bg-zinc-800/50 transition-colors flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {isSynthesis ? (
                          <Sparkles size={12} className="text-sky-500 flex-shrink-0" />
                        ) : isCertifiedExcluded ? (
                          <ShieldCheck size={12} className="text-amber-500 flex-shrink-0" />
                        ) : (
                          <AlertTriangle
                            size={12}
                            className="text-zinc-400 flex-shrink-0"
                          />
                        )}
                        <span className="font-mono text-xs font-bold text-zinc-900 dark:text-zinc-100">
                          {c.label}
                        </span>
                        <span
                          className={`text-[9px] font-semibold uppercase px-1.5 py-0.2 rounded ${STATUS_BADGE[c.status]}`}
                        >
                          {statusLabel(c.status)}
                        </span>
                        {c.premises.length > 0 && (
                          <span className="font-mono text-[10px] text-zinc-400">
                            from {c.premises.map(p => `C${p + 1}`).join(", ")}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-zinc-700 dark:text-zinc-200 leading-snug line-clamp-2">
                        {c.meta.statement}
                      </p>
                    </div>

                    <span
                      className={`text-[10px] font-medium px-2 py-0.5 rounded-full flex-shrink-0 border ${
                        isSynthesis
                          ? "bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800"
                          : "bg-zinc-100 text-zinc-600 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700"
                      }`}
                    >
                      {isSynthesis
                        ? "Ready for ReasoningSentence"
                        : isCertifiedExcluded
                          ? "Excluded / unpromoted"
                          : "Not eligible"}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
