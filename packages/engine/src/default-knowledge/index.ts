import type { PromptSkillEntry } from "../context/skill-rules";
import { LOCAL_SCRIPTS_KNOWLEDGE } from "./local-scripts";
import { TRADE_KNOWLEDGE } from "./trades";
import type { DefaultKnowledge } from "./types";
import { WEB_SCRAPING_KNOWLEDGE } from "./web-scraping";

/**
 * Built-in knowledge (docs/adr/doug-0162-default-agent-knowledge.md): guides that live in code, never in a
 * workspace's skills, offered to every agent that may load skills. Named only in `load_skill`'s description, listed
 * under "# Available skills" only when the conversation calls for one, and given to a Claude Code session as a skill
 * folder. A workspace skill of the same slug always takes its place.
 */

export { LOCAL_SCRIPTS_KNOWLEDGE, matchesLocalScripts } from "./local-scripts";
export { TRADE_KNOWLEDGE } from "./trades";
export type { DefaultKnowledge } from "./types";
export { matchesWebScraping, WEB_SCRAPING_KNOWLEDGE } from "./web-scraping";

/** How long the built-in names inside `load_skill`'s description may be: that description goes into every run. */
export const DEFAULT_KNOWLEDGE_HINT_MAX_CHARS = 160;
/** How long one guide may be. */
export const DEFAULT_KNOWLEDGE_BODY_MAX = 64 * 1024;

export const DEFAULT_KNOWLEDGE: readonly DefaultKnowledge[] = [
  WEB_SCRAPING_KNOWLEDGE,
  LOCAL_SCRIPTS_KNOWLEDGE,
  ...TRADE_KNOWLEDGE,
];

export function defaultKnowledgeBySlug(name: string): DefaultKnowledge | null {
  const slug = name.trim().toLowerCase();
  return DEFAULT_KNOWLEDGE.find((k) => k.slug === slug) ?? null;
}

/** The built-in names for `load_skill`'s description, whole entries only, within `DEFAULT_KNOWLEDGE_HINT_MAX_CHARS`. */
export function defaultKnowledgeHint(): string {
  let out = "";
  // A trade is listed where its workspace stands (doug-0167): naming it to every agent would weigh on every run.
  for (const k of DEFAULT_KNOWLEDGE.filter((d) => !d.standing)) {
    const next = out ? `${out}, ${k.hint}` : k.hint;
    if (next.length > DEFAULT_KNOWLEDGE_HINT_MAX_CHARS) break;
    out = next;
  }
  return out;
}

/**
 * The built-in knowledge a conversation's words call for, and the trades its standing words (the workspace's context,
 * the agent's role) name (doug-0167).
 */
export function matchingDefaultKnowledge(text: string, standing = ""): DefaultKnowledge[] {
  const said = text.trim() !== "";
  const stands = standing.trim() !== "";
  if (!said && !stands) return [];
  return DEFAULT_KNOWLEDGE.filter((k) => (said && k.matches(text)) || (stands && k.standing && k.matches(standing)));
}

const lowered = (names: Iterable<string>) => new Set([...names].map((n) => n.trim().toLowerCase()));

/** The skills to list, with the built-in knowledge the words call for after them, unless a skill has its slug. */
export function withMatchingDefaultKnowledge<T extends PromptSkillEntry>(
  skills: readonly T[],
  contextText: string,
  standing = "",
): PromptSkillEntry[] {
  const taken = lowered(skills.map((s) => s.name));
  const extra = matchingDefaultKnowledge(contextText, standing)
    .filter((k) => !taken.has(k.slug))
    .map((k) => ({ name: k.slug, description: k.description }));
  return [...skills, ...extra];
}

/**
 * The built-in knowledge as skill folders for a Claude Code session, except the slugs a workspace skill holds. A trade
 * comes only where the session's standing words name it, never a message's: the folders are read as the CLI starts, so
 * a set that followed each message would restart the process and end the agent's commands in the background. What a
 * message's words call for is named in its turn, to load with `load_skill` (`defaultKnowledgeTurnHint`).
 */
export function defaultKnowledgeCliSkills(
  existingSlugs: ReadonlySet<string>,
  standing = "",
): { slug: string; description: string; body: string }[] {
  const taken = lowered(existingSlugs);
  return DEFAULT_KNOWLEDGE.filter((k) => !taken.has(k.slug) && (!k.standing || k.matches(standing))).map((k) => ({
    slug: k.slug,
    description: k.description,
    body: k.body,
  }));
}

/**
 * A run's standing words read back from its system text, for a CLI session that has only that: the organization's
 * "# About" section and the agent's "You are …" line (`buildRunContext` writes both).
 */
export function standingWordsOf(system: string): string {
  const about = /^# About the (?:organization|person)\n([\s\S]*?)(?=\n# |$)/m.exec(system)?.[1] ?? "";
  const you = /^You are [^\n]*/m.exec(system)?.[0] ?? "";
  return [about, you].filter(Boolean).join("\n");
}

/** The line a CLI turn reads when its words call for built-in knowledge, or "". */
export function defaultKnowledgeTurnHint(entries: readonly DefaultKnowledge[]): string {
  if (entries.length === 0) return "";
  return `# Built-in knowledge\nRelevant default knowledge for this task: load ${entries.map((e) => `\`${e.slug}\``).join(", ")} with \`load_skill\` before acting.`;
}
