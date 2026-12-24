import type { ResearchBudgetState } from "./research-budget";
import { untrustedBlock } from "./untrusted";

/**
 * Prepares preserved research state for a resumed/retried run: keeps the Bloom
 * filter, gathered evidence digests, and seen targets so repeated queries are
 * recognized immediately, while reopening a fresh call allowance for genuine gaps.
 */
export function resumeResearchBudget(stopped: ResearchBudgetState | undefined): ResearchBudgetState | undefined {
  if (!stopped) return undefined;
  return {
    phase: "research",
    totalCalls: 0,
    priorCalls: (stopped.priorCalls ?? 0) + stopped.totalCalls,
    byCategory: { memory: 0, document: 0, search: 0, read: 0 },
    consecutiveLowNoveltyCalls: 0,
    consecutiveLowNoveltySteps: 0,
    blockedSynthesisSteps: 0,
    seenBloom: stopped.seenBloom,
    evidence: [...stopped.evidence],
    seenTargets: [...stopped.seenTargets],
  };
}

/** Concise brief of gathered evidence appended when resuming a task so it reuses existing research. */
export function resumeEvidenceNote(state: ResearchBudgetState | undefined): string | null {
  if (!state || state.evidence.length === 0) return null;
  const lines = state.evidence.slice(0, 12).map((e) => {
    const label = e.target ? `${e.tool}(${e.target})` : e.tool;
    return `- ${label}: ${e.excerpt}`;
  });
  const more = state.evidence.length > 12 ? `\n- (+${state.evidence.length - 12} more earlier reads in history)` : "";
  const totalEarlier = (state.priorCalls ?? 0) + state.totalCalls;
  // Titles, search targets and snippets may come from outside the workspace. Keep them separate from the
  // person's instruction on both model and CLI resumes, including after stripping the original envelopes.
  const evidence = untrustedBlock("previous research", lines.join("\n"));
  return `[Preserved research from previous attempt (${totalEarlier} earlier research calls): do not redo these searches or reread these sources unless a specific gap requires it. Reuse this gathered evidence and move directly to synthesis.]\n${evidence}${more}`;
}
