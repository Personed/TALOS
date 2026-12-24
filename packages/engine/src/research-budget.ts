import { unwrapToolCall } from "./cli-session/tool-catalog";
import { nameWords } from "./connectors/classify";
import { cutText } from "./format";
import { bareName, directoryCall } from "./tools/directory";
import { canonicalJson } from "./tools/json-schema";

/**
 * Per-run research budget, diminishing-evidence detection, and synthesis-phase
 * reservation.
 *
 * `stuck.ts` catches exact call/error/cycle repetition, and `tool-hunt.ts` catches
 * futile directory searches. Neither catches an agent that keeps varying search
 * queries or document read parameters while pulling overlapping evidence until
 * the turn cap or output token limit.
 *
 * This module tracks research/read query volume (including batched calls and
 * indirect wrappers such as `use_tool` / `tool_call`), measures marginal new
 * evidence with a compact Bloom filter over normalized content units, watches
 * remaining context and step budgets, warns once when approaching the limit,
 * and transitions into a dedicated synthesis phase that blocks further
 * read/search calls while keeping artifact creation, memory-saving, and
 * skill-review/update tools unrestricted.
 */

export interface ResearchBudgetConfig {
  /** Research/read calls before warning that research is nearing its budget. */
  warnCalls: number;
  /** Research/read calls after which the run enters the synthesis phase. */
  maxCalls: number;
  /** Minimum research calls in a run before diminishing-evidence triggers. */
  minCallsForDiminishing: number;
  /** Novelty ratio (new units / total units) at or below which a call counts as low-novelty. */
  lowNoveltyRatio: number;
  /** Consecutive low-novelty research calls that trigger a warning. */
  diminishingWarnCalls: number;
  /** Consecutive low-novelty research calls that enter synthesis. */
  diminishingEndCalls: number;
  /** Consecutive low-novelty research-only steps (turns) that trigger a warning. */
  diminishingWarnSteps: number;
  /** Consecutive low-novelty research-only steps (turns) that enter synthesis. */
  diminishingEndSteps: number;
  /** Context occupancy share (estimatedTokens / budgetTokens) at which heavy research warns. */
  contextWarnShare: number;
  /** Context occupancy share at which heavy research enters synthesis to preserve output room. */
  contextSynthesisShare: number;
  /** Minimum research calls before context-pressure or step-reserve triggers synthesis. */
  minCallsForBudgetReserve: number;
  /** Remaining turns reserved at the end of a run's turn cap for synthesis. */
  reserveTurns: number;
  /** Turns granted once the run enters synthesis before ending at the research limit. */
  synthesisTurns: number;
  /** Consecutive turns attempting only blocked research calls in synthesis before stopping early. */
  maxBlockedSynthesisSteps: number;
  /** Bloom filter byte length (4096 bytes = 32,768 bits, ~5.5 KB base64). */
  bloomBytes: number;
  /** Maximum gathered-evidence digests preserved in state (carried across resumes). */
  maxEvidenceEntries: number;
  /** Maximum unique normalized research targets remembered in state. */
  maxTargets: number;
}

export const RESEARCH_BUDGET: Readonly<ResearchBudgetConfig> = {
  warnCalls: 20,
  maxCalls: 30,
  minCallsForDiminishing: 6,
  lowNoveltyRatio: 0.25,
  diminishingWarnCalls: 4,
  diminishingEndCalls: 7,
  diminishingWarnSteps: 3,
  diminishingEndSteps: 5,
  contextWarnShare: 0.65,
  contextSynthesisShare: 0.78,
  minCallsForBudgetReserve: 6,
  reserveTurns: 4,
  synthesisTurns: 4,
  maxBlockedSynthesisSteps: 2,
  bloomBytes: 4096,
  maxEvidenceEntries: 24,
  maxTargets: 120,
};

export type ResearchPhase = "research" | "warn" | "synthesis";
export type ResearchCategory = "memory" | "document" | "search" | "read";
export type ResearchBudgetReason = "volume_limit" | "diminishing_evidence" | "context_budget" | "step_reserve";

/** Compact summary of one research call that yielded meaningful new evidence. */
export interface EvidenceDigest {
  tool: string;
  category: ResearchCategory;
  target: string;
  excerpt: string;
  novelty: number;
}

/** Per-run research budget state (`Transcript.researchBudget`). */
export interface ResearchBudgetState {
  phase: ResearchPhase;
  /** Weighted research/read call count in this run (batched and indirect calls included). */
  totalCalls: number;
  /** Research calls carried from an earlier attempt before a resume/retry. */
  priorCalls?: number;
  byCategory: Record<ResearchCategory, number>;
  /** Consecutive low-novelty research calls (weighted). */
  consecutiveLowNoveltyCalls: number;
  /** Consecutive research-only steps whose aggregate novelty stayed low. */
  consecutiveLowNoveltySteps: number;
  /** Consecutive turns in synthesis where every tool call was a blocked research call. */
  blockedSynthesisSteps: number;
  /** Base64-encoded Bloom filter of normalized evidence units seen so far. */
  seenBloom: string;
  /** Compact evidence digests kept for synthesis and preserved across resumes. */
  evidence: EvidenceDigest[];
  /** Normalized `tool:target` keys already queried or read. */
  seenTargets: string[];
  /** Why warning or synthesis triggered. */
  reason?: ResearchBudgetReason;
  /** Turn at which the run entered the synthesis phase. */
  synthesisStartedAt?: number;
  /** Hard turn cap once the run entered synthesis (`min(maxTurns, turn + synthesisTurns)`). */
  endAt?: number;
}

export interface ResearchStepCall {
  name: string;
  input: unknown;
  content: string;
  isError: boolean;
  scope?: string;
  /** True when the call was intercepted before execution because the run is already in synthesis. */
  blockedByBudget?: boolean;
}

export interface ResearchBudgetContext {
  maxTurns: number;
  mayAutoContinue?: boolean;
  /** Estimate only when a research step can trigger a context limit. */
  contextTokens?: number | (() => number);
  contextBudgetTokens?: number;
}

export interface ResearchStepOutcome {
  state: ResearchBudgetState;
  action: "warn" | "synthesize" | "stop" | null;
  reason?: ResearchBudgetReason;
  stepResearchCalls: number;
  stepNovelty: number | null;
}

/** Tools that save memory, review/update skills, deliver artifacts, or control the run: never counted or blocked. */
const PROTECTED_TOOLS: ReadonlySet<string> = new Set([
  // Memory saving and curation
  "remember",
  "forget",
  "save_how_to",
  "update_memory",
  "propose_memory",
  "review_memory",
  "memory_review",
  "save_memory",
  "write_memory",
  "store_memory",
  "add_memory",
  "delete_memory",
  "consolidate_memory",
  // Skill review, creation, update, and instruction loading
  "load_skill",
  "create_skill",
  "update_skill",
  "update_skill_from_source",
  "review_skill",
  "skill_review",
  "save_brand",
  "offer_install_skill",
  "propose_instruction_change",
  "edit_instructions",
  // Artifact, deliverable, and file creation/editing
  "create_artifact",
  "update_artifact",
  "create_document",
  "edit_document",
  "create_spreadsheet",
  "edit_spreadsheet",
  "create_presentation",
  "edit_presentation",
  "create_canvas",
  "edit_canvas",
  "upload_file",
  "export_file",
  "share_artifact",
  "show_block",
  "start_poll",
  "ask_choices",
  "create_wiki_page",
  "update_wiki_page",
  "create_issue",
  "update_issue",
  "write_file",
  "edit_file",
  "read_file",
  "list_files",
  // Communication, hand-off, and run control
  "hand_off",
  "post_message",
  "send_dm",
  "post_update",
  "ask_user",
  "ask_agent",
  "tell_agent",
  "say_now",
  "react",
  "pass",
  "set_goal",
  "finish_stage",
  "update_widget",
  "finish_routine",
  "record_findings",
  "report",
  "work_in_background",
  "set_status",
  "set_reply_style",
  "withdraw_request",
  "follow_up",
  "cancel_follow_up",
  // Directory discovery (tracked by tool-hunt.ts)
  "find_tools",
  "tool_search",
  "tool_describe",
  // Status / polling / metadata checks (handled by stuck.ts)
  "check_build",
  "task_status",
  "computer_status",
  "t3_status",
  "t3_wait_thread",
  "t3_capabilities",
  "get_my_usage",
  "team_usage",
  "vault_list",
]);

/** Built-in tools known to perform memory, document, or search research. */
const KNOWN_RESEARCH_CATEGORY: Readonly<Record<string, ResearchCategory>> = {
  // Memory & context retrieval
  search_context: "memory",
  get_context: "memory",
  get_summary: "memory",
  expand: "memory",
  history_search: "memory",
  history_read: "memory",
  read_conversation: "memory",
  // Document, wiki and board reads. Workspace navigation remains available for multi-file changes.
  read_artifact: "document",
  read_document: "document",
  read_wiki_page: "document",
  read_spreadsheet: "document",
  read_presentation: "document",
  read_canvas: "document",
  read_skill_file: "document",
  read_board: "document",
  get_board_card: "document",
  read_review: "document",
  whatsapp_read: "document",
  read_app: "document",
  t3_read_thread: "document",
  browser_read: "document",
  person_browser_read: "document",
  // Search & web retrieval
  search_wiki: "search",
  web_search: "search",
  web_fetch: "search",
  web_map: "search",
  web_crawl: "search",
  search_board_cards: "search",
  find_reviews: "search",
  whatsapp_search: "search",
  query_app_data: "search",
  crm_search_contacts: "search",
  crm_search_companies: "search",
  people_search: "search",
  place_search: "search",
  image_search: "search",
  search_audio_bank: "search",
  trace_change: "search",
};

/** Write, save, review, mutate, or action verbs that mark a tool as non-research. */
const NON_RESEARCH_VERBS = new Set([
  "create",
  "update",
  "edit",
  "write",
  "save",
  "remember",
  "forget",
  "delete",
  "remove",
  "destroy",
  "drop",
  "purge",
  "send",
  "post",
  "publish",
  "upload",
  "export",
  "deploy",
  "merge",
  "rollback",
  "run",
  "exec",
  "execute",
  "eval",
  "apply",
  "set",
  "add",
  "put",
  "patch",
  "insert",
  "record",
  "report",
  "submit",
  "review",
  "approve",
  "reject",
  "share",
  "invite",
  "pay",
  "transfer",
  "schedule",
  "cancel",
  "close",
  "archive",
  "restore",
  "rename",
  "move",
  "copy",
  "duplicate",
  "bind",
  "unbind",
  "link",
  "unlink",
  "comment",
  "reply",
  "forward",
  "store",
  "persist",
  "upsert",
  "append",
  "replace",
  "suggest",
  "propose",
  "offer",
  "request",
  "decide",
  "start",
  "stop",
  "pause",
  "resume",
  "trigger",
  "enable",
  "disable",
  "install",
  "uninstall",
  "sync",
  "generate",
  "make",
  "build",
  "open",
]);

/** Verbs indicating search, retrieval, or reading of documents, memory, or knowledge bases. */
const RESEARCH_VERBS = new Set([
  "search",
  "query",
  "retrieve",
  "recall",
  "read",
  "fetch",
  "lookup",
  "find",
  "list",
  "get",
  "inspect",
  "browse",
  "scan",
  "grep",
  "cat",
  "view",
  "show",
  "describe",
  "crawl",
  "scrape",
  "extract",
  "rag",
  "semantic",
]);

const MEMORY_WORDS = new Set([
  "memory",
  "memories",
  "mem",
  "recall",
  "context",
  "rag",
  "vector",
  "embedding",
  "embeddings",
  "semantic",
  "knowledge",
  "kb",
  "history",
  "archive",
]);

const DOCUMENT_WORDS = new Set([
  "doc",
  "docs",
  "document",
  "documents",
  "file",
  "files",
  "artifact",
  "artifacts",
  "page",
  "pages",
  "wiki",
  "pdf",
  "note",
  "notes",
  "sheet",
  "spreadsheet",
  "slide",
  "slides",
  "presentation",
  "article",
  "record",
  "section",
  "chunk",
  "chunks",
]);

const SEARCH_WORDS = new Set(["search", "query", "find", "lookup", "grep", "scan", "crawl", "fetch", "web"]);

const INDIRECT_CALL_TOOL = /(^|_)use_tool$|^tool_call$/;
const BATCH_WRAPPER_TOOL = /(^|_)(batch|multi_tool_use|parallel)(_|$)/;
const DIRECTORY_FIND_TOOL = /(^|_)find_tools$|^tool_(search|describe)$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Classifies a resolved tool name into a research category, or null if it is not a research/read tool. */
export function classifyResearchTool(name: string, scope?: string): ResearchCategory | null {
  const bare = bareName(name);
  if (!bare) return null;
  if (scope === "memory:write") return null;
  if (PROTECTED_TOOLS.has(bare) || DIRECTORY_FIND_TOOL.test(bare)) return null;
  if (
    bare.startsWith("request_") ||
    bare.startsWith("offer_") ||
    bare.startsWith("propose_") ||
    bare.startsWith("decide_")
  )
    return null;

  const known = Object.hasOwn(KNOWN_RESEARCH_CATEGORY, bare) && KNOWN_RESEARCH_CATEGORY[bare];
  if (known) return known;

  const words = nameWords(bare);
  if (words.length === 0) return null;
  // Never classify memory-saving or skill-review/update tools as research.
  if (words.some((w) => NON_RESEARCH_VERBS.has(w))) return null;
  // Polling / status tools (`check_*`, `*_status`) are not document/memory research.
  if (words[0] === "check" || words.at(-1) === "status") return null;
  if (!words.some((w) => RESEARCH_VERBS.has(w))) return null;

  if (words.some((w) => MEMORY_WORDS.has(w))) return "memory";
  if (words.some((w) => DOCUMENT_WORDS.has(w))) return "document";
  if (words.some((w) => SEARCH_WORDS.has(w))) return "search";
  return "read";
}

export interface UnwrappedCall {
  name: string;
  input: unknown;
  /** Number of sub-queries/items carried by a single batched call (1 for normal calls). */
  weight: number;
}

const BATCH_ARRAY_KEYS = ["queries", "paths", "ids", "urls", "document_ids", "artifact_ids", "files", "items"] as const;

function batchWeight(input: unknown): number {
  if (!isRecord(input)) return 1;
  let maxLen = 1;
  for (const key of BATCH_ARRAY_KEYS) {
    const val = input[key];
    if (Array.isArray(val) && val.length > maxLen) maxLen = val.length;
  }
  return Math.min(maxLen, 20);
}

/**
 * Unwraps indirect (`use_tool`, `*_use_tool`, `tool_call`) and batch-wrapper calls
 * into their underlying tool invocations and query weights.
 */
export function unwrapToolInvocation(name: string, input: unknown, depth = 0): UnwrappedCall[] {
  const bare = bareName(name);
  if (depth >= 3) return [{ name: bare, input, weight: batchWeight(input) }];

  if (INDIRECT_CALL_TOOL.test(bare) && isRecord(input)) {
    if (bare === "tool_call") {
      const inner = unwrapToolCall(input);
      if (inner.ok) return unwrapToolInvocation(inner.name, inner.input, depth + 1);
    } else {
      const { named, args } = directoryCall(input);
      if (named) return unwrapToolInvocation(named, args ?? input.input ?? {}, depth + 1);
    }
  }

  if (isRecord(input)) {
    const nested = Array.isArray(input.calls)
      ? input.calls
      : Array.isArray(input.tool_uses)
        ? input.tool_uses
        : BATCH_WRAPPER_TOOL.test(bare) && Array.isArray(input.requests)
          ? input.requests
          : null;
    if (nested && nested.length > 0 && nested.every((item) => isRecord(item))) {
      const expanded: UnwrappedCall[] = [];
      for (const item of nested.slice(0, 20)) {
        const subName = [item.tool, item.name, item.tool_name].find(
          (v): v is string => typeof v === "string" && v.trim() !== "",
        );
        if (subName) expanded.push(...unwrapToolInvocation(subName, item.arguments ?? item.input ?? item, depth + 1));
      }
      if (expanded.length > 0) return expanded;
    }
  }

  return [{ name: bare, input, weight: batchWeight(input) }];
}

/** Whether a tool call (direct, indirect, or batch) is a research/read call. */
export function isResearchCall(
  call: { name: string; input: unknown },
  scopeByName?: ReadonlyMap<string, string>,
): boolean {
  const unwrapped = unwrapToolInvocation(call.name, call.input);
  return (
    unwrapped.length > 0 && unwrapped.every((u) => classifyResearchTool(u.name, scopeByName?.get(u.name)) !== null)
  );
}

/** Whether a tool call should be blocked now because the run has entered the synthesis phase. */
export function isBlockedInSynthesis(
  state: ResearchBudgetState | undefined,
  call: { name: string; input: unknown },
  scopeByName?: ReadonlyMap<string, string>,
): boolean {
  if (state?.phase !== "synthesis") return false;
  return isResearchCall(call, scopeByName);
}

// ── Evidence Extraction & Compact Bloom Filter ───────────────────────────────

const EXTERNAL_ENVELOPE = /<\/?external_data(?:\s+[^>]*)?>/gi;
const CUT_MARKER = /\[(?:Cut|Result removed to save space|Image removed to save space)[^\]]*\]/gi;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?z?)?\b/gi;
const METADATA_KV_RE =
  /\b(?:score|similarity|relevance|distance|rank|offset|limit|page|cursor|total|hits)\s*[:=]\s*[\w.-]+/gi;
const EMPTY_RESULT_RE = /^(?:no results?\.?|not found\.?|no matches?\.?|empty\.?|0 results?\.?|\(empty\))$/i;
const MAX_UNITS_PER_CALL = 120;

/** Extracts normalized deduplicatable evidence units (short lines and 4-word shingles) from tool output. */
export function extractEvidenceUnits(content: string): string[] {
  const cleaned = content.replace(EXTERNAL_ENVELOPE, "\n").replace(CUT_MARKER, "\n").trim();
  if (!cleaned || EMPTY_RESULT_RE.test(cleaned)) return [];

  const units = new Set<string>();
  const lines = cleaned.split(/\r?\n/);
  for (const rawLine of lines) {
    if (units.size >= MAX_UNITS_PER_CALL) break;
    const normalized = rawLine
      .replace(UUID_RE, " ")
      .replace(ISO_TS_RE, " ")
      .replace(METADATA_KV_RE, " ")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
    if (!normalized || normalized.length < 4 || EMPTY_RESULT_RE.test(normalized)) continue;

    const words = normalized.split(" ").filter((w) => w.length > 0);
    if (words.length < 4) {
      units.add(normalized);
      continue;
    }
    const stride = words.length <= 40 ? 1 : words.length <= 200 ? 2 : 4;
    for (let i = 0; i <= words.length - 4; i += stride) {
      units.add(`${words[i]} ${words[i + 1]} ${words[i + 2]} ${words[i + 3]}`);
      if (units.size >= MAX_UNITS_PER_CALL) break;
    }
  }
  return [...units];
}

function decodeBloom(encoded: string | undefined, bytes: number): Uint8Array {
  if (!encoded) return new Uint8Array(bytes);
  try {
    const buf = Buffer.from(encoded, "base64");
    if (buf.length === bytes) return new Uint8Array(buf);
  } catch {
    // Corrupted/old bloom: start fresh.
  }
  return new Uint8Array(bytes);
}

function encodeBloom(bloom: Uint8Array): string {
  return Buffer.from(bloom).toString("base64");
}

const BLOOM_SEEDS = [0x9e3779b1n, 0x85ebca77n, 0xc2b2ae3dn] as const;

function bloomCheckAndInsert(bloom: Uint8Array, unit: string): boolean {
  const bitCount = BigInt(bloom.length * 8);
  let seen = true;
  for (const seed of BLOOM_SEEDS) {
    const h = BigInt(Bun.hash(unit, Number(seed & 0xffffffffn)));
    const bit = Number(h % bitCount);
    const byteIdx = bit >> 3;
    const mask = 1 << (bit & 7);
    if (((bloom[byteIdx] ?? 0) & mask) === 0) {
      seen = false;
      bloom[byteIdx] = (bloom[byteIdx] ?? 0) | mask;
    }
  }
  return !seen;
}

/** Extracts a short target description (query, path, doc id, url) from a tool input for the evidence ledger. */
function targetOf(input: unknown): string {
  if (!isRecord(input)) return "";
  const scalar = [
    "query",
    "q",
    "path",
    "file",
    "artifact_id",
    "document_id",
    "doc_id",
    "page",
    "title",
    "url",
    "id",
    "topic",
    "key",
  ]
    .map((k) => input[k])
    .find((v): v is string => typeof v === "string" && v.trim() !== "");
  if (scalar) return cutText(scalar.replace(/\s+/g, " ").trim(), 80);
  for (const key of BATCH_ARRAY_KEYS) {
    const val = input[key];
    if (Array.isArray(val) && val.length > 0) {
      const preview = val
        .slice(0, 3)
        .map((v) => (typeof v === "string" ? v : canonicalJson(v)))
        .join(", ");
      return cutText(preview, 80);
    }
  }
  const json = canonicalJson(input);
  return json === "{}" ? "" : cutText(json, 80);
}

function excerptOf(content: string): string {
  const cleaned = content.replace(EXTERNAL_ENVELOPE, " ").replace(CUT_MARKER, " ").replace(/\s+/g, " ").trim();
  return cutText(cleaned, 180);
}

function emptyState(bloomBytes: number): ResearchBudgetState {
  return {
    phase: "research",
    totalCalls: 0,
    byCategory: { memory: 0, document: 0, search: 0, read: 0 },
    consecutiveLowNoveltyCalls: 0,
    consecutiveLowNoveltySteps: 0,
    blockedSynthesisSteps: 0,
    seenBloom: encodeBloom(new Uint8Array(bloomBytes)),
    evidence: [],
    seenTargets: [],
  };
}

/**
 * Updates the run's research budget after a tool step and decides whether to warn,
 * transition into the reserved synthesis phase, or stop a stubborn synthesis loop.
 */
export function noteResearchStep(
  state: ResearchBudgetState | undefined,
  turn: number,
  calls: ResearchStepCall[],
  ctx: ResearchBudgetContext,
  overrides?: Partial<ResearchBudgetConfig>,
): ResearchStepOutcome {
  const cfg: ResearchBudgetConfig = { ...RESEARCH_BUDGET, ...overrides };
  const prev = state ?? emptyState(cfg.bloomBytes);
  const bloom = decodeBloom(prev.seenBloom, cfg.bloomBytes);
  const next: ResearchBudgetState = {
    ...prev,
    byCategory: { ...prev.byCategory },
    evidence: [...prev.evidence],
    seenTargets: [...prev.seenTargets],
  };

  if (next.phase === "synthesis") {
    const allBlocked = calls.length > 0 && calls.every((c) => c.blockedByBudget === true);
    if (allBlocked) {
      next.blockedSynthesisSteps += 1;
      return {
        state: next,
        action: next.blockedSynthesisSteps >= cfg.maxBlockedSynthesisSteps ? "stop" : null,
        reason: next.reason ?? "volume_limit",
        stepResearchCalls: 0,
        stepNovelty: 0,
      };
    }
    next.blockedSynthesisSteps = 0;
    return { state: next, action: null, stepResearchCalls: 0, stepNovelty: null };
  }

  let stepResearchCalls = 0;
  let stepNonResearchCalls = 0;
  let stepUnits = 0;
  let stepNewUnits = 0;
  const seenTargetsSet = new Set(next.seenTargets);

  for (const call of calls) {
    const unwrapped = unwrapToolInvocation(call.name, call.input);
    const classified = unwrapped.map((u) => ({
      ...u,
      category: classifyResearchTool(u.name, u.name === bareName(call.name) ? call.scope : undefined),
    }));
    const researchParts = classified.filter(
      (u): u is UnwrappedCall & { category: ResearchCategory } => u.category !== null,
    );
    if (researchParts.length === 0) {
      stepNonResearchCalls += 1;
      continue;
    }

    const units = call.isError ? [] : extractEvidenceUnits(call.content);
    let newUnits = 0;
    for (const u of units) {
      if (bloomCheckAndInsert(bloom, u)) newUnits += 1;
    }
    const novelty = units.length === 0 ? 0 : newUnits / units.length;
    const isLowNovelty =
      call.isError || units.length === 0 || novelty <= cfg.lowNoveltyRatio || (newUnits <= 1 && units.length >= 4);

    stepUnits += units.length;
    stepNewUnits += newUnits;

    for (const part of researchParts) {
      const weight = part.weight;
      stepResearchCalls += weight;
      next.totalCalls += weight;
      next.byCategory[part.category] += weight;
      if (isLowNovelty) {
        next.consecutiveLowNoveltyCalls += weight;
      } else {
        next.consecutiveLowNoveltyCalls = 0;
      }

      const target = targetOf(part.input);
      const targetKey = `${part.name}:${target.toLowerCase()}`;
      if (!seenTargetsSet.has(targetKey)) {
        seenTargetsSet.add(targetKey);
        if (next.seenTargets.length < cfg.maxTargets) next.seenTargets.push(targetKey);
      }

      if (
        !call.isError &&
        newUnits > 0 &&
        (!isLowNovelty || next.evidence.length < 4) &&
        next.evidence.length < cfg.maxEvidenceEntries
      ) {
        const excerpt = excerptOf(call.content);
        if (excerpt) {
          next.evidence.push({
            tool: part.name,
            category: part.category,
            target,
            excerpt,
            novelty: Math.round(novelty * 100) / 100,
          });
        }
      }
    }
  }

  next.seenBloom = encodeBloom(bloom);

  if (stepResearchCalls === 0) {
    // Non-research step (synthesis, artifact creation, memory write, skill update): reset streak.
    next.consecutiveLowNoveltySteps = 0;
    return { state: next, action: null, stepResearchCalls: 0, stepNovelty: null };
  }

  const stepNovelty = stepUnits === 0 ? 0 : stepNewUnits / stepUnits;
  const researchOnlyStep = stepNonResearchCalls === 0;
  if (researchOnlyStep && (stepUnits === 0 || stepNovelty <= cfg.lowNoveltyRatio)) {
    next.consecutiveLowNoveltySteps += 1;
  } else if (stepNovelty > cfg.lowNoveltyRatio) {
    next.consecutiveLowNoveltySteps = 0;
  }

  const effectiveCalls = next.totalCalls + (next.priorCalls ?? 0);
  const remainingTurns = Math.max(0, ctx.maxTurns - turn);
  let contextShare = 0;
  if (next.totalCalls >= cfg.minCallsForBudgetReserve && ctx.contextBudgetTokens && ctx.contextBudgetTokens > 0) {
    const tokens = typeof ctx.contextTokens === "function" ? ctx.contextTokens() : ctx.contextTokens;
    contextShare = (tokens ?? 0) / ctx.contextBudgetTokens;
  }

  // Check transition to dedicated synthesis phase.
  let synthReason: ResearchBudgetReason | undefined;
  if (next.totalCalls >= cfg.maxCalls) {
    synthReason = "volume_limit";
  } else if (
    effectiveCalls >= cfg.minCallsForDiminishing &&
    (next.consecutiveLowNoveltyCalls >= cfg.diminishingEndCalls ||
      next.consecutiveLowNoveltySteps >= cfg.diminishingEndSteps ||
      (next.phase === "warn" && next.consecutiveLowNoveltySteps >= 2) ||
      ((next.priorCalls ?? 0) > 0 &&
        next.consecutiveLowNoveltyCalls >= Math.max(2, Math.floor(cfg.diminishingWarnCalls / 2) + 1)))
  ) {
    synthReason = "diminishing_evidence";
  } else if (next.totalCalls >= cfg.minCallsForBudgetReserve && contextShare >= cfg.contextSynthesisShare) {
    synthReason = "context_budget";
  } else if (
    !ctx.mayAutoContinue &&
    next.totalCalls >= cfg.minCallsForBudgetReserve &&
    ctx.maxTurns > cfg.reserveTurns + 2 &&
    remainingTurns <= cfg.reserveTurns
  ) {
    synthReason = "step_reserve";
  }

  if (synthReason) {
    next.phase = "synthesis";
    next.reason = synthReason;
    next.synthesisStartedAt = turn;
    next.endAt = Math.min(ctx.maxTurns, turn + cfg.synthesisTurns);
    return { state: next, action: "synthesize", reason: synthReason, stepResearchCalls, stepNovelty };
  }

  // Check transition to warning phase (sent once).
  if (next.phase === "research") {
    let warnReason: ResearchBudgetReason | undefined;
    if (next.totalCalls >= cfg.warnCalls) {
      warnReason = "volume_limit";
    } else if (
      effectiveCalls >= cfg.minCallsForDiminishing &&
      (next.consecutiveLowNoveltyCalls >= cfg.diminishingWarnCalls ||
        next.consecutiveLowNoveltySteps >= cfg.diminishingWarnSteps)
    ) {
      warnReason = "diminishing_evidence";
    } else if (next.totalCalls >= cfg.minCallsForBudgetReserve && contextShare >= cfg.contextWarnShare) {
      warnReason = "context_budget";
    } else if (
      !ctx.mayAutoContinue &&
      next.totalCalls >= cfg.minCallsForBudgetReserve &&
      ctx.maxTurns > cfg.reserveTurns + 4 &&
      remainingTurns <= cfg.reserveTurns + 2
    ) {
      warnReason = "step_reserve";
    }

    if (warnReason) {
      next.phase = "warn";
      next.reason = warnReason;
      return { state: next, action: "warn", reason: warnReason, stepResearchCalls, stepNovelty };
    }
  }

  return { state: next, action: null, stepResearchCalls, stepNovelty };
}

export { resumeEvidenceNote, resumeResearchBudget } from "./research-resume";

function breakdownText(byCategory: Record<ResearchCategory, number>): string {
  const parts: string[] = [];
  if (byCategory.memory > 0) parts.push(`${byCategory.memory} memory`);
  if (byCategory.document > 0) parts.push(`${byCategory.document} document`);
  if (byCategory.search > 0) parts.push(`${byCategory.search} search`);
  if (byCategory.read > 0) parts.push(`${byCategory.read} read`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

function reasonPhrase(reason: ResearchBudgetReason | undefined): string {
  switch (reason) {
    case "diminishing_evidence":
      return "recent queries are returning mostly overlapping or already-seen evidence";
    case "context_budget":
      return "your context window is filling up and needs room for synthesis and artifacts";
    case "step_reserve":
      return "only a few steps remain and need to be reserved for synthesis";
    default:
      return "you are approaching the research query limit for this run";
  }
}

/** Marker substrings exported so tests and diagnostics can verify budget signals cleanly. */
export const RESEARCH_WARN_PREFIX = "[Research budget warning]";
export const RESEARCH_SYNTHESIS_PREFIX = "[Synthesis phase — research complete]";

/** Note injected once when a run approaches its research budget or hits diminishing returns. */
export function researchWarnNote(state: ResearchBudgetState, cfg: ResearchBudgetConfig = RESEARCH_BUDGET): string {
  return `${RESEARCH_WARN_PREFIX} You have made ${state.totalCalls} research/read calls${breakdownText(state.byCategory)} (limit ${cfg.maxCalls}), and ${reasonPhrase(state.reason)}. Wrap up any essential final lookup now and move to synthesis: compile what you already found, create any requested artifact, note any gaps or blockers, and deliver your final answer.`;
}

/** Note injected when the run enters its reserved synthesis phase. */
export function researchSynthesisNote(
  state: ResearchBudgetState,
  options: { background?: boolean; work?: boolean } = {},
): string {
  const ending = options.background
    ? "Call hand_off now with your synthesized findings and any gaps or blockers, then end with your short record."
    : options.work
      ? "Create any requested artifact now and write your final report synthesizing what you gathered, clearly noting any gaps or blockers."
      : "Create any requested artifact now and write your final reply synthesizing the gathered material, clearly noting any gaps or blockers.";
  return `${RESEARCH_SYNTHESIS_PREFIX} Research is closed after ${state.totalCalls} calls${breakdownText(state.byCategory)} because ${reasonPhrase(state.reason)}. Further read/search calls are disabled so your remaining turns stay reserved for delivery (creating artifacts, saving memory, or updating skills still work). ${ending}`;
}

/** Tool error returned when the model attempts a research/read call during the synthesis phase. */
export const RESEARCH_BLOCKED_RESULT =
  "Research phase ended: further read/search calls are disabled for this run so remaining turns stay reserved for synthesis. Do not call search or read tools again. Synthesize the evidence already gathered, create any requested artifact, note any remaining gaps or blockers, and write your final reply now.";

/** Closing fallback text if a conversation run still refuses to synthesize past its reserved synthesis turns. */
export const RESEARCH_LIMIT_TEXT =
  "I reached the research limit without finishing the synthesis. Press Continue to synthesize from the evidence already gathered or focus on a specific gap.";
