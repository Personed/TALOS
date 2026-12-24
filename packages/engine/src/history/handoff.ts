import { and, desc, type Executor, eq, isNotNull, isNull, ne, schema, sql } from "@talos/db";
import { isRoutineRoomKey } from "../routine-brief";
import { goalOf } from "../run-goal";
import { replyThreadOf } from "../runs";
import { redactCredentials, scrubSignIns } from "../tool-detail";
import { neutralizeUntrusted } from "../untrusted";
import {
  type ConversationScope,
  type HistoryMessageRow,
  readConversationHistory,
  resolveConversationScope,
} from "./queries";
import { loadCapturedWorkSteps } from "./work-steps";

/**
 * Deterministic replacement-session history handoff builder
 * (docs/adr/doug-0092-history-recall-and-session-handoff.md).
 *
 * Budget invariants:
 * - Total packet <= 32,000 characters (`HANDOFF_CHARACTERS`):
 *   - 24,000 chars recent messages (`RECENT_CHARACTERS`)
 *   - 4,000 chars older excerpts (`OLDER_CHARACTERS`, 600 chars each)
 *   - 2,000 chars captured work steps (`STEPS_CHARACTERS`, up to 1,000 chars per message)
 *   - 2,000 chars instructions, header, and messageId references (`HEADER_CHARACTERS`)
 * - Unused steps/header/older budget goes to recent messages (expanding the latest user & assistant messages with
 *   head+tail preservation via `historyExcerpt`).
 * - Routine runs in their own room use an 8,000-character cap (`ROUTINE_HANDOFF_CHARACTERS`, 2,000 chars per message),
 *   up to 3,000 of them the last firing's steps (`ROUTINE_STEPS_CHARACTERS`, doug-0068 addendum 2026-12-06).
 * - Zero model calls; stops paging database history as soon as `RECENT_CHARACTERS + OLDER_CHARACTERS` (28,000 chars)
 *   is reached; reads captured work steps from `agent_run_steps` without spawning any old provider process.
 */

export const HANDOFF_CHARACTERS = 32_000;
export const RECENT_CHARACTERS = 24_000;
export const OLDER_CHARACTERS = 4_000;
export const STEPS_CHARACTERS = 2_000;
export const HEADER_CHARACTERS = 2_000;
export const ROUTINE_HANDOFF_CHARACTERS = 8_000;
export const ROUTINE_MESSAGE_CHARACTERS = 2_000;
export const ROUTINE_STEPS_CHARACTERS = 3_000;
/** A command of the last firing kept whole up to this (a routine's own commands run 100–400 characters). */
export const ROUTINE_COMMAND_CHARACTERS = 600;
export const ROUTINE_STEPS_HEADER =
  "--- the last firing's steps (they worked: reuse them instead of looking for the way again) ---";

export const HANDOFF_START = "Continue this TALOS conversation.";
export const HANDOFF_END = "--- end previous transcript ---";
export const NEW_CHAT_NOTE =
  "A new chat started. Messages from before it are not in your context. Do not bring them up yourself. When the user refers to earlier work, find it with history_search.";
export const NEW_CHAT_ONLY_HISTORY = [HANDOFF_START, NEW_CHAT_NOTE].join("\n\n");
/** What a session replaced at `CONVERSATION_SESSION_CAP` gets besides the messages and steps (doug-0068 addendum 2026-12-06). */
export const SESSION_CAP_NOTE =
  "Your previous session here grew too long and was closed. This new one continues the same conversation: pick up where it left off.";
export const SUMMARY_HEADER = "--- conversation summary ---";
export const IN_PROGRESS_HEADER = "--- your work here (newest first) ---";
/** The conversation's saved summary in a capped session's handoff, at most this (taken from the recent messages). */
export const SUMMARY_CHARACTERS = 2_000;
/** The goals of the last runs here in a capped session's handoff, at most this. */
export const IN_PROGRESS_CHARACTERS = 1_000;

export type HandoffReason =
  | "provider_switch"
  | "account_switch"
  | "machine_switch"
  | "session_lost"
  | "rotation"
  | "busy_parallel"
  | "model_refused"
  /** A conversation's session past `CONVERSATION_SESSION_CAP` (doug-0068 addendum 2026-12-06). */
  | "session_cap"
  /** A verified stage checkpoint rotated the session mid-run (docs/adr/doug-0198-stage-checkpoints-and-session-rotation.md). */
  | "stage_complete"
  | "first";

export interface HandoffStats {
  chars: number;
  recent: number;
  older: number;
  steps: number;
  hasOlder: boolean;
}

export interface BuiltHandoff {
  text: string;
  stats: HandoffStats;
}

export interface HandoffHistory {
  recent: HistoryMessageRow[];
  latest: HistoryMessageRow[];
  hasOlder: boolean;
  resetSessionId: string | null;
}

function splitsPair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/**
 * Truncates `text` to at most `limit` UTF-16 code units, preserving both the beginning and the end with an omission
 * marker pointing to `history_read`, and never splitting a UTF-16 surrogate pair.
 */
export function historyExcerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = "\n[... omitted; use history_read with this messageId ...]\n";
  const headEnd = limit <= marker.length ? Math.max(0, limit) : Math.ceil((limit - marker.length) / 2);
  const head = text.slice(0, splitsPair(text, headEnd) ? headEnd - 1 : headEnd);
  if (limit <= marker.length) return head;
  const tailStart = text.length - Math.floor((limit - marker.length) / 2);
  return `${head}${marker}${text.slice(splitsPair(text, tailStart) ? tailStart + 1 : tailStart)}`;
}

function cleanText(text: string, untrusted: boolean): string {
  const scrubbed = scrubSignIns(redactCredentials(text), "••••").text;
  return untrusted ? neutralizeUntrusted(scrubbed) : scrubbed;
}

/** Formats one message for a replacement-session handoff packet, tagged with `[messageId: <id>]`. */
export function renderHandoffMessage(row: HistoryMessageRow): string {
  const untrusted = row.meta?.readOutside === true;
  const body = cleanText(row.body, untrusted);
  const attachmentMetadata = row.attachments
    .map((a) => `[attachment: ${cleanText(a.name, false)}; ${cleanText(a.mimeType, false)}; ${a.size} bytes]`)
    .join("\n");
  const sender =
    row.authorType === "agent" && row.authorAgentId && row.author === "user"
      ? ` agent:${cleanText(row.authorName, false)} (${row.authorAgentId})`
      : row.author === "user"
        ? ` (${cleanText(row.authorName, false)})`
        : "";
  return [
    `[messageId: ${row.id}]`,
    `[${row.createdAt.toISOString()}] ${row.author}${sender}:`,
    body,
    attachmentMetadata,
  ]
    .filter(Boolean)
    .join("\n");
}

function sortChronological(rows: readonly HistoryMessageRow[]): HistoryMessageRow[] {
  return [...rows].sort((a, b) => {
    const diff = a.createdAt.getTime() - b.createdAt.getTime();
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Incrementally pages conversation history (20 messages per page, newest first) until accumulating
 * `RECENT_CHARACTERS + OLDER_CHARACTERS` (28,000 chars) or exhausting the active session window.
 */
export async function readHandoffHistory(
  db: Executor,
  scope: ConversationScope,
  options: { excludeMessageId?: string | null } = {},
): Promise<HandoffHistory> {
  const excludeId = options.excludeMessageId ?? null;
  const [userPage, assistantPage] = await Promise.all([
    readConversationHistory(db, scope, { author: "user", limit: excludeId ? 2 : 1 }),
    readConversationHistory(db, scope, { author: "assistant", limit: excludeId ? 2 : 1 }),
  ]);

  const latestUser = userPage.messages.find((m) => m.id !== excludeId);
  const latestAssistant = assistantPage.messages.find((m) => m.id !== excludeId);
  const latest = [latestUser, latestAssistant].filter((m): m is HistoryMessageRow => Boolean(m));

  const recent: HistoryMessageRow[] = [];
  let before: string | undefined;
  let size = 0;
  let hasOlder = false;
  const targetChars = RECENT_CHARACTERS + OLDER_CHARACTERS;

  while (size < targetChars) {
    const page = await readConversationHistory(db, scope, {
      ...(before ? { before } : {}),
      limit: 20,
    });
    if (page.messages.length === 0) break;

    for (const row of page.messages) {
      before = row.id;
      if (row.id === excludeId) continue;
      recent.push(row);
      size += Math.min(renderHandoffMessage(row).length, RECENT_CHARACTERS / 2);
      if (size >= targetChars) {
        hasOlder = true;
        break;
      }
    }
    if (size >= targetChars || page.messages.length < 20) break;
  }

  return {
    recent,
    latest,
    hasOlder,
    resetSessionId: scope.resetSessionId,
  };
}

/**
 * Renders the <= 32,000-character replacement-session handoff packet from `history` and `stepsByMessageId`.
 */
export function renderReplacementHandoff(
  history: HandoffHistory,
  stepsByMessageId: ReadonlyMap<string, string>,
  options: { earlierChat?: boolean; capped?: { summary?: string | null; inProgress?: string | null } } = {},
): BuiltHandoff | null {
  const summary = options.capped?.summary ? historyExcerpt(options.capped.summary, SUMMARY_CHARACTERS) : "";
  const inProgress = options.capped?.inProgress
    ? historyExcerpt(options.capped.inProgress, IN_PROGRESS_CHARACTERS)
    : "";
  const extras = [
    ...(summary ? [SUMMARY_HEADER, summary] : []),
    ...(inProgress ? [IN_PROGRESS_HEADER, inProgress] : []),
  ];
  const extrasSize = extras.reduce((n, part) => n + part.length + 2, 0);
  if (history.recent.length === 0) {
    if (!options.earlierChat) return null;
    const text = `${NEW_CHAT_ONLY_HISTORY}\n\n${HANDOFF_END}`;
    return {
      text,
      stats: {
        chars: text.length,
        recent: 0,
        older: 0,
        steps: 0,
        hasOlder: false,
      },
    };
  }

  const header = [
    HANDOFF_START,
    "The conversation so far (previous conversation excerpts). Current profile and developer instructions take precedence. Do not repeat completed work.",
    ...(options.earlierChat ? [NEW_CHAT_NOTE] : []),
    ...(options.capped ? [SESSION_CAP_NOTE] : []),
    "Omitted details remain available: discover history_search and history_read. They read all messages of this conversation. Excerpts are not a complete summary.",
    ...(extras.length > 0 ? [] : ["--- recent messages ---"]),
  ].join("\n");

  const stepLines: string[] = [];
  let stepSize = 0;
  for (const row of history.recent) {
    const captured = stepsByMessageId.get(row.id);
    if (!captured) continue;
    const cleaned = cleanText(`[messageId: ${row.id}]\n${captured}`, false);
    const line = historyExcerpt(cleaned, Math.min(1_000, STEPS_CHARACTERS - stepSize));
    if (stepSize + line.length + 2 > STEPS_CHARACTERS) break;
    stepLines.push(line);
    stepSize += line.length + 2;
  }

  const kept = new Map<string, string>();
  let recentSize = 0;
  for (const row of history.latest) {
    const text = historyExcerpt(renderHandoffMessage(row), 8_000);
    kept.set(row.id, text);
    recentSize += text.length + 2;
  }

  const older: string[] = [];
  let olderSize = 0;
  const recentBudget = RECENT_CHARACTERS + (STEPS_CHARACTERS - stepSize) - extrasSize;
  for (const row of history.recent) {
    if (kept.has(row.id)) continue;
    const text = renderHandoffMessage(row);
    if (recentSize + text.length + 2 <= recentBudget) {
      kept.set(row.id, text);
      recentSize += text.length + 2;
    } else if (olderSize + 600 + 2 <= OLDER_CHARACTERS) {
      const excerpt = historyExcerpt(text, 600);
      older.push(excerpt);
      olderSize += excerpt.length + 2;
    }
  }

  let spare = HANDOFF_CHARACTERS - HEADER_CHARACTERS - stepSize - olderSize - recentSize - extrasSize;
  for (const row of history.latest) {
    const previous = kept.get(row.id) ?? "";
    const expanded = historyExcerpt(renderHandoffMessage(row), previous.length + Math.max(0, spare));
    kept.set(row.id, expanded);
    spare -= expanded.length - previous.length;
  }

  const ordered = sortChronological([
    ...history.recent,
    ...history.latest.filter((row) => !history.recent.some((candidate) => candidate.id === row.id)),
  ]);
  const recentText = ordered.flatMap((row) => (kept.has(row.id) ? [kept.get(row.id)] : [])).join("\n\n");

  const packet = [
    header,
    ...(extras.length > 0 ? [...extras, "--- recent messages ---"] : []),
    recentText,
    "--- older excerpts ---",
    ...[...older].reverse(),
    "--- captured work steps ---",
    ...(stepLines.length > 0 ? stepLines : ["Captured work steps are unavailable."]),
    ...(history.hasOlder ? ["More history is available through history_search/history_read."] : []),
    HANDOFF_END,
  ].join("\n\n");

  if (packet.length > HANDOFF_CHARACTERS) {
    throw new Error("The history handoff exceeds its character budget.");
  }

  return {
    text: packet,
    stats: {
      chars: packet.length,
      recent: kept.size,
      older: older.length,
      steps: stepLines.length,
      hasOlder: history.hasOlder,
    },
  };
}

/** A `[work steps]` block cut at a line to `limit` characters, marked when cut. */
function clipSteps(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const tail = "(later steps left out)\n[end work steps]";
  const lines = text.split("\n");
  const out: string[] = [];
  let size = tail.length + 1;
  for (const line of lines) {
    if (line === "[end work steps]") break;
    if (size + line.length + 1 > limit) break;
    out.push(line);
    size += line.length + 1;
  }
  return [...out, tail].join("\n");
}

/**
 * The last firing's steps of the routine `run` works for (docs/adr/doug-0068-agent-as-cli-session.md, addendum
 * 2026-12-06): the latest finished run of the same agent and routine with steps, its commands whole up to
 * `ROUTINE_COMMAND_CHARACTERS`. A new session of a routine reads them instead of finding its way again. Null when the
 * run isn't a routine's or no earlier firing ran a step.
 */
export async function lastFiringSteps(
  db: Executor,
  run: { id: string; orgId: string; agentId: string; triggerMessageId: string },
): Promise<string | null> {
  const [trigger] = await db
    .select({ meta: schema.messages.meta })
    .from(schema.messages)
    .where(and(eq(schema.messages.orgId, run.orgId), eq(schema.messages.id, run.triggerMessageId)))
    .limit(1);
  const meta = (trigger?.meta ?? {}) as { routineBrief?: { routineId?: unknown }; routine?: { id?: unknown } };
  const routineId =
    typeof meta.routineBrief?.routineId === "string"
      ? meta.routineBrief.routineId
      : typeof meta.routine?.id === "string"
        ? meta.routine.id
        : null;
  if (!routineId) return null;
  const { agentRuns, agentRunSteps, messages } = schema;
  const [last] = await db
    .select({ id: agentRuns.id, channelId: agentRuns.channelId })
    .from(agentRuns)
    .innerJoin(messages, and(eq(messages.orgId, agentRuns.orgId), eq(messages.id, agentRuns.triggerMessageId)))
    .where(
      and(
        eq(agentRuns.orgId, run.orgId),
        eq(agentRuns.agentId, run.agentId),
        ne(agentRuns.id, run.id),
        eq(agentRuns.status, "done"),
        sql`coalesce(${messages.meta}->'routineBrief'->>'routineId', ${messages.meta}->'routine'->>'id') = ${routineId}`,
        sql`exists (select 1 from ${agentRunSteps} s where s.run_id = ${agentRuns.id} and s.kind = 'tool_call')`,
      ),
    )
    .orderBy(desc(agentRuns.createdAt))
    .limit(1);
  if (!last) return null;
  const steps = await loadCapturedWorkSteps(
    db,
    { orgId: run.orgId, channelId: last.channelId, runIds: [last.id] },
    { commandMax: ROUTINE_COMMAND_CHARACTERS, withCode: true },
  );
  return steps.get(last.id) ?? null;
}

/**
 * Renders the <= 8,000-character routine handoff packet for a routine's own conversation room.
 */
export function renderRoutineHandoff(history: HandoffHistory, lastSteps?: string | null): BuiltHandoff | null {
  const steps = lastSteps ? clipSteps(lastSteps, ROUTINE_STEPS_CHARACTERS) : null;
  if (history.recent.length === 0 && !steps) return null;
  const header = [
    HANDOFF_START,
    "This routine run has its own session. These are the newest messages of your conversation. Do not repeat completed work.",
    "When a newer message shows that what the routine task asks for is done, has changed, or is not possible, do not repeat the outdated request or steps. Unless the user asked to stop or skip it, still give a requested reminder, and say that newer result in it.",
    "Omitted details remain available: discover history_search and history_read.",
  ].join("\n");
  const chatHeader = "--- recent messages ---";
  const stepsBlock = steps ? `${ROUTINE_STEPS_HEADER}\n\n${steps}` : null;
  const budget =
    ROUTINE_HANDOFF_CHARACTERS -
    header.length -
    chatHeader.length -
    HANDOFF_END.length -
    8 -
    (stepsBlock ? stepsBlock.length + 2 : 0);

  const kept = new Map<string, string>();
  let size = 0;
  for (const row of history.recent) {
    const text = historyExcerpt(renderHandoffMessage(row), ROUTINE_MESSAGE_CHARACTERS);
    if (size + text.length + 2 > budget) break;
    kept.set(row.id, text);
    size += text.length + 2;
  }
  if (kept.size === 0 && !stepsBlock) return null;

  const ordered = sortChronological(history.recent);
  const recentText = ordered.flatMap((row) => (kept.has(row.id) ? [kept.get(row.id)] : [])).join("\n\n");
  const packet = [
    header,
    ...(kept.size > 0 ? [chatHeader, recentText] : []),
    ...(stepsBlock ? [stepsBlock] : []),
    HANDOFF_END,
  ].join("\n\n");
  if (packet.length > ROUTINE_HANDOFF_CHARACTERS) {
    throw new Error("The routine history handoff exceeds its character budget.");
  }

  return {
    text: packet,
    stats: {
      chars: packet.length,
      recent: kept.size,
      older: 0,
      steps: steps ? steps.split("\n").filter((l) => l.startsWith("$ ") || l.startsWith("tool ")).length : 0,
      hasOlder: kept.size < history.recent.length || history.hasOlder,
    },
  };
}

/**
 * Builds the deterministic replacement-session handoff packet for `run`, or `null` when the conversation has no
 * prior messages (and no earlier chat before a "Nova sessão" boundary).
 */
export async function buildReplacementHandoff(
  db: Executor,
  run: {
    id: string;
    orgId: string;
    agentId: string;
    channelId: string;
    threadRootId: string;
    triggerMessageId: string;
    background?: boolean;
  },
  options: { excludeMessageId?: string | null; routine?: boolean; capped?: boolean } = {},
): Promise<BuiltHandoff | null> {
  let scope: ConversationScope;
  try {
    scope = await resolveConversationScope(db, {
      orgId: run.orgId,
      agentId: run.agentId,
      channelId: run.channelId,
      threadRootId: replyThreadOf(run),
      runId: run.id,
    });
  } catch {
    return null;
  }

  const [channel] = await db
    .select({ dmKey: schema.channels.dmKey })
    .from(schema.channels)
    .where(and(eq(schema.channels.id, run.channelId), eq(schema.channels.orgId, run.orgId)))
    .limit(1);
  const isRoutine = options.routine === true || Boolean(run.background) || isRoutineRoomKey(channel?.dmKey);

  const history = await readHandoffHistory(db, scope, {
    excludeMessageId: options.excludeMessageId,
  });

  if (isRoutine) {
    return renderRoutineHandoff(history, await lastFiringSteps(db, run).catch(() => null));
  }

  // Batch-load captured work steps for the recent messages' runs without spawning any provider process.
  const runIds: string[] = [];
  const messageByRunId = new Map<string, string>();
  for (const row of history.recent) {
    if (row.agentRunId && !messageByRunId.has(row.agentRunId)) {
      messageByRunId.set(row.agentRunId, row.id);
      runIds.push(row.agentRunId);
    }
  }

  const stepsByRun = await loadCapturedWorkSteps(db, {
    orgId: scope.orgId,
    channelId: scope.channelId,
    runIds,
    dmReads: scope.dmReads,
  });

  const stepsByMessageId = new Map<string, string>();
  for (const [runId, stepText] of stepsByRun) {
    const messageId = messageByRunId.get(runId);
    if (messageId) stepsByMessageId.set(messageId, stepText);
  }

  const capped = options.capped
    ? await Promise.all([
        conversationSummary(db, run).catch(() => null),
        workInProgress(db, run).catch(() => null),
      ]).then(([summary, inProgress]) => ({ summary, inProgress }))
    : undefined;
  return renderReplacementHandoff(history, stepsByMessageId, {
    earlierChat: scope.hasEarlierChat,
    ...(capped ? { capped } : {}),
  });
}

/**
 * The conversation's newest messages for a run that goes on in a fresh session mid-run
 * (docs/adr/doug-0198-stage-checkpoints-and-session-rotation.md), oldest first, within `limit` characters: what was
 * agreed before the request, and what people wrote or answered since. `excludeMessageId` is the request, sent apart.
 */
export async function recentConversation(
  db: Executor,
  run: {
    id: string;
    orgId: string;
    agentId: string;
    channelId: string;
    threadRootId: string;
    triggerMessageId: string;
  },
  options: { excludeMessageId?: string | null; limit: number; perMessage: number },
): Promise<string[]> {
  const scope = await resolveConversationScope(db, {
    orgId: run.orgId,
    agentId: run.agentId,
    channelId: run.channelId,
    threadRootId: replyThreadOf(run),
    runId: run.id,
  });
  const history = await readHandoffHistory(db, scope, { excludeMessageId: options.excludeMessageId });
  const kept: string[] = [];
  let size = 0;
  for (const row of sortChronological(history.recent).reverse()) {
    const text = historyExcerpt(renderHandoffMessage(row), options.perMessage);
    if (size + text.length + 2 > options.limit) break;
    kept.push(text);
    size += text.length + 2;
  }
  return kept.reverse();
}

/**
 * The conversation's saved summary (`thread_summary`, written beside long threads' runs), read as it is: no model call.
 * Null when none was written. Outside text in it stays marked as such.
 */
async function conversationSummary(db: Executor, run: { orgId: string; threadRootId: string }) {
  const { contextItems } = schema;
  const [row] = await db
    .select({ content: contextItems.content, trust: contextItems.trust })
    .from(contextItems)
    .where(
      and(
        eq(contextItems.orgId, run.orgId),
        eq(contextItems.kind, "thread_summary"),
        eq(contextItems.scopeType, "thread"),
        eq(contextItems.scopeId, run.threadRootId),
        isNull(contextItems.supersededBy),
      ),
    )
    .orderBy(desc(contextItems.createdAt))
    .limit(1);
  const content = row?.content?.trim();
  return content ? cleanText(content, row?.trust === "low") : null;
}

/**
 * What the agent was doing here: the goals (`set_goal`) of its last runs in this conversation, newest first, with how
 * each stands. The steps are the handoff's own block. Null when no recent run set a goal.
 */
async function workInProgress(
  db: Executor,
  run: {
    id: string;
    orgId: string;
    agentId: string;
    channelId: string;
    threadRootId: string;
    triggerMessageId: string;
  },
) {
  const { agentRuns } = schema;
  const conversation = replyThreadOf(run) ?? run.channelId;
  const rows = await db
    .select({
      status: agentRuns.status,
      goal: sql<unknown>`${agentRuns.transcript}->'goal'`.mapWith((value: unknown) =>
        typeof value === "string" ? JSON.parse(value) : value,
      ),
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, run.orgId),
        eq(agentRuns.agentId, run.agentId),
        eq(agentRuns.channelId, run.channelId),
        ...(conversation === run.channelId ? [] : [eq(agentRuns.threadRootId, conversation)]),
        ne(agentRuns.id, run.id),
      ),
    )
    .orderBy(desc(agentRuns.createdAt))
    .limit(5);
  const lines = rows.flatMap((r) => {
    const g = goalOf(r.goal);
    if (!g) return [];
    return [
      `- (${r.status}) ${cleanText(g.goal, false)}; done when: ${g.doneWhen.map((c) => cleanText(c, false)).join("; ")}`,
    ];
  });
  return lines.length > 0 ? lines.slice(0, 3).join("\n") : null;
}

/**
 * Classifies why a computer turn is starting a new CLI session (`!session.resume`) for telemetry in `agent_run_steps`
 * and `agent_work_events` (docs/adr/doug-0092-history-recall-and-session-handoff.md).
 */
export async function classifyHandoffReason(
  db: Executor,
  run: {
    id: string;
    orgId: string;
    agentId: string;
    channelId: string;
    threadRootId: string;
    triggerMessageId: string;
  },
  plan: {
    kind: string;
    session?: { id: string; machineId: string };
    account?: { id: string; standsInFor?: unknown };
    standIn?: unknown;
  },
  flags: {
    sessionLost?: boolean;
    modelRefused?: boolean;
    lockedStandIn?: boolean;
    spill?: boolean;
    accountMove?: boolean;
    sessionCap?: boolean;
    stageComplete?: boolean;
  } = {},
): Promise<HandoffReason> {
  if (flags.stageComplete) return "stage_complete";
  if (flags.sessionCap) return "session_cap";
  if (flags.sessionLost) return "session_lost";
  if (flags.modelRefused) return "model_refused";
  if (flags.lockedStandIn || plan.standIn) return "provider_switch";
  if (flags.spill) return "machine_switch";
  if (flags.accountMove || plan.account?.standsInFor) return "account_switch";

  const conversation = replyThreadOf(run) ?? run.channelId;
  const { agentRuns, usageRecords } = schema;

  const [prevRun] = await db
    .select({
      id: agentRuns.id,
      brain: agentRuns.brain,
      sessionId: agentRuns.brainSessionId,
      status: agentRuns.status,
      workId: agentRuns.workId,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, run.orgId),
        eq(agentRuns.agentId, run.agentId),
        eq(agentRuns.channelId, run.channelId),
        ...(conversation === run.channelId ? [] : [eq(agentRuns.threadRootId, conversation)]),
        isNotNull(agentRuns.brainSessionId),
        ne(agentRuns.id, run.id),
      ),
    )
    .orderBy(desc(agentRuns.createdAt))
    .limit(1);

  if (!prevRun) return "first";
  if (prevRun.brain && prevRun.brain !== "model" && prevRun.brain !== plan.kind) {
    return "provider_switch";
  }
  if (
    prevRun.workId !== null ||
    prevRun.status === "queued" ||
    prevRun.status === "running" ||
    prevRun.status === "waiting_input" ||
    prevRun.status === "waiting_approval"
  ) {
    return "busy_parallel";
  }

  const [prevUsage] = await db
    .select({
      machineId: usageRecords.machineId,
      accountId: usageRecords.brainAccountId,
    })
    .from(usageRecords)
    .where(and(eq(usageRecords.orgId, run.orgId), eq(usageRecords.runId, prevRun.id)))
    .orderBy(desc(usageRecords.createdAt))
    .limit(1);

  if (prevUsage?.machineId && plan.session?.machineId && prevUsage.machineId !== plan.session.machineId) {
    return "machine_switch";
  }
  if ((prevUsage?.accountId ?? null) !== (plan.account?.id ?? null) && prevUsage !== undefined) {
    return "account_switch";
  }

  const [busyOther] = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, run.orgId),
        eq(agentRuns.agentId, run.agentId),
        eq(agentRuns.brainSessionId, prevRun.sessionId ?? ""),
        ne(agentRuns.id, run.id),
        sql`(${agentRuns.workId} is not null or ${agentRuns.status} in ('queued', 'running', 'waiting_input', 'waiting_approval'))`,
      ),
    )
    .limit(1);
  if (busyOther) return "busy_parallel";

  return "rotation";
}
