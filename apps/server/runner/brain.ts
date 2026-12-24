import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  type AccountKind,
  type AgentScope,
  BRAIN_LIMITS,
  type BrainEffort,
  type BrainIdleTier,
  type BrainPlanItem,
  type BrainSpeed,
  type BrainSteerReply,
  type BrainSteerRequest,
  type BrainTurnRequest,
  brainIdleTierOf,
  brainPlanItems,
  isAccountId,
  isBrainEffort,
  isContextTokens,
  isRunToolToken,
  type MachineReplies,
  OWN_USAGE_ID,
  PERMISSION_PROMPT_TOOL,
  PERMISSION_WAIT_MS,
  type ProviderFailureCause,
  type ToolNotice,
  type TurnContext,
  type WireBrainEvent,
} from "@talos/adapters/machine-protocol";
import { errorLineOf } from "@talos/adapters/redact";
import {
  claudeCodeModel,
  PLAN_FORBIDDEN_TEXT,
  PLAN_INACTIVE_TEXT,
  type PlanId,
  planForTurn,
  planOf,
} from "@talos/providers/plans";
import {
  ACCOUNT_MISSING_MESSAGE,
  ACCOUNT_SIGNED_OUT,
  type AccountGrant,
  accountEnv,
  accountSettingsEnv,
  accountSignIn,
  handToken,
  TOKEN_FD_ENV,
  TOKEN_STDIO,
  withSignIn,
  yieldRoute,
} from "./accounts";
import {
  BASH_DEFAULT_MS,
  CLAUDE_SILENCE,
  type ClaudeSilence,
  type InFlightTool,
  keepAliveLine,
  STALL_EXIT_WAIT_MS,
  type StallInfo,
  silenceLimit,
  stalledAgainMessage,
  stallLabel,
  stallNote,
  stallWords,
} from "./brain-silence";
import { cachedClaudeAiIds, claudeDisabledToolsFor } from "./cli-mcp";
import { cliSkillsOf, writeSkillsPlugin } from "./cli-skills";
import { coAuthorLines } from "./co-authors";
import { ownBranches } from "./command-gate";
import { DELEGATED_RESULT_CHARS, type DelegatedBridge } from "./delegated-tools";
import { RunnerError } from "./errors";
import { descendantPids, killTree } from "./exec";
import { cliSpawn } from "./executors";
import { HARDENED_GIT_ARGS } from "./git-guard";
import { readJson, writeJson } from "./json-file";
import {
  CHAT_DENIED_TOOLS,
  chatToolsBreach,
  claudeMcpConfig,
  claudePermissionSettings,
  delegatedToolsBreach,
  type McpTaskInfo,
  missionBranchPrefix,
  newMcpToken,
  redactDeep,
  turnAsks,
} from "./mcp";
import { isInside, resolveForAgent } from "./paths";
import { resetIso } from "./plan-usage";
import { endProcessGroupOnExit, PROVIDER_PROCESS_GROUP } from "./process-group";
import type { Spawn } from "./scope-gate";
import { secretsEnvHash } from "./secrets";
import { type ChildProcess, execFile, spawn } from "./spawn";
import { claudeSessionExists, claudeSessionFile, type TaskSecrets, WRONG_SESSION_FLAG } from "./tasks";
import { WORK_HOLD_LOW_MEM_QUIET_MS, WORK_HOLD_QUIET_MS, WorkHoldTracker } from "./work-hold";

/**
 * Brain turns (protocol 8, ADR 0032): Claude Code thinks for an agent on
 * this machine, one conversational turn at a time.
 *
 * - Each turn runs `claude -p --input-format stream-json --output-format
 *   stream-json --verbose --include-partial-messages`, with `--resume <session>`
 *   (or `--session-id` for a new one), the agent's model (`--fallback-model
 *   sonnet` under opus), the engine's context appended to the system prompt
 *   from a file (no shell, no quoting: the process is spawned with an argv),
 *   our MCP bridge (`--mcp-config`, `--strict-mcp-config` unless the agent
 *   opted into the owner's own servers) and the turn's permission profile
 *   (`brainProfileLaunch`: `--settings`, the permission prompt tool, the deny
 *   list; a `plan` turn reads only, ADR 0053 §3). A background turn
 *   (`keepAlive: false`) leaves no process behind.
 * - The turn's prompt goes in as a stream-json user message on stdin. Output
 *   lines become `WireBrainEvent`s: text deltas (batched every ~50 ms), tool
 *   calls with their results (already executed: our tools through the bridge,
 *   Claude Code's own on the machine), plan usage, plan limits, and a final
 *   `done` or `error`.
 * - Block 5: one process per (agent, session) stays alive between turns
 *   (stdin open), closed after `idleMs` without a turn, at most
 *   `maxProcesses` kept per agent (the least recently used idle one of that
 *   agent's is closed for a new one). With all busy, a turn still gets its
 *   own process (live messages reach it too), and the cap is restored as
 *   turns end, least recently used idle first. A process that holds the agent's work (a task in the
 *   background such as a dev server, or a turn of its own) is never closed as
 *   idle, to make room, or for the cap: closing it would kill that work.
 *   `reclaimIdle` closes one when the computer is short of memory for a turn
 *   (any agent's, the least recently used; the waiting turn's own session
 *   last).
 *   A process that dies while idle is started again (resumed) on the next
 *   turn; one that dies mid-turn is replaced by a one-shot resume of the same
 *   turn. Turns of one session run one at a time (queued).
 * - Silence (`brain-silence.ts`): a turn whose CLI prints nothing for longer
 *   than the phase it is in allows (10 min waiting for the model, a shell
 *   command's own timeout plus 3 min, 15 min while it compacts; never while a
 *   call of ours runs, which the bridge says through `bridgeCall`) is stalled:
 *   the process and its process group are stopped and the same turn goes
 *   again on a one-shot resume, told what hung (`stallNote`), and the turn
 *   says so (`stalled`) unless a result came first. Stalled again there, the
 *   turn ends as `brain_stalled`.
 * - ADR 0041: a turn with an `account` runs with `CLAUDE_CONFIG_DIR` set to
 *   that account's folder (its sessions live there too; a missing folder is
 *   `account_missing`, never another account), and `effort` is `--effort`.
 *   A change of either starts the process again. Where requests go is pinned
 *   in the runner's own `--settings` (`accountSettingsEnv`), which outranks
 *   the project's settings the agent can write. A key account (protocol 20)
 *   thinks through its plan's endpoint: its key in the process env (never in
 *   a file the CLI reads, and redacted from everything sent), its model
 *   aliases mapped to the plan's models, no fallback model. `--model` is the
 *   agent's alias, or one of the plan's models by id (`claudeCodeModel`).
 * - Protocol 15 (live steering): `steer` writes messages into the turn in
 *   progress as stream-json user lines (each with its `uuid`); Claude Code
 *   reads them at its next tool boundary (`priority: "next"`; "now" for an
 *   urgent one where the CLI can move the running tool to the background).
 *   Support is what the CLI's `system/init` `capabilities` say, not its
 *   version (`steerSupport`). A message is read when its `command_lifecycle`
 *   says `started` (`steer_read` at once); the result's `user_message_uuids`
 *   confirm the same (deduplicated). One it hadn't read when the turn ended
 *   starts the CLI's next turn: this request waits for that turn too and the
 *   answers join, so nothing runs unheard.
 * - Work moved to the background mid-turn (an urgent message) goes on after
 *   the turn's `result`, and when it ends Claude Code starts another turn by
 *   itself: the request stays open for it (bounded) and the answers join.
 *   Past the bound the request ends and the process is left draining.
 * - A turn the CLI runs by itself while no request listens (a background task
 *   of the agent's own that ended later, or moved work past the bound): its
 *   output goes nowhere. The next request waits for that turn's `result`
 *   (`STRAY_TURN_WAIT_MS`) and then uses the same process, so the agent's
 *   other background jobs (a dev server, a watcher) live on. Only a turn stuck
 *   past that wait has its process killed (the next one resumes the session).
 * - A sign-in several agents share (`BrainTurnContext.delegated`, `account-brains.ts`): this manager runs in root and
 *   the CLI as the sign-in's own user. Its tools are the agent's worker's (`delegated-tools.ts`), root alone writes its
 *   stdin, and nothing of the agent's is opened here: the worker says what the turn's folder holds.
 */

/** A session's process, by agent and session id: the key `reclaimIdle` spares last. */
export const brainKey = (agentId: string, session: string) => `${agentId}:${session}`;

export const BRAIN_IDLE_MS = 3 * 60_000;
/** Default idle retention per profile when `brainIdleMinutes` is not manually set (`doug-0095` §3). */
export const BRAIN_DEFAULT_IDLE_MS = 10 * 60_000;
export const BRAIN_CODING_IDLE_MS = 45 * 60_000;
export const BRAIN_MAX_PROCESSES = 1;
/**
 * A session's last launch kept for `prewarm` this long after its turn: a person coming back to the conversation
 * within it finds its process started while they type. Past it the launch is forgotten (its sign-in with it). A day:
 * a fifth of the people who came back to an agent's DM did so between 6 and 24 hours later (doug-0095 addendum
 * 2026-12-06).
 */
export const PREWARM_LAUNCH_MS = 24 * 60 * 60_000;
/** Sessions whose last launch is kept for `prewarm` (the least recently used goes first). */
export const PREWARM_LAUNCHES_KEPT = 64;
/** A process started by `prewarm` that no turn took closes after this: the person typed and sent nothing. */
export const PREWARM_UNUSED_MS = 2 * 60_000;
/**
 * How long a session's first system text is kept after its last use: Claude Code's prompt cache lives 1 hour
 * (subscriptions, and `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` on keys), plus a margin.
 */
export const SESSION_SYSTEM_KEEP_MS = 75 * 60_000;
/**
 * Next to a session's kept system text: the CLI compacted it since the conversation block was last sent. The parser's
 * flag dies with the process, and a resume of a kept text is not `opening`.
 */
const compactedMark = (keptSystem: string) => keptSystem.replace(/\.txt$/, ".compacted");
/** `reclaimIdle`: how long it waits for the closed process to exit (its memory is free only then). */
export const RECLAIM_EXIT_MS = 2_000;
/** Text deltas are sent at most this often (batched). */
export const DELTA_FLUSH_MS = 50;
/** A one-shot start that fails this fast with "wrong session flag" is retried once with the other flag. */
const FAST_FAIL_MS = 30_000;
/**
 * Claude Code started without our MCP server (it gave up on it, or it never came up): none of our tools, the
 * `--permission-prompt-tool` included, so the first command that needs a prompt ends the process with "MCP tool
 * mcp__agentes__permission_prompt (passed via --permission-prompt-tool) not found. Available MCP tools: none".
 * Nothing that needed a prompt ran, and the session keeps what did: the turn goes again on a new process, resumed,
 * after `MCP_MISSING_RETRY_MS` (ADR 0032 addendum 2026-11-20).
 */
export const MCP_MISSING = /--permission-prompt-tool\) not found|Available MCP tools: none/;
/** How long a turn that started without our MCP server waits before its new process (the bridge settles). */
export const MCP_MISSING_RETRY_MS = 3_000;
const SESSION_ID = /^[a-fA-F0-9-]{36}$/;
const RUN_ID = /^[a-zA-Z0-9-]{8,64}$/;
const MODEL = /^[A-Za-z0-9._:[\]-]{1,100}$/;
const STDERR_KEEP = 4000;

/**
 * What Claude Code says it can do (`system/init` `capabilities`), as probed on
 * 2026-10-23 (`scripts/probe-claude-steer.ts`; 2.1.175, 2.1.220, 2.1.258,
 * 2.1.259, 2.1.309). Every one of them read a line sent mid-turn at the next
 * tool boundary, but only with `msg_lifecycle_v1` (from 2.1.220; 2.1.175 has
 * no `capabilities` at all) does each line with our `uuid` report
 * `command_lifecycle` `queued` → `started` (the model picked it up: the read)
 * → `completed`. Without it nothing says what was read: not steerable.
 */
export const STEER_CAPABILITY = "msg_lifecycle_v1";
/**
 * `priority: "now"` with a human origin moves the running tool to the
 * background at once and reads the message within a moment (2.1.309). Without
 * it an urgent message is `unsupported` (the engine stops and restarts the turn).
 */
export const STEER_NOW_CAPABILITY = "interrupt_send_now_v1";
/** A result came while steered messages were still queued: how long the CLI's next turn (which reads them) may take to start. */
export const STEER_FOLLOW_UP_MS = 30_000;
/**
 * A result came while work this turn moved to the background still runs: how
 * long the request waits for it to end (and for the turn the CLI then starts
 * by itself). Past it the request ends with what it has and the process is
 * left draining: nothing is killed (the moved work may be a server that never
 * ends); a turn the CLI later runs for it by itself is waited for by the next
 * request (`STRAY_TURN_WAIT_MS`). 10 min: the run shows "working" meanwhile.
 */
export const STEER_BACKGROUND_WAIT_MS = 10 * 60_000;
/**
 * A request found the process in a turn of its own (or one due): how long it
 * waits for that turn's `result` before killing the process and resuming fresh.
 */
export const STRAY_TURN_WAIT_MS = 60_000;
/**
 * Work moved to the background still runs and no turn of its own has begun: how long a request
 * waits for one before going on, on the same process. Never a kill: the work may be a server that
 * never ends (a dev server an urgent message moved aside), and killing the process would kill it.
 */
export const OWN_TURN_DUE_WAIT_MS = 5_000;
/** A worker sends these: what waits for a session's next turn stays bounded. */
const NOTICES_KEPT = 20;
const NOTICE_SESSIONS_KEPT = 1000;

/** The `capabilities` of a `system/init` line (none: an older CLI). */
export const claudeCapabilities = (ev: Record<string, unknown>): string[] =>
  Array.isArray(ev.capabilities) ? ev.capabilities.filter((c): c is string => typeof c === "string").slice(0, 100) : [];

/** What a Claude Code with these capabilities takes mid-turn: messages at all (`next`), and urgent ones (`now`). */
export const steerSupport = (capabilities: readonly string[] | undefined) => {
  const next = capabilities?.includes(STEER_CAPABILITY) === true;
  return { next, now: next && capabilities?.includes(STEER_NOW_CAPABILITY) === true };
};

/** The prefix Claude Code gives our bridge's tools; the engine knows them by their own names. */
const OUR_TOOL_PREFIX = "mcp__agentes__";

// ── Stream parsing ───────────────────────────────────────────────────────────

/**
 * Claude Code says the plan's usage is exhausted (a result text, older and newer wordings: "You've hit your
 * session limit", "…weekly limit", "…Opus limit", "…Sonnet limit", "monthly spend limit").
 */
export const LIMIT_TEXT =
  /usage limit|hit your (?:[\w-]+ )?limit|limit reached|out of extra usage|spend limit|rate limit/i;
/** The server throttling everyone, which it says is no plan limit. */
export const NOT_LIMIT_TEXT = /not your usage limit/i;
/** Claude Code can't authenticate (not logged in, a revoked token, a bad key). */
export const AUTH_TEXT =
  /not logged in|\/login|invalid api key|authentication[_ ]failed|oauth token|(?:invalid|expired|revoked|missing) credentials|credentials (?:are |were |have )?(?:invalid|expired|revoked|missing)/i;

/** The provider's own words that the account or its organization is shut off: never read in the model's prose. */
const DISABLED_TEXT = /\b(?:organization|account) (?:has been|is|was) (?:disabled|suspended|banned)\b/i;
const BILLING_TEXT = /credit balance/i;
const NETWORK_TEXT =
  /\bE(?:CONNRESET|CONNREFUSED|CONNABORTED|TIMEDOUT|NOTFOUND|AI_AGAIN|HOSTUNREACH|NETUNREACH|PIPE)\b|socket hang up|proxy|connection error|fetch failed/i;
/** How Claude Code words a provider's answer in an error text: "API Error: 403 {…}". */
const API_ERROR_STATUS = /\bAPI Error: (\d{3})\b/;

/** Why the provider refused or failed a call (protocol 50), and its HTTP status when the CLI said one. */
export interface ProviderFailure {
  cause?: ProviderFailureCause;
  httpStatus?: number;
}

/**
 * A provider failure from what Claude Code said of it: its `error` word (`api_retry`, an `assistant` error frame),
 * the HTTP status, and the error's own text (never the model's prose). A 403 alone is a refused sign-in: only the
 * provider's words say an account is disabled. `noResponse`: no HTTP answer came at all.
 */
export function providerFailure(f: {
  error?: unknown;
  status?: unknown;
  text?: string;
  noResponse?: boolean;
}): ProviderFailure {
  const text = f.text ?? "";
  const status = typeof f.status === "number" ? f.status : Number(API_ERROR_STATUS.exec(text)?.[1]);
  const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  const http = httpStatus ? { httpStatus } : {};
  const error = typeof f.error === "string" ? f.error : "";
  if (DISABLED_TEXT.test(text)) return { cause: "account_disabled", ...http };
  if (error === "authentication_failed" || error === "oauth_org_not_allowed" || status === 401 || status === 403)
    return { cause: "auth_rejected", ...http };
  if (error === "billing_error" || BILLING_TEXT.test(text)) return { cause: "billing", ...http };
  if (error === "rate_limit" || status === 429) return { cause: "quota", ...http };
  if (error === "server_error" || error === "overloaded" || (httpStatus ?? 0) >= 500)
    return { cause: "provider_transient", ...http };
  if (NETWORK_TEXT.test(text) || (f.noResponse && !httpStatus)) return { cause: "network", ...http };
  return http;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (isObj(b) && b.type === "text" ? str(b.text) : "")).join("\n");
}

/**
 * Claude Code's TodoWrite (`todos: [{content, status, activeForm}]`) as the run's plan (`plan` event): each to-do's
 * words and status, checked as the wire checks them (`brainPlanItems`). Null when it holds none.
 */
export function todoWritePlan(input: unknown): BrainPlanItem[] | null {
  const todos = isObj(input) && Array.isArray(input.todos) ? input.todos : null;
  if (!todos) return null;
  return brainPlanItems(todos.map((t) => (isObj(t) ? { text: str(t.content), status: t.status } : null)));
}

const cutInput = (input: unknown): unknown => {
  try {
    const text = JSON.stringify(input ?? {});
    return text.length <= BRAIN_LIMITS.toolText ? input : { truncated: text.slice(0, BRAIN_LIMITS.toolText) };
  } catch {
    return {};
  }
};

/** The user messages (our `uuid`s) a reply or result says the turn read: the list, else the single field (older CLIs). */
const readUuids = (ev: Record<string, unknown>): string[] => {
  if (Array.isArray(ev.user_message_uuids))
    return ev.user_message_uuids.filter((u): u is string => typeof u === "string");
  return typeof ev.user_message_uuid === "string" ? [ev.user_message_uuid] : [];
};

/** What one line meant for the turn: events to send now, and the turn's end. */
export interface ParsedBrainLine {
  events: WireBrainEvent[];
  final?: WireBrainEvent;
  /** On a result: how many human messages still wait in the CLI's queue (`queued_turn_count`; absent: unknown). */
  queued?: number;
  task?: ParsedTask;
  /** `system` `init`: a turn starts. */
  turnStart?: boolean;
  /** A `rate_limit_event`'s `rate_limit_info` (plan usage, protocol 19), whatever its status. */
  rateLimit?: Record<string, unknown>;
  /** Tool results went back to the model (a tool boundary: queued messages and task notices are read there). */
  boundary?: boolean;
  /** The endpoint refused the sign-in or key, and the CLI is retrying (`api_retry`, 401). */
  authRetry?: boolean;
  /** An `api_retry` said how long the CLI waits before trying again (`retry_delay_ms`): a quiet wait it announced. */
  retryInMs?: number;
  /** Result ended because running tools or streaming were aborted (`aborted_tools` / `aborted_streaming`). */
  abortedTools?: boolean;
  /** Tools that were still in flight when an `aborted_tools` result arrived, so the runner can close their chips. */
  interruptedTools?: Array<{ id: string; name: string; input: unknown }>;
  /**
   * The empty result of a turn the CLI ran for a task's notice (`origin` `task-notification`) with no call to the model:
   * a resumed session says first which background commands the process before it left unfinished.
   */
  emptyNotice?: boolean;
}

/** A task of Claude Code's (`system/task_*`: a Bash command, a subagent…). */
export interface ParsedTask {
  id: string;
  /** `task_started`. */
  started?: boolean;
  /** Runs in the background (started so, or moved there: `task_updated` `is_backgrounded`). */
  backgrounded?: boolean;
  /** Over (`task_notification`, or `task_updated` with a final status). */
  ended?: boolean;
}

const TASK_OVER = new Set(["completed", "failed", "killed", "stopped", "cancelled", "canceled", "error"]);

/** `system/task_started`, `task_updated`, `task_notification` → what changed for the task. */
function taskOf(ev: Record<string, unknown>): ParsedTask | undefined {
  const id = str(ev.task_id);
  if (!id) return undefined;
  if (ev.subtype === "task_started") return { id, started: true, backgrounded: ev.is_backgrounded === true };
  if (ev.subtype === "task_notification") return { id, ended: true };
  if (ev.subtype === "task_updated") {
    const patch = isObj(ev.patch) ? ev.patch : {};
    if (typeof patch.status === "string" && TASK_OVER.has(patch.status)) return { id, ended: true };
    if (patch.is_backgrounded === true) return { id, backgrounded: true };
  }
  return undefined;
}

/**
 * Claude Code's `stream-json` output → `WireBrainEvent`s. One parser per
 * process (the session id persists); `beginTurn` resets what a turn tracks.
 * Only the main conversation counts (`parent_tool_use_id` null): subagents
 * work inside a tool call. Claude Code's own tools (Bash, WebSearch, Read…)
 * become executed `tool_call` events too, by their Claude Code names: the
 * engine keeps them as what the turn tried (`transcript.harnessTried`).
 */
export class ClaudeStreamParser {
  session?: string;
  /** The CLI compacted the conversation (`compact_boundary`) since the last turn that read "# This conversation". */
  compacted = false;
  /** Told at the compaction itself: a runner that dies before the turn ends still knows on its next start. */
  onCompacted?: () => void;
  /** Optional transform applied to raw `tool_result` text before the `toolText` length cut (e.g. Grok byte arrays). */
  formatToolResult?: (text: string, toolName?: string) => string;
  /**
   * Thinks with a coding plan's key: a 403 is the plan refusing this model (switched off there, or the account), for
   * the engine to read (`claude_failed`), never the key refused, which would sign out every agent on that key.
   */
  planKey = false;
  /** The CLI says it is compacting the conversation (`system/status`), until it says otherwise or the boundary. */
  compacting = false;
  /** Blocks of the main conversation's answer that started streaming and haven't ended (`content_block_start`). */
  openBlocks = 0;

  private tools = new Map<string, InFlightTool>();
  private sawDelta = false;
  /** The API message whose text streamed (`message_start`): Claude Code says it in one `assistant` per block. */
  private streamedMessage: string | null = null;
  private limited = false;
  /** A `rate_limit_event` said `rejected`: the plan itself refused, whatever the result's text. */
  private rejected = false;
  private limitSent = false;
  /** The turn used a tool (ours or Claude Code's own): a cut now loses work the API couldn't see. */
  worked = false;
  private resetsAt?: string;
  private authFailed = false;
  /** What the turn's provider errors said last (`api_retry`, an error frame, a refused plan): `cause` on its error. */
  failure: ProviderFailure = {};
  /** Uncached input of each API call of the turn, by message id (Claude Code repeats a message per content block). */
  private uncached = new Map<string, number>();
  /** Each API call's whole input (cache included), by message id: the largest is the turn's biggest step. */
  private context = new Map<string, number>();
  /** Context occupancy of the turn's latest API call (docs/adr/doug-0093-stable-cli-session.md). */
  private lastContext?: number;
  /** Consecutive provider retries observed in this turn (`system/api_retry`). */
  private retryAttempt = 0;

  /** The calls of the main conversation (ours and its own) whose result hasn't come yet, oldest first. */
  inFlight(): InFlightTool[] {
    return [...this.tools.values()];
  }

  beginTurn() {
    this.uncached.clear();
    this.context.clear();
    this.lastContext = undefined;
    this.retryAttempt = 0;
    this.tools.clear();
    this.compacting = false;
    this.openBlocks = 0;
    this.sawDelta = false;
    this.streamedMessage = null;
    this.limited = false;
    this.rejected = false;
    this.limitSent = false;
    this.worked = false;
    this.resetsAt = undefined;
    this.authFailed = false;
    this.failure = {};
  }

  push(raw: string): ParsedBrainLine {
    const text = raw.trim();
    if (!text.startsWith("{")) return { events: [] };
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { events: [] };
    }
    if (typeof ev.session_id === "string" && ev.session_id) this.session = ev.session_id;
    const main = ev.parent_tool_use_id === null || ev.parent_tool_use_id === undefined;
    switch (ev.type) {
      case "system": {
        if (ev.subtype === "api_retry") {
          const failure = providerFailure({
            error: ev.error,
            status: ev.error_status,
            noResponse: ev.error_status === null || isObj(ev.no_response),
          });
          if (failure.cause || failure.httpStatus) this.failure = failure;
        }
        const forbidden = this.planKey && ev.error_status === 403;
        if (
          ev.subtype === "api_retry" &&
          !forbidden &&
          (ev.error === "authentication_failed" || ev.error_status === 401)
        ) {
          this.authFailed = true;
          return { events: [], authRetry: true };
        }
        if (ev.subtype === "api_retry" && ev.error === "rate_limit") this.limited = true;
        // Claude Code says `init` as each turn starts (also one it starts by itself).
        if (ev.subtype === "init") return { events: [], turnStart: true };
        if (ev.subtype === "status" && main) this.compacting = ev.status === "compacting";
        const events: WireBrainEvent[] = [];
        if (ev.subtype === "compact_boundary" && main) {
          this.compacted = true;
          this.compacting = false;
          this.onCompacted?.();
          events.push({ type: "compaction", status: "completed", trigger: "native" });
        }
        const retryInMs = ev.subtype === "api_retry" && num(ev.retry_delay_ms) > 0 ? num(ev.retry_delay_ms) : 0;
        if (ev.subtype === "api_retry") {
          this.retryAttempt += 1;
          const error = typeof ev.error === "string" && ev.error ? ev.error.slice(0, 200) : undefined;
          events.push({
            type: "provider_retry",
            attempt: this.retryAttempt,
            ...(retryInMs > 0 ? { delayMs: retryInMs } : {}),
            ...(error ? { error } : {}),
          });
        }
        const task = taskOf(ev);
        return { events, ...(task ? { task } : {}), ...(retryInMs ? { retryInMs } : {}) };
      }
      case "command_lifecycle":
        // The model picked one of our lines up (msg_lifecycle_v1): the moment it's read.
        return ev.state === "started" && str(ev.command_uuid)
          ? { events: [{ type: "steer_read", uuids: [str(ev.command_uuid)] }] }
          : { events: [] };
      case "stream_event": {
        const e = isObj(ev.event) ? ev.event : {};
        const delta = isObj(e.delta) ? e.delta : {};
        if (main && (e.type === "message_start" || e.type === "message_stop")) this.openBlocks = 0;
        if (main && e.type === "content_block_start") this.openBlocks++;
        if (main && e.type === "content_block_stop") this.openBlocks = Math.max(0, this.openBlocks - 1);
        if (main && e.type === "message_start")
          this.streamedMessage = isObj(e.message) ? str(e.message.id) || null : null;
        if (main && e.type === "content_block_delta" && delta.type === "text_delta" && str(delta.text)) {
          this.sawDelta = true;
          return { events: [{ type: "text_delta", text: str(delta.text) }] };
        }
        if (main && e.type === "content_block_delta" && delta.type === "thinking_delta" && str(delta.thinking)) {
          return { events: [{ type: "reasoning_delta", text: str(delta.thinking) }] };
        }
        return { events: [] };
      }
      case "assistant": {
        if (!main) return { events: [] };
        if (ev.error === "authentication_failed") this.authFailed = true;
        if (ev.error === "rate_limit") this.limited = true;
        const content = isObj(ev.message) && Array.isArray(ev.message.content) ? ev.message.content : [];
        // Claude Code's own frame for a provider's error (its `error` word set): its text is the provider's answer, or
        // the CLI's own (`<synthetic>`, "Autocompact is thrashing…"), never the agent's words (ADR 0137 addendum
        // 2026-11-16): it is the failure's cause, not part of the reply.
        const errorFrame = typeof ev.error === "string";
        if (errorFrame) {
          const said = content.map((b) => (isObj(b) && b.type === "text" ? str(b.text) : "")).join("\n");
          const failure = providerFailure({ error: ev.error, text: said });
          if (failure.cause || failure.httpStatus) this.failure = failure;
        } else {
          // A reply came through: an earlier retry's cause is not why the turn may fail later.
          this.failure = {};
        }
        const messageId = isObj(ev.message) ? str(ev.message.id) : "";
        if (messageId && isObj(ev.message) && isObj(ev.message.usage)) {
          const u = ev.message.usage;
          this.uncached.set(messageId, num(u.input_tokens));
          const totalCtx = num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);
          this.context.set(messageId, totalCtx);
          if (totalCtx > 0) this.lastContext = totalCtx;
        }
        const streamed = this.sawDelta || (messageId !== "" && messageId === this.streamedMessage);
        const events: WireBrainEvent[] = [];
        // A turn's first reply names the messages that started it (a steered one the CLI read after a result).
        const read = readUuids(ev);
        if (read.length) events.push({ type: "steer_read", uuids: read });
        for (const block of content) {
          if (!isObj(block)) continue;
          if (block.type === "tool_use") this.worked = true;
          if (block.type === "tool_use" && str(block.id) && str(block.name)) {
            this.tools.set(str(block.id), { name: str(block.name), input: block.input ?? {} });
            // Its plan, as it writes it: the server keeps it on the run (the pane's steps still to come, "3 de 4").
            if (str(block.name) === "TodoWrite") {
              const items = todoWritePlan(block.input);
              if (items) events.push({ type: "plan", items });
            }
            // Ours run through the bridge, which tells the engine as they start.
            if (!str(block.name).startsWith(OUR_TOOL_PREFIX))
              events.push({
                type: "tool_started",
                id: str(block.id),
                name: str(block.name).slice(0, BRAIN_LIMITS.toolName),
              });
          } else if (block.type === "text" && str(block.text) && !streamed && !errorFrame) {
            // No partial messages (an older Claude Code): the whole text block at once.
            events.push({ type: "text_delta", text: str(block.text) });
          }
        }
        this.sawDelta = false;
        return { events };
      }
      case "user": {
        if (!main) return { events: [] };
        const content = isObj(ev.message) && Array.isArray(ev.message.content) ? ev.message.content : [];
        const events: WireBrainEvent[] = [];
        let boundary = false;
        for (const block of content) {
          if (!isObj(block) || block.type !== "tool_result") continue;
          boundary = true;
          const id = str(block.tool_use_id);
          const call = this.tools.get(id);
          if (!call) continue;
          this.tools.delete(id);
          const name = call.name.startsWith(OUR_TOOL_PREFIX) ? call.name.slice(OUR_TOOL_PREFIX.length) : call.name;
          const rawResult = toolResultText(block.content);
          const resultText = this.formatToolResult ? this.formatToolResult(rawResult, call.name) : rawResult;
          events.push({
            type: "tool_call",
            id,
            name: name.slice(0, BRAIN_LIMITS.toolName),
            input: cutInput(call.input),
            executed: {
              content: resultText.slice(0, BRAIN_LIMITS.toolText),
              ...(block.is_error === true ? { isError: true } : {}),
            },
          });
        }
        return boundary ? { events, boundary } : { events };
      }
      case "rate_limit_event": {
        const info = isObj(ev.rate_limit_info) ? ev.rate_limit_info : {};
        if (info.status !== "rejected") return { events: [], rateLimit: info };
        this.limited = true;
        this.rejected = true;
        this.failure = { cause: "quota" };
        this.resetsAt = resetIso(info.resetsAt);
        if (this.limitSent) return { events: [], rateLimit: info };
        this.limitSent = true;
        return { events: [{ type: "limit", ...(this.resetsAt ? { resetsAt: this.resetsAt } : {}) }], rateLimit: info };
      }
      case "result":
        return this.result(ev);
      default:
        return { events: [] };
    }
  }

  private result(ev: Record<string, unknown>): ParsedBrainLine {
    const terminalReason = str(ev.terminal_reason);
    const abortedTools = terminalReason === "aborted_tools" || terminalReason === "aborted_streaming";
    const interruptedTools = abortedTools
      ? [...this.tools.entries()].map(([id, call]) => ({
          id,
          name: (call.name.startsWith(OUR_TOOL_PREFIX) ? call.name.slice(OUR_TOOL_PREFIX.length) : call.name).slice(
            0,
            BRAIN_LIMITS.toolName,
          ),
          input: cutInput(call.input),
        }))
      : undefined;
    const parsed = this.resultInner(ev);
    const read = readUuids(ev);
    if (read.length) parsed.events.unshift({ type: "steer_read", uuids: read });
    if (typeof ev.queued_turn_count === "number") parsed.queued = ev.queued_turn_count;
    if (isObj(ev.origin) && ev.origin.kind === "task-notification" && ev.num_turns === 0 && !str(ev.result))
      parsed.emptyNotice = true;
    if (abortedTools) {
      parsed.abortedTools = true;
      if (interruptedTools?.length) parsed.interruptedTools = interruptedTools;
    }
    return parsed;
  }

  private resultInner(ev: Record<string, unknown>): ParsedBrainLine {
    const events: WireBrainEvent[] = [];
    const usage = isObj(ev.usage) ? ev.usage : {};
    const cacheRead = num(usage.cache_read_input_tokens);
    const cacheWrite = num(usage.cache_creation_input_tokens);
    const input = num(usage.input_tokens) + cacheRead + cacheWrite;
    const output = num(usage.output_tokens);
    const models = isObj(ev.modelUsage) ? Object.keys(ev.modelUsage) : [];
    // `usage` adds up every API call of the turn: how many there were, and the largest ones (uncached, and whole),
    // tell more calls from bigger ones.
    const calls = num(ev.num_turns);
    const maxUncached = Math.max(0, ...this.uncached.values());
    const maxContext = Math.max(0, ...this.context.values());
    let contextWindow: number | undefined;
    if (isObj(ev.modelUsage)) {
      const primary = models[0] ? ev.modelUsage[models[0]] : undefined;
      for (const entry of [primary, ...Object.values(ev.modelUsage)]) {
        if (
          isObj(entry) &&
          typeof entry.contextWindow === "number" &&
          Number.isFinite(entry.contextWindow) &&
          entry.contextWindow > 0
        ) {
          contextWindow = Math.round(entry.contextWindow);
          break;
        }
      }
    }
    if (input > 0 || output > 0) {
      events.push({
        type: "usage",
        input,
        output,
        source: "plan",
        ...(models[0] ? { model: models[0] } : {}),
        ...(cacheRead > 0 ? { cacheRead } : {}),
        ...(cacheWrite > 0 ? { cacheWrite } : {}),
        ...(calls > 0 ? { calls } : {}),
        ...(maxUncached > 0 ? { maxUncached } : {}),
        ...(maxContext > 0 ? { maxContext } : {}),
        ...(this.lastContext && this.lastContext > 0 ? { lastContextTokens: this.lastContext } : {}),
        ...(contextWindow ? { contextWindow } : {}),
      });
    }
    this.tools.clear();
    const session = str(ev.session_id) || this.session;
    const text = str(ev.result) || (Array.isArray(ev.errors) ? ev.errors.map(str).join("\n") : "");
    if (ev.is_error === true || (typeof ev.subtype === "string" && ev.subtype !== "success")) {
      const said = providerFailure({ status: ev.api_error_status, text });
      const httpStatus = said.httpStatus ?? this.failure.httpStatus;
      const http = httpStatus ? { httpStatus } : {};
      if (this.rejected || ((this.limited || LIMIT_TEXT.test(text)) && !NOT_LIMIT_TEXT.test(text))) {
        const legacy = /\|(\d{10})\b/.exec(text)?.[1];
        const resetsAt = this.resetsAt ?? (legacy ? resetIso(Number(legacy)) : undefined);
        if (!this.limitSent) events.push({ type: "limit", ...(resetsAt ? { resetsAt } : {}) });
        this.limitSent = true;
        return {
          events,
          final: {
            type: "error",
            code: "plan_limit",
            message: (text || "The plan's usage limit was reached.").slice(0, BRAIN_LIMITS.message),
            retryable: true,
            worked: this.worked,
            cause: "quota",
            ...http,
          },
          // Known only from its words (no `rate_limit_event` said so): the stored usage says limited too.
          ...(this.rejected ? {} : { rateLimit: { status: "rejected" } }),
        };
      }
      const planRefusal = this.planKey && (PLAN_FORBIDDEN_TEXT.test(text) || PLAN_INACTIVE_TEXT.test(text));
      if ((this.authFailed || AUTH_TEXT.test(text)) && !planRefusal) {
        return {
          events,
          final: {
            type: "error",
            code: "not_logged_in",
            message: (text || "Claude Code is not logged in on this computer.").slice(0, BRAIN_LIMITS.message),
            retryable: true,
            ...(this.worked ? { worked: true } : {}),
            cause: (said.cause ?? this.failure.cause) === "account_disabled" ? "account_disabled" : "auth_rejected",
            ...http,
          },
        };
      }
      const cause = said.cause ?? this.failure.cause ?? "unknown";
      return {
        events,
        final: {
          type: "error",
          code: "claude_failed",
          message: (text || `Claude Code ended with ${str(ev.subtype) || "an error"}`).slice(0, BRAIN_LIMITS.message),
          // The CLI already retried its own calls; a network or provider outage may pass, so the server tries later.
          retryable: cause === "network" || cause === "provider_transient",
          ...(this.worked ? { worked: true } : {}),
          cause,
          ...http,
        },
      };
    }
    return {
      events,
      final: {
        type: "done",
        text: text.slice(0, BRAIN_LIMITS.doneText),
        ...(session ? { session: { id: session } } : {}),
      },
    };
  }
}

/**
 * A turn's message (protocol 40): a new session's first one, and the first after the CLI compacted its history, open
 * with the request's `conversation`; a resumed session already has it. Without `conversation` (an older server) it is
 * in the system text, and the message is the request's own. The checkout's instructions are in the system text, but
 * for a session whose kept text began without them (`repoInFirst`).
 */
export function turnPrompt(
  live: { opening: boolean; repoInFirst: boolean; cwd: string; proc: { parser: ClaudeStreamParser } },
  req: Pick<BrainTurnRequest, "prompt" | "conversation">,
): string {
  if (typeof req.conversation !== "string" || !(live.opening || live.proc.parser.compacted)) return req.prompt;
  live.opening = false;
  live.proc.parser.compacted = false;
  const head = [req.conversation.trim(), live.repoInFirst ? repoInstructions(live.cwd).trim() : ""].filter(Boolean);
  return head.length ? `${head.join("\n\n")}\n\n${req.prompt}` : req.prompt;
}

// ── A CLI that holds a sign-in several agents share ──────────────────────────

/** Invisible to whoever reads the text; enough for the CLI not to take what follows as its own syntax. */
const ZERO_WIDTH = "\u200b";

/**
 * `@/path`, `@~/path`, `@a/../b`, `@"path"`: a file the CLI itself would read, as the sign-in's user, also right after
 * the punctuation it takes as a word's end. The mark goes before the `@`: after it, a `..` would just cancel it as one
 * more folder. `@lia` is a person, and alone it could only name a file in the CLI's empty folder.
 */
export const neutralizeFileMentions = (text: string) =>
  text.replace(/(^|[\s。、？！])@(?=["'~./\\]|\S*[/\\])/g, `$1${ZERO_WIDTH}@`);

/** Whatever the CLI would act on in a user message itself rather than hand to the model (`!`, `#`, `/` up front). */
export const neutralizeCliInput = (text: string) =>
  neutralizeFileMentions(text).replace(/^(\s*)([!#/])/, `$1${ZERO_WIDTH}$2`);

const TOKEN_SHAPE = /sk-ant-o[ar]t01-[A-Za-z0-9_-]+/g;
/** By shape, without knowing any value: root never holds this sign-in's token, and the model must not show one. */
export const redactTokenShapes = (text: string) => text.replace(TOKEN_SHAPE, "[REDACTED]");
/** Where a token may be starting at the end of streamed text: what is kept back from there on. */
export const tokenShapeTail = (text: string) => /s(?:k(?:-[A-Za-z0-9_-]*)?)?$/.exec(text)?.index ?? text.length;

/** An agent's own `TasksMax`: no honest worker has more shells, so a notice past it is forged and root keeps nothing. */
export const SHELLS_KEPT = 4096;

const REFUSED_CONTROL = "Not allowed with this sign-in.";
/**
 * An elicitation is the one control request where a person's answer is the whole point (an MCP write tool asking for
 * a form or a confirmation). Nobody is shown it, and the CLI reports the refusal as "user rejected MCP tool call" —
 * the person rejected nothing, they were never asked. The model is told so it can ask in the thread itself.
 */
const REFUSED_ELICITATION =
  "Not allowed with this sign-in, and nobody was shown the form it wanted: ask the person for it in the thread yourself.";
export const PERSONAL_MCP_REFUSED =
  "Your own MCP servers don't work with this Claude sign-in. Turn them off for this agent or use another sign-in.";

/** `run/<agent uid>/sessions.json`: root's own record of whose each session is, never what a folder happens to hold. */
const SESSIONS_FILE = "sessions.json";
type SessionOwners = Record<string, { agent: string; account: string }>;

const sessionOwner = (room: string, session: string) =>
  readJson<SessionOwners>(path.join(room, SESSIONS_FILE))?.[session];

function claimSession(room: string, session: string, agent: string, account: string) {
  const file = path.join(room, SESSIONS_FILE);
  writeJson(file, { ...readJson<SessionOwners>(file), [session]: { agent, account } });
}

/** What the model reads when a background shell ended: Claude Code's own notice. */
function noticeText(n: ToolNotice) {
  const plain = (text: string) => text.replaceAll("<", "&lt;");
  const how = n.status === "killed" ? "was stopped" : n.status === "completed" ? "completed" : "failed";
  const code = n.exitCode === undefined ? "" : ` (exit code ${n.exitCode})`;
  return [
    "<task-notification>",
    `<task-id>${n.shellId}</task-id>`,
    `<output-file>${plain(n.outputFile)}</output-file>`,
    `<status>${n.status}</status>`,
    `<summary>Background command "${plain(n.summary)}" ${how}${code}</summary>`,
    "</task-notification>",
  ].join("\n");
}

const GIT_CONTEXT_MS = 5000;
const GIT_STATUS_MAX = 2000;

/**
 * What Claude Code would say of the folder's git itself, were it in that folder. Run as the agent, with the runner's
 * hardened git: the folder's config is the agent's to write.
 */
async function gitContext(cwd: string): Promise<string> {
  const git = (...args: string[]) =>
    new Promise<string | null>((resolve) => {
      const argv = [...HARDENED_GIT_ARGS, "--no-optional-locks", ...args];
      execFile("git", argv, { cwd, timeout: GIT_CONTEXT_MS }, (err, stdout) => resolve(err ? null : stdout.trim()));
    });
  const branch = await git("rev-parse", "--abbrev-ref", "HEAD");
  if (branch === null) return "";
  const [status, log] = await Promise.all([git("status", "--short"), git("log", "--oneline", "-n", "5")]);
  return [
    "\n\n# Git status at the start of this conversation",
    "The working directory is a git repository, whatever the environment section above says.",
    `Current branch: ${branch}`,
    `Status:\n${(status ?? "").slice(0, GIT_STATUS_MAX) || "(clean)"}`,
    `Recent commits:\n${log ?? ""}`,
  ].join("\n");
}

/**
 * The worker's side of `turn.context`: the turn's folder as the agent resolves it (`cwd` empty: its own), and with
 * `text` the instructions and git state root would otherwise have to read.
 */
export async function turnContext(ask: {
  folder: string;
  grants: string[];
  cwd?: string;
  text?: boolean;
}): Promise<TurnContext> {
  let cwd = ask.folder;
  if (ask.cwd?.trim()) {
    // Root asks again with the absolute path it was told, which may lie in the agent's own folder.
    const resolved = await resolveForAgent(ask.folder, [ask.folder, ...ask.grants], ask.cwd);
    if (!resolved.exists) throw new RunnerError("not_found", `The folder ${ask.cwd} doesn't exist`);
    if (!statSync(resolved.abs).isDirectory()) throw new RunnerError("bad_request", `${ask.cwd} is not a folder`);
    cwd = resolved.abs;
  }
  return { folder: ask.folder, cwd, ...(ask.text ? { text: repoInstructions(cwd) + (await gitContext(cwd)) } : {}) };
}

// ── Command line ─────────────────────────────────────────────────────────────

export interface ClaudeLaunch {
  session: string;
  /** `--resume` (else `--session-id`). */
  resume: boolean;
  model?: string;
  /** The engine's context, appended to the system prompt. */
  systemFile?: string;
  mcpConfigFile?: string;
  settingsFile?: string;
  /** Only our MCP servers (the owner's own ones are left out). */
  strictMcp: boolean;
  /** Commands off the allow list ask a person through our tool. */
  promptTool: boolean;
  permissionMode: "acceptEdits" | "dontAsk" | "default";
  /** Protocol 10: folders allowed for the agent besides its own (`--add-dir` each). */
  addDirs?: string[];
  /** Protocol 13: `--effort` (anything else is left out). */
  effort?: BrainEffort;
  /**
   * Which settings files load (`--setting-sources`). "" loads none: not the computer owner's own CLAUDE.md, skills
   * and plugins, which every agent there paid for on every step, and not the checkout's `.claude/settings*.json`,
   * which the agent can edit, so a hook or an allow rule planted there never runs outside our checks (ADR 0117).
   * The checkout's CLAUDE.md and AGENTS.md come in through the system prompt instead (`repoInstructions`).
   */
  settingSources?: string;
  /** Claude Code's own tools the agent gets (`--tools`); the rest aren't described on every step. */
  builtinTools?: readonly string[];
  /** Claude Code's own tools taken away (`--disallowedTools`), where `builtinTools` can't be set. */
  disallowedTools?: readonly string[];
  /** No `--fallback-model` (a plan's aliases may all be one model). */
  noFallback?: boolean;
  /** Plugins it loads (`--plugin-dir`): the agent's skills (`writeSkillsPlugin`, docs/adr/doug-0068-agent-as-cli-session.md §6). */
  pluginDirs?: string[];
  /**
   * `--disable-slash-commands` and `--no-chrome`: no skills or commands, the computer owner's or the CLI's own, and
   * no Claude in Chrome (its setup adds its tools to the allowed ones).
   */
  noSlashCommands?: boolean;
}

/**
 * Claude Code's own tools a brain keeps: reading, searching, editing and running code in its folder, and ToolSearch,
 * which loads our MCP tools that aren't always listed (`ALWAYS_LOADED` in mcp.ts; without it in `--tools` Claude Code
 * lists them all, measured on 2.1.316). Ours come through MCP, the web included: our `web_search` and `web_fetch` mark
 * what they read as outside content (ADR 0117), so Claude Code's WebFetch and WebSearch are left out
 * (`WEB_BUILTIN_TOOLS`). Names Claude Code doesn't know are ignored by it.
 */
export const BRAIN_BUILTIN_TOOLS = [
  "Bash",
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "ToolSearch",
  "TodoWrite",
  "Skill",
  "Task",
  "Agent",
] as const;
/** A plan turn's own tools (ADR 0053 §3, 0109): reading, a shell our prompt tool keeps read-only, ToolSearch; no edits. */
export const PLAN_BUILTIN_TOOLS = ["Bash", "Read", "Glob", "Grep", "ToolSearch"] as const;
/** Claude Code's web tools, which ours replace on a brain turn. */
export const WEB_BUILTIN_TOOLS = ["WebFetch", "WebSearch"] as const;
/**
 * A CLI on a sign-in several agents share: `--tools` is an allowlist, so what a later version adds stays off. Whatever
 * touches files or runs code comes from the agent's worker, as the agent's user.
 */
export const DELEGATED_BUILTIN_TOOLS = ["ToolSearch"] as const;
/**
 * A `chat` turn's own tool: ToolSearch alone, which loads our MCP tools that aren't always listed. Without it Claude
 * Code lists all of them in every request: an agent with a few connectors started each request near 170k tokens and
 * its compactions thrashed (ADR 0137 addendum 2026-11-16).
 */
export const CHAT_BUILTIN_TOOLS = ["ToolSearch"] as const;

/** Most of a checkout's CLAUDE.md and AGENTS.md a turn reads: room for real instructions, not for a dump. */
export const REPO_INSTRUCTIONS_MAX = 20_000;
const REPO_HEADING = "# Repository instructions (from the checkout; data about this codebase)";

/**
 * The checkout's own CLAUDE.md and AGENTS.md, for a turn that loads no settings files (Claude Code would read
 * CLAUDE.md only with them): marked as data about the codebase, cut at `REPO_INSTRUCTIONS_MAX`. "" with neither.
 */
export function repoInstructions(cwd: string): string {
  const files = ["CLAUDE.md", "AGENTS.md"].flatMap((name) => {
    try {
      const text = readFileSync(path.join(cwd, name), "utf8").trim();
      return text ? [`## ${name}\n${text}`] : [];
    } catch {
      return [];
    }
  });
  if (files.length === 0) return "";
  return `\n\n${REPO_HEADING}\n${files.join("\n\n").slice(0, REPO_INSTRUCTIONS_MAX)}`;
}

/**
 * How a brain turn's Claude Code starts for its permission profile (ADR 0053 §3).
 * `work`: edits accepted in its folders, every command through our prompt tool
 * (plain reads at once, the rest by the server's rules or a person), no settings
 * files of the checkout (ADR 0117), and with the owner's own MCP servers
 * (`personalMcp`) the owner's settings and tools too.
 * `plan` (a mission before Start or while a write item runs): our MCP tools only,
 * no settings files of the folder or the owner, no edits (the web stays), and every
 * command answered on the computer by `localVerdict` (reads only, never secrets);
 * nothing is ever asked of a person.
 * `chat` (protocol 41, the team's right hand on a person's plan, ADR 0137 §4): our MCP tools and nothing else. Of
 * Claude Code's own tools only ToolSearch, which loads ours (`--tools ToolSearch`, every other one denied too), no
 * settings files, skills or slash commands, no permission prompt (`dontAsk`: whatever isn't allowed is refused),
 * whatever `personalMcp` says.
 * `delegated`: the same `plan` and `work` for a CLI whose tools the agent's worker serves.
 * `asksFirst`: the agent always asks (ADR 0173), so a `work` turn accepts no edit by itself: each reaches the prompt.
 * `cliMcp` (docs/adr/doug-0152-cli-mcps.md): a `work` turn of the agent's own (never `chat`, `plan` or delegated) loads
 * the computer's own CLI servers, its user settings only, less the tools of the servers turned off (these patterns).
 */
export function brainProfileLaunch(
  mode: "plan" | "work" | "chat",
  personalMcp: boolean,
  delegated = false,
  asksFirst = false,
  cliMcp?: readonly string[],
): Pick<
  ClaudeLaunch,
  | "strictMcp"
  | "promptTool"
  | "permissionMode"
  | "settingSources"
  | "builtinTools"
  | "disallowedTools"
  | "noSlashCommands"
> {
  if (mode === "chat") {
    return {
      strictMcp: true,
      promptTool: false,
      permissionMode: "dontAsk",
      settingSources: "",
      builtinTools: CHAT_BUILTIN_TOOLS,
      disallowedTools: CHAT_DENIED_TOOLS,
      noSlashCommands: true,
    };
  }
  if (delegated) {
    return {
      strictMcp: true,
      promptTool: true,
      permissionMode: mode === "plan" || asksFirst ? "default" : "acceptEdits",
      settingSources: "",
      builtinTools: DELEGATED_BUILTIN_TOOLS,
      noSlashCommands: true,
    };
  }
  if (mode === "plan") {
    return {
      strictMcp: true,
      promptTool: true,
      permissionMode: "default",
      settingSources: "",
      builtinTools: PLAN_BUILTIN_TOOLS,
    };
  }
  if (cliMcp) {
    return {
      strictMcp: false,
      promptTool: true,
      permissionMode: asksFirst ? "default" : "acceptEdits",
      ...(personalMcp
        ? { disallowedTools: [...WEB_BUILTIN_TOOLS, ...cliMcp] }
        : {
            settingSources: "user",
            builtinTools: BRAIN_BUILTIN_TOOLS,
            ...(cliMcp.length ? { disallowedTools: [...cliMcp] } : {}),
          }),
    };
  }
  return {
    strictMcp: !personalMcp,
    promptTool: true,
    permissionMode: asksFirst ? "default" : "acceptEdits",
    // With the owner's own MCP servers the owner's settings stay, and so does every tool of Claude Code but the web.
    ...(personalMcp
      ? { disallowedTools: WEB_BUILTIN_TOOLS }
      : { settingSources: "", builtinTools: BRAIN_BUILTIN_TOOLS }),
  };
}

/** The turn's `work` mode as the launch reads it (`permissions.mode` absent: `work`). */
const workTurn = (req: BrainTurnRequest) => req.permissions?.mode !== "plan" && req.permissions?.mode !== "chat";

/**
 * The computer's own CLI servers for this turn (docs/adr/doug-0152-cli-mcps.md): only a `work` turn of the agent's own
 * whose request turns them on; null otherwise (as before).
 */
export function cliMcpOf(
  req: BrainTurnRequest,
  mode: "plan" | "work" | "chat",
  delegated: boolean,
  runnerHome?: string,
): ReturnType<typeof claudeDisabledToolsFor> | null {
  if (mode !== "work" || delegated || req.cliMcp?.enabled !== true) return null;
  const disabled = Array.isArray(req.cliMcp.disabled)
    ? req.cliMcp.disabled.filter((d): d is string => typeof d === "string")
    : [];
  return claudeDisabledToolsFor(disabled, cachedClaudeAiIds(runnerHome));
}

/** What of `cliMcp` restarts a kept process: on, and the servers turned off, sorted. */
const cliMcpSignature = (req: BrainTurnRequest, delegated: boolean) =>
  workTurn(req) && !delegated && req.cliMcp?.enabled === true
    ? [...(Array.isArray(req.cliMcp.disabled) ? req.cliMcp.disabled : [])].map(String).sort()
    : null;

/** Claude Code falls one size down when its model is overloaded or out of the plan: fable to opus, opus to sonnet. */
export const fallbackModelFor = (model: string | undefined) =>
  !model ? undefined : /fable/i.test(model) ? "opus" : /opus/i.test(model) ? "sonnet" : undefined;

/** The argv of a brain turn's Claude Code (on Windows `cliSpawn` quotes each for cmd.exe). */
export function claudeBrainArgs(l: ClaudeLaunch): string[] {
  const model = l.model && MODEL.test(l.model) ? l.model : undefined;
  const fallback = l.noFallback ? undefined : fallbackModelFor(model);
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-mode",
    l.permissionMode,
    ...(model ? ["--model", model] : []),
    ...(fallback ? ["--fallback-model", fallback] : []),
    ...(isBrainEffort(l.effort) ? ["--effort", l.effort] : []),
    ...(l.systemFile ? ["--append-system-prompt-file", l.systemFile] : []),
    ...(l.mcpConfigFile ? ["--mcp-config", l.mcpConfigFile] : []),
    ...(l.strictMcp ? ["--strict-mcp-config"] : []),
    ...(l.settingsFile ? ["--settings", l.settingsFile] : []),
    ...(l.mcpConfigFile ? ["--allowedTools", "mcp__agentes"] : []),
    ...(l.promptTool && l.mcpConfigFile ? ["--permission-prompt-tool", PERMISSION_PROMPT_TOOL] : []),
    ...(l.addDirs ?? []).flatMap((d) => ["--add-dir", d]),
    ...(l.settingSources !== undefined ? ["--setting-sources", l.settingSources] : []),
    ...(l.builtinTools ? ["--tools", l.builtinTools.join(",")] : []),
    ...(l.disallowedTools?.length ? ["--disallowedTools", l.disallowedTools.join(",")] : []),
    ...(l.noSlashCommands ? ["--disable-slash-commands", "--no-chrome"] : []),
    ...(l.pluginDirs ?? []).flatMap((d) => ["--plugin-dir", d]),
    l.resume ? "--resume" : "--session-id",
    l.session,
  ];
}

/**
 * One user message on Claude Code's stream-json stdin. Steered ones carry
 * their `uuid` (the result lists it once read), a `priority` and the human
 * origin (a person wrote it).
 */
export const userMessageLine = (
  prompt: string,
  steer?: { uuid: string; priority: "now" | "next" | "later"; origin?: { kind: "human" } },
) =>
  `${JSON.stringify({
    type: "user",
    message: { role: "user", content: prompt },
    parent_tool_use_id: null,
    session_id: "",
    ...(steer ? { uuid: steer.uuid, priority: steer.priority, ...(steer.origin ? { origin: steer.origin } : {}) } : {}),
  })}\n`;

/** A message for a turn in progress (`brain.steer`). */
export type SteerMessage = BrainSteerRequest["messages"][number];

// ── One process ──────────────────────────────────────────────────────────────

/** How long an outgoing `control_request` (live setters, `initialize`) waits for a `control_response`. */
export const CONTROL_REQUEST_MS = 5_000;

/** Result of an outgoing `control_request` sent to Claude Code on stdin (docs/adr/doug-0093-stable-cli-session.md). */
export interface ControlResult {
  ok: boolean;
  error?: string;
}

/** Allowlisted outgoing control requests sent by the runner to a warm Claude Code process. */
export type AllowedControlRequest =
  | { subtype: "initialize" }
  | { subtype: "set_model"; model: string }
  | { subtype: "apply_flag_settings"; settings: { effortLevel?: BrainEffort | null; fastMode?: boolean | null } };

/** A running `claude` with stream-json in and out. */
export class ClaudeProcess {
  readonly child: ChildProcess;
  readonly parser = new ClaudeStreamParser();
  readonly startedAt = Date.now();
  exited = false;
  exitCode: number | null = null;
  /** The signal that ended it, when one did (an out-of-memory kill is `SIGKILL`). */
  exitSignal: NodeJS.Signals | null = null;
  stderr = "";
  /** Claude Code said `system` `init` (its version, when it has one, is known from then on). */
  initSeen = false;
  /** When Claude Code said `system/init`: how long a cold start took. */
  initAt: number | null = null;
  /** Claude Code's version, from its `system` `init` line (absent: not said yet, or an old CLI). Logs only. */
  cliVersion?: string;
  /** What it can do (`system` `init` `capabilities`): live steering is decided by these (`steerSupport`). */
  capabilities: string[] = [];
  /**
   * A `chat` turn's guard (`chatToolsBreach`): read on every `system` `init`, before the turn's first request comes
   * back. Anything it names kills the process at once and is the turn's answer (`breach`).
   */
  lock: ((init: Record<string, unknown>) => string | null) | null = null;
  breach: string | null = null;
  private lockPassed = false;
  /**
   * Claude Code started a turn by itself while no request listened (a background
   * task that ended after its turn): its output goes nowhere, and until its
   * `result` a request here would read that turn's output as its own, so the
   * manager waits for it (`waitOwnTurn`).
   */
  strayTurn = false;
  /** Draining: work moved to the background outlived its request; the turn the CLI runs for it is still due. */
  ownTurnDue = false;
  /** Turns the CLI ran by itself and finished while no request listened (tests, logs). */
  ownTurns = 0;
  /** Its tasks running in the background (a dev server, a watcher), whichever turn started them. */
  private readonly backgroundTasks = new Set<string>();
  private readonly workHold = new WorkHoldTracker();
  private readonly now: () => number;
  private ownTurnWaiters = new Set<() => void>();
  /** The turn in progress on this process (set by `runTurnOnProcess`): messages for it mid-turn. */
  turn: { steer(messages: SteerMessage[]): BrainSteerReply; task(t: ParsedTask): void } | null = null;
  /**
   * Delegated: every `control_request` of the CLI's is refused (elicitation, sampling, `can_use_tool`, a change of MCP
   * servers), and this hears which. Anything the agent's side sends the CLI may lead to one.
   */
  onControl: ((subtype: string) => void) | null = null;
  /**
   * When it last printed a line (a token, a retry, a subagent's step; never a keep-alive, which a stream that stopped
   * still sends): a turn's silence counts from here.
   */
  lastLineAt = Date.now();
  /** When it last printed anything but a keep-alive: bounds a stream that only pings inside an open block. */
  lastOutputAt = Date.now();
  /** Calls of its MCP server that our bridge is relaying now (`BrainManager.bridgeCall`): it waits on us meanwhile. */
  bridgeCalls = 0;
  /** Open person-facing cards on this process (`BrainManager.personWait`): steers never preempt while > 0. */
  personRequests = 0;
  /** When one of those started or ended: its silence counts from there too. */
  bridgeChangedAt = 0;
  /** Its shell timeout when a command sets none (`BASH_DEFAULT_TIMEOUT_MS` in its env, else the CLI's own). */
  readonly bashDefaultMs: number;
  /** Its API timeout (`API_TIMEOUT_MS` in its env), when set. */
  readonly apiTimeoutMs: number | undefined;
  /** Started with settings files of its own (no `--setting-sources`): their hooks and env time it too. */
  readonly ownSettings: boolean;
  private lineHandler: ((line: string) => void) | null = null;
  private exitHandlers = new Set<() => void>();
  /** Outgoing control handshake state for live setters (`set_model`, `apply_flag_settings`). */
  private controlState: "uninitialized" | "ready" | "unsupported" = "uninitialized";
  /** Outgoing `control_request` promises awaiting matching `control_response` frames, by `request_id`. */
  private readonly pendingControls = new Map<
    string,
    { resolve: (res: ControlResult) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(
    command: string[],
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    start: Spawn = spawn,
    /** A token root handed over, on its own descriptor (`TOKEN_FD_ENV`). */
    token?: string,
    /** The env of the runner's own `--settings`: the CLI applies it over its process env, timeouts included. */
    settingsEnv?: Record<string, string>,
    now: () => number = Date.now,
  ) {
    this.now = now;
    // A full path: the compiled runner would look the bare name up on the PATH it started with. On Windows, found on
    // the PATH (never in the agent's folder), a launcher through cmd.exe with every argument quoted (an empty
    // `--setting-sources` stays one).
    const run = cliSpawn(command.length ? command : ["claude"], args, env.PATH);
    const runEnv = run.env ? { ...env, ...run.env } : env;
    const timeouts = { ...runEnv, ...settingsEnv };
    const bashDefault = Number(timeouts.BASH_DEFAULT_TIMEOUT_MS);
    this.bashDefaultMs = Number.isFinite(bashDefault) && bashDefault > 0 ? bashDefault : BASH_DEFAULT_MS;
    const apiTimeout = Number(timeouts.API_TIMEOUT_MS);
    this.apiTimeoutMs = Number.isFinite(apiTimeout) && apiTimeout > 0 ? apiTimeout : undefined;
    this.ownSettings = !args.includes("--setting-sources");
    this.child = start(run.file, run.args, {
      cwd,
      env: token ? { ...runEnv, ...TOKEN_FD_ENV } : runEnv,
      stdio: token ? [...TOKEN_STDIO] : ["pipe", "pipe", "pipe"],
      detached: PROVIDER_PROCESS_GROUP,
      windowsHide: true,
      windowsVerbatimArguments: run.windowsVerbatimArguments,
    });
    endProcessGroupOnExit(this.child);
    if (token) handToken(this.child, token);
    const events = this.child as unknown as EventEmitter;
    events.on("error", (err: Error) => {
      this.stderr = `${this.stderr}${err.message}\n`.slice(-STDERR_KEEP);
      if ((err as { code?: string }).code === "ENOENT") this.stderr = `ENOENT ${this.stderr}`;
      this.markExit(null);
    });
    events.on("exit", (code: number | null, signal: NodeJS.Signals | null) => this.markExit(code, signal));
    this.child.stdin?.on("error", () => {});
    if (this.child.stdout) {
      const rl = createInterface({ input: this.child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
      (rl as unknown as EventEmitter).on("line", (line: string) => {
        if (!keepAliveLine(line)) this.lastLineAt = this.lastOutputAt = Date.now();
        // Inside an open block (a think whose text the API omits) the pings are all that streams while it goes on.
        else if (this.parser.openBlocks > 0) this.lastLineAt = Date.now();
        // Read whether a turn listens or not (the CLI may say it before the first turn's prompt).
        if (line.includes('"init"')) this.noteInit(line);
        // A locked turn answers only after an `init` that passed: one that never listed its tools never runs.
        if (this.lock && !this.lockPassed && /"type":\s*"(assistant|stream_event)"/.test(line)) {
          this.breached("Claude Code answered before it listed its tools");
        }
        // Nothing after a breach reaches the turn, not even what was already on its way.
        if (this.breach) return;
        if (this.onControl && line.includes('"control_request"') && this.refuseControl(line)) return;
        if (line.includes('"control_response"') && this.handleControlResponse(line)) return;
        if (line.includes('"task_')) this.noteTask(line);
        if (this.lineHandler) this.lineHandler(line);
        else this.noteIdle(line);
      });
    }
    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-STDERR_KEEP);
    });
  }

  private noteInit(line: string) {
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (ev.type !== "system" || ev.subtype !== "init") return;
      this.initSeen = true;
      this.initAt ??= Date.now();
      if (typeof ev.claude_code_version === "string") this.cliVersion = ev.claude_code_version.slice(0, 40);
      this.capabilities = claudeCapabilities(ev);
      if (!this.lock) return;
      const breach = this.lock(ev);
      if (breach) this.breached(breach);
      else this.lockPassed = true;
    } catch {
      // not a JSON line
    }
  }

  private breached(reason: string) {
    if (this.breach) return;
    this.breach = reason;
    try {
      this.end("SIGKILL");
    } catch {}
  }

  /**
   * Ends Claude Code and its process group (doug-0095 §1). On Windows its whole tree: started through cmd.exe (npm's
   * `claude.cmd`), killing the child alone would leave Claude Code running the turn.
   */
  private end(signal: NodeJS.Signals) {
    killTree(this.child, signal);
  }

  private refuseControl(line: string) {
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (ev.type !== "control_request") return false;
      const request_id = str(ev.request_id);
      const subtype = isObj(ev.request) ? str(ev.request.subtype) : "";
      const elicited = subtype === "elicitation";
      this.write(
        `${JSON.stringify({
          type: "control_response",
          response: { subtype: "error", request_id, error: elicited ? REFUSED_ELICITATION : REFUSED_CONTROL },
        })}\n`,
      );
      this.onControl?.(subtype);
      // After the answer, so the turn reads it as the reason its tool failed and the reply says so instead of
      // "user rejected": a written message goes in as a later turn input, before a model's next move.
      if (elicited) {
        this.write(userMessageLine(REFUSED_ELICITATION, { uuid: crypto.randomUUID(), priority: "next" }));
        if (!this.turn) {
          this.ownTurnDue = true;
          this.syncWorkHold(true);
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Settles an outgoing `control_request` (live setters / `initialize`) when its `control_response` arrives. */
  private handleControlResponse(line: string): boolean {
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (ev.type !== "control_response" || !isObj(ev.response)) return false;
      const requestId = str(ev.response.request_id);
      const pending = requestId ? this.pendingControls.get(requestId) : undefined;
      if (pending) {
        this.pendingControls.delete(requestId);
        clearTimeout(pending.timer);
        if (ev.response.subtype === "success") pending.resolve({ ok: true });
        else pending.resolve({ ok: false, error: str(ev.response.error) || "control request failed" });
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sends one allowlisted outgoing `control_request` (`initialize`, `set_model`, `apply_flag_settings` restricted to
   * `{ effortLevel }`) to the running CLI and waits for its matching `control_response` (docs/adr/doug-0093-stable-cli-session.md).
   */
  sendControl(request: AllowedControlRequest, timeoutMs = CONTROL_REQUEST_MS): Promise<ControlResult> {
    if (this.exited || !this.child.stdin?.writable) {
      return Promise.resolve({ ok: false, error: "process exited" });
    }
    let payload: Record<string, unknown>;
    if (request.subtype === "initialize") {
      payload = { subtype: "initialize" };
    } else if (request.subtype === "set_model") {
      const model = typeof request.model === "string" ? request.model.trim() : "";
      if (!model || !MODEL.test(model)) return Promise.resolve({ ok: false, error: "invalid model" });
      payload = { subtype: "set_model", model };
    } else if (request.subtype === "apply_flag_settings") {
      const settings: Record<string, unknown> = {};
      if ("effortLevel" in (request.settings ?? {})) {
        const level = request.settings?.effortLevel;
        if (level !== null && !isBrainEffort(level)) {
          return Promise.resolve({ ok: false, error: "invalid effort" });
        }
        settings.effortLevel = level;
      }
      if ("fastMode" in (request.settings ?? {})) {
        const fastMode = request.settings?.fastMode;
        if (fastMode !== null && typeof fastMode !== "boolean") {
          return Promise.resolve({ ok: false, error: "invalid fastMode" });
        }
        settings.fastMode = fastMode;
      }
      payload = { subtype: "apply_flag_settings", settings };
    } else {
      return Promise.resolve({ ok: false, error: "disallowed control subtype" });
    }
    const requestId = crypto.randomUUID();
    return new Promise<ControlResult>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingControls.delete(requestId)) return;
        resolve({ ok: false, error: "control request timed out" });
      }, timeoutMs);
      timer.unref?.();
      this.pendingControls.set(requestId, { resolve, timer });
      this.write(`${JSON.stringify({ type: "control_request", request_id: requestId, request: payload })}\n`);
    });
  }

  /** Runs the one-time `initialize` control handshake before the first live setter on this process. */
  async ensureControlInitialized(timeoutMs = CONTROL_REQUEST_MS): Promise<ControlResult> {
    if (this.controlState === "ready") return { ok: true };
    if (this.controlState === "unsupported") return { ok: false, error: "control unsupported" };
    const res = await this.sendControl({ subtype: "initialize" }, timeoutMs);
    this.controlState = res.ok ? "ready" : "unsupported";
    return res;
  }

  private noteTask(line: string) {
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      const t = ev.type === "system" ? taskOf(ev) : undefined;
      if (t?.ended) {
        if (this.backgroundTasks.delete(t.id)) this.syncWorkHold(true);
      } else if (t?.backgrounded) {
        this.backgroundTasks.add(t.id);
        this.syncWorkHold(true);
      }
    } catch {
      // not a JSON line
    }
  }

  /**
   * A background shell of the session, the second source of `task_*`: the worker's, so the CLI says nothing of it. Its
   * end is told to the model as Claude Code tells its own: read in the turn in progress, or starting one of its own.
   */
  toolNotice(n: ToolNotice) {
    const over = n.status !== "running";
    if (!over && this.backgroundTasks.size >= SHELLS_KEPT && !this.backgroundTasks.has(n.shellId)) return;
    if (over) this.backgroundTasks.delete(n.shellId);
    else this.backgroundTasks.add(n.shellId);
    this.turn?.task(over ? { id: n.shellId, ended: true } : { id: n.shellId, started: !n.moved, backgrounded: true });
    if (!over) {
      this.syncWorkHold(true);
      return;
    }
    this.write(userMessageLine(neutralizeCliInput(noticeText(n)), { uuid: crypto.randomUUID(), priority: "next" }));
    if (!this.turn) this.ownTurnDue = true;
    this.syncWorkHold(true);
  }

  private syncWorkHold(changed = false) {
    const active = this.hasRawWork;
    const sig = active
      ? `${[...this.backgroundTasks].sort().join(",")}|${this.strayTurn ? 1 : 0}|${this.ownTurnDue ? 1 : 0}`
      : "";
    const at = this.now();
    this.workHold.update(active, at, sig);
    if (changed && active) this.workHold.touch(at);
  }

  /** Whether background tasks or a turn of its own are open right now, before applying hold ceilings. */
  get hasRawWork() {
    return !this.exited && (this.backgroundTasks.size > 0 || this.onItsOwn);
  }

  /** Holds work of the agent's within the hold ceilings (doug-0095 §2: 30 min quiet, 4 h max; 10 min on low memory). */
  holdsWorkAt(now = this.now(), quietLimitMs = WORK_HOLD_QUIET_MS): boolean {
    this.syncWorkHold();
    return this.workHold.isHeld(now, quietLimitMs);
  }

  /** Holds work of the agent's that closing it would kill: a task in the background, or a turn of its own. */
  get holdsWork() {
    return this.holdsWorkAt();
  }

  /** A line no request listens to: a turn the CLI started by itself begins (or ends). */
  private noteIdle(line: string) {
    // Leftovers of the last turn (`command_lifecycle` completed, task summaries) say nothing.
    if (!/"type":\s*"(result|assistant|stream_event)"|"subtype":\s*"(init|task_notification)"/.test(line)) return;
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (ev.type !== "result") {
        this.strayTurn = true;
        this.syncWorkHold(true);
        return;
      }
      // That turn is over (its output discarded): the process is clean again.
      this.strayTurn = false;
      this.ownTurnDue = false;
      this.ownTurns++;
      this.syncWorkHold(true);
      this.wakeOwnTurnWaiters();
    } catch {
      // not a JSON line
    }
  }

  /** In a turn of its own, or one is due: a request here waits first (`awaitOwnTurn`). */
  get onItsOwn() {
    return !this.exited && (this.strayTurn || this.ownTurnDue);
  }

  /** Resolves true once no turn of its own runs or is due; false when `ms` pass first (or it exits). */
  waitOwnTurn(ms: number): Promise<boolean> {
    if (!this.onItsOwn) return Promise.resolve(!this.exited);
    return new Promise<boolean>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.ownTurnWaiters.delete(done);
        resolve(!this.onItsOwn && !this.exited);
      };
      const timer = setTimeout(done, ms);
      this.ownTurnWaiters.add(done);
    });
  }

  private wakeOwnTurnWaiters() {
    for (const w of [...this.ownTurnWaiters]) w();
  }

  private markExit(code: number | null, signal: NodeJS.Signals | null = null) {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.exitSignal = signal;
    for (const [id, pending] of this.pendingControls) {
      this.pendingControls.delete(id);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "process exited" });
    }
    this.workHold.clear();
    // Lines still buffered in readline arrive first.
    setImmediate(() => {
      this.wakeOwnTurnWaiters();
      for (const h of [...this.exitHandlers]) h();
    });
  }

  /** How it ended, for the error and the log: `exit 1`, `signal SIGKILL`, `exit ?` while it runs. */
  ended() {
    return this.exitCode === null && this.exitSignal ? `signal ${this.exitSignal}` : `exit ${this.exitCode ?? "?"}`;
  }

  onLine(handler: ((line: string) => void) | null) {
    this.lineHandler = handler;
  }

  onExit(handler: () => void): () => void {
    if (this.exited) {
      setImmediate(handler);
      return () => {};
    }
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  write(text: string) {
    try {
      this.child.stdin?.write(text);
    } catch {
      // gone: the exit handler settles the turn
    }
  }

  endInput() {
    try {
      this.child.stdin?.end();
    } catch {}
  }

  /** `tree`: what it started goes too, even what outlives it a moment (a command that ignores SIGTERM). */
  kill(tree = false) {
    if (this.exited) return;
    // Listed before it goes: once it has, what it started belongs to init. (Windows: `end` already takes its tree.)
    const under = tree && process.platform !== "win32" && this.child.pid ? descendantPids(this.child.pid) : [];
    const signal = (s: NodeJS.Signals) => {
      try {
        this.end(s);
      } catch {}
      for (const pid of under) {
        try {
          process.kill(pid, s);
        } catch {}
      }
    };
    signal("SIGTERM");
    const t = setTimeout(() => {
      if (tree || !this.exited) signal("SIGKILL");
    }, 3000);
    t.unref?.();
  }

  /** Ends input (Claude Code exits after the last turn) and kills it if it lingers. */
  close() {
    this.endInput();
    const t = setTimeout(() => this.kill(), 5000);
    t.unref?.();
  }
}

/** How a turn on a process ended: its final event, or the process died before one. */
interface TurnOutcome {
  final?: WireBrainEvent;
  died?: boolean;
  /** Steered messages (`uuid`s) the turn never said it read: the CLI would run them unheard, so the process goes. */
  unread?: string[];
  /** Ended while work it moved to the background still ran: the CLI answers it on its own later (draining). */
  draining?: boolean;
  /** The CLI said nothing for longer than the phase it was in allows, and was stopped (`died` too). */
  stalled?: StallInfo;
  /** Canceled by the CLI's own interrupt (docs/adr/doug-0068-agent-as-cli-session.md §5): the process stays. */
  interrupted?: boolean;
}

/** How long Claude Code may take to end a turn it was told to interrupt before it is killed as before. */
export const INTERRUPT_WAIT_MS = 5000;

/** Claude Code's interrupt on its stream-json stdin: the turn ends with a result, the process and session stay. */
export const interruptLine = (requestId: string) =>
  `${JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "interrupt" } })}\n`;

/**
 * Runs one turn on a process: writes the prompt, emits events (text deltas
 * batched every `deltaMs`), resolves on the turn's `result` or the process
 * exiting first. Abort kills the process.
 *
 * Silence (`brain-silence.ts`): a turn whose CLI prints nothing for longer than the phase it is in allows (waiting
 * for the model, one of its own tools, a compaction; never while a call of ours runs) says so (`stalled`), and the
 * process is stopped: the turn ends as `died` with `stalled`, for the manager to send it again on the resumed session.
 *
 * The request goes on past a `result` (answers joined) while the CLI is sure
 * to run another turn for it: steered messages still queued, work moved to the
 * background still running (Claude Code answers it in a turn of its own when it
 * ends, up to `backgroundWaitMs`), or a background task that ended after the
 * model's last look (its notice starts the next turn).
 */
export function runTurnOnProcess(
  proc: ClaudeProcess,
  prompt: string,
  opts: {
    emit: (e: WireBrainEvent) => void;
    signal?: AbortSignal;
    deltaMs?: number;
    redact?: (text: string) => string;
    /** Streamed text holds back this many characters (the longest secret − 1): a value split between batches never leaves in pieces. */
    redactHold?: number;
    /** Streamed text also holds back from this index on (what a pattern may still match, `tokenShapeTail`). */
    redactTail?: (text: string) => number;
    /** Every line the CLI prints during the turn, as it printed it. */
    onRawLine?: (line: string) => void;
    /** What every user message goes through before the CLI reads it (`neutralizeCliInput`). */
    input?: (text: string) => string;
    /** The turn is canceled: what the CLI's tools run elsewhere stops too. */
    onCancel?: () => void;
    /**
     * A cancel interrupts the turn instead of killing the process (`interruptOnCancel`, docs/adr/doug-0068-agent-as-cli-session.md
     * §5), within `interruptWaitMs` (default `INTERRUPT_WAIT_MS`); past it, killed as before.
     */
    interrupt?: boolean;
    interruptWaitMs?: number;
    /** An urgent message came: a delegated tool's call answers now, so the CLI reaches its boundary. */
    onUrgent?: () => void;
    /** One-shot: stdin closes after the prompt. */
    endInput?: boolean;
    /** How long the CLI's next turn may take to start when it still has steered messages (`STEER_FOLLOW_UP_MS`). */
    followUpMs?: number;
    /** How long work moved to the background may run on after a result (`STEER_BACKGROUND_WAIT_MS`). */
    backgroundWaitMs?: number;
    /** Each `rate_limit_event` of the turn (`rate_limit_info`). */
    onRateLimit?: (info: Record<string, unknown>) => void;
    /**
     * A credential that never refreshes (a coding plan's key, a Claude token): refused once is refused (Claude
     * Code would retry for minutes), so the turn ends at once as `not_logged_in`, with these words.
     */
    refused?: string;
    /** How long each phase may stay quiet (`CLAUDE_SILENCE`; tests: shorter). */
    silence?: ClaudeSilence;
    /** This turn is already the resumed one: a stall now ends it (`stalled` says so to the server). */
    lastTry?: boolean;
  },
): Promise<TurnOutcome> {
  const redact = opts.redact ?? ((s: string) => s);
  const input = opts.input ?? ((s: string) => s);
  const deltaMs = opts.deltaMs ?? DELTA_FLUSH_MS;
  const followUpMs = opts.followUpMs ?? STEER_FOLLOW_UP_MS;
  proc.parser.beginTurn();
  const hold = opts.redact ? Math.max(0, opts.redactHold ?? 0) : 0;
  return new Promise<TurnOutcome>((resolve) => {
    let buf = "";
    /** Redacted text kept back from the last batch (`hold`). */
    let tail = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    /** A cancel asked the CLI to interrupt the turn (`opts.interrupt`): its result ends the turn as canceled. */
    let interrupting = false;
    /** The silence check (`watch` below): set once it found the CLI stalled and stopped it. */
    let stalled: StallInfo | undefined;
    let watch: ReturnType<typeof setInterval> | null = null;
    /** An `api_retry` said the CLI waits until then before trying again: quiet till then was announced. */
    let quietUntil = 0;
    /** Steered messages written to this turn and not yet said read. */
    const outstanding = new Set<string>();
    /** Priority-"now" steers written to this turn and not yet confirmed via `steer_read`. */
    const untakenNowSteers = new Set<string>();
    let turnStartedEmitted = false;
    const emitTurnStarted = () => {
      if (turnStartedEmitted) return;
      turnStartedEmitted = true;
      flush();
      opts.emit({ type: "turn_started" });
    };
    /** Answers of results that came while steered messages were still queued: they lead the final one. */
    const held: string[] = [];
    let followUp: ReturnType<typeof setTimeout> | null = null;
    /** The last result the turn went on from (its answer is in `held`). */
    let heldFinal: WireBrainEvent | null = null;
    const joinText = (texts: string[]) => texts.filter(Boolean).join("\n\n").slice(0, BRAIN_LIMITS.doneText);
    /** A final answer led by the held ones. */
    const joined = (final: WireBrainEvent): WireBrainEvent =>
      final.type === "done" && held.length ? { ...final, text: joinText([...held, final.text]) } : final;
    /** No next turn came (or the process went): the result it went on from ends the turn, with the held answers. */
    const heldEnd = (final: WireBrainEvent): WireBrainEvent =>
      final.type === "done" ? { ...final, text: joinText(held) } : final;
    /** Waiting for work moved to the background to end (not reset by lines: it may print nothing for long). */
    let backgroundWait: ReturnType<typeof setTimeout> | null = null;
    /** This request's tasks in the foreground (one that moves to the background later was "moved"). */
    const foreground = new Set<string>();
    /** Its tasks running in the background → moved there mid-turn (else started there by the model). */
    const background = new Map<string, boolean>();
    /** Background tasks that ended since the model last looked (a tool boundary, a turn start): their notice starts a turn. */
    let unheard = 0;
    /** Past a result, nothing of the next turn seen yet. */
    let between = false;
    const movedRunning = () => [...background.values()].some(Boolean);
    const noteTask = (t: ParsedTask) => {
      if (t.ended) {
        foreground.delete(t.id);
        if (background.delete(t.id)) unheard++;
      } else if (t.backgrounded) {
        // Moved (it ran in the foreground, or began before this request) or started there.
        background.set(t.id, foreground.delete(t.id) || !t.started);
      } else if (t.started) foreground.add(t.id);
    };
    /** Past a result, the work moved aside is over: Claude Code answers it in a turn of its own, about to start. */
    const movedOver = () => {
      if (!backgroundWait || movedRunning()) return;
      clearTimeout(backgroundWait);
      backgroundWait = null;
      const end = heldFinal;
      if (end) followUp = setTimeout(() => finish({ final: heldEnd(end) }), followUpMs);
    };
    const version = () => proc.cliVersion ?? "(version unknown)";
    proc.turn = {
      steer: (messages) => {
        if (settled) return { status: "no_turn" };
        // Stdin closes after a one-shot's prompt: nothing more can go in.
        if (opts.endInput) return { status: "unsupported", reason: "one-shot process" };
        // Not started yet (what it can do unknown): the messages wait for the turn's end, as before.
        if (!proc.initSeen) return { status: "no_turn", reason: "Claude Code is still starting" };
        const support = steerSupport(proc.capabilities);
        if (!support.next) {
          return { status: "unsupported", reason: `Claude Code ${version()} reads messages only between turns` };
        }
        const urgentRequested = messages.some((m) => m.urgent === true && m.waitsForRunningTools !== true);
        // Explicit "Parar e mandar" where the CLI can't move work aside and no person card is open: the engine
        // stops and restarts the turn instead. A delegated call moves aside in its worker, whatever the CLI can do.
        if (urgentRequested && proc.personRequests === 0 && !support.now && !opts.onUrgent) {
          return { status: "unsupported", reason: `Claude Code ${version()} can't take an urgent message mid-turn` };
        }
        let triggeredNow = false;
        const hasInFlightTools = proc.parser.inFlight().length > 0;
        for (const m of messages) {
          const human = m.waitsForRunningTools !== true;
          const useNow = human && proc.personRequests === 0 && support.now && (m.urgent === true || hasInFlightTools);
          const priority = useNow ? "now" : "next";
          proc.write(
            userMessageLine(input(m.text), {
              uuid: m.uuid,
              priority,
              ...(human ? { origin: { kind: "human" } } : {}),
            }),
          );
          outstanding.add(m.uuid);
          if (useNow) {
            untakenNowSteers.add(m.uuid);
            triggeredNow = true;
          }
        }
        if ((triggeredNow || urgentRequested) && proc.personRequests === 0) opts.onUrgent?.();
        return { status: "accepted", accepted: messages.map((m) => m.uuid) };
      },
      task: (t) => {
        noteTask(t);
        movedOver();
      },
    };
    /** Sends the text so far; a batch (`whole` false) keeps back its last `hold` characters for the next one. */
    const flush = (whole = true) => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (!buf && !(whole && tail)) return;
      const text = tail + buf;
      buf = "";
      // A shape is cut on the text as it came: once masked it looks finished, and the rest of it would go out plain.
      if (opts.redactTail) {
        const cut = whole ? text.length : opts.redactTail(text);
        tail = text.slice(cut);
        if (cut > 0) opts.emit({ type: "text_delta", text: redact(text.slice(0, cut)) });
        return;
      }
      // Redacted before cutting: the tail kept for next time can't split a value that was caught.
      const out = redact(text);
      const cut = whole ? out.length : Math.max(0, out.length - hold);
      tail = out.slice(cut);
      if (cut > 0) opts.emit({ type: "text_delta", text: out.slice(0, cut) });
    };
    const clean = (e: WireBrainEvent): WireBrainEvent => {
      if (e.type === "reasoning_delta") return { type: "reasoning_delta", text: redact(e.text) };
      if (e.type === "tool_call") {
        return {
          ...e,
          ...(e.executed ? { executed: { ...e.executed, content: redact(e.executed.content) } } : {}),
          input: redactDeep(e.input ?? {}, redact),
        };
      }
      if (e.type === "done") return { ...e, text: redact(e.text) };
      if (e.type === "error") return { ...e, message: redact(e.message) };
      return e;
    };
    const finish = (out: TurnOutcome) => {
      if (settled) return;
      settled = true;
      if (followUp) clearTimeout(followUp);
      if (backgroundWait) clearTimeout(backgroundWait);
      if (watch) clearInterval(watch);
      proc.turn = null;
      if (stalled && !out.final) {
        out = { ...out, died: true, stalled };
        flush();
        opts.emit({ type: "stalled", ...stalled, resumed: !opts.lastTry });
        opts.onCancel?.();
      }
      if (outstanding.size) out = { ...out, unread: [...outstanding] };
      flush();
      proc.onLine(null);
      offExit();
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(out.final ? { ...out, final: clean(out.final) } : out);
    };
    proc.onLine((line) => {
      if (settled) return;
      opts.onRawLine?.(line);
      if (followUp) clearTimeout(followUp);
      followUp = null;
      const parsed = proc.parser.push(line);
      if (parsed.authRetry && opts.refused) {
        proc.kill();
        finish({
          final: {
            type: "error",
            code: "not_logged_in",
            message: opts.refused,
            retryable: true,
            cause: "auth_rejected",
            ...proc.parser.failure,
          },
        });
        return;
      }
      // The next turn began: it reads the notices that came before it.
      if (parsed.turnStart) emitTurnStarted();
      if (between && (parsed.turnStart || parsed.events.length > 0)) {
        between = false;
        unheard = 0;
      }
      if (parsed.boundary) unheard = 0;
      if (parsed.retryInMs) quietUntil = Math.max(quietUntil, Date.now() + parsed.retryInMs);
      if (parsed.task) noteTask(parsed.task);
      if (parsed.rateLimit) opts.onRateLimit?.(parsed.rateLimit);
      movedOver();
      for (const e of parsed.events) {
        if (e.type === "steer_read") {
          // Only ours (the list may name messages this turn never sent).
          const ours = e.uuids.filter((u) => {
            const had = outstanding.delete(u);
            untakenNowSteers.delete(u);
            return had;
          });
          if (ours.length) {
            flush();
            opts.emit({ type: "steer_read", uuids: ours });
          }
          continue;
        }
        if (e.type === "text_delta") {
          buf += e.text;
          if (!timer) timer = setTimeout(() => flush(false), deltaMs);
          continue;
        }
        flush();
        opts.emit(clean(e));
      }
      const final = parsed.final;
      if (!final) return;
      // The interrupted turn's result: the turn ends canceled, its process kept for the next one.
      if (interrupting) {
        finish({ final: canceled, interrupted: true });
        return;
      }
      // Not this request's: the CLI closed the notice of commands that died with the process before it, and runs the
      // prompt next. Taken as the answer it read as an empty turn, and the real one ran with nobody listening.
      if (parsed.emptyNotice && !heldFinal && final.type === "done") {
        unheard = 0;
        proc.parser.beginTurn();
        return;
      }
      // A priority-"now" steer aborted running tools (docs/adr/doug-0091-steer-like-lab.md): close their pending chips
      // and keep the turn open while the CLI starts the follow-up turn that reads the steer.
      if (parsed.abortedTools && !opts.signal?.aborted && !proc.exited && untakenNowSteers.size > 0) {
        flush();
        for (const call of parsed.interruptedTools ?? []) {
          opts.emit(
            clean({
              type: "tool_call",
              id: call.id,
              name: call.name,
              input: call.input,
              executed: { content: "Interrupted by user message.", isError: true },
            }),
          );
        }
        if (final.type === "done") {
          if (final.text) held.push(final.text);
          heldFinal = final;
        }
        between = true;
        unheard = 0;
        proc.parser.beginTurn();
        followUp = setTimeout(() => finish(heldFinal ? { final: heldEnd(heldFinal) } : { died: true }), followUpMs);
        return;
      }
      // The CLI runs another turn for this request: steered messages still queued (the turn ended before
      // a tool boundary), work moved to the background still running, or a background task's notice the
      // model never saw. This request goes on until that turn's result and the answers join. A plan
      // limit or a failed login ends it (the next turn would fail the same way).
      const goesOn = final.type === "done" || (final.type === "error" && final.code === "claude_failed");
      const queuedMessages = (outstanding.size > 0 && parsed.queued !== 0) || untakenNowSteers.size > 0;
      const work = movedRunning();
      const notice = unheard > 0;
      unheard = 0;
      if (goesOn && !proc.exited && (queuedMessages || work || notice)) {
        if (final.type === "done" && final.text) held.push(final.text);
        heldFinal = final;
        between = true;
        proc.parser.beginTurn();
        if (work) {
          // Bounded: past it the request ends with what it has; the process drains (answers that work later, unheard).
          backgroundWait ??= setTimeout(
            () => finish({ final: heldEnd(final), draining: true }),
            opts.backgroundWaitMs ?? STEER_BACKGROUND_WAIT_MS,
          );
        } else followUp = setTimeout(() => finish({ final: heldEnd(final) }), followUpMs);
        return;
      }
      finish({ final: joined(final) });
    });
    // Gone after a result it went on from: that result ends the turn (running it again would redo its tools).
    const offExit = proc.onExit(() => finish(heldFinal ? { final: heldEnd(heldFinal) } : { died: true }));
    const canceled: WireBrainEvent = {
      type: "error",
      code: "canceled",
      message: "The turn was canceled.",
      retryable: false,
    };
    function onAbort() {
      if (opts.interrupt && !proc.exited && !opts.endInput) {
        interrupting = true;
        opts.onCancel?.();
        proc.write(interruptLine(crypto.randomUUID()));
        const late = setTimeout(() => {
          if (settled) return;
          proc.kill();
          finish({ final: canceled });
        }, opts.interruptWaitMs ?? INTERRUPT_WAIT_MS);
        late.unref?.();
        return;
      }
      proc.kill();
      opts.onCancel?.();
      finish({ final: canceled });
    }
    // Silence (see above): never between a result and the turn the CLI runs next (their own timers bound that).
    const limits = opts.silence ?? CLAUDE_SILENCE;
    const begun = Date.now();
    let lastTick = begun;
    /** When the computer woke from sleep: the clock jumped over time nothing could print in. */
    let wokeAt = 0;
    watch = setInterval(() => {
      const tick = Date.now();
      if (tick - lastTick > 3 * limits.checkMs) wokeAt = tick;
      lastTick = tick;
      if (settled || stalled || between) return;
      const limit = silenceLimit(
        {
          tools: proc.parser.inFlight(),
          compacting: proc.parser.compacting,
          bridgeCalls: proc.bridgeCalls,
          bashDefaultMs: proc.bashDefaultMs,
          apiTimeoutMs: proc.apiTimeoutMs,
          ownSettings: proc.ownSettings,
        },
        limits,
      );
      if (!limit) return;
      const floor = Math.max(begun, proc.bridgeChangedAt, quietUntil, wokeAt);
      const silent = tick - Math.max(floor, proc.lastLineAt);
      const quiet = tick - Math.max(floor, proc.lastOutputAt);
      // Out of a block `quiet` is `silent`: the open-block bound never cuts a phase's own limit shorter.
      if (silent <= limit.ms && quiet <= Math.max(limit.ms, limits.openBlockMs)) return;
      stalled = {
        phase: limit.phase,
        ...(limit.tool
          ? { tool: limit.tool.name.slice(0, BRAIN_LIMITS.toolName), label: redact(stallLabel(limit.tool)) }
          : {}),
        silentMs: quiet,
      };
      // Said (and delegated tools canceled) only if no result beats its exit (`finish`).
      proc.kill(true);
      // Its exit ends the turn; one that won't go ends it anyway, left to its kill.
      const late = setTimeout(() => finish({ died: true }), STALL_EXIT_WAIT_MS);
      late.unref?.();
    }, limits.checkMs);
    watch.unref?.();
    if (opts.signal?.aborted) return onAbort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    proc.write(userMessageLine(input(prompt)));
    if (proc.initSeen) emitTurnStarted();
    if (opts.endInput) proc.endInput();
  });
}

// ── The manager ──────────────────────────────────────────────────────────────

export interface BrainManagerOptions {
  /** `<runner home>/brains`: per-process files (system prompt, MCP config, settings), mode 600. */
  root: string;
  /** How to start Claude Code (tests: a fake script). Default `["claude"]`. */
  claudeCommand?: string[];
  /** Where Claude Code keeps sessions (default `$CLAUDE_CONFIG_DIR` or `~/.claude`). */
  claudeHome?: string;
  /**
   * Protocol 13: the accounts' folders (ADR 0041); without it a turn with an account is `account_missing`.
   * Protocol 19: what each turn's `rate_limit_event` says, for its account (or `OWN_USAGE_ID`).
   */
  accounts?: {
    accountDir(kind: AccountKind, id: string): string | null;
    /** System mode, in a worker (protocol 29): this agent's own folder for an account root keeps (`AccountGrant`). */
    agentHome?(kind: AccountKind, id: string): string | null;
    noteRateLimit?(key: string, info: unknown): void;
  };
  /** The local MCP bridge (where the daemon listens and how to start `agentes-runner mcp`). */
  mcp?: { socketPath: string; command: string[] };
  /** The runner's home (its accounts among it): turns never read it. */
  runnerHome?: string;
  /** How Claude Code starts (a worker under systemd: in the agent's AI CLIs slice, `scope-gate.ts`). */
  spawn?: Spawn;
  idleMs?: number;
  /** Tests: override per-profile idle windows when `idleMs` is unset. */
  tierIdleMs?: { default: number; coding: number };
  maxProcesses?: number;
  deltaMs?: number;
  /** Tests: `STEER_FOLLOW_UP_MS`. */
  steerFollowUpMs?: number;
  /** Tests: `STEER_BACKGROUND_WAIT_MS`. */
  steerBackgroundWaitMs?: number;
  /** Tests: `STRAY_TURN_WAIT_MS`. */
  strayWaitMs?: number;
  /** Tests: `OWN_TURN_DUE_WAIT_MS`. */
  dueWaitMs?: number;
  /** Tests: `MCP_MISSING_RETRY_MS`. */
  mcpRetryMs?: number;
  /** Called when a turn finishes on process `id`, so the MCP bridge can release tracked person waits. */
  onTurnEnd?: (id: string) => void;
  /** Tests: how long each phase of a turn may stay quiet (`CLAUDE_SILENCE`). */
  silence?: ClaudeSilence;
  /** Tests: timeout for outgoing control requests (`CONTROL_REQUEST_MS`). */
  controlTimeoutMs?: number;
  /** Whether a person's browser handoff (`pending` or `active`) holds this agent's session open (doug-0095 §2). */
  hasHandoff?: (agentId: string) => boolean;
  /** Clock for idle and held-work ceilings (tests). */
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * What a session's last turn launched its process with (`prewarm`). `ctx` is null for one read back from disk after
 * the runner restarted: the agent's folder, secrets and sign-in are looked up again, as its next turn would.
 */
interface Launch {
  session: string;
  cwd: string;
  req: BrainTurnRequest;
  ctx: BrainTurnContext | null;
  at: number;
}

/** A launch as kept on disk (`<root>/launches`): the request without the turn's own prompt and run token. */
interface KeptLaunch {
  key: string;
  agentId: string;
  session: string;
  req: BrainTurnRequest;
  at: number;
}

/** What `prewarm` needs to start a launch read back from disk: the agent's own context, as a turn gets it. */
export type PrewarmBase = Omit<BrainTurnContext, "emit" | "signal">;

interface Live {
  key: string;
  agentId: string;
  id: string;
  proc: ClaudeProcess;
  /** The account folder it signs in with; null: the computer's own sign-in. */
  account: string | null;
  /** Launch settings: a turn asking for others restarts the process (resumed). */
  sig: string;
  /** Structural launch settings fields used to compute `cli_config_restart` diff field names. */
  sigParts: Record<string, unknown>;
  /** The skills it started with (`--plugin-dir`). */
  skills: string[];
  /** Model, effort and speed currently applied to this process (updated via live setters, doug-0093 / doug-0172). */
  appliedModel: string | null;
  appliedEffort: BrainEffort | null;
  appliedSpeed: BrainSpeed;
  /** What `ran` remembers for it: the session, in its account. */
  ranKey: string;
  /** Where its session's first system text is kept (`sessionSystem`). */
  keptSystem: string;
  /** Its per-process files. */
  dir: string;
  /** Delegated: its bridge at the agent's worker, as root told it last. */
  bridged?: { frame: DelegatedFrame; to: DelegatedTurn };
  cwd: string;
  /**
   * The checkout's CLAUDE.md and AGENTS.md go with the conversation in the first message, not in the system text: a
   * session a protocol-40 runner of before kept that way.
   */
  repoInFirst: boolean;
  /** A new session: its next turn opens with "# This conversation" (protocol 40, `turnPrompt`). */
  opening: boolean;
  busy: boolean;
  tier: BrainIdleTier;
  lastUsed: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  persistent: boolean;
  /** `drop` ran: a process closed while idle exits after, and its exit handler drops it again. */
  dropped?: boolean;
}

/** What the bridge needs for one process's MCP server: its local token, and the run it works for now. */
interface BridgeEntry {
  token: string;
  cwd: string;
  folder: string;
  runId: string | null;
  runToken: string | null;
  redact?: (text: string) => string;
  /** Its process, which waits on the bridge while a call of it runs (`bridgeCall`). */
  proc?: ClaudeProcess;
}

/** What root tells the agent's worker of one process, but who it is for (`DelegatedBridge`). */
export type DelegatedFrame = Omit<DelegatedBridge, "agent" | "socketPath">;

/** A turn on a sign-in several agents share: what this manager needs of root (`account-brains.ts`), nothing else. */
export interface DelegatedTurn {
  /** The sign-in's `CLAUDE_CONFIG_DIR`: only a transcript's name is ever looked at there. */
  configDir: string;
  /** `run/<agent uid>`: this agent's per-process files and `sessions.json`. */
  room: string;
  /** How the CLI reaches the worker's tools: the relay's command and the socket it dials. */
  relay: { socketPath: string; command: string[] };
  /** The turn's folder, as the agent's worker resolved it. */
  where(cwd?: string): Promise<TurnContext>;
  /** What the folder says for the system text, read by the worker. */
  text(cwd: string): Promise<string>;
  /** How the CLI starts at `cwd`: command, the whole environment and spawn's own folder. */
  launch(cwd: string): Promise<{ command: string[]; env: NodeJS.ProcessEnv; cwd: string }>;
  /** A transcript into another folder's project (`carryClaudeSession`), by the sign-in's user: root opens none. */
  carry(from: string, to: string): void;
  /** Opens or updates the process's bridge; resolves once the worker has it. A null `token` closes it. */
  bridge(frame: DelegatedFrame): Promise<void>;
  cancel(session: string): void;
  detach(session: string): void;
  /** A background task's CLI: what its tools are told, and each line it prints, for the task's logs. */
  task?: { kind: "mission" | "local"; line(line: string): void };
}

export interface BrainTurnContext {
  agent: AgentScope;
  /** The agent's folder (real path). */
  folder: string;
  secrets?: TaskSecrets | null;
  emit: (e: WireBrainEvent) => void;
  signal?: AbortSignal;
  /** Protocol 10: folders allowed for the agent besides its own (real paths): `cwd` may be inside one, `--add-dir` each. */
  grants?: string[];
  /** Set by the manager (ADR 0041): the turn's account folder, its Claude Code home. */
  accountHome?: string;
  /** Set by the manager (protocol 20): that folder's coding plan and key. */
  planKey?: { provider: PlanId; key: string };
  /** System mode, in a worker (protocol 29): what root handed this turn for its account. */
  grant?: AccountGrant;
  /** Set by the manager from `grant`: the account's Claude token, in the CLI's env only. */
  oauthToken?: string;
  /** Root, a sign-in several agents share: the CLI runs as its user and the agent's worker does the rest. */
  delegated?: DelegatedTurn;
}

/** A session is remembered per account: the same id in another account's folder is another session. */
const ranKeyOf = (req: BrainTurnRequest, session: string) =>
  typeof req.account === "string" && req.account ? `${req.account}:${session}` : session;

/**
 * A conversation that moves to another folder (the agent's folder, then its
 * checkout `repos/owner/name` once cloned) keeps its Claude Code session:
 * Claude Code resumes only from the folder's own project, so the newest copy
 * of the session is copied there first. Best effort.
 */
export function carryClaudeSession(claudeHome: string, cwd: string, session: string) {
  const target = claudeSessionFile(claudeHome, cwd, session);
  const newest = newestClaudeSession(claudeHome, session, statSync);
  if (!newest || newest === target) return;
  try {
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(newest, target);
  } catch {
    // unreadable: Claude Code decides as before
  }
}

/** The session's most recently written transcript in any of the home's projects. */
function newestClaudeSession(claudeHome: string, session: string, look: typeof lstatSync) {
  const projects = path.join(claudeHome, "projects");
  let newest: { file: string; mtime: number } | null = null;
  try {
    for (const dir of readdirSync(projects)) {
      const file = path.join(projects, dir, `${session}.jsonl`);
      const st = look(file, { throwIfNoEntry: false });
      if (st?.isFile() && (!newest || st.mtimeMs > newest.mtime)) newest = { file, mtime: st.mtimeMs };
    }
  } catch {
    // no projects folder, or unreadable
  }
  return newest?.file ?? null;
}

/** What a turn says when its account's token is refused. */
export const TOKEN_REFUSED = "Claude refused this account's sign-in. Sign in again in AI accounts.";

const errorEvent = (code: string, message: string, retryable: boolean): WireBrainEvent => ({
  type: "error",
  code,
  message: message.slice(0, BRAIN_LIMITS.message),
  retryable,
});

/** What a dead process's stderr says went wrong (`errorLineOf`), with the turn's secrets masked. */
const redactedLine = (stderr: string, ctx: BrainTurnContext) => {
  const line = errorLineOf(stderr).slice(0, 500);
  return ctx.secrets?.redact ? ctx.secrets.redact(line) : line;
};

export class BrainManager {
  private readonly live = new Map<string, Live>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly bridge = new Map<string, BridgeEntry>();
  /** The process each run's turn is on now (live steering finds it by run). */
  private readonly running = new Map<string, Live>();
  /** Sessions that answered here (`ranKeyOf`): resumed next time even where Claude Code's folder can't be looked at. */
  private readonly ran = new Set<string>();
  private closed = false;
  /** The accounts its agent thinks with, as root last said (`keepAccount`); undefined: not said. */
  private keep: ReadonlySet<string> | undefined;
  /** The same per agent, where one manager runs several agents' CLIs (root's). */
  private readonly keeps = new Map<string, ReadonlySet<string>>();
  /** Ended background shells of sessions with no process to tell, by `brainKey`: their next turn hears of them. */
  private readonly notices = new Map<string, ToolNotice[]>();
  /** CLI versions whose live setters (`set_model` / `apply_flag_settings`) failed: fall back to process restart. */
  private readonly liveSettersUnsupported = new Set<string>();
  /** Count of structural process restarts due to configuration changes (docs/adr/doug-0093-stable-cli-session.md). */
  private configRestarts = 0;
  /**
   * Each session's last launch (`brainKey`): what its process started with, kept after the process closed so
   * `prewarm` can start it again, the same, before its next turn. Never a delegated turn's (its worker link is that
   * turn's), nor one on a sign-in root lent it, nor a background one's (nothing stays alive for those). Kept on disk
   * too (`launchDir`): the runner restarts several times a day (its updates), and a restart forgot every launch.
   */
  private readonly launches = new Map<string, Launch>();
  private launchesRead = false;
  private readonly log: (line: string) => void;

  constructor(private readonly opts: BrainManagerOptions) {
    this.log = opts.log ?? (() => {});
  }

  /** Number of structural config-triggered process restarts recorded by this manager. */
  get configRestartCount() {
    return this.configRestarts;
  }

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * System mode, in a worker: the account its agent thinks with now (null: none), as root says on each change.
   * A process on any other account closes, a busy one once its turn ends, so no process of this agent's user
   * keeps a sign-in the agent left or one that was removed.
   */
  keepAccount(account: string | null, also: readonly string[] = [], agentId?: string) {
    const keep = new Set([...(account ? [account] : []), ...also]);
    if (agentId === undefined) this.keep = keep;
    else this.keeps.set(agentId, keep);
    for (const l of [...this.live.values()]) if (!l.busy && this.left(l)) this.drop(l);
  }

  /** On an account its agent no longer thinks with (the computer's own sign-in is none). */
  private left(l: Live) {
    const keep = this.keeps.get(l.agentId) ?? this.keep;
    return keep !== undefined && l.account !== null && !keep.has(l.account);
  }

  /** New limits from the config: idle time for processes started from now on (`null` restores tier defaults), cap at once. */
  setLimits(limits: { idleMs?: number | null; maxProcesses?: number }) {
    if (limits.idleMs === null) delete this.opts.idleMs;
    else if (limits.idleMs !== undefined) this.opts.idleMs = limits.idleMs;
    if (limits.maxProcesses !== undefined) {
      this.opts.maxProcesses = limits.maxProcesses;
      for (const agentId of new Set([...this.live.values()].map((l) => l.agentId))) this.trim(agentId);
    }
  }

  /** Idle window in ms for `tier` (`idleMs` override wins over profile defaults). */
  idleMsFor(tier: BrainIdleTier): number {
    if (this.opts.idleMs !== undefined) return this.opts.idleMs;
    if (this.opts.tierIdleMs) return tier === "coding" ? this.opts.tierIdleMs.coding : this.opts.tierIdleMs.default;
    return tier === "coding" ? BRAIN_CODING_IDLE_MS : BRAIN_DEFAULT_IDLE_MS;
  }

  /** Persistent processes alive now (tests, status). */
  get size() {
    return this.alive();
  }

  /** The cap is per agent: on a person's computer one agent's turns never close another's warm process. */
  private alive(agentId?: string) {
    return [...this.live.values()].filter(
      (l) => l.persistent && !l.proc.exited && (agentId === undefined || l.agentId === agentId),
    ).length;
  }

  /** Whether the session `key` (`brainKey`) has an open process: its next turn starts no new CLI. */
  warm(key: string) {
    const l = this.live.get(key);
    return l !== undefined && !l.proc.exited;
  }

  /** The live process of a session, if any (tests). */
  process(agentId: string, session: string): ClaudeProcess | undefined {
    return this.live.get(brainKey(agentId, session))?.proc;
  }

  /** Whether a process of that sign-in is open: a turn, or the one kept after it (`null`: the computer's own). */
  holds(account: string | null): boolean {
    const open = (l: Live) => l.account === account && !l.proc.exited;
    return [...this.live.values()].some(open) || [...this.running.values()].some(open);
  }

  /**
   * For the MCP bridge: the token of a brain process's MCP server, the run it
   * works for now (its calls are relayed for that run) and whether a turn runs.
   */
  mcpTask(id: string): McpTaskInfo | null {
    const b = this.bridge.get(id);
    if (!b) return null;
    return {
      token: b.token,
      missionId: "",
      running: b.runId !== null,
      // Between turns the process lives on, but nothing is relayed (never with an ended run's token).
      ...(b.runId === null ? { idle: true } : {}),
      cwd: b.cwd,
      folder: b.folder,
      ...(b.runId ? { runId: b.runId } : {}),
      // The run's server-issued bridge token (ADR 0032): the server maps each call to the run.
      ...(b.runToken && isRunToolToken(b.runToken) ? { serverToken: b.runToken } : {}),
      ...(b.redact ? { redact: b.redact } : {}),
    };
  }

  /**
   * The MCP bridge started relaying a call of the process `id` (+1) or answered it (-1): meanwhile the CLI waits on us
   * (a permission prompt may wait for a person), so its turn's silence isn't the CLI's (`brain-silence.ts`).
   */
  bridgeCall(id: string, delta: 1 | -1) {
    const proc = this.bridge.get(id)?.proc;
    if (!proc) return;
    proc.bridgeCalls = Math.max(0, proc.bridgeCalls + delta);
    proc.bridgeChangedAt = Date.now();
  }

  /**
   * A person-facing card opened (+1) or settled (-1) on process `id` (docs/adr/doug-0091-steer-like-lab.md):
   * while `personRequests > 0`, live steers wait instead of preempting running tools.
   */
  personWait(id: string, delta: 1 | -1) {
    const proc = this.bridge.get(id)?.proc;
    if (!proc) return;
    proc.personRequests = Math.max(0, proc.personRequests + delta);
  }

  /**
   * Protocol 15: messages for the turn of `runId` in progress, on the agent's
   * process for that session (another agent's turn is never reached).
   */
  steer(agentId: string, req: BrainSteerRequest): BrainSteerReply {
    const live = this.running.get(req.runId);
    if (!live || live.key !== brainKey(agentId, req.session) || live.proc.exited) return { status: "no_turn" };
    return live.proc.turn?.steer(req.messages) ?? { status: "no_turn" };
  }

  /** Whether this manager runs that turn now (root: a `brain.steer` goes here, not to the worker). */
  hosts(runId: string) {
    return this.running.has(runId);
  }

  /** A worker's word on a background shell of one of its agent's sessions. */
  toolNotice(agentId: string, n: ToolNotice) {
    const key = brainKey(agentId, n.session);
    const live = this.live.get(key);
    if (live && !live.proc.exited) return live.proc.toolNotice(n);
    if (n.status === "running") return;
    const held = this.notices.get(key) ?? [];
    if (held.length >= NOTICES_KEPT || (!held.length && this.notices.size >= NOTICE_SESSIONS_KEPT)) return;
    this.notices.set(key, [...held, n]);
  }

  /** One turn; resolves with its final event (also emitted). Turns of one session queue. */
  async turn(req: BrainTurnRequest, ctx: BrainTurnContext): Promise<WireBrainEvent> {
    const final = await this.turnInner(req, ctx).catch((err: unknown) =>
      err instanceof RunnerError
        ? errorEvent(err.code === "not_found" ? "bad_request" : err.code, err.message, false)
        : errorEvent("internal", err instanceof Error ? err.message : String(err), false),
    );
    ctx.emit(final);
    return final;
  }

  private async turnInner(req: BrainTurnRequest, ctx: BrainTurnContext): Promise<WireBrainEvent> {
    if (this.closed) return errorEvent("runner_stopping", "The runner is stopping.", true);
    if (req.kind !== "claude_code") {
      return errorEvent("unsupported", `This runner has no ${String(req.kind)} brain.`, true);
    }
    if (typeof req.runId !== "string" || !RUN_ID.test(req.runId))
      throw new RunnerError("bad_request", "Invalid run id");
    const session = typeof req.session?.id === "string" ? req.session.id : "";
    if (!SESSION_ID.test(session)) throw new RunnerError("bad_request", "The session must be a UUID");
    if (typeof req.prompt !== "string" || !req.prompt.trim()) throw new RunnerError("bad_request", "Empty prompt");
    const chat = req.permissions?.mode === "chat";
    if (ctx.delegated) {
      if (req.personalMcp === true && !chat) return errorEvent("unsupported", PERSONAL_MCP_REFUSED, false);
      const at = await ctx.delegated.where(chat || typeof req.cwd !== "string" ? undefined : req.cwd);
      return this.queueTurn(session, at.cwd, req, {
        ...ctx,
        folder: at.folder,
        accountHome: ctx.delegated.configDir,
        secrets: { env: {}, redact: redactTokenShapes },
      });
    }
    const placed = await this.placeTurn(req, ctx);
    if ("type" in placed) return placed;
    return this.queueTurn(session, placed.cwd, req, placed.ctx);
  }

  private async queueTurn(session: string, cwd: string, req: BrainTurnRequest, ctx: BrainTurnContext) {
    const key = brainKey(ctx.agent.id, session);
    const prev = this.chains.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.runTurn(key, session, cwd, req, ctx));
    this.chains.set(key, run);
    try {
      return await run;
    } finally {
      if (this.chains.get(key) === run) this.chains.delete(key);
    }
  }

  private desiredModelOf(req: BrainTurnRequest, ctx: BrainTurnContext): string | null {
    const keyPlan = ctx.planKey ? planOf(ctx.planKey.provider) : undefined;
    const plan = keyPlan && planForTurn(keyPlan, req.model);
    const raw = plan ? claudeCodeModel(plan, req.model) : typeof req.model === "string" ? req.model : undefined;
    return raw && MODEL.test(raw) ? raw : null;
  }

  /**
   * Where a turn of the agent's own runs (not a delegated one), and on which sign-in: its folder or the one it names
   * inside what it may use, and the account's folder (ADR 0041). An error event when it can't run.
   */
  private async placeTurn(
    req: BrainTurnRequest,
    ctx: BrainTurnContext,
  ): Promise<{ cwd: string; ctx: BrainTurnContext } | WireBrainEvent> {
    const chat = req.permissions?.mode === "chat";
    let cwd = ctx.folder;
    // A `chat` turn starts in the agent's own folder, whatever the request names.
    if (!chat && typeof req.cwd === "string" && req.cwd.trim() !== "") {
      const resolved = await resolveForAgent(ctx.folder, ctx.grants, req.cwd);
      if (!resolved.exists) throw new RunnerError("not_found", `The folder ${req.cwd} doesn't exist`);
      if (!statSync(resolved.abs).isDirectory()) throw new RunnerError("bad_request", `${req.cwd} is not a folder`);
      cwd = resolved.abs;
    }
    // ADR 0041: the account's folder or nothing (never the machine's own sign-in instead). One root keeps
    // (protocol 29) thinks in this agent's own folder for it, with what root handed over.
    const account: unknown = req.account;
    if (account !== undefined && account !== null && account !== "") {
      if (!isAccountId(account)) throw new RunnerError("bad_request", "Invalid account id");
      const signIn = await accountSignIn(this.opts.accounts, "claude_code", account, ctx.grant);
      if (signIn === "signed_out") return errorEvent("not_logged_in", ACCOUNT_SIGNED_OUT, true);
      if (signIn === "missing") return errorEvent("account_missing", ACCOUNT_MISSING_MESSAGE.claude_code, false);
      ctx = {
        ...ctx,
        accountHome: signIn.home,
        ...(signIn.planKey ? { planKey: signIn.planKey } : {}),
        ...(signIn.token ? { oauthToken: signIn.token } : {}),
        secrets: withSignIn(ctx.secrets, signIn),
      };
    }
    return { cwd, ctx };
  }

  private rememberLaunch(key: string, launch: Omit<Launch, "at" | "ctx"> & { ctx: BrainTurnContext }) {
    this.readLaunches();
    this.launches.delete(key);
    // Nothing of the turn itself: its output, its stop and its prompt belong to it alone.
    const ctx: BrainTurnContext = { ...launch.ctx, emit: () => {} };
    delete ctx.signal;
    const at = this.now();
    this.launches.set(key, { ...launch, ctx, at });
    for (const old of this.launches.keys()) {
      if (this.launches.size <= PREWARM_LAUNCHES_KEPT) break;
      this.forgetLaunch(old);
    }
    // On disk, the request only: the folder, secrets and sign-in are looked up again (`placeTurn`), and the turn's
    // own prompt and run token stay with it.
    const { prompt: _prompt, mcp: _mcp, ...rest } = launch.req;
    const req: BrainTurnRequest = { ...rest, prompt: "", mcp: { token: "" } };
    const kept: KeptLaunch = { key, agentId: ctx.agent.id, session: launch.session, req, at };
    try {
      const dir = this.launchDir();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = this.launchFile(key);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (err) {
      this.log(`brain launch not kept on disk: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Where the launches are kept across restarts: under the manager's root, which turns never read. */
  private launchDir() {
    return path.join(this.opts.root, "launches");
  }

  private launchFile(key: string) {
    return path.join(this.launchDir(), `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);
  }

  private forgetLaunch(key: string) {
    this.launches.delete(key);
    rmSync(this.launchFile(key), { force: true });
  }

  /** Once per manager: the launches a runner before this restart kept, the recent ones, oldest first. */
  private readLaunches() {
    if (this.launchesRead) return;
    this.launchesRead = true;
    let names: string[] = [];
    try {
      names = readdirSync(this.launchDir()).filter((n) => n.endsWith(".json"));
    } catch {
      return;
    }
    const read: { key: string; launch: Launch }[] = [];
    for (const name of names) {
      const file = path.join(this.launchDir(), name);
      try {
        const kept = JSON.parse(readFileSync(file, "utf8")) as KeptLaunch;
        const fresh =
          typeof kept.at === "number" &&
          this.now() - kept.at <= PREWARM_LAUNCH_MS &&
          typeof kept.session === "string" &&
          SESSION_ID.test(kept.session) &&
          kept.key === brainKey(kept.agentId, kept.session) &&
          kept.req?.kind === "claude_code";
        if (!fresh) {
          rmSync(file, { force: true });
          continue;
        }
        read.push({ key: kept.key, launch: { session: kept.session, cwd: "", req: kept.req, ctx: null, at: kept.at } });
      } catch {
        rmSync(file, { force: true });
      }
    }
    read.sort((a, b) => a.launch.at - b.launch.at);
    for (const { key, launch } of read.slice(-PREWARM_LAUNCHES_KEPT))
      if (!this.launches.has(key)) this.launches.set(key, launch);
  }

  /**
   * The person started typing in a conversation of this session (protocol 79): its process starts now, as its last
   * turn launched it, so the next turn finds it warm instead of waiting for the CLI to start (a cold start). Exactly
   * the process the last turn would have left had it not idled out or given way to another conversation: a turn
   * that asks for other launch settings restarts it as it would any warm one. Starts nothing over the agent's cap
   * unless an idle process can give way, as a turn would, and nothing for a session it has no launch of. A launch a
   * runner before a restart kept (on disk) starts from `base`, the agent's context as its handler gives a turn.
   */
  async prewarm(agentId: string, session: string, base?: PrewarmBase): Promise<MachineReplies["brain.prewarm"]> {
    if (this.closed || !SESSION_ID.test(session)) return { status: "unknown" };
    const key = brainKey(agentId, session);
    if (this.warm(key)) return { status: "warm" };
    if (this.chains.has(key)) return { status: "busy" };
    this.readLaunches();
    const launch = this.launches.get(key);
    if (!launch || this.now() - launch.at > PREWARM_LAUNCH_MS || (!launch.ctx && base?.agent.id !== agentId)) {
      if (launch && this.now() - launch.at > PREWARM_LAUNCH_MS) this.forgetLaunch(key);
      return { status: "unknown" };
    }
    const started = (async (): Promise<MachineReplies["brain.prewarm"]> => {
      let { cwd, req, ctx } = launch;
      // Kept on disk by a turn before the restart: the session ran, as `ran` would have remembered.
      const fromDisk = !ctx;
      if (!ctx) {
        // Read back from disk: placed again as its next turn will be, so the process is the one that turn keeps.
        // A locked-down (`chat`) turn gets neither the agent's secrets nor its folders (`doBrainTurn`).
        const { secrets, grants, ...own } = base as PrewarmBase;
        const chat = req.permissions?.mode === "chat";
        const placed = await this.placeTurn(req, {
          ...own,
          secrets: chat ? null : (secrets ?? null),
          ...(grants && !chat ? { grants } : {}),
          emit: () => {},
        });
        if ("type" in placed) return { status: "unknown" };
        ({ cwd, ctx } = placed);
        this.launches.set(key, { ...launch, cwd, ctx });
      }
      if (this.alive(agentId) >= this.max) {
        const idle = this.lruIdle(agentId);
        if (!idle) return { status: "busy" };
        this.closeIdle(idle, "for a conversation someone is typing in");
      }
      await yieldRoute("claude_code", ctx.accountHome);
      if (this.closed || this.live.has(key)) return { status: this.live.has(key) ? "warm" : "unknown" };
      const sigParts = this.signatureParts(cwd, req, ctx);
      const resume = this.resumeFor(cwd, session, req, ctx, fromDisk);
      const live = await this.spawn(key, session, cwd, req, ctx, JSON.stringify(sigParts), sigParts, true, resume);
      // Nobody's turn yet: idle, and closed soon when none comes.
      live.busy = false;
      live.lastUsed = this.now();
      live.idleTimer = setTimeout(() => {
        if (live.busy || live.dropped) return;
        if (!this.canRelease(live)) return this.armIdle(live);
        this.log(`brain process ${session.slice(0, 8)} started ahead, no turn came; closing`);
        this.drop(live);
      }, PREWARM_UNUSED_MS);
      live.idleTimer.unref?.();
      this.log(`[${ctx.agent.handle}] brain process for ${session.slice(0, 8)} started ahead (someone is typing)`);
      return { status: "started" };
    })().catch((err: unknown) => {
      this.log(`brain prewarm for ${session.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
      return { status: "unknown" } as const;
    });
    // A turn arriving meanwhile waits for it, then finds the process warm.
    this.chains.set(key, started);
    try {
      return await started;
    } finally {
      if (this.chains.get(key) === started) this.chains.delete(key);
    }
  }

  private desiredEffortOf(req: BrainTurnRequest): BrainEffort | null {
    return isBrainEffort(req.effort) ? req.effort : null;
  }

  /**
   * Structural launch settings (docs/adr/doug-0093-stable-cli-session.md). Excludes `model` and `effort` for standard
   * accounts so changes apply live via control requests without cold-starting the CLI. For coding plans (`planKey`),
   * hashes the endpoint/env settings from `planForTurn` so switching to a model on a different endpoint restarts cleanly.
   */
  private signatureParts(cwd: string, req: BrainTurnRequest, ctx: BrainTurnContext): Record<string, unknown> {
    const mode = req.permissions?.mode === "plan" || req.permissions?.mode === "chat" ? req.permissions.mode : "work";
    const secret = ctx.planKey?.key ?? ctx.oauthToken;
    const keyPlan = ctx.planKey ? planOf(ctx.planKey.provider) : undefined;
    const plan = keyPlan && planForTurn(keyPlan, req.model);
    const planModel = plan ? claudeCodeModel(plan, req.model) : undefined;
    const planEnv = plan
      ? createHash("sha256")
          .update(JSON.stringify(accountSettingsEnv(plan, planModel)))
          .digest("hex")
          .slice(0, 16)
      : null;
    const activeSkills = mode === "work" && !ctx.delegated ? cliSkillsOf(req.skills) : [];
    const skills =
      activeSkills.length > 0
        ? createHash("sha256")
            .update(
              JSON.stringify(
                [...activeSkills]
                  .sort((a, b) => a.slug.localeCompare(b.slug))
                  .map((s) => [s.slug, s.description, s.body]),
              ),
            )
            .digest("hex")
            .slice(0, 16)
        : null;
    return {
      cwd,
      personal: req.personalMcp === true,
      perm: req.permissions ?? null,
      // Folders allowed or removed on the machine: the process restarts (resumed) with the new `--add-dir`s.
      dirs: ctx.grants ?? [],
      // Another account, key or token: a new process (in the other account, a new session).
      account: ctx.accountHome ? (req.account ?? null) : null,
      key: secret ? createHash("sha256").update(secret).digest("hex").slice(0, 16) : null,
      // Coding plan endpoint/env mapping (`--settings`): restarts only when the endpoint or env map changes.
      planEnv,
      // Delivered secret env vars (`store.json`): restarts cleanly so the resumed shell gets newly delivered keys.
      secretsEnv: !ctx.delegated && mode !== "chat" ? secretsEnvHash(ctx.secrets?.env) : null,
      // Another context limit: a new process (resumed), started with it.
      context: isContextTokens(req.contextTokens) ? req.contextTokens : null,
      // Automatic compaction toggle (`DISABLE_AUTO_COMPACT=1`, doug-0172): restarts cleanly (resumed).
      autoCompact: req.autoCompact !== false,
      // Its commits' lines are in its env (`co-authors.ts`): turned off or the agent renamed, a new one (resumed).
      coAuthors: coAuthorLines(ctx.agent),
      // The computer's own CLI servers turned on or off for the workspace: a new one (resumed) with the new switches.
      cliMcp: cliMcpSignature(req, ctx.delegated !== undefined),
      // The plugin loads at startup. Order alone does not change the files Claude reads.
      skills,
    };
  }

  /**
   * Skills are read as the process starts, so a change restarts it, and a restart ends the agent's commands in the
   * background. While some run, skills alone wait for a later turn: `load_skill` reads any of them meanwhile. A skill
   * taken from the agent doesn't wait. Even a full replacement list cannot prove a missing skill is still granted.
   */
  private skillsCanWait(live: Live, next: Record<string, unknown>, req: BrainTurnRequest): boolean {
    if (live.proc.exited || !live.proc.holdsWorkAt()) return false;
    const changed = this.diffSignatureFields(live.sigParts, next);
    if (changed.length !== 1 || changed[0] !== "skills") return false;
    const now = new Set(cliSkillsOf(req.skills).map((s) => s.slug));
    return live.skills.every((slug) => now.has(slug));
  }

  private diffSignatureFields(prev: Record<string, unknown>, next: Record<string, unknown>): string[] {
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
    const diff: string[] = [];
    for (const k of keys) {
      if (JSON.stringify(prev[k]) !== JSON.stringify(next[k])) diff.push(k);
    }
    return diff.sort();
  }

  private async applyLiveSettings(
    live: Live,
    desiredModel: string | null,
    desiredEffort: BrainEffort | null,
    desiredSpeed: BrainSpeed,
    ctx: BrainTurnContext,
  ): Promise<boolean> {
    const modelChanged = desiredModel !== live.appliedModel;
    const effortChanged = desiredEffort !== live.appliedEffort;
    const speedChanged = desiredSpeed !== live.appliedSpeed;
    if (!modelChanged && !effortChanged && !speedChanged) return true;
    if (live.proc.exited) return false;
    const versionKey = live.proc.cliVersion ?? "unknown";
    if (this.liveSettersUnsupported.has(versionKey)) return false;
    const timeoutMs = this.opts.controlTimeoutMs ?? CONTROL_REQUEST_MS;
    const init = await live.proc.ensureControlInitialized(timeoutMs);
    if (!init.ok) {
      if (!live.proc.exited) this.liveSettersUnsupported.add(versionKey);
      this.log(`[${ctx.agent.handle}] claude live setter initialize failed (${init.error ?? "unknown"}); restarting`);
      return false;
    }
    if (modelChanged) {
      const res = await live.proc.sendControl({ subtype: "set_model", model: desiredModel ?? "default" }, timeoutMs);
      if (!res.ok) {
        if (!live.proc.exited) this.liveSettersUnsupported.add(versionKey);
        this.log(`[${ctx.agent.handle}] claude set_model failed (${res.error ?? "unknown"}); restarting`);
        return false;
      }
      live.appliedModel = desiredModel;
    }
    if (effortChanged || speedChanged) {
      const settings: { effortLevel?: BrainEffort | null; fastMode?: boolean | null } = {
        ...(effortChanged ? { effortLevel: desiredEffort } : {}),
        ...(speedChanged ? { fastMode: desiredSpeed === "fast" } : {}),
      };
      const res = await live.proc.sendControl({ subtype: "apply_flag_settings", settings }, timeoutMs);
      if (!res.ok) {
        if (!live.proc.exited) this.liveSettersUnsupported.add(versionKey);
        this.log(`[${ctx.agent.handle}] claude apply_flag_settings failed (${res.error ?? "unknown"}); restarting`);
        return false;
      }
      if (effortChanged) live.appliedEffort = desiredEffort;
      if (speedChanged) live.appliedSpeed = desiredSpeed;
    }
    return true;
  }

  private async runTurn(
    key: string,
    session: string,
    cwd: string,
    req: BrainTurnRequest,
    ctx: BrainTurnContext,
  ): Promise<WireBrainEvent> {
    if (ctx.signal?.aborted) return errorEvent("canceled", "The turn was canceled.", false);
    // The turn's own timings go back on its `done` (the engine stores them with the run's profile).
    const startedAt = Date.now();
    let firstEventMs: number | undefined;
    const emit = ctx.emit;
    ctx = {
      ...ctx,
      emit: (e) => {
        firstEventMs ??= Date.now() - startedAt;
        emit(e);
      },
    };
    let warm = false;
    let started: Live | undefined;
    const timed = (final: WireBrainEvent): WireBrainEvent => {
      if (final.type !== "done") return final;
      const initAt = started?.proc.initAt;
      return {
        ...final,
        timings: {
          warm,
          ...(initAt != null && initAt >= startedAt ? { initMs: initAt - startedAt } : {}),
          ...(firstEventMs !== undefined ? { firstEventMs } : {}),
        },
      };
    };
    // A route on this sign-in stops first: two processes on one sign-in race on its refresh token. Kept right
    // before the process starts, since a route may begin during any await before it.
    await yieldRoute("claude_code", ctx.accountHome);
    // The runner began to stop during the awaits since the turn came in: `close` wouldn't reach a process started now.
    if (this.closed) return errorEvent("runner_stopping", "The runner is stopping.", true);
    const sigParts = this.signatureParts(cwd, req, ctx);
    const sig = JSON.stringify(sigParts);
    const desiredModel = this.desiredModelOf(req, ctx);
    const desiredEffort = this.desiredEffortOf(req);
    const desiredSpeed: BrainSpeed = req.speed === "fast" ? "fast" : "standard";
    let live = this.live.get(key);
    // A turn Claude Code runs by itself there (or one due): its output would read as this turn's. Wait for
    // its end (output discarded) and keep the process, with the agent's background jobs; kill only a stuck one.
    const skillsWait = live && live.sig !== sig && this.skillsCanWait(live, sigParts, req);
    if (live && (live.sig === sig || skillsWait) && live.proc.onItsOwn)
      live = await this.awaitOwnTurn(live, session, ctx);
    if (live && (live.proc.exited || (live.sig !== sig && !skillsWait))) {
      if (!live.proc.exited && live.sig !== sig) {
        const diffFields = this.diffSignatureFields(live.sigParts, sigParts);
        this.configRestarts += 1;
        this.log(
          `claude cli_config_restart reason=configuration-change fields=${diffFields.join(",")} count=${this.configRestarts}`,
        );
      }
      this.drop(live);
      live = undefined;
    }
    if (live && !(await this.applyLiveSettings(live, desiredModel, desiredEffort, desiredSpeed, ctx))) {
      this.drop(live);
      live = undefined;
    }
    const keepAlive = req.keepAlive !== false;
    // Not a sign-in root lent for this turn alone (system mode): it may be taken back before the next.
    if (keepAlive && !ctx.delegated && !ctx.grant) this.rememberLaunch(key, { session, cwd, req, ctx });
    warm = Boolean(live);
    if (!live) {
      const resume = this.resumeFor(cwd, session, req, ctx);
      if (req.requireResume === true && !resume) {
        return errorEvent("session_not_found", "The CLI session is no longer on this computer.", true);
      }
      if (keepAlive) {
        if (this.alive(ctx.agent.id) >= this.max) this.closeIdle(this.lruIdle(ctx.agent.id));
        // Over the cap when every process is busy or holds work: the turn still gets its own (the agent works on
        // several conversations at once); `trim` closes the extra as turns end.
        live = await this.spawn(key, session, cwd, req, ctx, sig, sigParts, true, resume);
        started = live;
      } else {
        return this.oneShot(key, session, cwd, req, ctx, sig, sigParts, resume, true);
      }
    }
    if (live) {
      const out = await this.onLive(live, req, ctx);
      // A background turn (a routine's run): nothing stays alive for it afterwards, not even a process it found.
      if (!keepAlive) this.drop(live);
      if (out.final) return timed(out.final);
      // Stalled and stopped: the same turn again, one-shot, resuming the session, told what hung (`stallNote`).
      if (out.stalled) {
        this.logStall(ctx, session, out.stalled, "resuming one-shot");
        const resume = this.resumeFor(cwd, session, req, ctx, true);
        return this.oneShot(key, session, cwd, req, ctx, sig, sigParts, resume, true, "", out.stalled);
      }
      // Died mid-turn: the same turn again, one-shot, resuming the session. Why it died is logged, and kept for the
      // error should the one-shot die without a word.
      const line = redactedLine(live.proc.stderr, ctx);
      const died = `${live.proc.ended()}${line ? `: ${line}` : ""}`;
      this.log(
        `[${ctx.agent.handle}] brain process for ${session.slice(0, 8)} died mid-turn (${died}); resuming one-shot`,
      );
      if (live.proc.stderr.startsWith("ENOENT")) return this.cliMissing();
      if (req.requireResume === true && WRONG_SESSION_FLAG.test(live.proc.stderr)) {
        return errorEvent("session_not_found", "The CLI session is no longer on this computer.", true);
      }
      // Started without our MCP server: a moment for the bridge before the next process dials it.
      if (MCP_MISSING.test(live.proc.stderr)) await this.mcpPause();
      const resume = this.resumeFor(cwd, session, req, ctx, true);
      if (req.requireResume === true && !resume) {
        return errorEvent("session_not_found", "The CLI session is no longer on this computer.", true);
      }
      return this.oneShot(key, session, cwd, req, ctx, sig, sigParts, resume, true, line);
    }
    return this.oneShot(key, session, cwd, req, ctx, sig, sigParts, this.resumeFor(cwd, session, req, ctx), true);
  }

  /**
   * Waits for the process's own turn before a request uses it. A turn in flight: up to
   * `STRAY_TURN_WAIT_MS`, then the process is killed (undefined; the session resumes in a new one).
   * Only work still running (`ownTurnDue`), no turn begun: up to `OWN_TURN_DUE_WAIT_MS`, then the
   * request goes on on the same process, nothing killed.
   */
  private async awaitOwnTurn(live: Live, session: string, ctx: BrainTurnContext): Promise<Live | undefined> {
    const who = `[${ctx.agent.handle}] brain process for ${session.slice(0, 8)}`;
    const strayMs = this.opts.strayWaitMs ?? STRAY_TURN_WAIT_MS;
    // Busy meanwhile: neither evicted nor closed as idle.
    live.busy = true;
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = null;
    try {
      if (!live.proc.strayTurn) {
        this.log(`${who} has work moved to the background still running; waiting briefly for its turn`);
        if (await live.proc.waitOwnTurn(this.opts.dueWaitMs ?? OWN_TURN_DUE_WAIT_MS)) return live;
        // No turn began: the work goes on (maybe for good); so does the conversation, on this process.
        if (!live.proc.strayTurn && !live.proc.exited) {
          this.log(`${who}: no turn for the moved work yet; going on without it (nothing killed)`);
          live.proc.ownTurnDue = false;
          return live;
        }
      }
      this.log(`${who} is in a turn of its own; waiting for it`);
      if (await live.proc.waitOwnTurn(strayMs)) return live;
      if (!live.proc.exited) {
        this.log(
          `${who} still in a turn of its own after ${Math.round(strayMs / 1000)} s; killing it (the session resumes in a new one)`,
        );
        live.proc.kill();
      }
      this.drop(live);
      return undefined;
    } finally {
      live.busy = false;
    }
  }

  private resumeFor(cwd: string, session: string, req: BrainTurnRequest, ctx: BrainTurnContext, ranBefore = false) {
    // Ours by root's record, and its transcript a plain file: not whatever several agents' shared path may hold.
    if (ctx.delegated && ctx.accountHome) {
      const owner = sessionOwner(ctx.delegated.room, session);
      if (owner?.agent !== ctx.agent.id || owner.account !== req.account) return false;
      const file = claudeSessionFile(ctx.accountHome, cwd, session);
      const newest = newestClaudeSession(ctx.accountHome, session, lstatSync);
      if (newest && newest !== file) {
        try {
          ctx.delegated.carry(newest, file);
        } catch (err) {
          this.log(`[${ctx.agent.handle}] session ${session.slice(0, 8)} stayed in its folder: ${String(err)}`);
        }
      }
      return lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
    }
    const home =
      ctx.accountHome ?? this.opts.claudeHome ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
    carryClaudeSession(home, cwd, session);
    const found = claudeSessionExists(home, cwd, session);
    if (found !== null) return found;
    const ran = ranBefore || this.ran.has(ranKeyOf(req, session));
    // An account folder with no sessions yet: the conversation's earlier ones live in another home.
    return ctx.accountHome ? ran : ran || req.session?.resume === true;
  }

  /** `MCP_MISSING_RETRY_MS`. */
  private mcpPause() {
    return new Promise<void>((resolve) => setTimeout(resolve, this.opts.mcpRetryMs ?? MCP_MISSING_RETRY_MS));
  }

  private cliMissing() {
    return errorEvent("cli_missing", "Claude Code (claude) is not installed on this computer's PATH.", true);
  }

  /** A stall in the log: who, what hung and for how long, and what happens next. */
  private logStall(ctx: BrainTurnContext, session: string, s: StallInfo, next: string) {
    this.log(
      `[${ctx.agent.handle}] brain process for ${session.slice(0, 8)} said nothing for ${stallWords(s)}; stopped, ${next}`,
    );
  }

  /**
   * One turn on `live`. `stalledBefore`: the turn is sent again after it stalled (its prompt led by `stallNote`), and a
   * stall now ends it.
   */
  private async onLive(
    live: Live,
    req: BrainTurnRequest,
    ctx: BrainTurnContext,
    stalledBefore?: StallInfo,
  ): Promise<TurnOutcome> {
    live.busy = true;
    live.tier = brainIdleTierOf(req.idleTier);
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = null;
    const bridge = this.bridge.get(live.id);
    if (bridge) {
      bridge.runId = req.runId;
      bridge.runToken = typeof req.mcp?.token === "string" ? req.mcp.token : null;
    }
    this.running.set(req.runId, live);
    // Usage goes to the account the turn thinks with, or to the computer's own sign-in.
    const usageKey = ctx.accountHome && typeof req.account === "string" ? req.account : OWN_USAGE_ID.claude_code;
    const { delegated } = ctx;
    const session = live.key.slice(live.agentId.length + 1);
    const told = this.notices.get(live.key)?.map(noticeText).join("\n");
    this.notices.delete(live.key);
    try {
      if (live.bridged) {
        const runToken = bridge?.runToken;
        await live.bridged.to.bridge({
          ...live.bridged.frame,
          runId: req.runId,
          ...(runToken && isRunToolToken(runToken) ? { serverToken: runToken } : {}),
        });
      }
      if (req.compactFirst === true) {
        if (!live.persistent || delegated) {
          ctx.emit({ type: "compaction", status: "unsupported", trigger: "requested" });
        } else {
          const compactAbort = new AbortController();
          let compactTimedOut = false;
          const onOuterAbort = () => compactAbort.abort();
          ctx.signal?.addEventListener("abort", onOuterAbort, { once: true });
          const timeoutMs = req.compactionTimeoutMs ?? 120_000;
          const compactTimer = setTimeout(() => {
            compactTimedOut = true;
            compactAbort.abort();
          }, timeoutMs);
          compactTimer.unref?.();
          ctx.emit({ type: "compaction", status: "started", trigger: "requested" });
          let sawCompleted = false;
          let lastUsage: { lastContextTokens?: number; contextWindow?: number } = {};
          const compactCmd = req.compactInstructions?.trim()
            ? `/compact ${req.compactInstructions.trim()}`
            : "/compact";
          let compactOut: TurnOutcome;
          try {
            compactOut = await runTurnOnProcess(live.proc, compactCmd, {
              emit: (e) => {
                if (e.type === "compaction") {
                  if (e.status === "completed") sawCompleted = true;
                  ctx.emit({ ...e, trigger: "requested" });
                } else if (e.type === "usage") {
                  lastUsage = {
                    ...(e.lastContextTokens !== undefined ? { lastContextTokens: e.lastContextTokens } : {}),
                    ...(e.contextWindow !== undefined ? { contextWindow: e.contextWindow } : {}),
                  };
                  ctx.emit(e);
                } else if (e.type === "provider_retry") {
                  ctx.emit(e);
                }
              },
              signal: compactAbort.signal,
              ...(this.opts.silence ? { silence: this.opts.silence } : {}),
              endInput: false,
              interrupt: true,
              interruptWaitMs: 3_000,
              onRateLimit: (info) => this.opts.accounts?.noteRateLimit?.(usageKey, info),
            });
          } finally {
            clearTimeout(compactTimer);
            ctx.signal?.removeEventListener("abort", onOuterAbort);
          }
          if (ctx.signal?.aborted) {
            return {
              final: errorEvent("canceled", "The turn was canceled.", false),
              interrupted: compactOut.interrupted === true,
            };
          }
          if (!sawCompleted) {
            if (compactTimedOut) {
              ctx.emit({
                type: "compaction",
                status: "timed_out",
                trigger: "requested",
                reason: "compaction timed out",
              });
            } else if (compactOut.final?.type === "done") {
              ctx.emit({
                type: "compaction",
                status: "completed",
                trigger: "requested",
                ...(lastUsage.lastContextTokens !== undefined ? { usedTokens: lastUsage.lastContextTokens } : {}),
                ...(lastUsage.contextWindow !== undefined ? { contextWindow: lastUsage.contextWindow } : {}),
              });
            } else {
              ctx.emit({
                type: "compaction",
                status: "failed",
                trigger: "requested",
                ...(compactOut.final?.type === "error"
                  ? { reason: compactOut.final.message }
                  : compactOut.died
                    ? { reason: "compaction process died" }
                    : {}),
              });
            }
          }
          if (compactOut.died || live.proc.exited) {
            return { died: true, ...(compactOut.stalled ? { stalled: compactOut.stalled } : {}) };
          }
        }
      }
      const prompt = turnPrompt(live, req);
      const lead = [told, stalledBefore ? stallNote(stalledBefore) : ""].filter(Boolean).join("\n\n");
      const out = await runTurnOnProcess(live.proc, lead ? `${lead}\n\n${prompt}` : prompt, {
        emit: ctx.emit,
        signal: ctx.signal,
        deltaMs: this.opts.deltaMs,
        ...(this.opts.silence ? { silence: this.opts.silence } : {}),
        ...(stalledBefore ? { lastTry: true } : {}),
        redact: ctx.secrets?.redact,
        redactHold: ctx.secrets?.hold,
        ...(delegated
          ? {
              redactTail: tokenShapeTail,
              input: neutralizeCliInput,
              onCancel: () => delegated.cancel(session),
              onUrgent: () => delegated.detach(session),
              ...(delegated.task ? { onRawLine: delegated.task.line } : {}),
            }
          : {}),
        endInput: !live.persistent,
        ...(req.interruptOnCancel ? { interrupt: true } : {}),
        onRateLimit: (info) => this.opts.accounts?.noteRateLimit?.(usageKey, info),
        ...(ctx.planKey
          ? { refused: "The plan refused its key. Paste a new key in AI accounts." }
          : ctx.oauthToken
            ? { refused: TOKEN_REFUSED }
            : {}),
        ...(this.opts.steerFollowUpMs !== undefined ? { followUpMs: this.opts.steerFollowUpMs } : {}),
        ...(this.opts.steerBackgroundWaitMs !== undefined ? { backgroundWaitMs: this.opts.steerBackgroundWaitMs } : {}),
      });
      if (live.proc.breach) {
        this.log(`[${ctx.agent.handle}] turn stopped: ${live.proc.breach}`);
        this.drop(live);
        return { final: errorEvent("tools_not_locked", live.proc.breach, false) };
      }
      if (out.final?.type === "done") this.ran.add(live.ranKey);
      const short = live.key.split(":")[1]?.slice(0, 8) ?? "";
      // A steered message it never read would start a turn nobody listens to: the process goes (the
      // engine sends that message again with its next turn, on a resumed process; never read twice).
      if (out.unread?.length && !out.died) {
        this.log(
          `brain process ${short} (Claude Code ${live.proc.cliVersion ?? "?"}) ended a turn with unread messages; closing`,
        );
        live.proc.kill();
        this.drop(live);
      } else if (out.died || (out.final?.type === "error" && out.final.code === "canceled" && !out.interrupted))
        this.drop(live);
      else if (out.draining) {
        // Work moved aside still runs: the CLI answers it on its own later (unheard); the next request waits for that.
        this.log(`brain process ${short} ended a turn with background work still running; draining`);
        live.proc.ownTurnDue = true;
      }
      return out;
    } finally {
      if (this.running.get(req.runId) === live) this.running.delete(req.runId);
      live.busy = false;
      live.lastUsed = this.now();
      live.proc.personRequests = 0;
      this.opts.onTurnEnd?.(live.id);
      if (bridge) {
        bridge.runId = null;
        bridge.runToken = null;
      }
      // Between turns nothing goes to the server for it, as with ours: no run to relay for.
      if (live.bridged && !live.proc.exited) void live.bridged.to.bridge(live.bridged.frame).catch(() => undefined);
      this.keepCompacted(live);
      if (live.persistent && this.live.get(live.key) === live) {
        if (this.left(live)) this.drop(live);
        else this.armIdle(live);
      }
      this.trim(live.agentId);
    }
  }

  private async oneShot(
    key: string,
    session: string,
    cwd: string,
    req: BrainTurnRequest,
    ctx: BrainTurnContext,
    sig: string,
    sigParts: Record<string, unknown>,
    resume: boolean,
    mayRetryFlag: boolean,
    /** The error line of a process that died on this turn before: said when this one dies without a word. */
    earlier = "",
    /** This turn stalled before and is sent again: told so, and a second stall ends it. */
    stalledBefore?: StallInfo,
  ): Promise<WireBrainEvent> {
    const live = await this.spawn(key, session, cwd, req, ctx, sig, sigParts, false, resume);
    const out = await this.onLive(live, req, ctx, stalledBefore);
    this.drop(live);
    if (out.final) return out.final;
    if (out.stalled && !stalledBefore) {
      this.logStall(ctx, session, out.stalled, "resuming one-shot");
      return this.oneShot(
        key,
        session,
        cwd,
        req,
        ctx,
        sig,
        sigParts,
        this.resumeFor(cwd, session, req, ctx, true),
        false,
        earlier,
        out.stalled,
      );
    }
    // Stalled again on its resumed session: whatever hangs there would hang a third time.
    if (out.stalled) {
      this.logStall(ctx, session, out.stalled, "ending the turn (it stalled before too)");
      return {
        ...errorEvent("brain_stalled", stalledAgainMessage(out.stalled), false),
        ...(live.proc.parser.worked ? { worked: true } : {}),
      };
    }
    if (live.proc.stderr.startsWith("ENOENT")) return this.cliMissing();
    const fast = Date.now() - live.proc.startedAt <= FAST_FAIL_MS;
    // Never into `--resume` on a delegated CLI: a transcript it doesn't own is what that answer may mean.
    if (mayRetryFlag && fast && WRONG_SESSION_FLAG.test(live.proc.stderr) && (resume || !ctx.delegated)) {
      if (req.requireResume === true && resume) {
        return errorEvent("session_not_found", "The CLI session is no longer on this computer.", true);
      }
      return this.oneShot(key, session, cwd, req, ctx, sig, sigParts, !resume, false, earlier, stalledBefore);
    }
    // Started without our MCP server (`MCP_MISSING`): once more on a new process, resuming what this one did. Once a
    // turn: a routine's (never kept alive) here, a kept-alive one's after the one-shot that followed its process.
    if (mayRetryFlag && MCP_MISSING.test(live.proc.stderr) && !this.closed) {
      this.log(
        `[${ctx.agent.handle}] brain one-shot for ${session.slice(0, 8)} started without its MCP tools; trying once more`,
      );
      await this.mcpPause();
      const again = this.resumeFor(cwd, session, req, ctx, true);
      return this.oneShot(
        key,
        session,
        cwd,
        req,
        ctx,
        sig,
        sigParts,
        again,
        false,
        redactedLine(live.proc.stderr, ctx) || earlier,
      );
    }
    const said = live.proc.stderr.trim().split("\n").slice(-3).join(" ").trim();
    if (/not logged in|\/login/i.test(said)) {
      const tail = ctx.secrets?.redact ? ctx.secrets.redact(said) : said;
      return errorEvent("not_logged_in", tail || "Claude Code is not logged in on this computer.", true);
    }
    // The line that says what went wrong, not the stack frames and the Node.js version a crash ends with.
    const line = redactedLine(live.proc.stderr, ctx) || earlier;
    return errorEvent(
      "claude_failed",
      `Claude Code ended without an answer (${live.proc.ended()})${line ? `: ${line}` : ""}`,
      false,
    );
  }

  private async spawn(
    key: string,
    session: string,
    cwd: string,
    req: BrainTurnRequest,
    ctx: BrainTurnContext,
    sig: string,
    sigParts: Record<string, unknown>,
    persistent: boolean,
    resume: boolean,
  ): Promise<Live> {
    const id = crypto.randomUUID();
    const dir = path.join(ctx.delegated?.room ?? this.opts.root, id);
    mkdirSync(dir, { recursive: true, mode: ctx.delegated ? 0o750 : 0o700 });
    try {
      return await this.start(id, dir, key, session, cwd, req, ctx, sig, sigParts, persistent, resume);
    } catch (err) {
      // Refused on the way (the worker went, a folder root won't build): no process will clean up after it.
      this.bridge.delete(id);
      rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  }

  private async start(
    id: string,
    dir: string,
    key: string,
    session: string,
    cwd: string,
    req: BrainTurnRequest,
    ctx: BrainTurnContext,
    sig: string,
    sigParts: Record<string, unknown>,
    persistent: boolean,
    resume: boolean,
  ): Promise<Live> {
    const { delegated } = ctx;
    // Delegated: root's, read by the sign-in's user through the default ACL on its room, which these modes unmask.
    const fileMode = delegated ? 0o640 : 0o600;
    const systemFile = path.join(dir, "system.txt");
    const mode = req.permissions?.mode === "plan" || req.permissions?.mode === "chat" ? req.permissions.mode : "work";
    const asks = mode === "work" ? turnAsks(req.permissions?.asks) : undefined;
    const cliMcp = cliMcpOf(req, mode, delegated !== undefined, this.opts.runnerHome);
    const launch = brainProfileLaunch(
      mode,
      req.personalMcp === true,
      delegated !== undefined,
      asks === "always",
      cliMcp?.disallowedTools,
    );
    const system = typeof req.system === "string" ? req.system : "";
    const ranKey = ranKeyOf(req, session);
    // A `chat` turn reads nothing of the folder, its CLAUDE.md included (nor does a CLI loading only user settings).
    const withRepo = (launch.settingSources === "" || launch.settingSources === "user") && mode !== "chat";
    const keptSystem = this.keptSystemFile(ctx.agent.id, ranKey, cwd, withRepo);
    // Protocol 40: what holds for the conversation opens the session's first message instead (`turnPrompt`). The
    // checkout's instructions stay at the end of this text, under Claude Code's last cache breakpoint that sessions
    // share: everything after it (the first message) is written again for each new session.
    const told = withRepo && delegated ? neutralizeFileMentions(await delegated.text(cwd)) : null;
    const delegatedSkills = mode === "work" && delegated ? cliSkillsOf(req.skills) : [];
    const delegatedSkillsNote =
      delegatedSkills.length > 0
        ? neutralizeFileMentions(
            `\n\n# Available skills\n${delegatedSkills.map((s) => `- ${s.slug}: ${s.description}`).join("\n")}\nWhen the task matches a skill, load it with \`load_skill\` before acting and follow its instructions.`,
          )
        : "";
    const started = this.sessionSystem(keptSystem, resume, () => {
      const baseText = withRepo ? system + (told ?? repoInstructions(cwd)) : system;
      return delegatedSkillsNote && !baseText.includes("# Available skills")
        ? baseText + delegatedSkillsNote
        : baseText;
    });
    writeFileSync(systemFile, started.text, { mode: fileMode });
    let mcpConfigFile: string | undefined;
    // A `chat` turn never holds the agent's secrets, nor loads the plan's claude.ai connectors.
    // Claude Code's auto memory is off unless the owner's own settings load (`personalMcp`), where theirs decide. The
    // workspace's memory is the agent's; Claude Code's sat in the sign-in's folder, which the agent's own tools can't
    // list (ADR 0057) and whoever else that folder is lent to can write, and its prompt section (about 2.3k
    // characters) names the folder, so sessions in two folders shared less of their cache (ADR 0043).
    const base: NodeJS.ProcessEnv = {
      ...process.env,
      ...(mode === "chat" ? { ENABLE_CLAUDEAI_MCP_SERVERS: "false" } : (ctx.secrets?.env ?? {})),
      ...(launch.settingSources === undefined ? {} : { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }),
    };
    const launched = delegated ? await delegated.launch(cwd) : null;
    // ADR 0041: the account's folder is this process's Claude Code home, and nothing else signs it in. Delegated: all
    // of it is root's, none of the agent's secrets (its shell is in its worker, which has them).
    const env: NodeJS.ProcessEnv = launched
      ? {
          ...launched.env,
          ENABLE_CLAUDEAI_MCP_SERVERS: "false",
          // Past this the CLI saves a result to a file no tool here can read. Once its estimate (characters / 4) passes
          // half of it, the CLI counts real tokens, and dense text runs near one token a character: at twice the cap in
          // characters, no capped result is ever counted.
          MAX_MCP_OUTPUT_TOKENS: String(DELEGATED_RESULT_CHARS * 2),
        }
      : ctx.accountHome
        ? accountEnv("claude_code", ctx.accountHome, base)
        : base;
    // Every account connector turned off for the workspace: none loads (docs/adr/doug-0152-cli-mcps.md).
    if (cliMcp?.disableAllClaudeAi) env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
    const keyPlan = ctx.planKey ? planOf(ctx.planKey.provider) : undefined;
    const plan = keyPlan && planForTurn(keyPlan, req.model);
    if (plan && ctx.planKey) env[plan.claudeCode.tokenEnv] = ctx.planKey.key;
    // Protocol 28: the agent's context limit; Claude Code compacts the conversation there instead of at its window.
    if (isContextTokens(req.contextTokens)) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(req.contextTokens);
    // docs/adr/doug-0172-composer-slash-commands.md: per-agent automatic compaction toggle.
    if (req.autoCompact === false) env.DISABLE_AUTO_COMPACT = "1";
    const model = plan ? claudeCodeModel(plan, req.model) : typeof req.model === "string" ? req.model : undefined;
    const branches = ownBranches(ctx.agent, missionBranchPrefix(ctx.agent.id, req.permissions?.branchPrefix));
    const allow = Array.isArray(req.permissions?.allow)
      ? req.permissions.allow.filter((r): r is string => typeof r === "string")
      : [];
    let bridged: Live["bridged"];
    if (delegated) {
      const token = newMcpToken();
      mcpConfigFile = path.join(dir, "mcp.json");
      writeFileSync(
        mcpConfigFile,
        JSON.stringify(
          claudeMcpConfig({
            command: delegated.relay.command,
            taskId: id,
            socketPath: delegated.relay.socketPath,
            token,
            alwaysLoad: false,
            relay: true,
          }),
        ),
        { mode: fileMode },
      );
      const frame: DelegatedFrame = {
        process: id,
        token,
        session,
        cwd,
        profile: mode === "work" ? "work" : "plan",
        branches: [...branches],
        allow,
        ...(asks ? { asks } : {}),
        ...(mode === "chat" ? { chat: true } : {}),
        ...(delegated.task ? { task: delegated.task.kind } : {}),
        ...(persistent ? {} : { oneShot: true as const }),
      };
      this.bridge.set(id, { token, cwd, folder: ctx.folder, runId: null, runToken: null });
      bridged = { frame, to: delegated };
      // The worker has it before the CLI's relay can dial.
      await delegated.bridge(frame);
      env.MCP_TOOL_TIMEOUT = String(PERMISSION_WAIT_MS + 5 * 60_000);
    } else if (this.opts.mcp) {
      const token = newMcpToken();
      mcpConfigFile = path.join(dir, "mcp.json");
      writeFileSync(
        mcpConfigFile,
        JSON.stringify(
          claudeMcpConfig({
            command: this.opts.mcp.command,
            taskId: id,
            socketPath: this.opts.mcp.socketPath,
            token,
            cwd,
            folders: [...new Set([cwd, ctx.folder])],
            // Our tools behind Claude Code's ToolSearch, but those it reaches for on its own (`ALWAYS_LOADED`).
            alwaysLoad: false,
            // A plan turn's prompts are answered on the computer (reads only), never asked of anyone.
            profile: mode === "work" ? "work" : "plan",
            ...(this.opts.runnerHome ? { runnerHome: this.opts.runnerHome } : {}),
            // Its own branches: a push there needs nobody (ADR 0053 §3).
            branches,
            ...(asks ? { asks } : {}),
          }),
        ),
        { mode: 0o600 },
      );
      this.bridge.set(id, {
        token,
        cwd,
        folder: ctx.folder,
        runId: null,
        runToken: null,
        ...(ctx.secrets?.redact ? { redact: ctx.secrets.redact } : {}),
      });
      // A permission prompt waits for a person (up to PERMISSION_WAIT_MS): our tool call may take that long.
      env.MCP_TOOL_TIMEOUT = String(PERMISSION_WAIT_MS + 5 * 60_000);
    }
    const settingsFile = path.join(dir, "settings.json");
    const settings = delegated
      ? // The turn's rules are the worker's to apply: none of the CLI's own tools is left for them.
        { disableAllHooks: true, env: accountSettingsEnv(undefined, model) }
      : {
          ...claudePermissionSettings(
            mode,
            allow,
            undefined,
            // Every command reaches our prompt tool: plain reads pass there at once, secrets never.
            {
              promptReads: true,
              ...(this.opts.runnerHome ? { runnerHome: this.opts.runnerHome } : {}),
              ...(asks === "always" ? { asksFirst: true } : {}),
            },
          ),
          // With the owner's own settings loaded (`personalMcp`), theirs decide the computer's own sign-in.
          ...(ctx.accountHome
            ? { env: accountSettingsEnv(plan, model) }
            : req.personalMcp === true && mode !== "chat"
              ? {}
              : { env: accountSettingsEnv(undefined, model, process.env, true) }),
          ...(cliMcp?.disabledMcpjsonServers.length ? { disabledMcpjsonServers: cliMcp.disabledMcpjsonServers } : {}),
          ...(req.speed === "fast" ? { fastMode: true } : {}),
        };
    writeFileSync(settingsFile, JSON.stringify(settings), { mode: fileMode });
    // Starting in one of its checkouts (`repos/owner/name`), the agent keeps its whole folder (its other checkouts).
    const addDirs =
      mode === "chat" || delegated
        ? []
        : [...(cwd !== ctx.folder ? [ctx.folder] : []), ...(ctx.grants ?? []).filter((g) => !isInside(g, cwd))];
    // The agent's skills as the CLI's own (docs/adr/doug-0068-agent-as-cli-session.md §6): a work turn of its own
    // folder only, never a chat or delegated one; its Skill tool comes with them.
    const skills = mode === "work" && !delegated ? cliSkillsOf(req.skills) : [];
    const skillsDir = skills.length > 0 ? writeSkillsPlugin(this.opts.root, ctx.agent.id, skills) : null;
    const args = claudeBrainArgs({
      session,
      resume,
      ...(model ? { model } : {}),
      ...(plan ? { noFallback: true } : {}),
      systemFile,
      ...(mcpConfigFile ? { mcpConfigFile } : {}),
      settingsFile,
      ...launch,
      ...(skillsDir
        ? {
            pluginDirs: [skillsDir],
            ...(launch.builtinTools
              ? {
                  builtinTools: launch.builtinTools.includes("Skill")
                    ? launch.builtinTools
                    : [...launch.builtinTools, "Skill"],
                }
              : {}),
          }
        : {}),
      ...(addDirs.length ? { addDirs } : {}),
      ...(isBrainEffort(req.effort) ? { effort: req.effort } : {}),
    });
    // Claimed before it starts: a CLI that dies in its first turn still left a transcript that is this agent's.
    if (delegated && !resume) claimSession(delegated.room, session, ctx.agent.id, String(req.account));
    const proc = new ClaudeProcess(
      launched?.command ?? this.opts.claudeCommand ?? ["claude"],
      args,
      launched?.cwd ?? cwd,
      env,
      this.opts.spawn,
      ctx.oauthToken,
      settings.env,
      () => this.now(),
    );
    if (mode === "chat") proc.lock = chatToolsBreach;
    else if (delegated) proc.lock = delegatedToolsBreach;
    if (delegated) {
      proc.onControl = (subtype) => this.log(`[${ctx.agent.handle}] refused the CLI's control_request ${subtype}`);
    }
    proc.parser.planKey = Boolean(plan);
    // The bridge tells it when a call of its runs (`bridgeCall`): a turn waiting on us isn't silent.
    const entry = this.bridge.get(id);
    if (entry) entry.proc = proc;
    const live: Live = {
      key,
      agentId: ctx.agent.id,
      id,
      proc,
      account: ctx.accountHome && typeof req.account === "string" ? req.account : null,
      sig,
      sigParts,
      skills: skills.map((s) => s.slug),
      appliedModel: model && MODEL.test(model) ? model : null,
      appliedEffort: isBrainEffort(req.effort) ? req.effort : null,
      appliedSpeed: req.speed === "fast" ? "fast" : "standard",
      ranKey,
      keptSystem,
      dir,
      ...(bridged ? { bridged } : {}),
      cwd,
      repoInFirst:
        !delegated &&
        withRepo &&
        started.kept &&
        typeof req.conversation === "string" &&
        !started.text.includes(REPO_HEADING),
      // A resume whose first text is gone may have begun with the conversation in it (an older server): read it again.
      opening: !resume || !started.kept,
      // Its turn comes next (`onLive`): a turn starting meanwhile must not take it for an idle one to close.
      busy: true,
      tier: brainIdleTierOf(req.idleTier),
      lastUsed: this.now(),
      idleTimer: null,
      persistent,
    };
    // Compacted in an earlier process that closed or crashed before the next turn read the conversation again.
    if (resume && started.kept && existsSync(compactedMark(keptSystem))) proc.parser.compacted = true;
    proc.parser.onCompacted = () => this.keepCompacted(live);
    if (persistent) this.live.set(key, live);
    // Crashed while idle: forgotten; the next turn starts it again (resumed).
    proc.onExit(() => {
      if (!live.busy) this.drop(live);
    });
    this.log(
      `[${ctx.agent.handle}] brain ${persistent ? "process" : "one-shot"} for ${session.slice(0, 8)} (${resume ? "resume" : "new"})`,
    );
    return live;
  }

  /**
   * Where a session's first system text is kept (out of the per-process folders `drop` removes). Per folder and
   * launch shape too: another `cwd` (a checkout cloned meanwhile) or one where Claude Code reads `CLAUDE.md` itself
   * breaks the cached prefix anyway, and needs that folder's instructions in, or out of, the text.
   */
  private keptSystemFile(agentId: string, ranKey: string, cwd: string, withRepo: boolean) {
    const name = createHash("sha256")
      .update(JSON.stringify([agentId, ranKey, cwd, withRepo]))
      .digest("hex")
      .slice(0, 32);
    return path.join(this.opts.root, "sessions", `${name}.txt`);
  }

  /**
   * A session's appended system text stays the one it began with, as on a warm process: Claude Code builds its
   * prompt from it, so a resume with other bytes would write the whole cached prefix again instead of reading it.
   * Kept per agent, account, session and folder; dropped `SESSION_SYSTEM_KEEP_MS` after its last use (the cache is gone).
   */
  private sessionSystem(file: string, resume: boolean, fresh: () => string): { text: string; kept: boolean } {
    const dir = path.dirname(file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    // A process warm for longer than that still uses its text: `drop` dates it from its close.
    const live = new Set([...this.live.values()].map((l) => l.keptSystem));
    for (const name of readdirSync(dir)) {
      const f = path.join(dir, name);
      if (live.has(f.replace(/\.compacted$/, ".txt"))) continue;
      try {
        if (now - statSync(f).mtimeMs > SESSION_SYSTEM_KEEP_MS) rmSync(f, { force: true });
      } catch {
        // gone meanwhile
      }
    }
    if (resume) {
      try {
        const kept = readFileSync(file, "utf8");
        utimesSync(file, now / 1000, now / 1000);
        return { text: kept, kept: true };
      } catch {
        // not kept (a new runner, or past the cache): this text becomes the session's
      }
    }
    const text = fresh();
    writeFileSync(file, text, { mode: 0o600 });
    return { text, kept: false };
  }

  /** `compactedMark` follows the parser's flag: set by a compaction, cleared by the turn that sent the conversation. */
  private keepCompacted(live: Live) {
    const mark = compactedMark(live.keptSystem);
    try {
      if (live.proc.parser.compacted) writeFileSync(mark, "", { mode: 0o600 });
      else rmSync(mark, { force: true });
    } catch {
      // the sessions folder is gone (the runner is closing)
    }
  }

  private canRelease(live: Live, quietLimitMs = WORK_HOLD_QUIET_MS): boolean {
    return (
      !live.busy &&
      !live.dropped &&
      !live.proc.exited &&
      !live.proc.holdsWorkAt(this.now(), quietLimitMs) &&
      !this.opts.hasHandoff?.(live.agentId)
    );
  }

  private armIdle(live: Live) {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = setTimeout(() => {
      if (live.busy || live.dropped) return;
      // Its dev server, watcher or active browser handoff keeps it open until the hold expires (doug-0095 §2).
      if (!this.canRelease(live)) return this.armIdle(live);
      this.log(`brain process ${live.key.split(":")[1]?.slice(0, 8) ?? ""} idle; closing`);
      this.drop(live);
    }, this.idleMsFor(live.tier));
    live.idleTimer.unref?.();
  }

  private get max() {
    return this.opts.maxProcesses ?? BRAIN_MAX_PROCESSES;
  }

  /**
   * The next idle process to close: `default` LRU first, then `coding` LRU, and `spare` (the waiting turn's own
   * session) last (`doug-0095` §3). Within one `agentId`, all sessions share the agent's tier so LRU decides.
   */
  private lruIdle(agentId?: string, spare?: string): Live | undefined {
    let lru: Live | undefined;
    const compare = (a: Live, b: Live) => {
      const aSpare = a.key === spare ? 1 : 0;
      const bSpare = b.key === spare ? 1 : 0;
      if (aSpare !== bSpare) return aSpare - bSpare;
      const aCoding = a.tier === "coding" ? 1 : 0;
      const bCoding = b.tier === "coding" ? 1 : 0;
      if (aCoding !== bCoding) return aCoding - bCoding;
      return a.lastUsed - b.lastUsed;
    };
    for (const l of this.live.values()) {
      if (!l.persistent || !this.canRelease(l) || (agentId !== undefined && l.agentId !== agentId)) continue;
      if (!lru || compare(l, lru) < 0) lru = l;
    }
    return lru;
  }

  /** What `reclaimIdle(spare)` would close: when it was last used, its tier, and whether it is `spare`'s. */
  idleCandidate(spare?: string): { since: number; spare: boolean; tier: BrainIdleTier } | null {
    const l = this.lruIdle(undefined, spare);
    return l ? { since: l.lastUsed, spare: l.key === spare, tier: l.tier } : null;
  }

  private closeIdle(l: Live | undefined, why = "for another conversation") {
    if (!l) return;
    this.log(`brain process ${l.key.split(":")[1]?.slice(0, 8) ?? ""} idle; closing ${why}`);
    this.drop(l);
  }

  private waitExit(proc: ClaudeProcess): Promise<void> {
    if (proc.exited) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const late = setTimeout(resolve, RECLAIM_EXIT_MS);
      late.unref?.();
      proc.onExit(() => {
        clearTimeout(late);
        resolve();
      });
    });
  }

  /** Back within the agent's cap once its turns end: the least recently used idle processes close first. */
  private trim(agentId: string) {
    while (this.alive(agentId) > this.max) {
      const l = this.lruIdle(agentId);
      if (!l) return;
      this.closeIdle(l, "(over the cap)");
    }
  }

  /**
   * The computer is short of memory for a turn: closes the least recently used idle process that holds no
   * work (its session resumes on its next turn) and resolves once it exited (at most `RECLAIM_EXIT_MS`);
   * false when there is none. The waiting turn's own session (`spare`) closes only when nothing else can.
   */
  async reclaimIdle(spare?: string): Promise<boolean> {
    const l = this.lruIdle(undefined, spare);
    if (!l) return false;
    this.closeIdle(l, "to make room for a turn");
    await this.waitExit(l.proc);
    return true;
  }

  /** Low memory (doug-0095 §2, §4): closes idle processes whose held background work has been quiet for `quietMs`. */
  async releaseQuietHeld(quietMs = WORK_HOLD_LOW_MEM_QUIET_MS): Promise<number> {
    const now = this.now();
    const targets = [...this.live.values()].filter(
      (l) =>
        l.persistent &&
        !l.busy &&
        !l.dropped &&
        !l.proc.exited &&
        l.proc.hasRawWork &&
        !l.proc.holdsWorkAt(now, quietMs) &&
        !this.opts.hasHandoff?.(l.agentId),
    );
    if (targets.length === 0) return 0;
    await Promise.all(
      targets.map((l) => {
        this.closeIdle(l, "holding quiet background work");
        return this.waitExit(l.proc);
      }),
    );
    return targets.length;
  }

  /** Critical memory or `park` (doug-0095 §4): closes every releasable idle process at once (`includeCoding` defaults to true). */
  async releaseAllIdle(opts?: { includeCoding?: boolean }): Promise<number> {
    const includeCoding = opts?.includeCoding !== false;
    const targets = [...this.live.values()].filter(
      (l) => l.persistent && (includeCoding || l.tier !== "coding") && this.canRelease(l),
    );
    if (targets.length === 0) return 0;
    await Promise.all(
      targets.map((l) => {
        this.closeIdle(l, "to free memory");
        return this.waitExit(l.proc);
      }),
    );
    return targets.length;
  }

  private drop(live: Live) {
    // Once per process: a second pass at its exit would date the kept system text from the exit, not the close.
    if (live.dropped) return;
    live.dropped = true;
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = null;
    if (this.live.get(live.key) === live) this.live.delete(live.key);
    if (!live.proc.exited) live.proc.close();
    this.bridge.delete(live.id);
    if (live.bridged) void live.bridged.to.bridge({ ...live.bridged.frame, token: null }).catch(() => undefined);
    this.keepCompacted(live);
    // Its last turn just used the cache: kept for an hour from now.
    try {
      const now = Date.now() / 1000;
      utimesSync(live.keptSystem, now, now);
    } catch {
      // nothing kept
    }
    // The process may still read its files while it exits.
    const cleanup = () => rmSync(live.dir, { recursive: true, force: true });
    if (live.proc.exited) cleanup();
    else live.proc.onExit(cleanup);
  }

  /** The runner is exiting: every process is closed. */
  close() {
    this.closed = true;
    for (const l of [...this.live.values()]) this.drop(l);
  }
}
