import type { ContentBlock } from "@talos/providers";
import type { Transcript } from "./executor";
import { resumeEvidenceNote, resumeResearchBudget } from "./research-resume";

/** Adds text to the conversation as the person's side (joined to a last user message, never two in a row). */
export function appendUserText(t: Pick<Transcript, "messages">, text: string) {
  const last = t.messages.at(-1);
  if (last?.role === "user") {
    const blocks: ContentBlock[] =
      typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content;
    last.content = [...blocks, { type: "text", text }];
  } else {
    t.messages.push({ role: "user", content: [{ type: "text", text }] });
  }
}

/**
 * The conversation a "Continuar" run starts from: the stopped run's messages (what it wrote
 * before the stop is in them), calls it never ran closed as not run, and `line` from the person.
 * Everything in it was already shown, so nothing of it is posted again.
 */
export function continuedTranscript(stopped: Transcript, line: string): Transcript {
  const t: Transcript = {
    system: stopped.system,
    messages: structuredClone(stopped.messages),
    postedUpTo: 0,
    postedCount: 0,
    ...(stopped.repo ? { repo: stopped.repo } : {}),
    // Preserve verified outputs across Continuar. Tool call counts and pending transitions belong to the old run.
    ...(stopped.stages?.length
      ? { stages: structuredClone(stopped.stages).map((stage) => ({ ...stage, executedAt: 0 })) }
      : {}),
    // The same tools and model: the thinking blocks it replays stay valid only with the same `tools`.
    ...(stopped.toolGroups ? { toolGroups: stopped.toolGroups } : {}),
    // The same layout too: the notes stay where the thinking it replays read them.
    ...(stopped.notesAt !== undefined ? { notesAt: stopped.notesAt } : {}),
    ...(stopped.passListed ? { passListed: true } : {}),
    ...(stopped.autoModel ? { autoModel: stopped.autoModel } : {}),
    // A retry's AI stays the run's if a person stops it and continues.
    ...(stopped.retryWith ? { retryWith: stopped.retryWith } : {}),
    ...(stopped.promptKey ? { promptKey: stopped.promptKey } : {}),
    ...(stopped.standingKey ? { standingKey: stopped.standingKey } : {}),
    // The person who wrote into the stopped run is still behind the work it goes on with (`authority.ts`).
    ...(stopped.steeredBy ? { steeredBy: stopped.steeredBy } : {}),
    ...(stopped.steeredRelayed ? { steeredRelayed: true } : {}),
    // Pages that hid instructions, not yet said under a reply (ADR 0117, addendum).
    ...(stopped.hiddenInstructions?.length ? { hiddenInstructions: stopped.hiddenInstructions } : {}),
    // Preserve the run goal and gathered research evidence so resuming leverages prior work.
    ...(stopped.goal ? { goal: stopped.goal } : {}),
    ...(stopped.researchBudget ? { researchBudget: resumeResearchBudget(stopped.researchBudget) } : {}),
  };
  const last = t.messages.at(-1);
  const unanswered =
    last?.role === "assistant" && typeof last.content !== "string"
      ? last.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : []))
      : [];
  if (unanswered.length > 0) {
    t.messages.push({
      role: "user",
      content: unanswered.map((toolUseId) => ({
        type: "tool_result" as const,
        toolUseId,
        content: "Not run: a person stopped you before it ran.",
        isError: true,
      })),
    });
  }
  const evidenceNote = resumeEvidenceNote(stopped.researchBudget);
  const resumePrompt = evidenceNote ? `${line}\n\n${evidenceNote}` : line;
  appendUserText(t, resumePrompt);
  t.postedUpTo = t.messages.length;
  t.continued = { prompt: resumePrompt };
  return t;
}
