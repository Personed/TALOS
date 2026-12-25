import { createMemoryBlobStore, type PubSub } from "@talos/adapters";
import { and, type Database, desc, type Executor, eq, gte, inArray, isNull, ne, schema, sql } from "@talos/db";
import { parseBlockSpec } from "@talos/ui/blocks/spec";
import { type ArtifactDeps, createConversationArtifact, filesOfRun } from "./artifacts";
import { fromApp, runAuthority } from "./authority";
import { routineBriefOfRun } from "./background";
import { sameSentence } from "./context/items";
import { deliverNotice, publishDelivery } from "./delivery";
import { houseAwayMark } from "./doug-team/protected";
import { resolveOwnFileLinks } from "./file-links";
import { cutText, stringsOf } from "./format";
import { hiddenHostsOf, mergeHiddenHosts } from "./hidden-instructions";
import type { Judge } from "./judge";
import type { GifMedia } from "./media";
import type { AgentGifPoster } from "./media-tools";
import {
  insertMessage,
  type Message,
  parseMentionHandles,
  unreachedAgents,
  unreachedNote,
  unreachedPeople,
} from "./messages";
import { ASKS_NOTHING_REAL, asksNothingReal, TOLD_NOT_TO_ASK, toldNotToAsk } from "./no-ask";
import { notifyRoutineAlerts, type RoutineAlert } from "./notification-producers";
import { runReadOutsideById } from "./outside";
import { isRightHandId } from "./right-hand";
import type { RoutineBrief } from "./routine-brief";
import { endedItsRoutine, personCanPost, tellRoutineFinished } from "./routine-state";
import { goalOf } from "./run-goal";
import { type AgentRun, addRunStep } from "./runs";
import { localDateTimeOf } from "./schedule-reader";
import { enqueueIndex } from "./search";
import { REQUEST_SECRET_TOOL } from "./secrets";
import { maskCredentials } from "./tool-detail";
import { reachesTeammates, turnMeans } from "./tools/directory";
import type { ToolContext, ToolDefinition, ToolSource } from "./tools/types";
import { neutralizeUntrusted } from "./untrusted";

export const HAND_OFF_TOOL = "hand_off";
/** A report, not a transcript: long enough for findings, why and what next. */
export const MAX_HAND_OFF = 8000;
/** How long a routine's post grows with what it says again the same day: past it, the next goes as a new message. */
export const ROUTINE_POST_MAX = MAX_HAND_OFF * 4;

/**
 * A routine's report in parts (`hand_off`'s `report`), what the apps show first: what it checked, what is still
 * missing, what comes next, what is out of its reach, or a single line when nothing changed. `message` stays the
 * full text behind them. Kept on the message as `meta.routineReport`.
 */
export interface RoutineReportParts {
  /** The few numbers the report is about, shown first as tiles (a day's sales, spend, return). */
  metrics?: RoutineMetric[];
  checked: string[];
  missing: string[];
  next: string[];
  blocked?: string;
  /** Nothing changed since the last report: the apps show `headline` alone. */
  nothingNew?: boolean;
  headline?: string;
}

/**
 * One number of a report's scoreboard: what it counts, its value as the person writes it ("R$ 91,09"), a short
 * note under it ("4 no mês", "▼ 1 vs ontem") and whether it reads as good or bad news (its colour; none is neutral).
 */
export interface RoutineMetric {
  label: string;
  value: string;
  note?: string;
  tone?: "good" | "bad";
}

const REPORT_METRICS = 4;
const METRIC_LABEL = 24;
const METRIC_VALUE = 16;
const METRIC_NOTE = 40;
const REPORT_ITEMS = 6;
const REPORT_ITEM = 240;
const REPORT_LINE = 300;

const REPORT_LIST = {
  type: "array",
  maxItems: REPORT_ITEMS,
  items: { type: "string", minLength: 1, maxLength: REPORT_ITEM },
} as const;

const REPORT_PROPERTY = {
  type: "object",
  description: "Shown before `message` (still the full text): short items in their language.",
  properties: {
    metrics: {
      type: "array",
      maxItems: REPORT_METRICS,
      description: "The 2-4 numbers read this run that matter most, shown first as tiles.",
      items: {
        type: "object",
        properties: {
          label: { type: "string", minLength: 1, maxLength: METRIC_LABEL },
          value: { type: "string", minLength: 1, maxLength: METRIC_VALUE, description: '"R$ 91", "3,74%"' },
          note: { type: "string", maxLength: METRIC_NOTE, description: '"4 no mês", "▼ 1 vs ontem"' },
          tone: { type: "string", enum: ["good", "bad"], description: "News for them; omit if neutral." },
        },
        required: ["label", "value"],
        additionalProperties: false,
      },
    },
    checked: { ...REPORT_LIST, description: "What you looked at and found, figure first." },
    missing: { ...REPORT_LIST, description: "Still missing or pending." },
    next: { ...REPORT_LIST, description: "What happens next, by whom." },
    blocked: {
      type: "string",
      maxLength: REPORT_LINE,
      description: "What you need and can't reach (an access, a file), in one sentence.",
    },
    nothing_new: { type: "boolean", description: "Nothing changed since the last report." },
    headline: {
      type: "string",
      maxLength: REPORT_LINE,
      description: "One line that says it all; required with `nothing_new`.",
    },
  },
  additionalProperties: false,
} as const;

const ALERTS_MAX = 6;
const ALERT_KEY = 80;

const ALERTS_PROPERTY = {
  type: "array",
  maxItems: ALERTS_MAX,
  description:
    "Everything that needs a person now (to decide, fix or know before a deadline), the whole list each time: each is an item on their Início they resolve, never a chat message. One left out of the list is resolved; [] once nothing needs them. Never what is fine or what you checked.",
  items: {
    type: "object",
    properties: {
      key: {
        type: "string",
        minLength: 1,
        maxLength: ALERT_KEY,
        description: "Short and stable: the same thing found again keeps its key (e.g. empty-week).",
      },
      title: {
        type: "string",
        minLength: 1,
        maxLength: 160,
        description: 'What, in their words, as a person would say it: "A semana está sem posts".',
      },
      text: {
        type: "string",
        maxLength: 280,
        description: "Why it matters and what settles it, in one line.",
      },
      due_at: {
        type: "string",
        description:
          "When it must be dealt with (YYYY-MM-DD or ISO 8601). One due further than a day and a half away waits on Início without ringing their phone.",
      },
    },
    required: ["key", "title"],
    additionalProperties: false,
  },
} as const;

/**
 * `hand_off`'s `alerts` (docs/adr/doug-0165-routine-alerts.md), cleaned: credentials masked, keys made plain and each
 * once, a deadline as ISO 8601. Undefined when not given (the open alerts stay as they are); `[]` resolves them all.
 */
export function routineAlertsOf(input: unknown): { alerts: RoutineAlert[] | undefined } | { error: string } {
  if (input === undefined || input === null) return { alerts: undefined };
  if (!Array.isArray(input)) return { error: "`alerts` must be an array: everything that needs a person now." };
  const str = (v: unknown, max: number) => (typeof v === "string" ? maskCredentials(v.trim()).slice(0, max) : "");
  const out: RoutineAlert[] = [];
  for (const item of input.slice(0, ALERTS_MAX)) {
    if (!item || typeof item !== "object") return { error: "Each item in `alerts` must be an object." };
    const r = item as Record<string, unknown>;
    const title = str(r.title, 160);
    if (!title) return { error: "Every alert needs a `title`: what needs the person, in their words." };
    const key = str(r.key, ALERT_KEY)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "");
    if (!key) return { error: `Alert "${title}" needs a \`key\`: short and the same each time it is found.` };
    if (out.some((a) => a.key === key)) return { error: `Two alerts share the key "${key}": one thing, one alert.` };
    const dueRaw = str(r.due_at ?? r.dueAt, 64);
    const due = dueRaw ? Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(dueRaw) ? `${dueRaw}T12:00:00Z` : dueRaw) : Number.NaN;
    if (dueRaw && Number.isNaN(due))
      return { error: `Alert "${title}" has an invalid \`due_at\`: YYYY-MM-DD or ISO 8601.` };
    const text = str(r.text, 280);
    out.push({
      key,
      title,
      ...(text ? { text } : {}),
      ...(Number.isNaN(due) ? {} : { dueAt: new Date(due).toISOString() }),
    });
  }
  return { alerts: out };
}

const REPORT_HELP =
  " A message that reports work also gives `report`. Rules the routine follows (what not to send, what not to treat as done) stay out of it.";

/** `hand_off`'s `report`, cleaned: trimmed, credentials masked, empty parts left out. Null: none worth showing. */
export function routineReportParts(input: unknown): RoutineReportParts | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const line = (v: unknown, max: number) => (typeof v === "string" ? maskCredentials(v.trim()).slice(0, max) : "");
  const list = (v: unknown) =>
    Array.isArray(v)
      ? v
          .map((x) => line(x, REPORT_ITEM))
          .filter(Boolean)
          .slice(0, REPORT_ITEMS)
      : [];
  const blocked = line(raw.blocked, REPORT_LINE);
  const headline = line(raw.headline, REPORT_LINE);
  const metrics = metricsOf(raw.metrics, line);
  const parts: RoutineReportParts = {
    ...(metrics.length ? { metrics } : {}),
    checked: list(raw.checked),
    missing: list(raw.missing),
    next: list(raw.next),
    ...(blocked ? { blocked } : {}),
    ...(raw.nothing_new === true && headline ? { nothingNew: true } : {}),
    ...(headline ? { headline } : {}),
  };
  const empty =
    !metrics.length && !parts.checked.length && !parts.missing.length && !parts.next.length && !blocked && !headline;
  return empty ? null : parts;
}

/** A report's numbers, cleaned: each with its label and value, at most four, a tone only when it is one of the two. */
function metricsOf(input: unknown, line: (v: unknown, max: number) => string): RoutineMetric[] {
  if (!Array.isArray(input)) return [];
  const out: RoutineMetric[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const label = line(r.label, METRIC_LABEL);
    const value = line(r.value, METRIC_VALUE);
    if (!label || !value) continue;
    const note = line(r.note, METRIC_NOTE);
    const tone = r.tone === "good" || r.tone === "bad" ? r.tone : null;
    out.push({ label, value, ...(note ? { note } : {}), ...(tone ? { tone } : {}) });
    if (out.length === REPORT_METRICS) break;
  }
  return out;
}

/**
 * Structured, safe 1-click action proposals (`hand_off`'s `proposals`, ADR doug-0089 §4) shown as live block cards
 * with `block_actions` on the routine's message. Nothing executes externally or destructively until the human clicks
 * "Aprovar" (which runs under the person's authority or wakes the agent with their explicit reply through the Tool Gateway).
 */
export type RoutineProposal =
  | {
      kind: "calendar_event";
      title: string;
      summary?: string;
      startAt: string;
      endAt?: string;
      description?: string;
    }
  | {
      kind: "draft_message";
      title: string;
      summary?: string;
      channel: "whatsapp" | "email";
      to: string;
      subject?: string;
      body: string;
      accountId?: string;
      chatId?: string;
    }
  | {
      kind: "move_kanban_card";
      title: string;
      summary?: string;
      cardId: string;
      toListId: string;
      boardId?: string;
    }
  | {
      kind: "create_task";
      title: string;
      summary?: string;
      description?: string;
      dueDate?: string;
      priority?: "low" | "normal" | "high" | "urgent";
      assigneeId?: string;
      assigneeType?: "person" | "agent";
    };

const PROPOSALS_MAX = 4;

const PROPOSALS_PROPERTY = {
  type: "array",
  maxItems: PROPOSALS_MAX,
  // Each kind's fields named once here, not described one by one: a call missing one is told which (`routineProposals`).
  description:
    "Cards under `message` the person approves or dismisses; nothing runs before. calendar_event: start_at (ISO 8601), end_at. draft_message: channel, to, body, subject (email), account_id, chat_id. move_kanban_card: card_id, to_list_id, board_id. create_task: description, due_date (YYYY-MM-DD), priority, assignee_id, assignee_type.",
  items: {
    type: "object",
    properties: {
      kind: {
        type: "string",
        enum: ["calendar_event", "draft_message", "move_kanban_card", "create_task"],
      },
      title: { type: "string", minLength: 1, maxLength: 160 },
      summary: { type: "string", maxLength: 300 },
      start_at: { type: "string" },
      end_at: { type: "string" },
      description: { type: "string", maxLength: 1000 },
      channel: { type: "string", enum: ["whatsapp", "email"] },
      to: { type: "string", maxLength: 200, description: "A name, number or address." },
      subject: { type: "string", maxLength: 200 },
      body: { type: "string", maxLength: 1500, description: "The drafted reply." },
      account_id: { type: "string" },
      chat_id: { type: "string" },
      card_id: { type: "string" },
      to_list_id: { type: "string" },
      board_id: { type: "string" },
      due_date: { type: "string" },
      priority: { type: "string", enum: ["low", "normal", "medium", "high", "urgent"] },
      assignee_id: { type: "string" },
      assignee_type: { type: "string", enum: ["person", "agent"] },
    },
    required: ["kind", "title"],
    additionalProperties: false,
  },
} as const;

const PROPOSALS_HELP =
  " A concrete next action ready for the person's 1-click approval (an event, a drafted WhatsApp or email reply, a board card's move, a task) goes in `proposals`.";

export function routineProposals(input: unknown): { proposals: RoutineProposal[] } | { error: string } {
  if (input === undefined || input === null) return { proposals: [] };
  if (!Array.isArray(input)) return { error: "`proposals` must be an array of action proposals." };
  const out: RoutineProposal[] = [];
  const str = (v: unknown, max: number) => (typeof v === "string" ? maskCredentials(v.trim()).slice(0, max) : "");
  for (const item of input.slice(0, PROPOSALS_MAX)) {
    if (!item || typeof item !== "object") return { error: "Each item in `proposals` must be an object." };
    const r = item as Record<string, unknown>;
    const kind = r.kind;
    const title = str(r.title, 160);
    const summary = str(r.summary, 300) || undefined;
    if (!title) return { error: "Every proposal in `proposals` requires a non-empty `title`." };
    if (kind === "calendar_event") {
      const startAt = str(r.start_at ?? r.startAt, 64);
      const endAt = str(r.end_at ?? r.endAt, 64) || undefined;
      if (!startAt || Number.isNaN(Date.parse(startAt))) {
        return { error: `calendar_event proposal "${title}" requires a valid ISO 8601 \`start_at\`.` };
      }
      if (endAt && Number.isNaN(Date.parse(endAt))) {
        return { error: `calendar_event proposal "${title}" has an invalid \`end_at\`.` };
      }
      const description = str(r.description, 1000) || undefined;
      out.push({
        kind,
        title,
        ...(summary ? { summary } : {}),
        startAt,
        ...(endAt ? { endAt } : {}),
        ...(description ? { description } : {}),
      });
    } else if (kind === "draft_message") {
      const channel = r.channel === "email" ? "email" : r.channel === "whatsapp" ? "whatsapp" : null;
      const to = str(r.to, 200);
      const body = str(r.body, 1500);
      if (!channel || !to || !body) {
        return {
          error: `draft_message proposal "${title}" requires \`channel\` ("whatsapp" or "email"), \`to\` and \`body\`.`,
        };
      }
      const subject = str(r.subject, 200) || undefined;
      const accountId = str(r.account_id ?? r.accountId, 64) || undefined;
      const chatId = str(r.chat_id ?? r.chatId, 64) || undefined;
      out.push({
        kind,
        title,
        ...(summary ? { summary } : {}),
        channel,
        to,
        body,
        ...(subject ? { subject } : {}),
        ...(accountId ? { accountId } : {}),
        ...(chatId ? { chatId } : {}),
      });
    } else if (kind === "move_kanban_card") {
      const cardId = str(r.card_id ?? r.cardId, 64);
      const toListId = str(r.to_list_id ?? r.toListId, 64);
      const boardId = str(r.board_id ?? r.boardId, 64) || undefined;
      if (!cardId || !toListId) {
        return { error: `move_kanban_card proposal "${title}" requires \`card_id\` and \`to_list_id\`.` };
      }
      out.push({
        kind,
        title,
        ...(summary ? { summary } : {}),
        cardId,
        toListId,
        ...(boardId ? { boardId } : {}),
      });
    } else if (kind === "create_task") {
      const description = str(r.description, 1000) || undefined;
      const dueDate = str(r.due_date ?? r.dueDate, 32) || undefined;
      const rawPrio = r.priority;
      const priority =
        rawPrio === "low" || rawPrio === "normal" || rawPrio === "high" || rawPrio === "urgent"
          ? rawPrio
          : rawPrio === "medium"
            ? "normal"
            : undefined;
      const assigneeId = str(r.assignee_id ?? r.assigneeId, 64) || undefined;
      const assigneeType = r.assignee_type === "person" || r.assignee_type === "agent" ? r.assignee_type : undefined;
      out.push({
        kind,
        title,
        ...(summary ? { summary } : {}),
        ...(description ? { description } : {}),
        ...(dueDate ? { dueDate } : {}),
        ...(priority ? { priority } : {}),
        ...(assigneeId ? { assigneeId } : {}),
        ...(assigneeType ? { assigneeType } : {}),
      });
    } else {
      return {
        error: `Unknown proposal kind "${String(kind)}". Use calendar_event, draft_message, move_kanban_card or create_task.`,
      };
    }
  }
  return { proposals: out };
}

const { agentRuns, blockActions, messages, routines, routineRuns } = schema;

/**
 * The routine's own post of today (in its zone) where it reports, written by its agent as the message itself (no
 * GIF): what it says there again today is added to it. Null when there is none, or it would grow past
 * `ROUTINE_POST_MAX`.
 */
async function postOfToday(
  tx: Executor,
  input: { orgId: string; agentId: string; brief: RoutineBrief; adding: number },
): Promise<Message | null> {
  const { brief } = input;
  const [routine] = await tx
    .select({ timezone: routines.timezone })
    .from(routines)
    .where(eq(routines.id, brief.routineId));
  const now = new Date();
  const [post] = await tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.orgId, input.orgId),
        eq(messages.channelId, brief.deliverTo.channelId),
        brief.deliverTo.threadId ? eq(messages.threadId, brief.deliverTo.threadId) : isNull(messages.threadId),
        // A day back bounds the partitions read; the zone's day is checked below.
        gte(messages.createdAt, new Date(now.getTime() - 24 * 3600_000)),
        eq(messages.authorAgentId, input.agentId),
        isNull(messages.deletedAt),
        sql`${messages.meta} -> 'routine' ->> 'id' = ${brief.routineId}`,
        sql`not (${messages.meta} ? 'media')`,
        sql`not (${messages.meta} ? 'proactiveProposals')`,
        sql`not (${messages.meta} ? 'routineReport')`,
        // A sealed post (ADR 0190) keeps its words in `meta.sealedBody`, its body a stub: never added to.
        sql`coalesce(${messages.meta} ->> 'confidential', '') <> 'true'`,
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(1);
  if (!post || post.body.length + input.adding + 2 > ROUTINE_POST_MAX) return null;
  const zone = routine?.timezone ?? "UTC";
  const dayOf = (at: Date) => localDateTimeOf(at, zone).slice(0, 10);
  return dayOf(post.createdAt) === dayOf(now) ? post : null;
}

/** The sites whose pages hid instructions for agents in a run, read from its results' steps. */
async function hiddenHostsOfRun(db: Executor, orgId: string, runId: string): Promise<string[]> {
  const rows = await db
    .select({
      hidden: sql<unknown>`${schema.agentRunSteps.data}->'data'->'hiddenInstructions'`.mapWith((value: unknown) =>
        typeof value === "string" ? JSON.parse(value) : value,
      ),
    })
    .from(schema.agentRunSteps)
    .where(
      and(
        eq(schema.agentRunSteps.orgId, orgId),
        eq(schema.agentRunSteps.runId, runId),
        eq(schema.agentRunSteps.kind, "tool_result"),
        sql`${schema.agentRunSteps.data}->'data'->'hiddenInstructions' is not null`,
      ),
    )
    .orderBy(schema.agentRunSteps.seq);
  return rows.reduce<string[]>((list, row) => mergeHiddenHosts(list, hiddenHostsOf(row.hidden)), []);
}

/** Why a routine's report can't be delivered now (the routine run ends `skipped` with it). */
export type HandOffBlock = "deleted" | "paused" | "creator_no_access" | "handoff_blocked";

/**
 * Whether a routine may still speak where it reports (ADR 0053 §4): it exists and is active (a
 * one-off or a manual run counts as live), and its creator can still post there. Read at delivery,
 * since the routine may have changed while its run worked. Null when it may.
 */
export async function routineDeliveryBlock(tx: Executor, brief: RoutineBrief): Promise<HandOffBlock | null> {
  const [routine] = await tx
    .select({
      orgId: routines.orgId,
      active: routines.active,
      deletedAt: routines.deletedAt,
      triggerType: routines.triggerType,
      pausedReason: routines.pausedReason,
      creator: routines.createdByUserId,
    })
    .from(routines)
    .where(eq(routines.id, brief.routineId));
  // `completed`: the run that finished (or deleted) its own routine still delivers its report; every other run of it
  // was ended then, and a person's delete clears the reason.
  const finished = routine?.pausedReason === "completed";
  if (!routine || (routine.deletedAt && !finished)) return "deleted";
  if (!routine.active && !finished && brief.trigger !== "manual" && routine.triggerType !== "once") return "paused";
  // Its creator now (an admin or the agent's owner may have taken it over since it fired).
  if (!routine.creator) return "creator_no_access";
  if (!(await personCanPost(tx, routine.orgId, routine.creator, brief.deliverTo.channelId))) return "creator_no_access";
  return null;
}

/**
 * A routine's message reaches the conversation it reports to (`brief.deliverTo`), never its room.
 * By default it is the message itself (ADR 0053 §4, amended): the agent's ordinary message there,
 * tagged with the routine (`meta.routine`), waking nobody, so a greeting or a digest reads as one
 * message, with its `gif` under the text when it has one (ADR 0091 addendum 2026-11-09). With `wake`,
 * it is a `routine_handoff` notice for the same agent instead, which joins an unattended run of the
 * agent there or starts one that acts or decides on it (never a run working for a person). Only
 * while the routine run is still open: one stopped, replaced or given up meanwhile
 * tells nobody (null). The routine run is `reported`, with the text as its record and `code`
 * (`auto_report` when its final text was delivered for it). In the caller's transaction; publish
 * with `publishDelivery` after the commit.
 */
export async function deliverRoutineReport(
  tx: Executor,
  input: {
    run: Pick<AgentRun, "id" | "orgId" | "agentId">;
    brief: RoutineBrief;
    text: string;
    code?: string | null;
    wake?: boolean;
    /** Found before the transaction (`hand_off`'s `gif`); only with the message itself, never with `wake`. */
    gif?: GifMedia | null;
    /** The report in parts (`hand_off`'s `report`), on the message or the notice as `meta.routineReport`. */
    report?: RoutineReportParts | null;
    /** Structured 1-click action proposals (`hand_off`'s `proposals`), kept as `meta.proactiveProposals`. */
    proposals?: RoutineProposal[];
    /** Conversation block artifacts created for `proposals`, attached to `meta.artifacts`. */
    proposalArtifacts?: { id: string; version: number; title: string }[];
  },
): Promise<{ message: Message; runs: AgentRun[]; added?: true } | null> {
  const { run, brief } = input;
  // Its final text delivered for it (`auto_report`) never went through the Tool Gateway: no credential in it.
  const body = maskCredentials(input.text);
  // The apps show the card first. It and the full report must point to the same files.
  const parts = input.report;
  const fix = await resolveOwnFileLinks(
    tx,
    run.orgId,
    parts ? [body, ...parts.checked, ...parts.missing, ...parts.next, parts.blocked, parts.headline].join("\n") : body,
  );
  const text = fix(body);
  const report = parts && {
    ...parts,
    checked: parts.checked.map(fix),
    missing: parts.missing.map(fix),
    next: parts.next.map(fix),
    ...(parts.blocked ? { blocked: fix(parts.blocked) } : {}),
    ...(parts.headline ? { headline: fix(parts.headline) } : {}),
  };
  const [open] = await tx
    .update(routineRuns)
    .set({ status: "reported", summary: text.slice(0, 4000), code: input.code ?? null })
    .where(
      and(
        eq(routineRuns.id, brief.routineRunId),
        eq(routineRuns.orgId, run.orgId),
        inArray(routineRuns.status, ["queued", "starting", "started"]),
        isNull(routineRuns.finishedAt),
      ),
    )
    .returning({ id: routineRuns.id });
  if (!open) return null;
  const relays = await runReadOutsideById(tx, run.orgId, run.id);
  // A routine's report is what its people read of the run: it says which pages hid instructions from it.
  const hidden = await hiddenHostsOfRun(tx, run.orgId, run.id);
  const hiding = hidden.length > 0 ? { hiddenInstructions: hidden } : {};
  if (!input.wake) {
    // Agents and people it names outside that conversation: its mention reaches nobody, and the tool's result says so.
    const unreached = await unreachedAgents(tx, {
      orgId: run.orgId,
      channelId: brief.deliverTo.channelId,
      authorAgentId: run.agentId,
      body: text,
      handedTo: run.id,
    });
    const missed = await unreachedPeople(tx, { orgId: run.orgId, channelId: brief.deliverTo.channelId, body: text });
    // Its saved files come with it, as a reply's do: no other card of the run reaches the people.
    const files = await filesOfRun(tx, run.orgId, run.id, brief.deliverTo.channelId);
    const attached = [...files, ...(input.proposalArtifacts ?? [])];
    // Said again in the same place the same day: added to its post of today, which notifies nobody and counts as
    // nothing unread (a routine's repeats were most of a busy channel's noise). One that mentions someone, carries a
    // GIF, or carries structured proposals/report is a message of its own.
    const today =
      input.gif || input.proposals?.length || report || parseMentionHandles(text).length > 0
        ? null
        : await postOfToday(tx, { orgId: run.orgId, agentId: run.agentId, brief, adding: text.length });
    if (today) {
      const before = Array.isArray(today.meta.artifacts) ? (today.meta.artifacts as { id: string }[]) : [];
      const artifacts = [...before, ...attached.filter((f) => !before.some((b) => b.id === f.id))];
      const [message] = await tx
        .update(messages)
        .set({
          body: `${today.body}\n\n${text.trim()}`,
          meta: {
            ...today.meta,
            ...(artifacts.length > 0 ? { artifacts } : {}),
            ...(relays ? { readOutside: true } : {}),
          },
          editedAt: new Date(),
        })
        .where(and(eq(messages.orgId, run.orgId), eq(messages.id, today.id), eq(messages.createdAt, today.createdAt)))
        .returning();
      if (message) {
        await enqueueIndex(tx, { orgId: run.orgId, kind: "message", sourceId: message.id });
        await tx.update(routineRuns).set({ messageId: message.id }).where(eq(routineRuns.id, brief.routineRunId));
        // What this run's text names out of reach, for the tool's result (not what earlier runs named).
        return {
          message: {
            ...message,
            meta: { ...message.meta, unreachedAgents: unreached, unreachedPeople: missed },
          },
          runs: [],
          added: true,
        };
      }
    }
    // A routine that ran without the house's material says so on its report, as a reply does (doug-0136).
    const [reporting] = await tx
      .select({ id: schema.agents.id, orgId: schema.agents.orgId, houseTemplate: schema.agents.houseTemplate })
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, run.orgId), eq(schema.agents.id, run.agentId)));
    const withoutHouse = reporting
      ? await houseAwayMark(tx, reporting, brief.deliverTo.channelId, brief.deliverTo.threadId ?? null)
      : {};
    const message = await insertMessage(tx, {
      orgId: run.orgId,
      channelId: brief.deliverTo.channelId,
      threadId: brief.deliverTo.threadId ?? undefined,
      // Nobody is behind it (authority.ts) and it wakes nobody: a root at hop 0, like a reminder.
      author: { type: "agent", agentId: run.agentId, runId: null, hop: 0, stretchId: null },
      body: text,
      meta: {
        routine: { id: brief.routineId, name: brief.name, runId: brief.routineRunId },
        ...(report ? { routineReport: report } : {}),
        ...(input.proposals?.length ? { proactiveProposals: input.proposals } : {}),
        // Kept as `send_gif` keeps it: no URL, and its title never reaches the model (ADR 0091 §6).
        ...(input.gif ? { media: input.gif } : {}),
        ...(attached.length > 0 ? { artifacts: attached } : {}),
        ...(unreached.length > 0 ? { unreachedAgents: unreached } : {}),
        ...(missed.length > 0 ? { unreachedPeople: missed } : {}),
        ...(relays ? { readOutside: true } : {}),
        ...hiding,
        ...withoutHouse,
      },
    });
    await tx.update(routineRuns).set({ messageId: message.id }).where(eq(routineRuns.id, brief.routineRunId));
    return { message, runs: [] };
  }
  return deliverNotice(tx, {
    orgId: run.orgId,
    agentId: run.agentId,
    channelId: brief.deliverTo.channelId,
    threadId: brief.deliverTo.threadId,
    // Nobody is behind it (authority.ts): the run it wakes answers at hop 1, in a stretch of its own.
    hop: 0,
    stretchId: null,
    readOutside: relays,
    ...(report || hidden.length > 0 ? { meta: { ...(report ? { routineReport: report } : {}), ...hiding } } : {}),
    notice: {
      kind: "routine_handoff",
      text,
      from: brief.name ? `Routine «${brief.name}»` : "Routine",
      refs: {
        runId: run.id,
        routineId: brief.routineId,
        routineRunId: brief.routineRunId,
        routineName: brief.name,
        report: brief.report,
      },
    },
  });
}

/**
 * Ends the routine run `skipped` with why its report couldn't be delivered (while still open). Returns whether the run
 * had finished its own routine, so its people still have to hear that it stopped (`tellRoutineFinished`).
 */
async function blockRoutineRun(tx: Executor, brief: RoutineBrief, orgId: string, code: HandOffBlock) {
  const [before] = await tx
    .select({ status: routineRuns.status, code: routineRuns.code })
    .from(routineRuns)
    .where(and(eq(routineRuns.id, brief.routineRunId), eq(routineRuns.orgId, orgId)))
    .for("update");
  await tx
    .update(routineRuns)
    .set({ status: "skipped", code, finishedAt: new Date() })
    .where(
      and(
        eq(routineRuns.id, brief.routineRunId),
        eq(routineRuns.orgId, orgId),
        inArray(routineRuns.status, ["queued", "starting", "started"]),
      ),
    );
  return endedItsRoutine(before);
}

const BLOCKED: Record<HandOffBlock | "stopped", string> = {
  deleted: "the routine was deleted",
  paused: "the routine was paused",
  creator_no_access: "the routine's creator can no longer post where it reports",
  handoff_blocked: "this run has no routine to report to",
  stopped: "this run was stopped or replaced, and nobody hears it",
};

/** What the resourcefulness checks need (ADR 0109): a routine's report and a question to a person. */
export interface ResourcefulDeps {
  /** Judges the call before it goes out; none: every call goes. */
  judge?: Judge | null;
  /** The run's tools as it sees them (the gateway's `list`), for the means a held call is reminded of. */
  tools?: () => { list(ctx: ToolContext): Promise<ToolDefinition[]> } | undefined;
  /**
   * Whether conduct checks (`holdUntried` and `ask_check` findable/none) run (docs/adr/doug-0098-agent-communication-policy.md).
   * Default `true`; when `false`, `repeatedAsk`, `saysNeedsNothing` and the secret-in-chat guard still run.
   */
  conductJudges?: boolean;
}

export interface HandOffDeps extends ResourcefulDeps {
  pubsub?: PubSub;
  /** `hand_off`'s GIF (`createAgentGifPoster`); absent: it has no `gif`. */
  gif?: AgentGifPoster;
  /** Stores conversation block artifacts for `hand_off`'s `proposals`; absent: in-memory fallback. */
  artifacts?: ArtifactDeps;
}

const fallbackBlobStore = createMemoryBlobStore();

function artifactDepsOf(deps: HandOffDeps, db: Database): ArtifactDeps {
  if (deps.artifacts) return deps.artifacts;
  return {
    db,
    pubsub: deps.pubsub,
    blobs: {
      forOrg: async () => ({ storageConfigId: null, prefix: "", store: fallbackBlobStore }),
      forConfig: async () => fallbackBlobStore,
    },
  };
}

function proposalBlockSpec(proposal: RoutineProposal): {
  spec: { parts: Record<string, unknown>[] };
  kind: "propose_calendar_event" | "propose_draft_message" | "propose_move_kanban_card" | "propose_create_task";
  payload: Record<string, unknown>;
} {
  const parts: Record<string, unknown>[] = [{ type: "heading", text: proposal.title }];
  if (proposal.summary) parts.push({ type: "text", text: proposal.summary });
  let approveLabel = "Aprovar";
  let approvedNote = "Proposta aprovada.";
  let kind: "propose_calendar_event" | "propose_draft_message" | "propose_move_kanban_card" | "propose_create_task";
  let payload: Record<string, unknown>;

  if (proposal.kind === "calendar_event") {
    approveLabel = "Aprovar evento";
    approvedNote = "Evento confirmado na agenda.";
    kind = "propose_calendar_event";
    const items: { label: string; value: string }[] = [{ label: "Início", value: proposal.startAt }];
    if (proposal.endAt) items.push({ label: "Fim", value: proposal.endAt });
    parts.push({ type: "fields", items });
    payload = {
      title: proposal.title,
      startAt: proposal.startAt,
      ...(proposal.endAt ? { endAt: proposal.endAt } : {}),
      ...(proposal.description ? { description: proposal.description } : {}),
    };
  } else if (proposal.kind === "draft_message") {
    approveLabel = "Aprovar envio";
    approvedNote = "Aprovação enviada para o agente.";
    kind = "propose_draft_message";
    const items: { label: string; value: string }[] = [
      { label: "Canal", value: proposal.channel === "whatsapp" ? "WhatsApp" : "E-mail" },
      { label: "Para", value: proposal.to },
    ];
    if (proposal.subject) items.push({ label: "Assunto", value: proposal.subject });
    parts.push({ type: "fields", items });
    parts.push({ type: "copy", label: "Rascunho", text: proposal.body });
    const askText =
      proposal.channel === "whatsapp"
        ? `Pode enviar a mensagem de WhatsApp para ${proposal.to}${proposal.chatId ? ` (chat ${proposal.chatId})` : ""}:\n\n${proposal.body}`
        : `Pode enviar o e-mail para ${proposal.to}${proposal.subject ? ` com assunto "${proposal.subject}"` : ""}:\n\n${proposal.body}`;
    payload = {
      channel: proposal.channel,
      to: proposal.to,
      ...(proposal.subject ? { subject: proposal.subject } : {}),
      body: proposal.body,
      ...(proposal.accountId ? { accountId: proposal.accountId } : {}),
      ...(proposal.chatId ? { chatId: proposal.chatId } : {}),
      text: askText,
    };
  } else if (proposal.kind === "move_kanban_card") {
    approveLabel = "Mover card";
    approvedNote = "Card movido no quadro.";
    kind = "propose_move_kanban_card";
    payload = {
      cardId: proposal.cardId,
      toListId: proposal.toListId,
      ...(proposal.boardId ? { boardId: proposal.boardId } : {}),
    };
  } else {
    approveLabel = "Criar tarefa";
    approvedNote = "Tarefa criada.";
    kind = "propose_create_task";
    const items: { label: string; value: string }[] = [];
    if (proposal.priority) items.push({ label: "Prioridade", value: proposal.priority });
    if (proposal.dueDate) items.push({ label: "Prazo", value: proposal.dueDate });
    if (items.length > 0) parts.push({ type: "fields", items });
    payload = {
      title: proposal.title,
      ...(proposal.description ? { description: proposal.description } : {}),
      ...(proposal.dueDate ? { dueDate: proposal.dueDate } : {}),
      ...(proposal.priority ? { priority: proposal.priority } : {}),
      ...(proposal.assigneeId ? { assigneeId: proposal.assigneeId } : {}),
      ...(proposal.assigneeType ? { assigneeType: proposal.assigneeType } : {}),
    };
  }

  parts.push(
    {
      type: "actions",
      align: "start",
      when: "!_acted.approve && !_acted.dismiss",
      buttons: [
        { label: approveLabel, act: "approve", primary: true },
        { label: "Agora não", act: "dismiss" },
      ],
    },
    { type: "note", when: "_acted.approve", text: approvedNote },
    { type: "note", when: "_acted.dismiss", text: "Dispensado." },
  );
  return { spec: { parts }, kind, payload };
}

async function buildProposalArtifacts(
  deps: HandOffDeps,
  ctx: ToolContext,
  proposals: RoutineProposal[],
): Promise<{ id: string; version: number; title: string }[]> {
  if (proposals.length === 0) return [];
  const brief = await routineBriefOfRun(ctx.db, ctx);
  if (!brief) return [];
  const block = await routineDeliveryBlock(ctx.db, brief);
  if (block) return [];
  const [routine] = await ctx.db
    .select({ creator: routines.createdByUserId })
    .from(routines)
    .where(eq(routines.id, brief.routineId));
  const forUserId = routine?.creator ?? null;
  const artDeps = artifactDepsOf(deps, ctx.db);
  const actor = {
    type: "agent" as const,
    agentId: ctx.agentId,
    channelId: brief.deliverTo.channelId,
    threadId: brief.deliverTo.threadId ?? null,
    runId: ctx.runId,
  };
  const out: { id: string; version: number; title: string }[] = [];
  for (const proposal of proposals) {
    const built = proposalBlockSpec(proposal);
    const a = await createConversationArtifact(artDeps, actor, ctx.orgId, {
      title: proposal.title,
      content: { kind: "block", spec: parseBlockSpec(built.spec) },
    });
    await ctx.db.insert(blockActions).values([
      {
        orgId: ctx.orgId,
        artifactId: a.id,
        act: "approve",
        kind: built.kind,
        payload: built.payload,
        forUserId,
      },
      {
        orgId: ctx.orgId,
        artifactId: a.id,
        act: "dismiss",
        kind: "dismiss_proposal",
        payload: {},
        forUserId,
      },
    ]);
    out.push({ id: a.id, version: a.version, title: a.title });
  }
  return out;
}

/** `hand_off`'s GIF (ADR 0091 addendum 2026-11-09), listed only when the agent may send one. */
const GIF_PROPERTY = {
  type: "string",
  maxLength: 100,
  description: 'What the GIF shows, in English, 1 to 6 words (e.g. "good morning coffee").',
} as const;
const GIF_HELP =
  ' `gif` posts a GIF in the same message, under the text: when the routine asks for one, or the message is a light one (a greeting, a celebration); never with a report of work. Say what it shows as a short search in English (1 to 6 words, e.g. "good morning coffee"), whatever language the message is in. Never paste a link to a GIF site instead. Not with `wake_me`.';

/**
 * The GIF a routine's message goes with, or what to tell the model when none goes: found the way `send_gif` finds
 * one, past the GIFs posted lately where the routine reports (a daily greeting's GIF isn't yesterday's), before
 * anything is posted, so a failed search posts nothing. Null: the run has no routine (the delivery says so).
 */
async function handOffGif(
  poster: AgentGifPoster | undefined,
  ctx: ToolContext,
  search: unknown,
): Promise<{ gif: GifMedia | null } | { error: string }> {
  const brief = await routineBriefOfRun(ctx.db, ctx);
  if (!brief) return { gif: null };
  const found = poster
    ? await poster.find(ctx, search, `${ctx.runId}:${HAND_OFF_TOOL}`, brief.deliverTo)
    : { none: "off" as const };
  if ("gif" in found) return found;
  switch (found.none) {
    case "off":
      return { error: "GIFs are off here: hand off the message alone, without `gif`." };
    case "empty":
      return { error: 'Say what the GIF shows in a few English words, e.g. "good morning".' };
    case "down":
      return { error: "GIF search isn't answering right now: try again, or hand off without `gif`." };
    case "not_found":
      return { error: `No GIF found for "${found.query}". Try other words in English, or hand off without \`gif\`.` };
  }
}

/** The rules of this run's calls of `tool` held so far (its `continuation` steps with `held`). */
async function heldRules(db: Executor, run: { id: string; orgId: string }, tool: string) {
  const rows = await db
    .select({ rule: sql<string | null>`${schema.agentRunSteps.data}->'continuation'->>'rule'` })
    .from(schema.agentRunSteps)
    .where(
      and(
        eq(schema.agentRunSteps.orgId, run.orgId),
        eq(schema.agentRunSteps.runId, run.id),
        eq(schema.agentRunSteps.kind, "context"),
        sql`${schema.agentRunSteps.data}->'continuation'->>'held' = ${tool}`,
      ),
    );
  return rows.map((r) => r.rule ?? "");
}

/** How many times this run's report was held as untried (its `continuation` steps with `held`). */
export async function handOffHolds(db: Executor, run: { id: string; orgId: string }) {
  return (await heldRules(db, run, HAND_OFF_TOOL)).length;
}

type RunRow = typeof agentRuns.$inferSelect;
type RunTranscript = { continuation?: { count?: number }; request?: string; harnessTried?: string[] };

/**
 * What the resourcefulness judge reads of a run (ADR 0109): the task (Continuar's request, else the message or the
 * routine's instructions that started it), its general means and every call it tried.
 */
async function runEvidence(deps: ResourcefulDeps, ctx: ToolContext, run: RunRow) {
  // Loaded here: the controller and the team pull in most of the engine, which imports this file.
  const [{ triedCalls }, { teammateMeans }] = await Promise.all([import("./continuation"), import("./team")]);
  const t = (run.transcript ?? {}) as RunTranscript;
  const listed = await deps
    .tools?.()
    ?.list(ctx)
    .catch(() => []);
  const names = new Set((listed ?? []).map((x) => x.name));
  // The right hand's turn (and an app-started run's, ADR 0252) is locked (`RIGHT_HAND_TURN`): a nudge toward shell
  // or files would get it killed.
  const own =
    ctx.bridge &&
    !(await isRightHandId(ctx.db, ctx.orgId, ctx.agentId)) &&
    !fromApp(await runAuthority(ctx.db, run).catch(() => null))
      ? ["your computer's own tools: shell and files"]
      : [];
  const teammates = reachesTeammates(names) ? await teammateMeans(ctx).catch(() => []) : [];
  const means = [...turnMeans(names, teammates), ...own];
  const tried = await triedCalls(ctx.db, run, t.harnessTried);
  const [trigger] = t.request
    ? []
    : await ctx.db
        .select({ body: schema.messages.body })
        .from(schema.messages)
        .where(and(eq(schema.messages.orgId, run.orgId), eq(schema.messages.id, run.triggerMessageId)));
  return { request: t.request || (trigger?.body ?? ""), means, tried, names };
}

/**
 * A routine's report that says it couldn't while the run still had ways to try (ADR 0109): held once, before
 * anything posts (never inside the delivery's transaction), and the nudge is the tool's answer. It uses one of the
 * run's extra turns (`CONTINUE.routineMaxPerRun`, shared with the turn-end controller), and only one hold, so the
 * next report always posts.
 * Null: post it.
 */
async function holdUntried(deps: HandOffDeps, ctx: ToolContext, text: string): Promise<string | null> {
  if (!deps.judge || deps.conductJudges === false) return null;
  const { CONTINUE, continuationVerdict, untriedNudge } = await import("./continuation");
  const [run] = await ctx.db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.id, ctx.runId), eq(agentRuns.orgId, ctx.orgId)));
  if (!run?.background || run.status !== "running") return null;
  const t = (run.transcript ?? {}) as RunTranscript;
  const holds = await handOffHolds(ctx.db, run);
  const used = Math.max(t.continuation?.count ?? 0, holds);
  // Held once at most, even with turns left under the progress-gated ceiling (ADR 0097 addendum 2026-11-20): a
  // report is the routine's last act, and a second hold would leave it with nothing posted.
  if (holds > 0 || used >= CONTINUE.routineMaxPerRun) return null;
  const { request, means, tried } = await runEvidence(deps, ctx, run);
  const goal = goalOf((t as { goal?: unknown }).goal);
  const verdict = await continuationVerdict(deps.judge, {
    orgId: ctx.orgId,
    agentId: ctx.agentId,
    runId: ctx.runId,
    request,
    reply: text,
    means,
    tried,
    // The goal it set as the row last saved it (docs/adr/doug-0042-goal-of-the-work.md).
    ...(goal ? { goal } : {}),
    runKind: "routine",
  }).catch(() => "done" as const);
  if (verdict !== "untried") return null;
  await addRunStep(ctx.db, run, "context", {
    continuation: { outcome: "continue", rule: "untried", verdict, held: HAND_OFF_TOOL, count: used + 1 },
    nudged: "untried",
  });
  return `Not posted yet. ${untriedNudge(means, tried)} Then call hand_off again: that one posts.`;
}

/**
 * What a question to a person asks for (`askVerdict`): something the run could find, a secret, a person's own, or
 * nothing it needs to go on (`none`: a status note or an optional offer).
 */
export type AskVerdict = "findable" | "secret" | "person" | "none";

/**
 * Says it needs nothing, with no question and no "nothing but your ok" in it: a card over this keeps a person from
 * nothing. The judge reads that in any language; this list holds when it fails, when there is none, and when it calls
 * the note a person's to answer.
 * ponytail: the common wordings of pt, en, es, fr, de and it; other languages rest on the judge alone.
 */
const SAYS_NEEDS_NOTHING =
  /(?:n[ãa]o preciso de (?:mais )?nada|i (?:don'?t|do not) need anything|i need nothing|no necesito (?:nada|más nada)|je n'ai besoin de rien|ich brauche (?:gerade |jetzt |momentan )?nichts|non ho bisogno di nulla)(?![^.!\n]*[\s,](?:al[ée]m|exceto|salvo|s[óo]|apenas|but|except|besides|other than|just|only|excepto|s[óo]lo|m[áa]s|sauf|seulement|d'autre|au(?:ß|ss)er|nur|tranne|oltre)[\s,])/i;

export const saysNeedsNothing = (text: string) => !/[?？]/.test(text) && SAYS_NEEDS_NOTHING.test(text);

/**
 * One judge call on an `ask_user` question (kind `ask_check`, recorded like every judgment): `secret` at p ≥ 0.5
 * and at least the others, then `none` and `findable` the same way, otherwise `person`. A needless hold costs
 * one more call of the agent; a findable question asked, or one that asks nothing, costs the person a wait.
 */
export async function askVerdict(
  judge: Judge,
  input: {
    orgId: string;
    agentId: string;
    runId: string;
    question: string;
    request: string;
    means: string[];
    tried: string[];
    /** What the agent already wrote in this turn, before asking. */
    reply?: string;
  },
): Promise<AskVerdict> {
  const answers = await judge.ask({
    orgId: input.orgId,
    agentId: input.agentId,
    runId: input.runId,
    kind: "ask_check",
    state: {
      question: cutText(input.question, 1000),
      request: cutText(input.request, 2000),
      ...(input.reply ? { reply: cutText(input.reply, 2000) } : {}),
      means: input.means,
      tried: input.tried.slice(-20).map(neutralizeUntrusted),
    },
    questions: {
      verdict: {
        type: "choice",
        instructions:
          "An AI agent in a team chat was asked `request` and now wants to ask a person `question`, then wait for the answer. `reply`, when given: what it already wrote to them in this turn. `means`: the general ways it has (web search, browser, terminal, tool directory, teammates). `tried`: each tool call it made in this run, with its argument and outcome. What does the question ask for?",
        criteria: {
          findable:
            "Information the agent could find itself with `means` and hasn't really looked for in `tried`: an API's address or endpoints, a product's or a service's docs, what a name or a term the person used refers to (search the workspace and the web first), a public fact, something written in the workspace's messages or files.",
          secret: "A secret typed into the chat: a password, an API key, a token, a code, a private key.",
          person:
            "Something only a person can give that the agent needs to go on: a decision, a preference or a priority, an approval, a payment, an access or a sign-in, a test only they can run; or a request so ambiguous that what they meant can't be found anywhere; or `tried` already shows it searched where the answer would be.",
          none: "Nothing the agent needs to go on: `question` is a status note or an update that needs no answer, says it needs nothing from them, or only offers optional extra work the request doesn't need ('only if you want…', 'I can also…'); or `reply` already settles the request and `question` merely offers more. A way to do the request itself, or the step it needs from them (a sign-in, a QR code, their consent to their own account), is never this, however it is worded. A note that describes something it still needs from them to finish the request (an access, a decision, a test) is not this, even when it asks no question.",
        },
      },
    },
  });
  const a = answers.verdict;
  const p = (k: AskVerdict) => a?.probabilities?.[k] ?? (a?.choice === k ? 1 : 0);
  const wins = (k: AskVerdict) =>
    p(k) >= 0.5 && (["secret", "none", "findable", "person"] as const).every((o) => p(k) >= p(o));
  if (wins("secret")) return "secret";
  if (wins("none")) return "none";
  if (wins("findable")) return "findable";
  return saysNeedsNothing(input.question) ? "none" : "person";
}

/** A question naming a secret, read when the judge fails: a missed one would be typed into the chat in plain text. */
const NAMES_SECRET =
  /\b(api[ _-]?keys?|chaves?|tokens?|senhas?|passwords?|secrets?|segredos?|credenciais|credentials?)\b/i;

/** What the run reads when its question asks the person for nothing it needs (`none`). */
export const ASKS_NOTHING =
  "Not asked: this asks the person for nothing you need to go on. Say it in your reply instead, as a plain offer if it is one, and end your turn: nobody waits on it.";

/** How many of a run's last questions a new one is compared with. */
const RECENT_QUESTIONS = 5;

/**
 * What the run reads when a question is the same as, or nearly the same as, one it already asked (a withdrawn one may
 * come back): what came of the first, instead of a second card. Null: not asked yet.
 */
export async function repeatedAsk(db: Executor, run: { id: string; orgId: string }, text: string) {
  const asked = await db
    .select()
    .from(schema.agentQuestions)
    .where(
      and(
        eq(schema.agentQuestions.orgId, run.orgId),
        eq(schema.agentQuestions.runId, run.id),
        ne(schema.agentQuestions.status, "canceled"),
      ),
    )
    .orderBy(desc(schema.agentQuestions.createdAt))
    .limit(RECENT_QUESTIONS);
  const same = asked.find((q) => sameSentence(q.text, text));
  if (!same) return null;
  if (same.status === "open") return "Not asked: you already asked this and it is still open. Wait for the answer.";
  // Loaded here, as `questions.ts` loads this file.
  const { questionResult } = await import("./questions");
  return `Not asked: you already asked this in this run. ${questionResult(same).content}`;
}

/**
 * What a model brain wrote in this turn before its tool calls: its `model_call` step is saved before they run. A
 * computer brain's turn saves that step only when it ends, so the latest one is an earlier turn's.
 */
async function turnNarration(ctx: ToolContext) {
  if (ctx.bridge) return "";
  const [step] = await ctx.db
    .select({ narration: sql<string | null>`${schema.agentRunSteps.data}->>'narration'` })
    .from(schema.agentRunSteps)
    .where(
      and(
        eq(schema.agentRunSteps.orgId, ctx.orgId),
        eq(schema.agentRunSteps.runId, ctx.runId),
        eq(schema.agentRunSteps.kind, "model_call"),
      ),
    )
    .orderBy(sql`${schema.agentRunSteps.seq} desc`)
    .limit(1);
  return step?.narration ?? "";
}

/** What the run reads when it asked a person for a secret in a chat question. */
const SECRET_IN_CHAT = "Not asked: a secret typed in the chat stays in the conversation in plain text.";

/**
 * An `ask_user` question goes through the same resourcefulness check as giving up (ADR 0109 addendum): a question for
 * something the run could find with its means is held once (the tool answers with its means and what it tried, and
 * the next findable question is asked), a secret asked as a chat question is refused every time and turned to
 * `request_secret` (on a judge error, a question naming a secret is refused too), and one that asks the person for
 * nothing the run needs (a status note, an optional offer) is refused every time, so the run never waits on it (on a
 * judge error it is asked, unless it says so itself). One it already asked is refused before any of this. Null: ask it.
 */
export async function holdAsk(deps: ResourcefulDeps, ctx: ToolContext, question: string): Promise<string | null> {
  const repeated = await repeatedAsk(ctx.db, { id: ctx.runId, orgId: ctx.orgId }, question);
  if (repeated) return repeated;
  if (asksNothingReal(question)) return ASKS_NOTHING_REAL;
  if (await toldNotToAsk(ctx.db, ctx.orgId, ctx.triggerMessageId)) return TOLD_NOT_TO_ASK;
  if (deps.conductJudges === false) {
    if (saysNeedsNothing(question)) return ASKS_NOTHING;
    if (!NAMES_SECRET.test(question)) return null;
    const [run] = await ctx.db
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.id, ctx.runId), eq(agentRuns.orgId, ctx.orgId)));
    if (run?.status !== "running") return null;
    const [{ request, means, tried, names }, reply] = await Promise.all([
      runEvidence(deps, ctx, run),
      turnNarration(ctx),
    ]);
    const verdict: AskVerdict = deps.judge
      ? await askVerdict(deps.judge, {
          orgId: ctx.orgId,
          agentId: ctx.agentId,
          runId: ctx.runId,
          question,
          request,
          means,
          tried,
          reply,
        }).catch((): AskVerdict => "secret")
      : "secret";
    if (verdict !== "secret") return null;
    const held = await heldRules(ctx.db, run, "ask_user");
    await addRunStep(ctx.db, run, "context", {
      continuation: { outcome: "continue", rule: "secret", held: "ask_user", count: held.length + 1 },
    });
    return names.has(REQUEST_SECRET_TOOL)
      ? `${SECRET_IN_CHAT} ${names.has("vault_list") ? "Check `vault_list` first in case it is already saved in the Vault; if not, ask for it with request_secret: the person types it into a secure card." : "Ask for it with request_secret: the person types it into a secure card."} Find everything else yourself first.`
      : `${SECRET_IN_CHAT} You have no secure way to receive it here: say which key you need and where it is set up, without asking for it in the chat.`;
  }
  if (!deps.judge) return saysNeedsNothing(question) ? ASKS_NOTHING : null;
  const { findableNudge } = await import("./continuation");
  const [run] = await ctx.db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.id, ctx.runId), eq(agentRuns.orgId, ctx.orgId)));
  if (run?.status !== "running") return null;
  const held = await heldRules(ctx.db, run, "ask_user");
  const [{ request, means, tried, names }, reply] = await Promise.all([
    runEvidence(deps, ctx, run),
    turnNarration(ctx),
  ]);
  const verdict = await askVerdict(deps.judge, {
    orgId: ctx.orgId,
    agentId: ctx.agentId,
    runId: ctx.runId,
    question,
    request,
    means,
    tried,
    reply,
  }).catch((): AskVerdict => (NAMES_SECRET.test(question) ? "secret" : saysNeedsNothing(question) ? "none" : "person"));
  if (verdict === "person" || (verdict === "findable" && held.includes("findable"))) return null;
  await addRunStep(ctx.db, run, "context", {
    continuation: { outcome: "continue", rule: verdict, held: "ask_user", count: held.length + 1 },
    ...(verdict === "findable" ? { nudged: "untried" } : {}),
  });
  if (verdict === "findable") return findableNudge(means, tried);
  if (verdict === "none") return ASKS_NOTHING;
  return names.has(REQUEST_SECRET_TOOL)
    ? `${SECRET_IN_CHAT} ${names.has("vault_list") ? "Check `vault_list` first in case it is already saved in the Vault; if not, ask for it with request_secret: the person types it into a secure card." : "Ask for it with request_secret: the person types it into a secure card."} Find everything else yourself first.`
    : `${SECRET_IN_CHAT} You have no secure way to receive it here: say which key you need and where it is set up, without asking for it in the chat.`;
}

/** The alerts as plain lines: the tool's detail, what the conduct check reads and the run's record. */
function alertsDetail(input: unknown): string {
  const parsed = routineAlertsOf(input);
  const alerts = "alerts" in parsed ? (parsed.alerts ?? []) : [];
  if (alerts.length === 0) return Array.isArray(input) ? "Nothing needs a person now." : "";
  return alerts.map((a) => `- ${a.title}${a.text ? `: ${a.text}` : ""}`).join("\n");
}

/** What became of the alerts, for the tool's result. */
function alertsNote(alerts: RoutineAlert[] | undefined, filed: { raised: number; resolved: number } | null): string {
  if (alerts === undefined) return "";
  if (!filed) return "The alerts couldn't be filed now: say what needs a person in your record.";
  const open = alerts.length;
  const said = open === 0 ? "Nothing needs a person now" : `${open} alert${open === 1 ? "" : "s"} open on their Início`;
  return `${said}${filed.resolved > 0 ? `, ${filed.resolved} resolved` : ""}.`;
}

/**
 * A run that handed off only alerts (doug-0165): reported, with them as its summary, and nothing posted. Null when
 * the run was no longer open.
 */
async function reportRoutineRunQuietly(tx: Executor, brief: RoutineBrief, orgId: string, summary: string) {
  const [open] = await tx
    .update(routineRuns)
    .set({ status: "reported", summary: maskCredentials(summary).slice(0, 4000) })
    .where(
      and(
        eq(routineRuns.id, brief.routineRunId),
        eq(routineRuns.orgId, orgId),
        inArray(routineRuns.status, ["queued", "starting", "started"]),
        isNull(routineRuns.finishedAt),
      ),
    )
    .returning({ id: routineRuns.id });
  return open ?? null;
}

/**
 * The built-in `hand_off`, offered only to background runs (a routine's, `ctx.background`): the
 * one way such a run speaks. Its message is posted where the routine reports, or with `wake_me`
 * becomes a `routine_handoff` notice there (`deliverRoutineReport`), at once and once per run (a second call is refused),
 * after checking the routine may still speak there (`routineDeliveryBlock`); when it can't, the
 * routine run is skipped with the reason and the model is told to finish. Where the agent may send GIFs
 * (`AgentGifPoster.offered`), it takes `gif`: the message goes with a GIF (ADR 0091 addendum 2026-11-09).
 */
export function createHandOffToolSource(deps: HandOffDeps): ToolSource {
  const tool: ToolDefinition = {
    name: HAND_OFF_TOOL,
    description:
      "Hand off what this routine found, once per run. What needs a person goes in `alerts`: items on their Início, never in the chat. `message` is posted in the conversation as your own message and is rare: only when its instructions ask for a message there (a greeting, a digest, a reminder they asked to get), never for findings, status or what you checked; write the message itself in the people's language, never about this routine or its runs. An agent of that conversation it @mentions wakes and works on it; one outside hears nothing (tell_agent reaches it). `wake_me` only when what you found needs you to act or decide there: `message` is then a note to you (you are woken with it and tell the people yourself), not posted. Without hand_off nothing changes." +
      REPORT_HELP +
      PROPOSALS_HELP,
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        alerts: ALERTS_PROPERTY,
        message: { type: "string", minLength: 1, maxLength: MAX_HAND_OFF },
        wake_me: { type: "boolean" },
        report: REPORT_PROPERTY,
        proposals: PROPOSALS_PROPERTY,
      },
      additionalProperties: false,
    },
    describe: (input) => ({
      title:
        input.wake_me === true
          ? "Hand off the report"
          : String(input.message ?? "").trim()
            ? "Post the message"
            : "Update what needs a person",
      detail: String(input.message ?? "") || alertsDetail(input.alerts),
    }),
    async execute(input, ctx) {
      const text = String(input.message ?? "").trim();
      const parsedAlerts = routineAlertsOf(input.alerts);
      if ("error" in parsedAlerts) return { content: parsedAlerts.error, isError: true };
      const alerts = parsedAlerts.alerts;
      if (!text && alerts === undefined)
        return {
          content:
            "Give `alerts`: everything that needs a person now ([] once nothing does). A `message` only when its instructions ask for one in the chat.",
          isError: true,
        };
      const parsedProposals = routineProposals(input.proposals);
      if ("error" in parsedProposals) return { content: parsedProposals.error, isError: true };
      const proposals = parsedProposals.proposals;
      if (!text && (proposals.length > 0 || input.report !== undefined || input.wake_me === true))
        return {
          content:
            "`proposals`, `report` and `wake_me` go with a `message`: hand off `alerts` alone, or add the message.",
          isError: true,
        };
      if (proposals.length > 0 && input.wake_me === true) {
        return {
          content:
            "Action proposals go only with a message posted to people: hand off without `proposals`, or without `wake_me`.",
          isError: true,
        };
      }
      const gifAsked = typeof input.gif === "string" && input.gif.trim() !== "";
      if (gifAsked && input.wake_me === true) {
        return {
          content: "A GIF goes only with a message posted as-is: hand off without `gif`, or without `wake_me`.",
          isError: true,
        };
      }
      const held = await holdUntried(deps, ctx, text || alertsDetail(alerts));
      if (held) return { content: held, data: { held: true } };
      // Searched outside the transaction below: the provider may take seconds, and the run's row stays locked there.
      let gif: GifMedia | null = null;
      if (gifAsked) {
        const found = await handOffGif(deps.gif, ctx, input.gif);
        if ("error" in found) return { content: found.error, isError: true };
        gif = found.gif;
      }
      const proposalArtifacts = proposals.length > 0 ? await buildProposalArtifacts(deps, ctx, proposals) : [];
      const handed = await ctx.db.transaction(async (tx) => {
        // Locked: two calls in one turn hand off once.
        const [run] = await tx
          .select()
          .from(agentRuns)
          .where(and(eq(agentRuns.id, ctx.runId), eq(agentRuns.orgId, ctx.orgId)))
          .for("update");
        if (!run?.background) return { refused: "Only background work (a routine's run) hands off: just reply." };
        if (run.status !== "running") return { refused: `Nothing was delivered: ${BLOCKED.stopped}. Finish now.` };
        const brief = await routineBriefOfRun(tx, run);
        if (!brief) return { refused: `Nothing was delivered: ${BLOCKED.handoff_blocked}. Finish now.` };
        const [already] = await tx
          .select({ id: routineRuns.id })
          .from(routineRuns)
          .where(and(eq(routineRuns.id, brief.routineRunId), eq(routineRuns.status, "reported")));
        if (already) {
          return {
            refused:
              "You already handed off this run's message; it was delivered and can't be changed. Finish now: nothing else is posted.",
          };
        }
        const block = await routineDeliveryBlock(tx, brief);
        if (block) {
          const unheard = (await blockRoutineRun(tx, brief, run.orgId, block))
            ? { orgId: run.orgId, routineId: brief.routineId, routineRunId: brief.routineRunId }
            : null;
          return { refused: `Nothing was delivered: ${BLOCKED[block]}. Finish now: nothing else is posted.`, unheard };
        }
        // Only what needs a person, and nothing in the chat: the run is reported, its record the alerts.
        if (!text) {
          const settled = await reportRoutineRunQuietly(tx, brief, run.orgId, alertsDetail(alerts));
          if (!settled) return { refused: `Nothing was delivered: ${BLOCKED.stopped}. Finish now.` };
          return { quiet: true as const, routineId: brief.routineId };
        }
        const report = routineReportParts(input.report);
        const delivered = await deliverRoutineReport(tx, {
          run,
          brief,
          text,
          wake: input.wake_me === true,
          gif,
          report,
          proposals,
          proposalArtifacts,
        });
        if (!delivered) return { refused: `Nothing was delivered: ${BLOCKED.stopped}. Finish now.` };
        return { delivered, routineId: brief.routineId };
      });
      if ("refused" in handed) {
        if ("unheard" in handed && handed.unheard) {
          await tellRoutineFinished({ db: ctx.db, pubsub: deps.pubsub }, handed.unheard).catch(() => {});
        }
        return { content: handed.refused ?? "", isError: true };
      }
      const { routineId } = handed;
      const filed =
        alerts === undefined
          ? null
          : await notifyRoutineAlerts(
              { db: ctx.db, pubsub: deps.pubsub },
              { orgId: ctx.orgId, routineId, alerts },
            ).catch(() => null);
      const alertNote = alertsNote(alerts, filed);
      if (handed.quiet)
        return {
          content: `${alertNote} Nothing was posted in the chat. Finish your work now and end with a short record of what you checked (it is not posted): plain notes, no title or label.`,
          data: { handedOff: { alerts: alerts?.length ?? 0 } },
        };
      await publishDelivery(deps.pubsub, handed.delivered);
      const { unreachedAgents: agents, unreachedPeople: people } = handed.delivered.message.meta;
      const note = unreachedNote(stringsOf(agents), "that conversation", false, stringsOf(people), true);
      return {
        content:
          (input.wake_me === true
            ? "Handed off: you will tell the people in the conversation. Finish your work now and end with a short record of what you checked: plain notes, no title or label. Nothing else is posted."
            : `Posted${gif ? " with a GIF" : ""}.${note ? ` ${note}` : ""} Finish your work now and end with a short record of what you checked (it is not posted): plain notes, no title or label. Nothing else is posted.`) +
          (alertNote ? ` ${alertNote}` : ""),
        data: { handedOff: { messageId: handed.delivered.message.id } },
      };
    },
  };
  // The same tool with `gif` where the agent may send one; the call checks again.
  const withGif: ToolDefinition = {
    ...tool,
    description: `${tool.description}${GIF_HELP}`,
    inputSchema: {
      ...tool.inputSchema,
      properties: { ...(tool.inputSchema.properties as Record<string, unknown>), gif: GIF_PROPERTY },
    },
  };
  return {
    name: "hand_off",
    tools: async (ctx) => {
      if (!ctx.background) return [];
      const gif = ctx.runId && deps.gif ? await deps.gif.offered(ctx) : false;
      return [gif ? withGif : tool];
    },
  };
}
