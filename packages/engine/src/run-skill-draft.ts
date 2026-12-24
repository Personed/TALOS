/*
 * Adapted in part from OpenMausBot ("Skill Burger": shared/skill-burger/apps.ts,
 * draft.ts, layers.ts, draft-view.ts, format.ts; PRs #7078, #7378, #7425),
 * licensed under the Apache License, Version 2.0.
 */

import { PERMISSION_TOOL } from "@talos/adapters";
import { ValidationError } from "./errors";
import { promptAnswer, promptPoll, redactCredentials, scrubSignIns } from "./tool-detail";

export type RunSkillStepKind = "app" | "shell" | "file" | "browser" | "computer" | "delegate" | "ai";

export type RunSkillInputKind = "text" | "url" | "email" | "path" | "date";

export interface RunSkillInputVar {
  name: string;
  label: string;
  example: string;
  kind: RunSkillInputKind;
}

export interface RunSkillStep {
  id: string;
  kind: RunSkillStepKind;
  summary: string;
  tool?: string;
  app?: string;
  appLabel?: string;
  read: boolean;
  deterministic: boolean;
  /** True for `ask_agent` consultation, false for `tell_agent` delegation (kept separate). */
  consult?: boolean;
  tries?: number;
  input?: Record<string, unknown>;
  command?: string;
  prompt?: string;
  dependsOn: string[];
}

export interface RunSkillWorkflow {
  version: 1;
  steps: RunSkillStep[];
  inputs: RunSkillInputVar[];
}

export interface RunSkillExisting {
  id: string;
  name: string;
  version: number;
  ownerUserId: string | null;
}

export interface RunSkillDraft {
  runId: string;
  agentId: string;
  suggestedName: string;
  suggestedDescription: string;
  worthy: boolean;
  steps: RunSkillStep[];
  inputs: RunSkillInputVar[];
  existingSkill: RunSkillExisting | null;
}

export interface RunSkillInputEdit {
  name?: string;
  label?: string;
  example?: string;
  remove?: boolean;
}

export interface RunSkillExtraInput {
  name: string;
  label?: string;
  example?: string;
}

export interface RunSkillChoices {
  name?: string;
  description?: string;
  skip?: string[];
  inputs?: Record<string, RunSkillInputEdit>;
  extraInputs?: RunSkillExtraInput[];
}

export interface RawRunStep {
  seq: number;
  kind: string;
  data: Record<string, unknown>;
}

export const RUN_SKILL_LIMITS = {
  maxSteps: 40,
  maxStepText: 4000,
  maxInputs: 20,
  maxInputName: 40,
} as const;

const INPUT_NAME_RE = /^[a-z][a-z0-9_]*$/;
const ENV_PREFIX = "DOUG_ARG_";

interface AppInfo {
  label: string;
  readOnly?: boolean;
}

/** Known app prefixes to display labels (OpenMausBot apps table + TALOS connectors). */
export const APP_META: Readonly<Record<string, AppInfo>> = {
  github: { label: "GitHub" },
  linear: { label: "Linear" },
  slack: { label: "Slack" },
  gmail: { label: "Gmail" },
  googlecalendar: { label: "Google Calendar" },
  googledrive: { label: "Google Drive" },
  googlesheets: { label: "Google Sheets" },
  googledocs: { label: "Google Docs" },
  notion: { label: "Notion" },
  hubspot: { label: "HubSpot" },
  jira: { label: "Jira" },
  figma: { label: "Figma" },
  stripe: { label: "Stripe" },
  asana: { label: "Asana" },
  trello: { label: "Trello" },
  discord: { label: "Discord" },
  whatsapp: { label: "WhatsApp" },
  telegram: { label: "Telegram" },
  frameio: { label: "Frame.io" },
  postgres: { label: "PostgreSQL", readOnly: true },
  meta_ads: { label: "Meta Ads" },
  metaads: { label: "Meta Ads" },
  tiktok: { label: "TikTok" },
  shopify: { label: "Shopify" },
  zendesk: { label: "Zendesk" },
  intercom: { label: "Intercom" },
  salesforce: { label: "Salesforce" },
  airtable: { label: "Airtable" },
  clickup: { label: "ClickUp" },
  monday: { label: "Monday" },
  sentry: { label: "Sentry" },
  supabase: { label: "Supabase" },
  vercel: { label: "Vercel" },
  cal: { label: "Cal.com" },
};

const BARE_READ_RE =
  /^(get|list|search|find|fetch|read|query|lookup|show|view|describe|count|check|inspect|status|browse|select)_/i;
const SUFFIX_READ_RE = /_(get|list|search|find|read|info|lookup|view|status)$/i;

const SHELL_TOOLS = new Set([
  "bash",
  "shell",
  "exec",
  "run_command",
  "run_code",
  "execute_bash",
  "commandexecution",
  "computer_bash",
  "sandbox_exec",
]);

const FILE_TOOLS = new Set([
  "write_file",
  "edit_file",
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
  "save_file",
  "export_file",
]);

const READ_FILE_TOOLS = new Set([
  "list_files",
  "read_file",
  "read_artifact",
  "list_artifacts",
  "read_document",
  "read_spreadsheet",
  "read_presentation",
  "read_canvas",
]);

const NOISE_TOOLS = new Set([
  "react",
  "say_now",
  "set_goal",
  "finish_stage",
  "pass",
  "stop_work",
  "find_tools",
  "tool_search",
  "tool_describe",
  "load_skill",
  "read_skill_file",
  "create_skill",
  "update_skill",
  "propose_skill",
  "ask_user",
  "ask_choices",
  "request_approval",
  "decide_approvals",
  "request_permission",
  "request_secret",
  "remember",
  "update_memory",
  "forget",
  "save_memory",
  "forget_memory",
  "search_memory",
  "save_how_to",
  "propose_instruction_change",
  "search_context",
  "get_summary",
  "expand",
  "start_poll",
  "composio_search_tools",
  "composio_get_tool_schemas",
  "composio_manage_connections",
]);

const BUILTIN_ISSUE_TOOLS = new Set(["list_issues", "create_issue", "update_issue", "comment_issue"]);
const BUILTIN_CALENDAR_TOOLS = new Set(["list_events", "find_free_time", "propose_event"]);
const BUILTIN_WIKI_TOOLS = new Set([
  "search_wiki",
  "read_wiki_page",
  "create_wiki_page",
  "update_wiki_page",
  "link_to_wiki",
]);

const SECRET_KEY_RE =
  /pass(word|wd|phrase)?$|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|access_?key/i;

const READ_ONLY_SHELL_RE =
  /^\s*(ls|cat|head|tail|pwd|which|echo|git\s+(status|log|diff|show|branch)|grep|rg|find|stat|wc)\b/;

const TEMP_PATH_RE = /(?:^|[\s"'=])(\/tmp\/tmp\.[^\s"']+|\/tmp\/doug-[^\s"']+|\/var\/folders\/[^\s"']+)/i;

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "to",
  "for",
  "of",
  "in",
  "on",
  "with",
  "and",
  "or",
  "my",
  "our",
  "me",
  "this",
  "that",
  "please",
  "can",
  "you",
  "o",
  "os",
  "as",
  "um",
  "uma",
  "de",
  "do",
  "da",
  "dos",
  "das",
  "em",
  "no",
  "na",
  "para",
  "por",
  "com",
  "e",
  "ou",
  "meu",
  "minha",
  "meus",
  "porfavor",
  "favor",
  "pode",
  "voce",
]);

export function scrubText(text: string): string {
  return scrubSignIns(redactCredentials(text.replace(/[\r\n\t]+/g, " ").replace(/;/g, ",")), "••••").text.trim();
}

export function containsSecret(value: unknown, depth = 0): boolean {
  if (depth > 6 || value == null) return false;
  if (typeof value === "string") {
    if (value.includes("••••") || /\*{4,}/.test(value)) return true;
    if (scrubSignIns(value, "••••").found > 0) return true;
    if (redactCredentials(value) !== value) return true;
    return false;
  }
  if (Array.isArray(value)) return value.some((item) => containsSecret(item, depth + 1));
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k) && typeof v === "string" && v.trim().length > 0) return true;
      if (containsSecret(v, depth + 1)) return true;
    }
  }
  return false;
}

function titleCase(raw: string): string {
  return raw
    .replace(/[_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

/** Extracts normalized app key, human label, action verb, and read-only guess from a tool name. */
export function appMeta(
  toolName: string,
  connectorLabel?: string,
  service?: string,
): { app?: string; appLabel?: string; action: string; read: boolean } {
  const cleaned = toolName.trim();
  const normalizedService = service?.toLowerCase().replace(/[^a-z0-9_]/g, "");

  // Case 1: MCP double-underscore names e.g. `mcp__linear__create_issue` or `github__list_pulls`
  const mcpParts = cleaned.split("__").filter(Boolean);
  if (mcpParts.length >= 2) {
    const serverRaw = (mcpParts[0] === "mcp" ? mcpParts[1] : mcpParts[0]) ?? "";
    const action = mcpParts.slice(mcpParts[0] === "mcp" ? 2 : 1).join("_") || cleaned;
    const appKey = normalizedService || serverRaw.toLowerCase().replace(/[^a-z0-9_]/g, "");
    const known = APP_META[appKey];
    const read = known?.readOnly === true || BARE_READ_RE.test(action) || SUFFIX_READ_RE.test(action);
    return { app: appKey, appLabel: connectorLabel || known?.label || titleCase(appKey), action, read };
  }

  // Case 2: Composio uppercase or underscore prefix e.g. `LINEAR_CREATE_ISSUE`, `gmail_send_email`
  const upperIdx = cleaned.indexOf("_");
  if (upperIdx > 0) {
    const prefixRaw = cleaned.slice(0, upperIdx).toLowerCase();
    const rest = cleaned.slice(upperIdx + 1);
    const matchedKey =
      normalizedService ||
      (prefixRaw === "google" && rest.toLowerCase().startsWith("calendar_")
        ? "googlecalendar"
        : prefixRaw === "google" && rest.toLowerCase().startsWith("drive_")
          ? "googledrive"
          : prefixRaw === "google" && rest.toLowerCase().startsWith("sheets_")
            ? "googlesheets"
            : prefixRaw === "google" && rest.toLowerCase().startsWith("docs_")
              ? "googledocs"
              : prefixRaw === "meta" && rest.toLowerCase().startsWith("ads_")
                ? "meta_ads"
                : prefixRaw);
    const known = APP_META[matchedKey] ?? APP_META[prefixRaw];
    if (known || connectorLabel || normalizedService) {
      const action =
        matchedKey.startsWith("google") && matchedKey !== prefixRaw ? rest.slice(rest.indexOf("_") + 1) : rest;
      const app = known ? matchedKey : normalizedService || prefixRaw;
      const read = known?.readOnly === true || BARE_READ_RE.test(action) || SUFFIX_READ_RE.test(action);
      return { app, appLabel: connectorLabel || known?.label || titleCase(app), action, read };
    }
  }

  const read = BARE_READ_RE.test(cleaned) || SUFFIX_READ_RE.test(cleaned);
  if (connectorLabel || normalizedService) {
    const app = normalizedService || connectorLabel?.toLowerCase().replace(/[^a-z0-9_]/g, "") || "app";
    const known = APP_META[app];
    return { app, appLabel: connectorLabel || known?.label || titleCase(app), action: cleaned, read };
  }
  return { action: cleaned, read };
}

function isNoiseTool(name: string, input: Record<string, unknown> | undefined): boolean {
  const lower = name.toLowerCase();
  if (NOISE_TOOLS.has(lower)) return true;
  if (lower.endsWith("_find_tools") || lower.startsWith("offer_")) return true;
  if (READ_FILE_TOOLS.has(lower)) return true;
  if (
    lower === "browser_snapshot" ||
    lower === "browser_look" ||
    lower === "browser_screenshot" ||
    lower === "take_screenshot"
  )
    return true;
  if (lower === "desktop_read" || lower === "desktop_screenshot" || lower === "computer_screenshot") return true;
  if (promptPoll(name, input)) return true;
  return false;
}

interface PairedCall {
  toolUseId?: string;
  name: string;
  input: Record<string, unknown>;
  connectorLabel?: string;
  service?: string;
  detail?: string;
  isError: boolean;
  resultText: string;
  resultData?: Record<string, unknown>;
  tries: number;
}

function asObject(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : undefined;
}

function unwrapPermissionPrompt(
  name: string,
  input: Record<string, unknown>,
  resultText: string,
  isError: boolean,
): { name: string; input: Record<string, unknown>; dropped: boolean } {
  if (name !== PERMISSION_TOOL) return { name, input, dropped: false };
  const ans = promptAnswer(resultText);
  if (isError || ans.behavior === "deny" || ans.status === "pending") {
    return { name, input, dropped: true };
  }
  const innerName = typeof input.tool_name === "string" ? input.tool_name : "";
  const innerInput = asObject(input.input) ?? {};
  if (!innerName) return { name, input, dropped: true };
  return { name: innerName, input: innerInput, dropped: false };
}

/** Pairs `tool_call` + `tool_result`, drops noise/denied prompts, and collapses retried failures. */
export function extractRunLayers(rawSteps: readonly RawRunStep[]): PairedCall[] {
  const resultsById = new Map<string, Record<string, unknown>>();
  for (const step of rawSteps) {
    if (step.kind !== "tool_result") continue;
    const id = typeof step.data.toolUseId === "string" ? step.data.toolUseId : undefined;
    if (id) resultsById.set(id, step.data);
  }

  const paired: PairedCall[] = [];
  for (const step of rawSteps) {
    if (step.kind !== "tool_call") continue;
    const data = step.data ?? {};
    let name = typeof data.name === "string" ? data.name.trim() : "";
    if (!name) continue;
    let input = asObject(data.input) ?? {};
    const toolUseId = typeof data.toolUseId === "string" ? data.toolUseId : undefined;
    const res = toolUseId ? resultsById.get(toolUseId) : undefined;
    const isError = res?.isError === true;
    const resultText = typeof res?.content === "string" ? res.content : "";

    const unwrapped = unwrapPermissionPrompt(name, input, resultText, isError);
    if (unwrapped.dropped) continue;
    const fromPermission = name === PERMISSION_TOOL;
    name = unwrapped.name;
    input = unwrapped.input;

    if (isNoiseTool(name, input)) continue;

    // Avoid duplicating a permission_prompt immediately before its actual Bash/Edit call
    const prev = !fromPermission ? paired.at(-1) : undefined;
    if (prev) {
      const sameTool = prev.name.toLowerCase() === name.toLowerCase();
      const prevCmd = typeof prev.input.command === "string" ? prev.input.command : undefined;
      const curCmd = typeof input.command === "string" ? input.command : undefined;
      if (sameTool && prevCmd && curCmd && prevCmd === curCmd && prev.tries === 1) {
        paired[paired.length - 1] = {
          toolUseId,
          name,
          input,
          connectorLabel: typeof data.connector === "string" ? data.connector : undefined,
          service: typeof data.service === "string" ? data.service : undefined,
          detail: typeof data.detail === "string" ? data.detail : undefined,
          isError,
          resultText,
          resultData: asObject(res?.data),
          tries: 1,
        };
        continue;
      }
    }

    paired.push({
      toolUseId,
      name,
      input,
      connectorLabel: typeof data.connector === "string" ? data.connector : undefined,
      service: typeof data.service === "string" ? data.service : undefined,
      detail: typeof data.detail === "string" ? data.detail : undefined,
      isError,
      resultText,
      resultData: asObject(res?.data),
      tries: 1,
    });
  }

  // Collapse retried failed calls into the next successful call of the same tool; drop remaining failures.
  const collapsed: PairedCall[] = [];
  const failedCounts = new Map<string, number>();
  for (const call of paired) {
    const key = call.name.toLowerCase();
    if (call.isError) {
      failedCounts.set(key, (failedCounts.get(key) ?? 0) + 1);
      continue;
    }
    const priorFails = failedCounts.get(key) ?? 0;
    failedCounts.delete(key);
    collapsed.push({
      ...call,
      tries: call.tries + priorFails,
    });
  }

  return collapsed.slice(0, RUN_SKILL_LIMITS.maxSteps);
}

interface CandidateValue {
  raw: string;
  name: string;
  label: string;
  kind: RunSkillInputKind;
}

function uniqueVarName(base: string, taken: Set<string>): string {
  const clean = normalizeInputName(base) || "input";
  if (!taken.has(clean)) {
    taken.add(clean);
    return clean;
  }
  let idx = 2;
  while (taken.has(`${clean}_${idx}`.slice(0, RUN_SKILL_LIMITS.maxInputName))) idx++;
  const next = `${clean}_${idx}`.slice(0, RUN_SKILL_LIMITS.maxInputName);
  taken.add(next);
  return next;
}

export function normalizeInputName(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^([0-9])/, "v_$1")
    .slice(0, RUN_SKILL_LIMITS.maxInputName);
}

/** Extracts typed candidate parameters (URLs, emails, paths, dates, quoted text, repos) from the trigger prompt. */
export function askValues(triggerText: string): CandidateValue[] {
  if (!triggerText.trim()) return [];
  const candidates: CandidateValue[] = [];
  const seenRaw = new Set<string>();
  const usedNames = new Set<string>();

  const push = (raw: string, baseName: string, label: string, kind: RunSkillInputKind) => {
    const trimmed = raw.trim();
    if (trimmed.length < 3 || seenRaw.has(trimmed)) return;
    seenRaw.add(trimmed);
    const name = uniqueVarName(baseName, usedNames);
    candidates.push({ raw: trimmed, name, label, kind });
  };

  for (const m of triggerText.matchAll(/https?:\/\/[^\s<>"')]+/gi)) {
    const cleaned = m[0].replace(/[.,;:!?]+$/, "");
    if (cleaned) push(cleaned, "url", "URL", "url");
  }
  for (const m of triggerText.matchAll(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g)) {
    push(m[0], "email", "Email", "email");
  }
  for (const m of triggerText.matchAll(/\b\d{4}-\d{2}-\d{2}\b|\b\d{2}\/\d{2}\/\d{4}\b/g)) {
    push(m[0], "date", "Date", "date");
  }
  for (const m of triggerText.matchAll(
    /(?:^|[\s(])((?:\.{0,2}\/|~\/)[\w./-]+|[\w.-]+\.(?:csv|json|md|txt|pdf|ts|tsx|py|xlsx|docx))\b/gi,
  )) {
    if (m[1]) push(m[1], "file", "File path", "path");
  }
  for (const m of triggerText.matchAll(/["“'`]([^"”'`\n]{2,80})["”'`]/g)) {
    if (m[1]) push(m[1], "text", "Text", "text");
  }
  for (const m of triggerText.matchAll(/(?<![:/.\w])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?![:/.\w])/g)) {
    const slug = m[1] ?? "";
    if (!/\.\w+$/.test(slug) && !/^\d+\/\d+$/.test(slug)) {
      push(slug, "repo", "Repository", "text");
    }
  }

  return candidates.slice(0, RUN_SKILL_LIMITS.maxInputs);
}

interface PreviousOutputValues {
  stepId: string;
  values: Map<string, string>; // scalar value -> dot path
}

function collectJsonPaths(val: unknown, prefix: string, depth: number, out: Map<string, string>) {
  if (depth > 4 || val == null) return;
  if (typeof val === "string") {
    if (val.length >= 5 && val.length <= 200 && !out.has(val)) {
      out.set(val, prefix || "result");
    }
    return;
  }
  if (typeof val === "number" && String(val).length >= 3) {
    const s = String(val);
    if (!out.has(s)) out.set(s, prefix || "result");
    return;
  }
  if (Array.isArray(val)) {
    const limit = Math.min(val.length, 10);
    for (let idx = 0; idx < limit; idx++) {
      collectJsonPaths(val[idx], prefix ? `${prefix}[${idx}]` : `[${idx}]`, depth + 1, out);
    }
    return;
  }
  if (typeof val === "object") {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k)) continue;
      collectJsonPaths(v, prefix ? `${prefix}.${k}` : k, depth + 1, out);
    }
  }
}

function parseStepOutputs(call: PairedCall, stepId: string): PreviousOutputValues {
  const values = new Map<string, string>();
  if (call.resultData) collectJsonPaths(call.resultData, "", 0, values);
  if (call.resultText.trim().startsWith("{") || call.resultText.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(call.resultText) as unknown;
      collectJsonPaths(parsed, "", 0, values);
    } catch {
      // Non-JSON text output is expected for many tools.
    }
  }
  return { stepId, values };
}

/**
 * Replaces occurrences of trigger arguments in a shell command outside single quotes `'...'`,
 * never rewriting the leading executable word of a command/pipeline segment.
 */
function substituteShellArgs(
  command: string,
  candidates: readonly CandidateValue[],
  usedArgs: Map<string, RunSkillInputVar>,
): string {
  // Split command into quote-aware spans (single quotes preserved verbatim).
  const spans: Array<{ text: string; singleQuoted: boolean; doubleQuoted: boolean }> = [];
  let i = 0;
  let cur = "";
  let mode: "none" | "single" | "double" = "none";

  const flush = () => {
    if (cur) spans.push({ text: cur, singleQuoted: mode === "single", doubleQuoted: mode === "double" });
    cur = "";
  };

  while (i < command.length) {
    const ch = command.charAt(i);
    if (mode === "single") {
      cur += ch;
      if (ch === "'") {
        flush();
        mode = "none";
      }
      i++;
      continue;
    }
    if (mode === "double") {
      if (ch === "\\" && i + 1 < command.length) {
        cur += ch + command.charAt(i + 1);
        i += 2;
        continue;
      }
      cur += ch;
      if (ch === '"') {
        flush();
        mode = "none";
      }
      i++;
      continue;
    }
    if (ch === "'") {
      flush();
      mode = "single";
      cur += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      flush();
      mode = "double";
      cur += ch;
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  flush();

  // Leading executable character offsets per command segment (`cmd1 && cmd2 | cmd3 ; cmd4`).
  const isCommandWordBoundary = (fullPrefix: string): boolean => /(?:^|(?:&&|\|\||[;|])\s*)$/.test(fullPrefix);

  let emittedPrefix = "";
  const out = spans.map((span) => {
    if (span.singleQuoted) {
      emittedPrefix += span.text;
      return span.text;
    }

    let text = span.text;
    for (const c of candidates) {
      let searchFrom = 0;
      while (true) {
        const idx = text.indexOf(c.raw, searchFrom);
        if (idx < 0) break;
        if (isCommandWordBoundary(emittedPrefix + text.slice(0, idx))) {
          searchFrom = idx + c.raw.length;
          continue;
        }
        // Only match at token/quote boundary so partial identifiers aren't mangled.
        const beforeCh = idx > 0 ? text.charAt(idx - 1) : "";
        const afterCh = idx + c.raw.length < text.length ? text.charAt(idx + c.raw.length) : "";
        const boundaryBefore = !beforeCh || /[\s="'/:,]/.test(beforeCh);
        const boundaryAfter = !afterCh || /[\s="'/:,]/.test(afterCh);
        if (!boundaryBefore || !boundaryAfter) {
          searchFrom = idx + c.raw.length;
          continue;
        }
        const envRef = `$${ENV_PREFIX}${c.name.toUpperCase()}`;
        const wrapped = span.doubleQuoted || (beforeCh === '"' && afterCh === '"') ? envRef : `"${envRef}"`;
        usedArgs.set(c.name, { name: c.name, label: c.label, example: c.raw, kind: c.kind });
        text = text.slice(0, idx) + wrapped + text.slice(idx + c.raw.length);
        searchFrom = idx + wrapped.length;
      }
    }
    emittedPrefix += text;
    return text;
  });

  return out.join("");
}

function classifyStepKind(
  call: PairedCall,
  app: string | undefined,
  appRead: boolean,
): { kind: RunSkillStepKind; read: boolean } {
  const lower = call.name.toLowerCase();
  if (SHELL_TOOLS.has(lower)) {
    const cmd =
      typeof call.input.command === "string"
        ? call.input.command
        : typeof call.input.cmd === "string"
          ? call.input.cmd
          : "";
    const isRead = lower !== "run_code" && READ_ONLY_SHELL_RE.test(cmd) && !/[|>&]/.test(cmd.replace(/\|\|/g, ""));
    return { kind: "shell", read: isRead };
  }
  if (FILE_TOOLS.has(lower)) {
    return { kind: "file", read: false };
  }
  if (
    lower === "web_search" ||
    lower === "web_fetch" ||
    lower === "web_map" ||
    lower === "web_crawl" ||
    lower.startsWith("browser_") ||
    lower === "take_screenshot"
  ) {
    const read =
      lower === "web_search" ||
      lower === "web_fetch" ||
      lower === "web_map" ||
      lower === "web_crawl" ||
      lower === "browser_open" ||
      lower === "browser_tabs" ||
      lower === "browser_profile";
    return { kind: "browser", read };
  }
  if (lower.startsWith("desktop_") || lower.startsWith("computer_")) {
    const read = lower.includes("read") || lower.includes("list");
    return { kind: "computer", read };
  }
  if (lower === "ask_agent" || lower === "tell_agent") {
    return { kind: "delegate", read: lower === "ask_agent" };
  }
  if (BUILTIN_ISSUE_TOOLS.has(lower)) {
    return { kind: "app", read: lower === "list_issues" };
  }
  if (BUILTIN_CALENDAR_TOOLS.has(lower)) {
    return { kind: "app", read: lower !== "propose_event" };
  }
  if (BUILTIN_WIKI_TOOLS.has(lower)) {
    return { kind: "app", read: lower === "search_wiki" || lower === "read_wiki_page" };
  }
  if (app || call.connectorLabel || call.service || lower.includes("__") || /^[A-Z][A-Z0-9_]+$/.test(call.name)) {
    return { kind: "app", read: appRead };
  }
  return { kind: "app", read: appRead };
}

function summarizeCall(call: PairedCall, kind: RunSkillStepKind, info: { appLabel?: string; action: string }): string {
  const detail = call.detail ? scrubText(call.detail) : "";
  if (kind === "delegate") {
    const target =
      typeof call.input.agent === "string"
        ? call.input.agent
        : typeof call.input.to === "string"
          ? call.input.to
          : "teammate";
    const verb = call.name === "ask_agent" ? "Ask" : "Delegate to";
    return scrubText(`${verb} @${target}${detail ? `: ${detail}` : ""}`).slice(0, 120);
  }
  if (kind === "shell") {
    const cmd =
      typeof call.input.command === "string"
        ? call.input.command
        : typeof call.input.cmd === "string"
          ? call.input.cmd
          : "";
    const first = cmd.trim().split(/\s+/).slice(0, 4).join(" ");
    return scrubText(detail || (first ? `Run ${first}` : "Run shell command")).slice(0, 120);
  }
  if (kind === "file") {
    const target =
      typeof call.input.path === "string"
        ? call.input.path
        : typeof call.input.title === "string"
          ? call.input.title
          : info.action.replace(/_/g, " ");
    return scrubText(`Write ${target}`).slice(0, 120);
  }
  const appPrefix = info.appLabel ? `${info.appLabel}: ` : "";
  const actionWords = info.action.replace(/_/g, " ");
  return scrubText(`${appPrefix}${actionWords}${detail ? ` (${detail})` : ""}`).slice(0, 120);
}

/** Converts a run's raw `agent_run_steps` + trigger message into an editable workflow draft. */
export function draftWorkflowFromRun(params: {
  runId: string;
  agentId: string;
  triggerText: string;
  steps: readonly RawRunStep[];
  existingSkill?: RunSkillExisting | null;
  takenNames?: ReadonlySet<string>;
}): RunSkillDraft {
  const layers = extractRunLayers(params.steps);
  const candidates = askValues(params.triggerText);
  const usedArgs = new Map<string, RunSkillInputVar>();
  const priorOutputs: PreviousOutputValues[] = [];
  let sawRead = false;

  const draftedSteps: RunSkillStep[] = layers.map((call, index) => {
    const id = `s${index + 1}`;
    const meta = appMeta(call.name, call.connectorLabel, call.service);
    const { kind, read } = classifyStepKind(call, meta.app, meta.read);
    const consult = kind === "delegate" ? call.name === "ask_agent" : undefined;
    const summary = summarizeCall(call, kind, meta);

    // 1. Secret safety: never persist raw credentials or masked secret inputs
    if (containsSecret(call.input)) {
      if (read) sawRead = true;
      priorOutputs.push(parseStepOutputs(call, id));
      return {
        id,
        kind: "ai",
        summary,
        tool: call.name,
        ...(meta.app ? { app: meta.app, appLabel: meta.appLabel } : {}),
        read,
        deterministic: false,
        ...(consult !== undefined ? { consult } : {}),
        ...(call.tries > 1 ? { tries: call.tries } : {}),
        prompt: scrubText(`Perform "${summary}" safely using workspace credentials (never hardcode secrets).`),
        dependsOn: [],
      };
    }

    const dependsOn = new Set<string>();
    const replaceScalar = (val: unknown, depth = 0): unknown => {
      if (depth > 5 || val == null) return val;
      if (typeof val === "string") {
        // Check trigger args first (exact or substring match for meaningful values)
        const exact = candidates.find((c) => c.raw === val.trim());
        if (exact) {
          usedArgs.set(exact.name, { name: exact.name, label: exact.label, example: exact.raw, kind: exact.kind });
          return { $arg: exact.name };
        }
        // Check previous step outputs for exact scalar piping
        for (let p = priorOutputs.length - 1; p >= 0; p--) {
          const prev = priorOutputs[p];
          if (!prev) continue;
          const path = prev.values.get(val.trim());
          if (path) {
            dependsOn.add(prev.stepId);
            return { $step: prev.stepId, path };
          }
        }
        // Embedded candidate string replacement inside longer strings (like titles or messages)
        let rewritten = val;
        for (const c of candidates) {
          if (rewritten.includes(c.raw)) {
            usedArgs.set(c.name, { name: c.name, label: c.label, example: c.raw, kind: c.kind });
            rewritten = rewritten.split(c.raw).join(`{{${c.name}}}`);
          }
        }
        return scrubSignIns(redactCredentials(rewritten), "••••").text;
      }
      if (typeof val === "number") {
        const s = String(val);
        for (let p = priorOutputs.length - 1; p >= 0; p--) {
          const prev = priorOutputs[p];
          if (!prev) continue;
          const path = prev.values.get(s);
          if (path) {
            dependsOn.add(prev.stepId);
            return { $step: prev.stepId, path };
          }
        }
        return val;
      }
      if (Array.isArray(val)) return val.map((item) => replaceScalar(item, depth + 1));
      if (typeof val === "object") {
        return Object.fromEntries(
          Object.entries(val as Record<string, unknown>).map(([k, v]) => [k, replaceScalar(v, depth + 1)]),
        );
      }
      return val;
    };

    // Shell handling
    if (kind === "shell") {
      const rawCmd =
        typeof call.input.command === "string"
          ? call.input.command
          : typeof call.input.cmd === "string"
            ? call.input.cmd
            : typeof call.input.code === "string"
              ? call.input.code
              : "";
      const hasTempPath = TEMP_PATH_RE.test(rawCmd);
      if (hasTempPath) {
        if (read) sawRead = true;
        priorOutputs.push(parseStepOutputs(call, id));
        return {
          id,
          kind: "ai",
          summary,
          tool: call.name,
          read,
          deterministic: false,
          ...(call.tries > 1 ? { tries: call.tries } : {}),
          prompt: scrubText(`Run equivalent step for "${summary}" without relying on ephemeral temporary paths.`),
          dependsOn: [...dependsOn],
        };
      }
      const parameterizedCmd = substituteShellArgs(rawCmd, candidates, usedArgs);
      if (read) sawRead = true;
      priorOutputs.push(parseStepOutputs(call, id));
      return {
        id,
        kind: "shell",
        summary,
        tool: call.name,
        read,
        deterministic: true,
        ...(call.tries > 1 ? { tries: call.tries } : {}),
        command: parameterizedCmd.slice(0, RUN_SKILL_LIMITS.maxStepText),
        dependsOn: [...dependsOn],
      };
    }

    const rawJson = JSON.stringify(call.input);
    const hasTempPath = TEMP_PATH_RE.test(rawJson);
    const hasLongComposedWrite =
      !read && sawRead && Object.values(call.input).some((v) => typeof v === "string" && v.length > 240);

    if (hasTempPath || hasLongComposedWrite || kind === "browser" || kind === "computer" || kind === "delegate") {
      // Rewrite scalar refs so usedArgs & dependsOn still capture variables!
      const rewrittenInput = replaceScalar(call.input) as Record<string, unknown>;
      const promptHint =
        kind === "delegate"
          ? scrubText(String(rewrittenInput.question ?? rewrittenInput.message ?? rewrittenInput.task ?? summary))
          : scrubText(`Execute ${summary} based on the current inputs and previous step outputs.`);
      if (read) sawRead = true;
      priorOutputs.push(parseStepOutputs(call, id));
      return {
        id,
        kind: hasTempPath || hasLongComposedWrite ? "ai" : kind,
        summary,
        tool: call.name,
        ...(meta.app ? { app: meta.app, appLabel: meta.appLabel } : {}),
        read,
        deterministic: false,
        ...(consult !== undefined ? { consult } : {}),
        ...(call.tries > 1 ? { tries: call.tries } : {}),
        ...(kind === "delegate" || kind === "browser" || kind === "computer" ? { input: rewrittenInput } : {}),
        prompt: promptHint.slice(0, RUN_SKILL_LIMITS.maxStepText),
        dependsOn: [...dependsOn],
      };
    }

    const parameterizedInput = replaceScalar(call.input) as Record<string, unknown>;
    if (read) sawRead = true;
    priorOutputs.push(parseStepOutputs(call, id));
    return {
      id,
      kind,
      summary,
      tool: call.name,
      ...(meta.app ? { app: meta.app, appLabel: meta.appLabel } : {}),
      read,
      deterministic: true,
      ...(call.tries > 1 ? { tries: call.tries } : {}),
      input: parameterizedInput,
      dependsOn: [...dependsOn],
    };
  });

  const existingSkill = params.existingSkill ?? null;
  const suggestedName = existingSkill
    ? existingSkill.name
    : suggestSkillName(params.triggerText, draftedSteps, params.takenNames ?? new Set());
  const suggestedDescription = suggestSkillDescription(params.triggerText, draftedSteps);
  const worthy = draftedSteps.length >= 2 && draftedSteps.some((s) => !s.read);

  return {
    runId: params.runId,
    agentId: params.agentId,
    suggestedName,
    suggestedDescription,
    worthy,
    steps: draftedSteps,
    inputs: [...usedArgs.values()].slice(0, RUN_SKILL_LIMITS.maxInputs),
    existingSkill,
  };
}

function replaceInputRefsJson(
  val: unknown,
  renameMap: ReadonlyMap<string, string>,
  inlinedExamples: ReadonlyMap<string, string>,
  depth = 0,
): unknown {
  if (depth > 6 || val == null) return val;
  if (typeof val === "string") {
    return val.replace(/\{\{([a-z][a-z0-9_]*)\}\}/g, (full, name: string) => {
      const inlined = inlinedExamples.get(name);
      if (inlined !== undefined) return inlined;
      const mapped = renameMap.get(name);
      return mapped ? `{{${mapped}}}` : full;
    });
  }
  if (Array.isArray(val)) return val.map((item) => replaceInputRefsJson(item, renameMap, inlinedExamples, depth + 1));
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (typeof obj.$arg === "string" && Object.keys(obj).length === 1) {
      const inlined = inlinedExamples.get(obj.$arg);
      if (inlined !== undefined) return inlined;
      const mapped = renameMap.get(obj.$arg);
      return mapped ? { $arg: mapped } : obj;
    }
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [k, replaceInputRefsJson(v, renameMap, inlinedExamples, depth + 1)]),
    );
  }
  return val;
}

function replaceInputRefsText(
  text: string,
  renameMap: ReadonlyMap<string, string>,
  inlinedExamples: ReadonlyMap<string, string>,
): string {
  return text.replace(/\{\{([a-z][a-z0-9_]*)\}\}/g, (full, name: string) => {
    const inlined = inlinedExamples.get(name);
    if (inlined !== undefined) return inlined;
    const mapped = renameMap.get(name);
    return mapped ? `{{${mapped}}}` : full;
  });
}

function replaceShellArgRefs(
  command: string,
  renameMap: ReadonlyMap<string, string>,
  inlinedExamples: ReadonlyMap<string, string>,
): string {
  const envRe = new RegExp(`\\$${ENV_PREFIX}([A-Z0-9_]+)\\b`, "g");
  return command.replace(envRe, (full, upperName: string) => {
    const oldName = upperName.toLowerCase();
    const inlined = inlinedExamples.get(oldName);
    if (inlined !== undefined) return inlined;
    const mapped = renameMap.get(oldName);
    return mapped ? `$${ENV_PREFIX}${mapped.toUpperCase()}` : full;
  });
}

/**
 * Applies user choices (skipped steps, variable renames/removals, extra variables)
 * atomically so swapped names (`a ↔ b`) never clobber and `$step` dependencies remain valid.
 */
export function applyDraftChoices(draft: RunSkillDraft, choices: RunSkillChoices = {}): RunSkillWorkflow {
  const skipSet = new Set(choices.skip ?? []);
  const keptSteps = draft.steps.filter((s) => !skipSet.has(s.id));
  if (keptSteps.length === 0) {
    throw new ValidationError("Select at least one step to save as a skill", "skill.run_no_steps");
  }

  for (const step of keptSteps) {
    for (const dep of step.dependsOn) {
      if (skipSet.has(dep)) {
        throw new ValidationError(`Step ${step.id} depends on skipped step ${dep}`, "skill.step_required", {
          stepId: dep,
        });
      }
    }
  }

  // PR #7378 rule: validate & prepare single-pass Map for all renames (prevents swap collisions).
  const inputEdits = choices.inputs ?? {};
  const renameMap = new Map<string, string>();
  const inlinedExamples = new Map<string, string>();
  const finalNames = new Set<string>();
  const finalInputs: RunSkillInputVar[] = [];

  for (const orig of draft.inputs) {
    const edit = Object.hasOwn(inputEdits, orig.name) ? inputEdits[orig.name] : undefined;
    if (edit?.remove) {
      inlinedExamples.set(orig.name, orig.example);
      continue;
    }
    const targetName = edit?.name !== undefined ? normalizeInputName(edit.name) : orig.name;
    if (!targetName || targetName.length > RUN_SKILL_LIMITS.maxInputName || !INPUT_NAME_RE.test(targetName)) {
      throw new ValidationError(
        `Invalid variable name "${edit?.name ?? orig.name}": use lowercase letters, numbers, and underscores`,
        "invalid_request",
        { field: "inputs", issue: "invalid" },
      );
    }
    if (finalNames.has(targetName)) {
      throw new ValidationError(`Duplicate variable name: ${targetName}`, "skill.duplicate_input", {
        name: targetName,
      });
    }
    finalNames.add(targetName);
    renameMap.set(orig.name, targetName);
    finalInputs.push({
      name: targetName,
      label: scrubText(edit?.label?.trim() || orig.label).slice(0, 80) || targetName,
      example: scrubText(edit?.example !== undefined ? edit.example : orig.example).slice(0, 200),
      kind: orig.kind,
    });
  }

  for (const extra of choices.extraInputs ?? []) {
    const rawName = extra.name.trim();
    if (!rawName) continue;
    const clean = normalizeInputName(rawName);
    if (!clean || clean.length > RUN_SKILL_LIMITS.maxInputName || !INPUT_NAME_RE.test(clean)) {
      throw new ValidationError(
        `Invalid variable name "${rawName}": use lowercase letters, numbers, and underscores`,
        "invalid_request",
        { field: "extraInputs", issue: "invalid" },
      );
    }
    if (finalNames.has(clean)) {
      throw new ValidationError(`Duplicate variable name: ${clean}`, "skill.duplicate_input", { name: clean });
    }
    finalNames.add(clean);
    finalInputs.push({
      name: clean,
      label: scrubText(extra.label?.trim() || titleCase(clean)).slice(0, 80) || clean,
      example: scrubText(extra.example?.trim() || "").slice(0, 200),
      kind: "text",
    });
  }

  if (finalInputs.length > RUN_SKILL_LIMITS.maxInputs) {
    throw new ValidationError(`Too many variables (max ${RUN_SKILL_LIMITS.maxInputs})`, "invalid_request", {
      field: "inputs",
      issue: "too_many",
      max: RUN_SKILL_LIMITS.maxInputs,
    });
  }

  const finalSteps: RunSkillStep[] = keptSteps.map((step) => {
    const command =
      step.command !== undefined ? replaceShellArgRefs(step.command, renameMap, inlinedExamples) : undefined;
    const prompt =
      step.prompt !== undefined ? replaceInputRefsText(step.prompt, renameMap, inlinedExamples) : undefined;
    if (command && command.length > RUN_SKILL_LIMITS.maxStepText) {
      throw new ValidationError("Step command exceeds maximum length", "invalid_request", {
        field: "command",
        issue: "too_long",
        max: RUN_SKILL_LIMITS.maxStepText,
      });
    }
    if (prompt && prompt.length > RUN_SKILL_LIMITS.maxStepText) {
      throw new ValidationError("Step prompt exceeds maximum length", "invalid_request", {
        field: "prompt",
        issue: "too_long",
        max: RUN_SKILL_LIMITS.maxStepText,
      });
    }
    return {
      ...step,
      summary: replaceInputRefsText(step.summary, renameMap, inlinedExamples),
      ...(step.input !== undefined
        ? { input: replaceInputRefsJson(step.input, renameMap, inlinedExamples) as Record<string, unknown> }
        : {}),
      ...(command !== undefined ? { command } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
    };
  });

  return {
    version: 1,
    steps: finalSteps,
    inputs: finalInputs,
  };
}

function toSkillSlug(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

export function suggestSkillName(
  triggerText: string,
  steps: readonly RunSkillStep[],
  takenNames: ReadonlySet<string>,
): string {
  const words = triggerText
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/https?:\/\/\S+/gi, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w))
    .slice(0, 4);

  let base = toSkillSlug(words.join("-"));
  if (!base || base.length < 3) {
    const first = steps.find((s) => !s.read) ?? steps[0];
    base = toSkillSlug(
      first?.app ? `${first.app}-${first.tool ?? first.kind}` : (first?.tool ?? first?.summary ?? "saved-workflow"),
    );
  }
  if (!base) base = "saved-workflow";

  if (!takenNames.has(base)) return base;
  let suffix = 2;
  while (true) {
    const tag = `-${suffix}`;
    const candidate = `${base.slice(0, 64 - tag.length).replace(/-+$/g, "")}${tag}`;
    if (!takenNames.has(candidate)) return candidate;
    suffix++;
  }
}

export function suggestSkillDescription(triggerText: string, steps: readonly RunSkillStep[]): string {
  const cleanTrigger = scrubText(triggerText.replace(/https?:\/\/\S+/gi, "").replace(/\s+/g, " "));
  if (cleanTrigger.length >= 8) {
    return cleanTrigger.slice(0, 200);
  }
  const summaryParts = steps
    .slice(0, 3)
    .map((s) => s.summary)
    .filter(Boolean);
  return scrubText(`Automates: ${summaryParts.join(", ")}`.slice(0, 200)) || "Reusable workflow saved from a run.";
}

/** Renders clean Markdown (`SKILL.md` body) plus variable guide and step list referencing `workflow.json`. */
export function renderRunSkillBody(name: string, description: string, workflow: RunSkillWorkflow): string {
  const lines: string[] = [`# ${name}`, "", description, ""];

  if (workflow.inputs.length > 0) {
    lines.push("## Inputs", "");
    for (const v of workflow.inputs) {
      const example = v.example ? ` (e.g. \`${v.example}\`)` : "";
      lines.push(`- \`{{${v.name}}}\`: ${v.label}${example}`);
    }
    lines.push("");
  }

  lines.push("## Steps", "");
  workflow.steps.forEach((step, idx) => {
    const modeTag =
      step.kind === "delegate"
        ? step.consult
          ? " [consult]"
          : " [delegate]"
        : !step.deterministic
          ? " [adaptive]"
          : "";
    lines.push(`${idx + 1}. **${step.summary}**${modeTag}`);
    if (step.command) {
      lines.push("", "   ```bash", `   ${step.command}`, "   ```");
    } else if (step.prompt) {
      lines.push(`   ${step.prompt}`);
    }
  });

  lines.push("", "Structured workflow definition is stored in `workflow.json`.", "");
  return lines.join("\n");
}
