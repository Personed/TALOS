import type { Brain, BrainEvent, BrainIO, BrainTool, BrainTurn } from "../brains/types";
import { isSetGoal } from "../run-goal";
import { isFinishStage } from "../run-stages";
import { isSayNow } from "../say-now";
import { AWAIT_EVENT, delegationTools, SEND_MESSAGE, sendMessageCall } from "./delegation";
import { instructionsTool } from "./instructions";

/**
 * Few direct tools, the rest behind `tool_call` (docs/adr/doug-0068-agent-as-cli-session.md §4). A CLI session's
 * bridge lists the conversation's own tools and three discovery tools; every other tool the run may use is found with
 * `tool_search`, read with `tool_describe` and called with `tool_call`, which goes through the same path as a direct
 * call (`invokeToolForRun`: the Tool Gateway's scopes, the run policy, approvals and the audit row of the inner tool).
 * Search reads the run's own list, so a tool the run may not use is never found.
 */

/** Tools listed directly: how the agent talks in the conversation, asks, hands off, remembers and delivers. */
export const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "say_now",
  "react",
  "pass",
  "ask_user",
  "ask_choices",
  "ask_agent",
  "tell_agent",
  "send_message",
  "await_event",
  "edit_instructions",
  "hand_off",
  "post_message",
  "search_context",
  "remember",
  "load_skill",
  "update_skill",
  "create_skill",
  "create_artifact",
  "create_issue",
  "update_issue",
  "vault_list",
  "request_secret",
  "request_approval",
  "decide_approvals",
  // Claude Code's permission prompt (`--permission-prompt-tool`): it must be in the list from the first round.
  "permission_prompt",
  // The network, up front (doug-0068 addendum 2026-11-30): Antigravity's and Codex's own terminal runs in a sandbox
  // with no network, and their notes send the model to `run_code` by name (`AGY_SANDBOX_NOTE`). Behind `tool_call`
  // the model never saw it and answered "no network" on a download; the web's two doors stay beside it.
  "run_code",
  "web_search",
  "web_fetch",
  // Delivery, up front as in the lab (doug-0068 addendum 2026-12-01): a file the CLI made in its folder reaches the
  // person only through `upload_file`; behind `tool_call`, a model pasted the code and named a path nobody can open.
  "upload_file",
  // Research & visual inspection tools directly available so visual/editorial briefs never stall behind discovery.
  "image_search",
  "browser_open",
  "browser_do",
  "browser_read",
  "browser_screenshot",
  "take_screenshot",
  "execute_bash",
  "web_task",
  // The person's own Chrome beside their TALOS panel (docs/adr/doug-0079-person-browser.md, addendum 2026-12-07):
  // listed only while the panel is open, and then the browser a message from the panel asks for. Behind `tool_call`
  // the model saw only its own browser up front and used it instead.
  "person_browser_task",
  "person_browser_read",
  "person_browser_devtools",
  "person_browser_do",
  "person_browser_hand_over",
  "person_browser_open_sessions",
  // T3 Code engineering orchestration tools (ADR doug-0137): directly visible to eligible coding agents.
  "t3_status",
  "t3_capabilities",
  "t3_ensure_project",
  "t3_launch_thread",
  "t3_send_thread",
  "t3_wait_thread",
  "t3_read_thread",
  "t3_interrupt_thread",
  "t3_call",
]);

export const CATALOG_SEARCH = "tool_search";
export const CATALOG_DESCRIBE = "tool_describe";
export const CATALOG_CALL = "tool_call";
export const DISCOVERY_TOOLS: ReadonlySet<string> = new Set([CATALOG_SEARCH, CATALOG_DESCRIBE, CATALOG_CALL]);

/** How many results a search gives at most, and by default. */
const SEARCH_MAX = 10;
const SEARCH_DEFAULT = 5;
/** The best matches also carry their schema, so the next call needs no `tool_describe`. */
const SCHEMA_WITH_BEST = 2;
/** Most groups the search tool's description names; the rest are counted together. */
const CATALOG_GROUPS_MAX = 40;

/**
 * The group each tool of a run is listed under (`toolGroupLabel`: its connector, else its scope's group), kept beside
 * the tool where the bridge builds the run's list: the search tool's description counts the catalog by group.
 */
const toolGroups = new WeakMap<BrainTool, string>();
export const withToolGroup = (tool: BrainTool, group: string): BrainTool => {
  toolGroups.set(tool, group);
  return tool;
};

/** Email in hand from the first round: behind a search, a model opened webmail in the browser instead. */
const MAIL_DIRECT = /^mail_[a-z0-9]+_(search|read|send|reply)$/;
const isDirect = (t: BrainTool) => DIRECT_TOOLS.has(t.name) || t.upFront === true || MAIL_DIRECT.test(t.name);

/**
 * Whether a CLI session's bridge lists the tool by its name alone (`isDirect` without the per-run `upFront`, plus the
 * three the bridge always puts up front: `say_now`, `set_goal`, `finish_stage`): its CLI shows it with its own description.
 */
export const listedByName = (name: string) =>
  DIRECT_TOOLS.has(name) || MAIL_DIRECT.test(name) || isSayNow(name) || isSetGoal(name) || isFinishStage(name);

/**
 * What the run may call through `tool_call`, in the search tool's description: how many tools, by group (doug-0068
 * addendum 2026-12-05). The names are in "# What you can do" and found by the search; listing them here too cost up
 * to 14k characters of every session's tool list.
 */
function catalogLine(all: readonly BrainTool[]): string {
  const behind = all.filter((t) => !isDirect(t));
  if (behind.length === 0) return "No other tools in this run.";
  const counts = new Map<string, number>();
  for (const t of behind) {
    const group = toolGroups.get(t) ?? "Other";
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  const groups = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const shown = groups.slice(0, CATALOG_GROUPS_MAX).map(([g, n]) => `${g} ${n}`);
  const rest = groups.slice(CATALOG_GROUPS_MAX).reduce((n, [, c]) => n + c, 0);
  return `Catalog: ${behind.length} tools (${shown.join(", ")}${rest > 0 ? `, other ${rest}` : ""}).`;
}

/** The three discovery tools, the search's description naming the run's catalog. */
export function discoveryTools(all: readonly BrainTool[]): BrainTool[] {
  return [
    {
      name: CATALOG_SEARCH,
      description: `Find the other tools of this run by keywords: \`queries\` (array) or \`query\`. Returns names and short descriptions (default ${SEARCH_DEFAULT}, at most ${SEARCH_MAX}); the best matches also give their input schema. Run what you find with tool_call. ${catalogLine(all)}`,
      inputSchema: {
        type: "object",
        properties: {
          queries: { type: "array", items: { type: "string" }, maxItems: 10 },
          query: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: SEARCH_MAX },
        },
      },
      upFront: true,
    },
    {
      name: CATALOG_DESCRIBE,
      description: "The input schema and full description of up to ten tools, by name: `names`, or one `name`.",
      inputSchema: {
        type: "object",
        properties: { names: { type: "array", items: { type: "string" }, maxItems: 10 }, name: { type: "string" } },
      },
      upFront: true,
    },
    {
      name: CATALOG_CALL,
      description:
        "Call one tool of this run by its name with its JSON arguments. Same permissions and approvals as calling it directly. Can't call the discovery tools.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" }, arguments: { type: "object", additionalProperties: true } },
        required: ["name"],
      },
      upFront: true,
    },
  ];
}

/** What a CLI session's bridge lists: the direct tools the run has, then the discovery tools. */
export function catalogList(all: readonly BrainTool[]): BrainTool[] {
  const direct = all.filter(isDirect);
  // Delegation (§8): `send_message` and `await_event` over the consultations, when the run may ask other agents.
  const delegation = [...delegationTools(all), instructionsTool()];
  return direct.length === all.length ? [...all, ...delegation] : [...direct, ...delegation, ...discoveryTools(all)];
}

const words = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1);

/** Common PT-BR <-> EN synonyms so Portuguese searches reliably match English catalog tool names and descriptions. */
const QUERY_SYNONYMS: Record<string, readonly string[]> = {
  imagem: ["image", "images", "picture", "pictures", "photo", "photos"],
  imagens: ["image", "images", "picture", "pictures", "photo", "photos"],
  foto: ["image", "images", "picture", "pictures", "photo", "photos"],
  fotos: ["image", "images", "picture", "pictures", "photo", "photos"],
  navegador: ["browser"],
  captura: ["screenshot", "screenshots"],
  print: ["screenshot", "screenshots"],
  tela: ["screenshot", "screenshots", "screen"],
  arquivo: ["file", "files", "artifact", "document", "documents", "upload"],
  arquivos: ["file", "files", "artifact", "document", "documents", "upload"],
  documento: ["document", "documents", "artifact"],
  planilha: ["table", "artifact"],
  pesquisar: ["search", "web"],
  buscar: ["search", "web"],
  site: ["web", "fetch", "page", "pages"],
  pagina: ["web", "fetch", "page", "pages"],
  paginas: ["web", "fetch", "page", "pages"],
  enviar: ["upload", "send"],
  subir: ["upload"],
  anexar: ["upload"],
  habilidade: ["skill", "skills"],
  habilidades: ["skill", "skills"],
  memoria: ["memory"],
  agenda: ["calendar", "meeting"],
  reuniao: ["calendar", "meeting"],
  senha: ["vault", "secret", "key", "password", "login"],
  senhas: ["vault", "secret", "key", "password", "login"],
  cofre: ["vault", "secret", "key", "password", "login"],
  chave: ["vault", "secret", "key", "password", "login"],
  chaves: ["vault", "secret", "key", "password", "login"],
  token: ["vault", "secret", "key", "password", "login"],
  tokens: ["vault", "secret", "key", "password", "login"],
  credencial: ["vault", "secret", "key", "password", "login"],
  credenciais: ["vault", "secret", "key", "password", "login"],
  login: ["vault", "secret", "key", "password", "login"],
  logins: ["vault", "secret", "key", "password", "login"],
  acesso: ["vault", "secret", "key", "password", "login"],
  acessos: ["vault", "secret", "key", "password", "login"],
  password: ["vault", "secret", "key", "password", "login"],
  passwords: ["vault", "secret", "key", "password", "login"],
};

/** The run's tools ranked for the queries: a word in the name counts most, then in the description. */
export function searchTools(
  all: readonly BrainTool[],
  input: { queries?: unknown; query?: unknown; limit?: unknown },
): Record<string, unknown>[] {
  const queries = [
    ...(Array.isArray(input.queries) ? input.queries.filter((q): q is string => typeof q === "string") : []),
    ...(typeof input.query === "string" ? [input.query] : []),
  ];
  const limit =
    typeof input.limit === "number" && Number.isInteger(input.limit)
      ? Math.min(Math.max(input.limit, 1), SEARCH_MAX)
      : SEARCH_DEFAULT;
  const asked = new Set<string>();
  for (const w of queries.flatMap(words)) {
    asked.add(w);
    const extra = QUERY_SYNONYMS[w];
    if (extra) for (const s of extra) asked.add(s);
  }
  const exact = new Set(queries.map((q) => q.trim()));
  const scored = all
    .filter((t) => !DISCOVERY_TOOLS.has(t.name))
    .map((t) => {
      const name = new Set(words(t.name.replace(/_/g, " ")));
      // Its group counts as its description (the search tool's description names the groups).
      const text = new Set(words(`${t.description} ${toolGroups.get(t) ?? ""}`));
      let score = exact.has(t.name) ? 100 : 0;
      for (const w of asked) score += (name.has(w) ? 5 : 0) + (text.has(w) ? 1 : 0);
      return { t, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name))
    .slice(0, limit);
  return scored.map(({ t }, i) => ({
    name: t.name,
    description: firstSentence(t.description),
    ...(i < SCHEMA_WITH_BEST ? { inputSchema: t.inputSchema } : {}),
  }));
}

const firstSentence = (text: string) => {
  const cut = text.split(/(?<=\.)\s/)[0] ?? text;
  return cut.length > 240 ? `${cut.slice(0, 239)}…` : cut;
};

/** The full description and schema of the named tools; a name the run doesn't have says so. */
export function describeTools(
  all: readonly BrainTool[],
  input: { names?: unknown; name?: unknown },
): Record<string, unknown>[] {
  const names = [
    ...(Array.isArray(input.names) ? input.names.filter((n): n is string => typeof n === "string") : []),
    ...(typeof input.name === "string" ? [input.name] : []),
  ].slice(0, 10);
  return names.map((name) => {
    const tool = all.find((t) => t.name === name && !DISCOVERY_TOOLS.has(t.name));
    return tool
      ? { name, description: tool.description, inputSchema: tool.inputSchema }
      : { name, error: "Not a tool of this run. Use tool_search." };
  });
}

/** The inner call of a `tool_call`, or why it can't be made. */
export function unwrapToolCall(
  input: Record<string, unknown>,
): { ok: true; name: string; input: Record<string, unknown> } | { ok: false; error: string } {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) return { ok: false, error: "Invalid input: tool_call needs the tool's `name`." };
  if (DISCOVERY_TOOLS.has(name)) return { ok: false, error: `Invalid input: tool_call can't call ${name}.` };
  const args = input.arguments;
  if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
    return { ok: false, error: "Invalid input: `arguments` must be a JSON object." };
  }
  return { ok: true, name, input: (args as Record<string, unknown> | undefined) ?? {} };
}

/**
 * A CLI session's events as the apps read them (web, desktop and phone alike): a `tool_call` is shown as the tool it
 * called, with its arguments, and the discovery calls (`tool_search`, `tool_describe`) are not shown at all, so a
 * run's steps, its working line and its proof read the same as on the default path. `send_message` reads as the
 * `ask_agent` or `tell_agent` it is, and `await_event` (a look at what it waits on) is not shown either. A started `tool_call` is left
 * out too: its call's own chip (`invokeWithChip`) already names the inner tool.
 */
export function unwrapCatalogEvent(e: BrainEvent): BrainEvent | null {
  if (e.type === "tool_started") return DISCOVERY_TOOLS.has(e.name) ? null : e;
  if (e.type !== "tool_call") return e;
  if (e.name === CATALOG_SEARCH || e.name === CATALOG_DESCRIBE || e.name === AWAIT_EVENT) return null;
  // Delegation (§8) reads as the consultation it is: "Perguntou a outro agente", the card saying who and what.
  if (e.name === SEND_MESSAGE) {
    const sent = sendMessageCall((e.input && typeof e.input === "object" ? e.input : {}) as Record<string, unknown>);
    return sent.ok ? { ...e, name: sent.name, input: sent.input } : e;
  }
  if (e.name !== CATALOG_CALL) return e;
  const input = (e.input && typeof e.input === "object" ? e.input : {}) as Record<string, unknown>;
  const inner = unwrapToolCall(input);
  return inner.ok ? { ...e, name: inner.name, input: inner.input } : e;
}

/** The brain with its catalog calls shown as the tools they called (`unwrapCatalogEvent`). */
export function catalogBrain(brain: Brain): Brain {
  return {
    ...brain,
    kind: brain.kind,
    async *run(turn: BrainTurn, io: BrainIO) {
      for await (const e of brain.run(turn, io)) {
        const shown = unwrapCatalogEvent(e);
        if (shown) yield shown;
      }
    },
  };
}
