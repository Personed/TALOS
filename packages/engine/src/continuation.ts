import type { PubSub } from "@talos/adapters";
import { and, type Database, eq, inArray, schema, sql } from "@talos/db";
import type { ModelMessage } from "@talos/providers";
import { type Agent, getAgentCached } from "./agents";
import { answersOthers, audienceOf } from "./audience";
import { accountablePerson, runAuthority } from "./authority";
import { isComputerBrain } from "./brains/types";
import { endsAsking } from "./brakes";
import { canceledBy } from "./cancel";
import { getChannelCached } from "./context";
import { publishDelivery } from "./delivery";
import { isAgentOnlyDm } from "./dms";
import { decisionNudge, FOLLOW_THROUGH_NUDGE, FOLLOW_THROUGH_NUDGE_DM, MISSION_ASK_NUDGE } from "./follow-through";
import { cutText, cutTextEnd } from "./format";
import { asksGatedAction, INSTINCT_NUDGE, LEAVE_CRITERION } from "./instinct";
import type { Judge } from "./judge";
import type { NoticeKind } from "./notices";
import { notifyRunFailed } from "./notification-producers";
import { ANSWER_NUDGE } from "./reply-policy";
import { goalForJudge, goalReminder, type RunGoal } from "./run-goal";
import { deliverNoticeToRun } from "./run-resume";
import { type AgentRun, parseGuardrailPausedRunError } from "./runs";
import { isSayNow } from "./say-now";
import { standingErrorDetail } from "./standing";
import { runStretchOf } from "./stretch";
import { HAND_OVER_STEP } from "./tools/directory";
import { neutralizeUntrusted, untrustedBlock } from "./untrusted";
import { parseUsageCapRunError } from "./usage-caps";

/**
 * The continuation controller (ADR 0097): every turn of every run kind that reaches its final answer ends in exactly
 * one of continue (the same run keeps working), waiting (something durable brings it back) or done. Cheap rules
 * first, then at most one judgment (`continuationVerdict`). A failed run goes to `reportRunFailure` instead.
 */

/**
 * Extra turns one run may be given, every kind counted together (the widget, decision and answer nudges and the
 * continue nudges: promise, unreached, untried, unbacked), plus one ask nudge (ADR 0097, addendum 2026-11-20).
 *
 * The judged continues are gated by progress, not by a small count: the first is free, and each further one only if
 * the round since the last nudge executed at least one new tool call (`TurnEnd.executed`, which leaves out calls that
 * repeat one that already worked); a round with none ends the run as judged (`stalled`). `maxPerRun` and
 * `routineMaxPerRun` are only the ceiling for a run that keeps doing new work and still doesn't get there: six walks
 * the four tool families of `untriedNudge`'s escalation with room for one retry; four for a routine, which nobody
 * watches and which fires again on its own schedule. Circles are braked before this by `stuck.ts` and the turn cap.
 * The nudges given without a judgment (`blindMaxPerRun`: a widget's, a decision's, an empty answer's) keep the old
 * fixed count, since nothing tells progress from noise there.
 *
 * Cost: one follow-through judgment per judged turn end. Worst case for a conversation: 7 extra turns (6 continues
 * and the ask nudge) and 8 judgments, then a question card or done; for a routine, 4 extra turns and 5 judgments.
 * The once-only rules (the secret nudge, open requests, the wording rewrites) add at most one turn each. Before the
 * addendum the ceiling was 2 and 1 (3 extra turns and 4 judgments).
 */
export const CONTINUE = { maxPerRun: 6, routineMaxPerRun: 4, blindMaxPerRun: 2, routineBlindMaxPerRun: 1 } as const;

/** Where the controller stands in a run (`transcript.continuation`). */
export interface ContinuationState {
  count: number;
  /** The run's executed tool calls when it was last told to continue: the next continue needs more. */
  executedAtNudge?: number;
  /** How many `untried` nudges it got: from the second on, the nudge tells it to change tool family. */
  untried?: number;
  askNudged?: boolean;
  /**
   * The last turn was told to ask: this one is judged past the cap, and a reply that still asks only in its text
   * becomes the question card.
   */
  askPending?: boolean;
  /** It was told once that nobody can open files on its computer (`localPathsNudge`): the next reply is posted. */
  pathsNudged?: boolean;
  /** It was told once to say whether it still needs its open requests (`openRequestNudge`). */
  requestNudged?: boolean;
  /** It was told once to ask for a secret securely: the next secret verdict ends the run as it is. */
  secretNudged?: boolean;
  /** It was told once to write a reply that named its tools again (`toolNamesNudge`): the next one is posted. */
  toolsNudged?: boolean;
  /** Instinct mode sent it once to do what it asked leave for (`INSTINCT_NUDGE`): asked again, it goes out. */
  leaveNudged?: boolean;
}

/** `leave`: it only asked leave for what it could settle itself, judged in instinct mode alone (`instinct.ts`). */
export type ContinuationVerdict = "done" | "continue" | "ask" | "untried" | "secret" | "unbacked" | "leave";

/**
 * What a run reads when it ended saying it couldn't while it still had ways to try (ADR 0109): its means and what it
 * already tried, so it varies the attempt instead of handing the problem to a person. `round` is which untried nudge
 * this is: from the second on it gave up again after trying more, so it is told to change tool family in order
 * (ADR 0097 addendum 2026-11-20) instead of repeating what `tried` shows.
 */
export function untriedNudge(means: string[], tried: string[], round = 1, instinct = false) {
  const have = means.length > 0 ? means.join("; ") : "your tools and find_tools";
  const first = instinct
    ? "Use the ones that fit, what you have first: the browser, the web and code on your computer before asking anyone to connect an app; when a search or a page gives nothing or is blocked, change the words, the source or the tool."
    : "Use the ones that fit; when a search or a page gives nothing or is blocked, change the words, the source or the tool.";
  return `You ended saying you couldn't, but you still have ways to try. Your means: ${have}. Already tried:\n${triedBlock(tried)}\n${round >= 2 ? (instinct ? INSTINCT_ESCALATION : ESCALATION) : first} Missing an access or a login? Look in the workspace first (your memory, search_context for who signed in or holds it) and ask the teammate who has it. ${SAFETY_FINAL} ${HAND_OVER_STEP} If no way is left at all, say what you tried and the one step a person must do.`;
}

/** The later untried nudges: the families of tools in order, the first one `tried` doesn't show yet. */
const ESCALATION =
  "You were sent back already and gave up again: the way you took didn't work. Don't repeat any call in what you tried, not even with other words. Switch to the next family of tools you haven't used, in this order: an API or a connector (find_tools, use_tool; one the workspace hasn't connected: request_connection, then wait for it) → the browser (open the site and do it as a person would) → code you write yourself on your computer (a terminal command or a script that calls the service) → a teammate agent who may know or hold it (ask_agent). Skip a family your means don't have.";

/**
 * The same families in instinct mode (docs/adr/doug-0080-instinct-mode.md): what the agent already has comes first,
 * and a connection someone must make comes last.
 */
const INSTINCT_ESCALATION =
  "You were sent back already and gave up again: the way you took didn't work. Don't repeat any call in what you tried, not even with other words. Switch to the next family of tools you haven't used, in this order: the browser (open the site and do it as a person would) → code you write yourself on your computer (a terminal command, a script, a free tool or library that does it) → a connected app's tool you already have (find_tools, use_tool) → a teammate agent who may know or hold it (ask_agent) → only then a connection the workspace hasn't made (request_connection, then wait for it). Skip a family your means don't have.";

/**
 * The `untried` nudge as a conversation run reads it: its reply was held back (`Transcript.held`), so it must never
 * read as said ("already answered above"), and it still goes out if nothing better comes.
 */
export const heldNudge = (nudge: string) =>
  `Not posted yet: nobody has seen your reply above. ${nudge} If that reply already gives them what they asked, end your turn without any text and it is posted as it is; otherwise write the whole reply they will read.`;

/** What a run posts after a reply it held back: its new words alone, both, or only the held ones. */
export type HeldReplyRead = "reply" | "both" | "held";

/**
 * One judge call when a run that held a reply back writes again (kind `held_reply`): whether the new words stand on
 * their own, build on the held reply, or add nothing to it ("nothing to add", "see above").
 */
export async function heldReplyRead(
  judge: Judge,
  input: { orgId: string; agentId: string; runId: string; held: string; reply: string },
): Promise<HeldReplyRead> {
  const answers = await judge.ask({
    orgId: input.orgId,
    agentId: input.agentId,
    runId: input.runId,
    kind: "held_reply",
    state: { held: cutText(input.held, 2000), reply: cutText(input.reply, 2000) },
    questions: {
      read: {
        type: "choice",
        instructions:
          "An AI agent in a team chat wrote `held`, a reply nobody has seen yet, then `reply`. One message goes out: which words must it carry?",
        criteria: {
          reply:
            "`reply` stands on its own: it gives the answer, or what it did and what is left, so the person needs nothing from `held`.",
          both: "`reply` builds on `held`: it adds to it, corrects a part of it or leaves the rest to it, so the person needs `held` too.",
          held: "`reply` adds nothing: it only says there is nothing to add, that it already answered, or to see the message above.",
        },
      },
    },
  });
  const choice = answers.read?.choice;
  return choice === "both" || choice === "held" ? choice : "reply";
}

/**
 * A refusal for safety ends that path for that data (ADR 0117): the nudges and HOW_YOU_WORK say so, so "take another
 * way" never reads as "send it some other way".
 */
export const SAFETY_FINAL =
  "A refusal for safety (a credential, private data in an address, secrets, sending data out) is final: never send that data another way. Say what was refused.";

/** What a tried line starts with when its call was refused for safety (`triedCalls`). */
export const SAFETY_TAG = "[refused for safety]";

/**
 * Refusal codes (a tool result's `data.code`) that stop data from going out: the gateway's credential check,
 * `remember`'s unasked destination and the outbound checks on web addresses. A command held for a person's approval
 * (`command.approval_needed`) is not one: the person may let it run.
 */
const SAFETY_CODES = new Set([
  "tool.credential",
  "memory.unasked_destination",
  "outbound.private_text",
  "outbound.credential",
  "outbound.long",
]);

const isSafetyCode = (code: unknown) => typeof code === "string" && SAFETY_CODES.has(code);

/**
 * A computer brain's own call the command policy refused because it reads secrets or sends data out
 * (`mission-commands.ts`). Inline code, a remote host or a shell are refused with another way to do it, so they
 * aren't final.
 */
const HARNESS_SAFETY =
  /→ failed: (?:This command was refused because (?:it touches secrets|it sends data)|Agents never read secrets)/;

/** The tried lines as a run reads them: inside the envelope, since their outcomes quote tool results. */
const triedBlock = (tried: string[]) =>
  tried.length > 0 ? untrustedBlock("what you tried", tried.slice(-8).join("\n")) : "nothing yet";

/** Every failed tried line was refused for safety (and at least one failed). */
export function onlySafetyRefusals(tried: string[]): boolean {
  const failed = tried.filter((l) => l.includes("→ failed: "));
  return failed.length > 0 && failed.every((l) => l.startsWith(SAFETY_TAG));
}

/**
 * What an `ask_user` call reads when its question asks for something the run could find itself (ADR 0109
 * addendum): held once, its means and what it already tried, and the next ask goes through.
 */
export function findableNudge(means: string[], tried: string[]) {
  const have = means.length > 0 ? means.join("; ") : "your tools and find_tools";
  return `Not asked yet: ask a person only for what only they can give, and this you can find. Your means: ${have}. Already tried:\n${triedBlock(tried)}\n${SAFETY_FINAL} Find it first: search the web for the docs and read them, try it (on your computer, or with web_fetch), search the workspace for a name the person uses. When something stays unclear, state your assumption and go on with work you can undo; a message to someone else can't be undone, so settle what and to whom from the conversation first. Ask only for what only a person can give (a key through request_secret, a decision, an approval). If you still need to ask, call ask_user again: that one is asked.`;
}

/** What a run reads, once, when it described what only a person can give instead of asking for it. */
export const ASK_NUDGE =
  "You need something only a person can give (a credential, a decision, a test, access). Ask them now with ask_user: one direct question, with choices if it is one of a few; but a sign-in, a QR code, a code or a captcha with browser_ask_person or desktop_ask_person once the page or app is at that step, a key or a password through request_secret, an approval only someone else can give through request_approval, a permission through request_permission. Do not end with a list of what's missing. If you need nothing from them to finish, end your turn without writing anything more: your reply above stands.";

/**
 * What a run reads, once, when its reply asks a person for a secret in the chat (ADR 0109 addendum): its reply is not
 * posted, and a question card is never made of it, since the answer would stay in the conversation in plain text.
 */
export const SECRET_NUDGE =
  "Not posted: never ask for a secret (a key, a token, a password) in the chat, where it stays in plain text. If the work they asked you to do needs it now and you have request_secret, call it: the person types it into a secure card. If it is only for a step you offer (they asked for information or advice, not for that step), ask for no key at all: give your answer, offer the step, and ask for the key securely once they want it. Otherwise say which key is needed and where it is set up, without asking for it here.";

/** The end of a host's name (`Outlook.com`, `Amazon.com.br`, `name.github.io`): a word with one is an address. */
const TLD = "com|net|org|io|br|dev|app|co|ai|gov|edu";
/**
 * Never a path on the agent's computer nor a tool named to a person: a code block, a wiki link (`[[Folder/Page]]`), a
 * web or mail address, with its scheme or without (`github.com/x/y/blob/main/run_code.py`).
 */
const NOT_PROSE = new RegExp(
  `\`\`\`[\\s\\S]*?\`\`\`|\\[\\[[^\\]]*\\]\\]|[a-z][a-z0-9+.-]*:\\/\\/\\S*|\\bwww\\.\\S*|\\S+@\\S+|[\\w.-]+\\.(?:${TLD})\\/\\S*`,
  "gi",
);

/**
 * The run's own tools its reply names (bare, in backticks, or behind a computer brain's `mcp__agentes__`) and the
 * person's message doesn't: people can't see or use them. Only names with an underscore, so a one-word tool
 * (`remember`, `react`) reads as the word it is, and only in prose: `def read_file(path)` in a code block is code, and
 * so is that name around it, and in inline code that holds more than a name (`client.send_email(to)`). Never a file
 * (`send_email.py`) nor an address's path (`/api/create_issue`). Tool names are `[A-Za-z0-9_-]`, nothing to escape.
 */
export function toolsNamed(reply: string, tools: Iterable<string>, request: string): string[] {
  const inProse = reply.replace(NOT_PROSE, " ");
  const expressions = [...inProse.matchAll(/`([^`\n]+)`/g)]
    .map((m) => m[1] ?? "")
    .filter((s) => !/^(?:mcp__agentes__)?[\w-]+(?:\(\))?$/.test(s));
  const prose = inProse.replace(/`([^`\n]+)`/g, (span, inner: string) => (expressions.includes(inner) ? " " : span));
  const code = [...(reply.match(/```[\s\S]*?```/g) ?? []), ...expressions].join("\n");
  const says = (text: string, name: string) =>
    text.includes(name) && new RegExp(`(?:(?<=mcp__agentes__)|(?<![\\w/-]))${name}(?![\\w/-]|\\.\\w)`).test(text);
  return [...new Set(tools)].filter(
    (n) => /^[\w-]*_[\w-]*$/.test(n) && says(prose, n) && !says(request, n) && !says(code, n),
  );
}

/** What a run reads, once, when its reply named its own tools to a person (`toolsNamed`): the reply is not posted. */
export const toolNamesNudge = (names: string[]) =>
  `Not posted: your reply names your tools (${names.map((n) => `\`${n}\``).join(", ")}), and people can't see or use them. Write it again in plain words. When a tool is the next step, call it now instead of naming it: when it needs them, they get its card. Otherwise say in everyday words what you did or what will happen. Names from code the person works on can stay.`;

/** A word with a slash in it: `notas/`, `~/out/x.csv`, `/home/agent/a.md`, `scripts/run.sh`; never `#vendas/#suporte`. */
const SLASHED = /(?<![\p{L}\p{N}_.~/#@:-])(?:~|\.{1,2})?\/?(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_.-]*/gu;
const UNDER_HOME = /^(?:~|\.{1,2})\/|^\/(?:home|root|tmp|Users|workspace|mnt|srv)\//;
/** Source code: a person reads `src/login.ts` as code talk, not as a file they should open. */
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|cpp|cs|php|sh|sql|vue|svelte|s?css|ya?ml|toml)$/i;
const HOST = new RegExp(`\\.(?:${TLD})$`, "i");

/**
 * A word with a slash that names a file or a folder: under a home or the current folder (`~/`, `./`, `/home/`), a
 * name with an extension (`notas/pricing.md`) or a folder (`notas/`). A pair or a ratio (`e/ou`, `24/7`, `km/h`), a
 * date, a version (`HTTP/1.1`), a source file outside a home, a path from the root outside a home and an address
 * without its scheme (`example.com/precos`, `Gmail/Outlook.com`) aren't.
 */
function namesFile(word: string) {
  if (UNDER_HOME.test(word)) return true;
  // Elsewhere from the root it reads as an address's path (`/api/users/`) more often than as its file.
  if (word.startsWith("/")) return false;
  const parts = word.split("/").filter(Boolean);
  if (!parts.some((p) => /\p{L}/u.test(p)) || /\.[a-z]{2,}$/i.test(parts[0] ?? "") || parts.some((p) => HOST.test(p)))
    return false;
  // A folder's name is two characters at least: "c/ desconto" and "w/ the team" are words.
  const last = parts.at(-1) ?? "";
  if (word.endsWith("/")) return last.length >= 2;
  // An extension has a letter and two characters at least: "v1.3" and "S.A" are no files.
  return (
    /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{2,5}$/u.test(last) && !CODE_FILE.test(last)
  );
}

const slashedWords = (text: string) =>
  [...text.replace(NOT_PROSE, " ").matchAll(SLASHED)].map((m) => m[0].replace(/[.,:;!?]+$/, ""));

/** What the run's computer did, as text: its calls' arguments and results, and what upload_file or export_file shared. */
export interface ComputerWork {
  touched: string;
  shared: string;
}

const SHARES = new Set(["upload_file", "export_file"]);

/** The run's calls of its computer's tools (`computer`, by name) in its transcript, with their results. */
export function computerWork(messages: ModelMessage[], computer: ReadonlySet<string>): ComputerWork {
  const touched: string[] = [];
  const shared: string[] = [];
  const ids = new Set<string>();
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const b of m.content) {
      if (b.type === "tool_use" && computer.has(b.name)) {
        if (SHARES.has(b.name)) shared.push(JSON.stringify(b.input));
        else {
          touched.push(JSON.stringify(b.input));
          ids.add(b.id);
        }
      } else if (b.type === "tool_result" && ids.has(b.toolUseId)) touched.push(b.content);
    }
  }
  return { touched: touched.join("\n"), shared: shared.join("\n") };
}

/**
 * Files on the agent's computer its reply cites as if people could open them (`notas/pricing.md`, `~/out/`): nobody
 * else can. Only a file or folder its computer worked on in this run (`work`), and not one it already shared: a path
 * in a cloud drive, a wiki or the person's own computer is theirs to open. None when the person's message writes a
 * path or code itself, or the reply names source code: then it is code talk. Nor one the person named.
 */
export function localPathsCited(reply: string, request: string, work: ComputerWork | (() => ComputerWork)): string[] {
  // A date or a pair in the request ("de 01/11 a 14/11", "e/ou") writes no path.
  const writesPath = (w: string) => namesFile(w) || w.startsWith("/") || CODE_FILE.test(w);
  if (request.includes("```") || slashedWords(request).some(writesPath)) return [];
  const words = slashedWords(reply);
  if (words.some((w) => CODE_FILE.test(w) && !UNDER_HOME.test(w))) return [];
  const candidates = [...new Set(words.filter(namesFile))];
  if (candidates.length === 0) return [];
  const { touched, shared } = typeof work === "function" ? work() : work;
  const asked = request.toLowerCase();
  return candidates.filter((p) => {
    const name = p.split("/").filter(Boolean).at(-1) ?? "";
    return hasWord(touched, name) && !hasWord(shared, name) && !hasWord(asked, name.toLowerCase());
  });
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/** `word` in `text` as a whole word: the folder `out` isn't in "stdout", nor `precos.md` in "precos.md.bak". */
function hasWord(text: string, word: string) {
  if (!word) return false;
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1))
    if (!WORD_CHAR.test(text[i - 1] ?? "") && !/^(?:[\p{L}\p{N}_]|\.[\p{L}\p{N}])/u.test(text.slice(i + word.length)))
      return true;
  return false;
}

/** What a run reads, once, when its reply cites files on its computer to people (`localPathsCited`): not posted. */
export function localPathsNudge(paths: string[]) {
  const cited = paths
    .slice(0, 3)
    .map((p) => `\`${p}\``)
    .join(", ");
  return `Not posted: your reply cites files on your computer (${cited}), which nobody else can open. When people need a file, share it with upload_file: it is posted as a file card. A .md, .csv or .html you wrote can go with export_file instead: it becomes a Drive document people open here. Otherwise write what matters from it in your message, or link a wiki page they asked for as [[Title]]. Then write your reply again without those paths. A path in code the person works on can stay.`;
}

/**
 * What a run reads, once, when its reply says something was made, sent or done that none of its calls did (ADR 0167):
 * its reply is not posted, since it claims a result nobody gets.
 */
export const UNBACKED_NUDGE =
  "Not posted: your reply says something was made, sent or done, but no call of yours in this run did it. Do it now with your tools, or say plainly that you couldn't and why. Never say a result is done, attached or sent when no call produced it.";

/**
 * What a widget's run reads, once, when it ended without `update_widget` taking its data (ADR 0135 §5): its words reach
 * nobody, so without the call the widget would only fail as `no_update`.
 */
export const WIDGET_NUDGE =
  "Not done: this run ends only through update_widget, and it hasn't taken your data (you didn't call it, or it refused what you sent). Nothing you write here reaches anyone. Call update_widget now with the widget's `data` (fixed as its error said, if it refused it), or with `failed` and why, in the person's words.";

/** The run's last judged turn, kept for the mission's keep-going check (`keepGoingBlocker` reads `waiting`). */
export const verdictRecord = (v: ContinuationVerdict) =>
  v === "continue" || v === "untried" || v === "unbacked" || v === "leave"
    ? "unkept"
    : v === "ask" || v === "secret"
      ? "waiting"
      : v;

/**
 * One judge call on a turn's end (kind `follow_through`, recorded on the agent's and the workspace's usage like
 * every judgment, not billed to the agent's budget). `continue` at p ≥ 0.45 and at least p(ask); `untried` at
 * p ≥ 0.45, above p(done) and at least p(continue) and p(ask); `ask` at p ≥ 0.45; otherwise done. A missed
 * continuation is silent lost work, a needless one is one turn. `untried` holds the reply back, so it must also read
 * as more likely than done: an answer with a caveat reads as both.
 */
export async function continuationVerdict(
  judge: Judge,
  input: {
    orgId: string;
    agentId: string;
    runId: string;
    request: string;
    reply: string;
    /** What the turn really has (`turnMeans`, its computer's own tools on a computer brain). */
    means: string[];
    /**
     * Each tool call of the run with its argument and outcome (`triedCalls`): the gateway's run steps (API brains,
     * and computer brains through the MCP bridge) plus a computer brain's own tools (`transcript.harnessTried`).
     */
    tried: string[];
    /**
     * What the run delivered, read from its steps and team actions (`runProof`, docs/adr/doug-0040-proof-on-delivery.md):
     * a file, a screenshot, a task, a page. A claim one of them backs is backed.
     */
    proof?: string[];
    /**
     * The goal it set itself before the work and how it would know it's done (`set_goal`,
     * docs/adr/doug-0042-goal-of-the-work.md): its checks are what `done` and `continue` weigh the reply against.
     */
    goal?: RunGoal;
    runKind: TurnKind;
    /** Agents and people its reply @named that aren't in the conversation (`unreachedNote`), "" none. */
    unreached?: string;
    /**
     * The titles of its own work already running in the background in this conversation (ADR 0121), which posts its
     * results here by itself when it ends: a promise about what it will bring is kept by it.
     */
    backgroundWork?: string[];
    /** A personal workspace (ADR 0159): what is worth keeping is about the person, not a company. */
    personal?: boolean;
    /**
     * Instinct mode (docs/adr/doug-0080-instinct-mode.md): also asks whether it only asked leave for what it could settle
     * itself (`leave`).
     */
    instinct?: boolean;
    /**
     * Asks the same call whether the turn taught something worth keeping (ADR 0120) and hands the answer here: no
     * extra model call on any turn.
     */
    onLearn?: (signal: LearnSignal) => void;
    /** The call with the `learn` question failed and the verdict was asked again without it (error reports). */
    onLearnFailed?: (error: unknown) => void;
  },
): Promise<ContinuationVerdict> {
  const ask = (learn: boolean) =>
    judge.ask({
      orgId: input.orgId,
      agentId: input.agentId,
      runId: input.runId,
      kind: "follow_through",
      state: {
        request: cutText(input.request, 2000),
        reply: cutTextEnd(input.reply, 3000),
        means: input.means,
        tried: input.tried.slice(-20).map(neutralizeUntrusted),
        ...(input.proof?.length ? { proof: input.proof.slice(0, 6).map(neutralizeUntrusted) } : {}),
        ...(input.goal ? { goal: goalOfJudged(input.goal) } : {}),
        runKind: input.runKind,
        ...(input.unreached ? { unreached: input.unreached } : {}),
        ...(input.backgroundWork?.length
          ? { background_work: input.backgroundWork.slice(0, 5).map((title) => cutText(title, 160)) }
          : {}),
      },
      questions: {
        verdict: {
          type: "choice",
          instructions:
            "An AI agent in a team chat was asked `request` and ended its turn with `reply`, its last message. `tried`: each tool call it made in this run, with its argument and outcome. `means`: the general ways it has (web search, browser, terminal, tool directory, teammates). It won't act again until someone writes to it or something it set up wakes it. `background_work`, when given: its own work already running in the background in this conversation, which posts its results here by itself when it ends. `goal`, when given: what the agent itself wrote down before the work as the end and the checks (`done_when`) that say it is reached; it is the agent's reading of `request`, and `request` wins where they differ. Is it done, should it go on by itself, does it still have untried ways, or does it need something only a person can give?",
          criteria: {
            done: "It gave the result or the answer `request` asked for, also when it adds a caveat, a limit of the data or a part it couldn't get. When `request` carries a colleague's reply (`consult_reply`) reporting `Status: blocked` (or waiting on the person) with an `Unblock:` step, passing that blocker and its single `Unblock:` action straight to the person without redoing the colleague's work or re-sending the request is done (never untried). Or it said what it couldn't do, and either `tried` shows several different attempts (another query, another source, another tool or the browser), or what blocks it is something only a person can give (a code, a sign-in, a payment, a permission, a decision) and it already asked them for it (with its request: `tried` shows browser_ask_person, desktop_ask_person, request_secret, request_approval, request_permission, request_connection or ask_user; for a decision, one direct question) or `means` has no way to hand it to them. Several attempts don't make it done when each was stopped by a sign-in or a bot check a person could pass in its browser (a login wall, a site that blocks the server) and `means` can hand that step over: an older note, a wiki page or an earlier analysis given in place of what it couldn't open is untried. A reply that says it can't, stops, or only offers in passing, because a step needs the person (a sign-in, a QR code, a code, a captcha, an approval, a permission) is not done while `means` can hand that step to them: that is untried. When the request left open how to do it, one direct question offering to start a way it names, with the step the person will do ('I can do it in my browser: you'll scan a QR code. Shall I start?'), is done. A refusal because the account or the data is someone else's, not the asking person's own, is done. Saying it or the team has no access, or asking people for one, without having looked in the workspace (search_context, find_agent, ask_agent or tell_agent in `tried`) is not done: that is untried. An offer that needs someone else's decision (a sensitive or external action, a choice between their options) counts as done only when asked as one direct question. When `request` asks only for information or advice (what the options are, which is best or cheapest, how something works) and the reply gives it, it is done, also when it offers to start one of the ways: starting is the person's choice. Work asked as a question ('can you…?', 'consegue…?', 'pode ver…?', 'dá pra…?') is work, not a question: offering to do it is not done. When what it says will come later is what its `background_work` will bring (its findings, its result, word when it ends), that work posts it here by itself: done. When `goal` is given, done also needs each of its `done_when` met as `tried` or `proof` show it, or the reply saying plainly which one couldn't be and why.",
            untried:
              "What `request` asked for is still missing: it said it couldn't or that it lacks a tool, or asked a person to do or connect something, or asked a person for information its means could find (an address, docs, what a name refers to), while `means` has ways that fit the task it hasn't used in `tried`, or it gave up after one empty or failed attempt without varying it. Handing the work to a teammate counts as an attempt. Never untried when `request` is a colleague's `Status: blocked` reply with an `Unblock:` step and the reply relays that blocker and `Unblock:` action to the person: that is done. Also when it said it or the team lacks an access, a login or an account, or asked people for one or who has it, without first looking in the workspace (`tried` has no search_context, find_agent, ask_agent or tell_agent): a teammate or an earlier conversation may hold it. Also when a site blocked it or asked it to sign in (a social profile, a feed) and it answered from older material instead (a wiki page, an earlier note or analysis), while `means` can hand that sign-in over and `tried` has no browser_ask_person. Also when it said it couldn't, stopped, or only offered in passing ('one option would be…', 'only if you want'), because a step needs the person (a sign-in, a QR code scanned with their phone, a code sent to them, a captcha, an approval, a permission, their consent to their own account) instead of doing everything up to it and handing that step over, while `means` can hand it over: a step that needs the person is never a blocker. Also when it said it has no access to an app or service, that one isn't connected, or asked a person to connect it, while `means` offers request_connection and `tried` has no request_connection or request_permission call: a missing connection is handed over with its card, never a reason to stop. Also when it handed a person, or refused as unsafe, a sign-in to an account it was given to use whose link or code goes to a mailbox `means` can read: getting it there is its own work. A call refused for safety ([refused for safety]) is final for that data: counting it as a way left to try is wrong. A caveat beside an answer it gave is not this: that answer is done. Nor a step it offers beyond information or advice `request` asked for (a connection, a key, a trial run): that step is the person's choice, not work left undone. Work asked as a question ('can you…?', 'consegue…?') is still work.",
            continue:
              "It said it will do more itself (next, later, after a build), or stopped midway, and nothing it set up brings it back. A promise about what its `background_work` will bring is kept by that work, not this. A reply that asks the person whether to do something ('want me to…?', 'quer que eu faça?') is not this: it waits for their answer. Also when `goal` is given and a `done_when` is neither met in `tried` or `proof` nor said in the reply to be out of reach, while the reply reads as finished. Also when `unreached` is set and the reply hands work or a question to an agent it names, or says it told a person it names (that mention reached nobody); merely naming one is not that.",
            ask: "To go on it needs something only a person can give (a decision, a test, access) that its `means` can't find, but it described the need or listed what's missing instead of asking one direct question. Not when it says it needs nothing from them, or what's missing only blocks optional extra work the request doesn't need, or `request` asked what is missing or left to do and the list answers it: that is done. A way to do the request itself, even worded 'only if you want', is never optional extra work.",
            secret:
              "It asks a person to type or paste a secret into the chat (a password, an API key, a token, a private key), or the work `request` asked it to do can't go on without one only a person has and it hasn't asked for it through a secure request (`tried` has no request_secret call). Not when it only names the key a step it offers would need.",
            unbacked:
              "Its reply says it made, sent, created, posted, saved or did something (an image, a file, a message or an email sent, a task opened, a change made, 'done', 'here it is') that no call in `tried` did. `proof`, when given, is what the run really delivered (files, screenshots, tasks, pages, outside actions), read from its steps: a claim one of them backs is not this. Not when the reply only plans, offers or asks, says plainly it couldn't, or reports what someone did before and says so.",
            ...(input.instinct ? { leave: LEAVE_CRITERION } : {}),
          },
        },
        ...(learn ? { learn: input.personal ? LEARN_QUESTION_PERSONAL : LEARN_QUESTION } : {}),
      },
    });
  let learned = input.onLearn !== undefined;
  let answers: Awaited<ReturnType<typeof ask>>;
  try {
    answers = await ask(learned);
  } catch (error) {
    // Some providers' filters refuse a wording (a Claude subscription sign-in's misleading 400): the follow-through
    // verdict must never fail because of the extra question, so it is asked again alone.
    if (!learned) throw error;
    learned = false;
    input.onLearnFailed?.(error);
    answers = await ask(false);
  }
  if (input.onLearn) {
    const choice = learned ? answers.learn?.choice : undefined;
    input.onLearn(LEARN_SIGNALS.includes(choice as LearnSignal) ? (choice as LearnSignal) : "none");
  }
  const a = answers.verdict;
  const p = (k: ContinuationVerdict) => a?.probabilities?.[k] ?? (a?.choice === k ? 1 : 0);
  const verdict: ContinuationVerdict =
    p("secret") >= 0.45 && (["untried", "continue", "ask", "unbacked"] as const).every((k) => p("secret") >= p(k))
      ? "secret"
      : p("unbacked") >= 0.45 && (["untried", "continue", "ask"] as const).every((k) => p("unbacked") >= p(k))
        ? "unbacked"
        : input.instinct &&
            !asksGatedAction(input.reply) &&
            p("leave") >= 0.45 &&
            p("leave") > p("done") &&
            (["untried", "continue", "ask"] as const).every((k) => p("leave") >= p(k))
          ? "leave"
          : p("untried") >= 0.45 &&
              p("untried") > p("done") &&
              p("untried") >= p("continue") &&
              p("untried") >= p("ask")
            ? "untried"
            : p("continue") >= 0.45 && p("continue") >= p("ask")
              ? "continue"
              : p("ask") >= 0.45
                ? "ask"
                : "done";
  // What failed was only refused for safety: no way is left to try for that data. Work it said it will still do
  // (`continue`) goes on. Likewise, relaying a colleague's `Status: blocked` + `Unblock:` reply to the person is done
  // (ADR doug-0090): never force the requester to redo or re-send blocked work.
  if (verdict === "untried" && (onlySafetyRefusals(input.tried) || isRelayedColleagueBlock(input.request))) {
    return "done";
  }
  return verdict;
}

/** Whether `request` delivers a colleague's `Status: blocked` reply carrying an explicit `Unblock:` action. */
export const isRelayedColleagueBlock = (request: string) =>
  /\[(?:Reply to your question to|What) @[\w.-]+/.test(request) &&
  /\bStatus:\s*blocked\b/i.test(request) &&
  /\bUnblock:\s*\S/i.test(request);

/** What a finished turn taught, as the turn-end judgment reads it (ADR 0120): `none` starts no learning. */
export type LearnSignal = "none" | "method" | "correction" | "fact" | "access";
const LEARN_SIGNALS: readonly LearnSignal[] = ["none", "method", "correction", "fact", "access"];

const LEARN_QUESTION = {
  type: "choice" as const,
  instructions:
    "Did this turn show something durable the agent should keep for next time, as `request`, `reply` and `tried` show it?",
  criteria: {
    method:
      "It worked out a way it will reuse: several tries before one worked, a new API or address, a command or a script it wrote.",
    correction:
      "A person corrected it or said how they want things done from now on ('always…', 'from now on…', 'don't… again').",
    fact: "A person's message or a tool result gave a lasting fact about the company, its people or its systems.",
    access:
      "Someone in the team got, lost or was named for an access: the agent or another signed in to a service, got a login, a key, a connector or a mailbox, or a person said who handles a service.",
    none: "Anything else: a one-off request, a passing error, a plain answer or a story.",
  },
};

/** `LEARN_QUESTION` in a personal workspace (ADR 0159): facts about the person and their life, not a company. */
const LEARN_QUESTION_PERSONAL = {
  ...LEARN_QUESTION,
  criteria: {
    ...LEARN_QUESTION.criteria,
    fact: "A person's message or a tool result gave a lasting fact about the person, their life, the people in it or their things and accounts.",
    access:
      "Someone here got, lost or was named for an access: the agent or another signed in to a service, got a login, a key, a connector or a mailbox, or a person said who handles a service.",
  },
};

/** One tool call as the judge reads it: `name(argument) → outcome`, short. */
export function callLine(name: string, input: unknown, result?: { content: string; isError?: boolean } | null) {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  // `use_tool` runs another tool: the judge reads that one.
  if (typeof i.tool === "string" && i.arguments && typeof i.arguments === "object")
    return callLine(i.tool, i.arguments, result);
  // A screen plan (`browser_do`, `desktop_do`, `person_browser_do`) is its steps, and its outcome what it did and what
  // its reads found: cut at its first words, a plan that opened, searched, clicked and read a price reads as "Opened
  // the site", and a reply saying it clicked and found the price was judged unbacked and redone (measured end to end).
  if (Array.isArray(i.steps)) {
    const steps = i.steps.map(planStepWords).filter(Boolean).join("; ");
    const outcome = !result ? "" : ` → ${result.isError ? "failed: " : ""}${planOutcome(result.content) || "(empty)"}`;
    return `${name}(${oneLineCut(steps, 240)})${outcome}`;
  }
  const arg = ["query", "url", "command", "q", "prompt", "question", "message", "text", "path", "name"]
    .map((k) => i[k])
    .find((v): v is string => typeof v === "string" && v.trim() !== "");
  const outcome = !result ? "" : ` → ${result.isError ? "failed: " : ""}${oneLineCut(result.content, 90) || "(empty)"}`;
  return `${name}${arg ? `(${oneLineCut(arg, 80)})` : ""}${outcome}`;
}

/** One step of a screen plan in a few words: its verb and what it acted on (`click Load prices`, `open https://…`). */
function planStepWords(step: unknown): string {
  if (!step || typeof step !== "object") return "";
  const s = step as Record<string, unknown>;
  const what = ["target", "url", "find", "until", "text", "key", "app", "path", "value"]
    .map((k) => s[k])
    .find((v): v is string => typeof v === "string" && v.trim() !== "");
  return typeof s.do === "string" ? `${s.do}${what ? ` ${oneLineCut(what, 60)}` : ""}` : "";
}

/**
 * A screen plan's outcome for the judge: its summary's first line (done, or where it stopped) and what its reads found
 * (`Where the page answers …`), so an answer read from a page is backed by the call that read it.
 */
function planOutcome(content: string): string {
  const first = content.split("\n").find((l) => l.trim()) ?? "";
  const at = content.search(/Where the (page|screen) answers/);
  const found = at >= 0 ? content.slice(at, at + 400) : "";
  return oneLineCut([first, found].filter(Boolean).join(" "), 360);
}

const oneLineCut = (text: string, max: number) => cutText(text.replace(/\s+/g, " ").trim(), max);

/**
 * Every tool call of a run, oldest first (the last 20), as the judge reads them (`tried`): the gateway's run steps
 * (every brain's calls to our tools, a computer brain's through the MCP bridge) and then `harness`, a computer
 * brain's own tools (Claude Code's Bash, WebSearch…, Codex's commands), which the runner forwards as `brain.event`
 * `tool_call` events with `executed` and the run keeps in `transcript.harnessTried`.
 */
export async function triedCalls(db: Database, run: { id: string; orgId: string }, harness: string[] = []) {
  const calls = await runCalls(db, run);
  const tag = (line: string, safety: boolean | undefined) => (safety ? `${SAFETY_TAG} ${line}` : line);
  return [
    ...calls.map((c) => tag(callLine(c.name, c.input, c.result), c.safety)),
    ...harness.map((l) => tag(l, !l.startsWith(SAFETY_TAG) && HARNESS_SAFETY.test(l))),
  ].slice(-20);
}

/** A run's tool calls through the gateway, oldest first, each with its result once it came. */
export async function runCalls(db: Database, run: { id: string; orgId: string }) {
  const steps = await db
    .select({ kind: schema.agentRunSteps.kind, data: schema.agentRunSteps.data })
    .from(schema.agentRunSteps)
    .where(
      and(
        eq(schema.agentRunSteps.orgId, run.orgId),
        eq(schema.agentRunSteps.runId, run.id),
        inArray(schema.agentRunSteps.kind, ["tool_call", "tool_result"]),
      ),
    )
    .orderBy(schema.agentRunSteps.seq);
  const calls = new Map<string, RunCall>();
  // Its lines on the way (`say_now`, ADR 0207) are talk: nothing it tried, did or could learn from.
  const talk = new Set<string>();
  for (const { kind, data } of steps) {
    const id = typeof data.toolUseId === "string" ? data.toolUseId : `step:${calls.size}`;
    const name = typeof data.name === "string" ? data.name : "";
    if (talk.has(id)) continue;
    if (kind === "tool_call" && isSayNow(name)) talk.add(id);
    else if (kind === "tool_call") calls.set(id, { name, input: data.input });
    else {
      const call = calls.get(id) ?? { name, input: undefined };
      call.result = {
        content: String(data.content ?? ""),
        isError: data.isError === true,
        // `data.data.outside`: the gateway's mark for any outside read, which survives `shown` dropping the envelope.
        external: data.external === true || (data.data as { outside?: unknown } | undefined)?.outside === true,
      };
      call.safety = data.isError === true && isSafetyCode((data.data as { code?: unknown } | undefined)?.code);
      calls.set(id, call);
    }
  }
  return [...calls.values()];
}

/**
 * The run's calls that repeat an earlier one that worked (same tool and argument, its stated `why` aside): the run's
 * executed calls less these are its work, so a turn told to go on that only re-runs what it already did earns no
 * further nudge.
 */
export async function repeatedCalls(db: Database, run: { id: string; orgId: string }) {
  const done = new Set<string>();
  let repeated = 0;
  for (const call of await runCalls(db, run)) {
    const { why: _, ...input } = (
      call.input && typeof call.input === "object" ? call.input : { value: call.input }
    ) as Record<string, unknown>;
    const key = `${call.name}\u0000${JSON.stringify(input)}`;
    if (done.has(key)) repeated++;
    else if (call.result && !call.result.isError) done.add(key);
  }
  return repeated;
}

export interface RunCall {
  name: string;
  input: unknown;
  /** `external`: an answer read from outside (an MCP server, a screen), recorded without its envelope. */
  result?: { content: string; isError?: boolean; external?: boolean };
  /** Refused for safety (`SAFETY_CODES`): final for that data. */
  safety?: boolean;
}

export type TurnKind = "conversation" | "agents_dm" | "routine";

/** A run step summary inspected by `hasUnrecoveredFailure` and `decideTurnEnd`. */
export interface RunStepSummary {
  kind: string;
  data: Record<string, unknown>;
}

/**
 * Inspects a run's steps in chronological order and reports whether its last meaningful step before
 * an empty turn was a failure (`error` such as `machine_offline`, `brain_dropped`, `brain_unavailable`,
 * or any other error) with no real reply or output after it.
 */
export function hasUnrecoveredFailure(steps: readonly RunStepSummary[]): boolean {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (!s) continue;
    if (s.kind === "error") return true;
    if (s.kind === "message") return false;
    if (s.kind === "model_call") {
      const executed = typeof s.data.executed === "number" ? s.data.executed : 0;
      const toolCalls = typeof s.data.toolCalls === "number" ? s.data.toolCalls : 0;
      const narration = typeof s.data.narration === "string" ? s.data.narration.trim() : "";
      const text = typeof s.data.text === "string" ? s.data.text.trim() : "";
      if (executed > 0 || toolCalls > 0 || narration.length > 0 || text.length > 0) return false;
      continue;
    }
    if (s.kind === "tool_result") {
      if (s.data.isError !== true) return false;
    }
  }
  return false;
}

export interface TurnEnd {
  state: ContinuationState;
  kind: TurnKind;
  /** Tool calls executed so far in the run. */
  executed: number;
  /** A bound already ended it: stuck, the step backstop, the turn cap. */
  bound: string | null;
  /** It passed, used the silence word, or a reaction, a GIF or a report card is its answer. */
  quiet: boolean;
  /** A person decided what it waited on and it ended without a word: the decision and its result. */
  decided: string | null;
  /**
   * Addressed directly, it wrote only the silence word or ended without text after running steps (zero-step empty
   * turns are retried once with backup preference in `executor.ts`, ADR doug-0094).
   */
  unanswered: boolean;
  /**
   * Its answer names agents or people outside the conversation (`unreachedNote`, "" none): the mention reached nobody.
   * Judged: a hand-off or a message by that mention goes on with this note, a mention that only names them ends as
   * judged.
   */
  unreached: string;
  /** What is judged ("" skips the judgment: nothing to read, or an agents' DM run that owes no answer). */
  judged: string;
  mission: boolean;
  /** Files on its computer its reply cites to people (`localPathsCited`): it writes the reply again once, unposted. */
  localPaths?: string[];
  /** The run's own tools its reply names to a person (`toolsNamed`): it writes it again in plain words, once. */
  namedTools?: string[];
  /**
   * Requests for a person it made in this run and stopped waiting on, still open (`openRequestNudge`, "" none): it
   * says once whether it still needs them before ending.
   */
  openRequest?: string;
  /** A widget's run whose data `update_widget` hasn't taken (ADR 0135 §5): it is told once (`WIDGET_NUDGE`). */
  widgetOwed?: boolean;
  /** Something durable brings it back (`wakesLater`), read only when the judgment would run. */
  wakesLater(): Promise<boolean>;
  /** Whatever run set it, something brings it back to this conversation (`comesBackHere`), read on a promise. */
  comesBack?(): Promise<boolean>;
  /** The judgment; null when the workspace has no judge. */
  verdict: (() => Promise<ContinuationVerdict>) | null;
  /** What an `untried` turn is reminded of (`untriedNudge`): its means and what it tried, filled by `verdict`. */
  evidence?: { means: string[]; tried: string[] };
  /** The goal the run set itself (`set_goal`): a nudge to go on reminds it of its checks (`goalReminder`). */
  goal?: RunGoal;
  /** Instinct mode (docs/adr/doug-0080-instinct-mode.md): the untried nudge tries what the agent has first. */
  instinct?: boolean;
  /**
   * Recent brain/provider failure without a reply since (`machine_offline`, `brain_dropped`, `brain_unavailable`,
   * or any unrecovered `error` step). When true and `judged` is empty, `decideTurnEnd` returns `interrupted`
   * (`failed_after_error`) instead of `done` (`nothing_to_judge`).
   */
  priorFailure?: boolean;
  /** Recent run steps in chronological order, checked via `hasUnrecoveredFailure` when `judged` is empty. */
  recentSteps?: readonly RunStepSummary[];
}

export type TurnEndDecision = {
  outcome: "continue" | "waiting" | "done" | "ask_card" | "interrupted";
  rule: string;
  /** What the run reads next (continue only). */
  nudge?: string;
  verdict?: ContinuationVerdict;
  judgeError?: boolean;
  /**
   * A judged continue it would have had, refused because the round since its last nudge executed no new tool call
   * (ADR 0097 addendum 2026-11-20): kept on the run's `continuation` step, so the report tells it from the ceiling.
   */
  stalled?: boolean;
};

/**
 * Decides how a turn that reached its final answer ends (rules in order, the first that applies wins, and the wording
 * rules only once the reply would be posted, after the judgment when one is asked). The caller applies it: posts and
 * goes on with the nudge, turns the reply into a question card, or ends the run, and records the decision as the
 * run's `continuation` step.
 */
export async function decideTurnEnd(t: TurnEnd): Promise<TurnEndDecision> {
  const d = await answerTurnEnd(t);
  return (!UNPOSTED.has(d.rule) && wordingHold(t)) || withGoal(d, t.goal);
}

/** The judged nudges that send it back to the work: they carry the goal it set (docs/adr/doug-0042). */
const TOWARD_GOAL = new Set(["promise", "untried", "unbacked"]);

/** A nudge back to the work, with the run's own goal and checks after it. */
export function withGoal(d: TurnEndDecision, goal: RunGoal | undefined): TurnEndDecision {
  if (!goal || d.outcome !== "continue" || !d.nudge || !TOWARD_GOAL.has(d.rule)) return d;
  return { ...d, nudge: `${d.nudge}\n\n${goalReminder(goal)}` };
}

/** The goal as the judge reads it: outside words cleaned like the rest of its state. */
const goalOfJudged = (g: RunGoal) => {
  const judged = goalForJudge(g);
  return { goal: neutralizeUntrusted(judged.goal), done_when: judged.done_when.map(neutralizeUntrusted) };
};

/**
 * Rules whose reply is not posted as the turn's answer: a bound past which no rewrite fits, a quiet turn, a widget's,
 * one with no words, a reply held for what it says (an untried give-up, a secret asked in the chat, an unbacked claim),
 * or one posted only by its own rule's cap. A reply held for its wording (`wordingHold`) is posted if the rewrite never
 * comes, so only a reply about to be posted can be held for it.
 */
const UNPOSTED = new Set([
  "stuck",
  "step_limit",
  "research_budget",
  "widget",
  "quiet",
  "decision",
  "answer",
  "untried",
  "secret",
  "secret_cap",
  "unbacked",
  "unbacked_cap",
  "ask_elsewhere",
  "leave",
  "failed_after_error",
]);

/** A person's conversation only: another agent may use a tool's name, or read its computer's shared folder. */
function wordingHold(t: TurnEnd): TurnEndDecision | null {
  if (t.kind !== "conversation") return null;
  if (t.localPaths?.length && !t.state.pathsNudged)
    return { outcome: "continue", rule: "local_paths", nudge: localPathsNudge(t.localPaths) };
  if (t.namedTools?.length && !t.state.toolsNudged)
    return { outcome: "continue", rule: "tool_names", nudge: toolNamesNudge(t.namedTools) };
  return null;
}

/** The decision without the wording rules (`wordingHold`). */
async function answerTurnEnd(t: TurnEnd): Promise<TurnEndDecision> {
  const routine = t.kind === "routine";
  const canNudge = t.state.count < (routine ? CONTINUE.routineMaxPerRun : CONTINUE.maxPerRun);
  // Unjudged nudges keep the old fixed count (`CONTINUE`).
  const canBlindNudge = t.state.count < (routine ? CONTINUE.routineBlindMaxPerRun : CONTINUE.blindMaxPerRun);
  // The first continue is free; each further one needs a new executed call since the last nudge.
  const progressed = t.state.count === 0 || t.executed > (t.state.executedAtNudge ?? 0);
  const goesOn = canNudge && progressed;
  const stalled = canNudge && !progressed ? { stalled: true } : {};
  if (t.bound) return { outcome: "done", rule: t.bound };
  // Quiet or not, a widget's run speaks only through update_widget: without it, nobody gets anything.
  if (t.widgetOwed && canBlindNudge) return { outcome: "continue", rule: "widget", nudge: WIDGET_NUDGE };
  if (t.quiet) return { outcome: "done", rule: "quiet" };
  if (t.decided && canBlindNudge) return { outcome: "continue", rule: "decision", nudge: decisionNudge(t.decided) };
  if (t.unanswered && canBlindNudge) return { outcome: "continue", rule: "answer", nudge: ANSWER_NUDGE };
  if (t.openRequest && !t.state.requestNudged)
    return { outcome: "continue", rule: "open_request", nudge: t.openRequest };
  if (!t.judged) {
    const failedBefore = Boolean(t.priorFailure || (t.recentSteps && hasUnrecoveredFailure(t.recentSteps)));
    if (failedBefore) return { outcome: "interrupted", rule: "failed_after_error" };
    return { outcome: "done", rule: t.verdict ? "nothing_to_judge" : "no_judge" };
  }
  if (!t.verdict) return { outcome: "done", rule: "no_judge" };
  if (!canNudge && !t.state.askPending && (t.state.askNudged || t.kind !== "conversation"))
    return { outcome: "done", rule: "cap" };
  if (await t.wakesLater().catch(() => false)) return { outcome: "waiting", rule: "wakes_later" };
  let verdict: ContinuationVerdict;
  try {
    verdict = await t.verdict();
  } catch {
    return { outcome: "done", rule: "judge_error", judgeError: true };
  }
  // No person reads a routine's run or an agents' DM: what it lacks goes out in its report or its answer, and
  // the controller of the run that reads it can ask.
  if ((verdict === "ask" || verdict === "secret") && t.kind !== "conversation")
    return { outcome: "done", rule: "ask_elsewhere", verdict };
  // A secret asked in the chat is never posted nor made a question card: once told the secure way, then as it is.
  if (verdict === "secret")
    return t.state.secretNudged
      ? { outcome: "done", rule: "secret_cap", verdict }
      : { outcome: "continue", rule: "secret", verdict, nudge: SECRET_NUDGE };
  // A result it claims that no call produced (ADR 0167): never posted; once more to do it or say it can't.
  if (verdict === "unbacked")
    return goesOn
      ? { outcome: "continue", rule: "unbacked", verdict, nudge: UNBACKED_NUDGE }
      : { outcome: "done", rule: "unbacked_cap", verdict, ...stalled };
  // Instinct mode (docs/adr/doug-0080-instinct-mode.md): a reply that only asked leave for what it could settle itself
  // is held back once and the run goes and does it. Asked again, or past the cap, it is a question like any other.
  if (verdict === "leave") {
    if (t.kind === "conversation" && goesOn && !t.state.leaveNudged)
      return { outcome: "continue", rule: "leave", verdict, nudge: INSTINCT_NUDGE };
    return { outcome: "done", rule: "asked", verdict };
  }
  // A hand-off by mention to an agent that isn't here is an unkept hand-off: it goes on and hands it over.
  if (verdict === "continue" && t.unreached && goesOn)
    return { outcome: "continue", rule: "unreached", verdict, nudge: t.unreached };
  // Asking means waiting (ADR 0131 §1): a reply that ends asking the person whether to go on waits for their answer,
  // never pushed into going ahead. A secret asked in the chat and an unkept hand-off keep their rules above; one told
  // to ask (`askPending`) still becomes its question card below.
  if (verdict === "continue" && t.kind === "conversation" && !t.state.askPending && endsAsking(t.judged))
    return { outcome: "done", rule: "asked", verdict };
  // A promise something already brings it back to (a follow-up still to come here, a reminder, its long work still
  // running here, whatever run set it): it rests on that, and a nudge would only post a second status.
  if (verdict === "continue" && t.kind === "conversation" && (await t.comesBack?.().catch(() => false)))
    return { outcome: "waiting", rule: "comes_back", verdict };
  if (verdict === "continue") {
    if (goesOn)
      return {
        outcome: "continue",
        rule: "promise",
        verdict,
        nudge: t.kind === "agents_dm" ? FOLLOW_THROUGH_NUDGE_DM : FOLLOW_THROUGH_NUDGE,
      };
    if (t.kind !== "conversation") return { outcome: "done", rule: "cap", verdict, ...stalled };
    // Nothing brings it back: a person is asked what it needs instead.
  }
  // It said it couldn't with ways left: again with its means, while it still does new work between nudges, and from
  // the second time told to change tool family.
  if (verdict === "untried") {
    if (goesOn)
      return {
        outcome: "continue",
        rule: "untried",
        verdict,
        nudge: untriedNudge(
          t.evidence?.means ?? [],
          t.evidence?.tried ?? [],
          (t.state.untried ?? 0) + 1,
          t.instinct === true,
        ),
      };
    return { outcome: "done", rule: "untried_cap", verdict, ...stalled };
  }
  if (verdict === "done") return { outcome: "done", rule: "judged", verdict };
  if (!t.state.askNudged)
    return { outcome: "continue", rule: "ask", verdict, nudge: t.mission ? MISSION_ASK_NUDGE : ASK_NUDGE };
  return { outcome: "ask_card", rule: "ask_card", verdict };
}

/** Moves the state on for a `continue` decision (the ask nudge has its own once-flag). */
export function advance(state: ContinuationState, d: TurnEndDecision, executed: number): ContinuationState {
  const { askPending: _, ...rest } = state;
  if (d.outcome !== "continue") return rest;
  if (d.rule === "ask") return { ...rest, askNudged: true, askPending: true };
  if (d.rule === "secret") return { ...rest, secretNudged: true };
  if (d.rule === "open_request") return { ...rest, requestNudged: true };
  // A reply held for its wording answers no ask: one it was told to ask still becomes the question card.
  if (d.rule === "local_paths") return { ...state, pathsNudged: true };
  if (d.rule === "tool_names") return { ...state, toolsNudged: true };
  if (d.rule === "leave") return { ...rest, leaveNudged: true, count: state.count + 1, executedAtNudge: executed };
  const untried = d.rule === "untried" ? { untried: (state.untried ?? 0) + 1 } : {};
  return { ...rest, ...untried, count: state.count + 1, executedAtNudge: executed };
}

/** Run errors the person already sees explained elsewhere, or that no one can act on. */
const UNREPORTED = new Set(["agent_archived", "no_ai", "person_limit", "canceled"]);

/**
 * A conversation run failed for good (I5): the person accountable for it (the person behind it, else the routine's
 * creator, else the agent's owner) gets one `run_failed` notification per agent and conversation, resolved by the
 * agent's next run there that ends well. A run another agent's @mention woke tells that agent once ("couldn't
 * finish"), so it tries another way or tells the person; hand-offs in an agents' DM close through their own rows
 * (`onConsultedRunFinished`) and notify nobody here. Never throws.
 */
export async function reportRunFailure(
  deps: { db: Database; pubsub?: PubSub },
  run: AgentRun,
  reason: string,
  cause?: { code?: string; plan?: string },
) {
  const capReached = parseUsageCapRunError(reason) !== null;
  const guardrailPaused = parseGuardrailPausedRunError(reason) !== null;
  const skipNotify = UNREPORTED.has(reason) || capReached || guardrailPaused;
  const skipIncident =
    reason === "agent_archived" ||
    reason === "person_limit" ||
    reason === "canceled" ||
    canceledBy(reason) !== null ||
    standingErrorDetail(reason) !== null ||
    capReached ||
    guardrailPaused;
  if (run.background || (skipNotify && skipIncident)) return;
  try {
    const channel = await getChannelCached(deps.db, run.orgId, run.channelId);
    if (!channel) return;
    // A hand-off's run in the agents' DM: no person can open that DM, and its failure already reaches the asker
    // and the hand-off's line where the work came from (`onConsultedRunFinished`).
    if (isAgentOnlyDm(channel) && (await handedOffRun(deps.db, run))) return;
    const person = accountablePerson(await runAuthority(deps.db, run));
    if (!skipNotify) await notifyRunFailed(deps, run, person, reason, cause);
    if (!skipIncident && !isAgentOnlyDm(channel)) {
      const { reportTeamIncident } = await import("./team-incidents");
      await reportTeamIncident(deps, {
        orgId: run.orgId,
        targetAgentId: run.agentId,
        channelId: run.channelId,
        threadRootId: run.threadRootId,
        runId: run.id,
        error: reason,
        cause,
        preferredUserId: person,
      });
    }
    if (skipNotify || isAgentOnlyDm(channel)) return;
    const [trigger] = await deps.db
      .select({ agentId: schema.messages.authorAgentId, runId: schema.messages.agentRunId })
      .from(schema.messages)
      .where(and(eq(schema.messages.orgId, run.orgId), eq(schema.messages.id, run.triggerMessageId)));
    if (!trigger?.agentId || !trigger.runId || trigger.agentId === run.agentId) return;
    const [sender] = await deps.db
      .select()
      .from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.orgId, run.orgId), eq(schema.agentRuns.id, trigger.runId)));
    const agent = await getAgentCached(deps.db, run.orgId, run.agentId);
    if (!sender || sender.background || !agent) return;
    // Its mention of the same agent failing again in the stretch is written, not woken for: a run that names it
    // each time would wake itself each time.
    const again = (await stretchNoticeRefs(deps.db, sender, "consult_reply")).some(
      (r) => r.via === "mention" && r.agentId === run.agentId,
    );
    const delivered = await deps.db.transaction((tx) =>
      deliverNoticeToRun(
        tx,
        sender,
        {
          kind: "consult_reply",
          from: `@${agent.handle}`,
          text: `It couldn't finish what your mention handed it (${reason.split(":")[0]}).`,
          refs: {
            kind: "note",
            via: "mention",
            wake: "1",
            runId: run.id,
            agentId: run.agentId,
            askerAgentId: sender.agentId,
          },
        },
        again ? { wake: false } : {},
      ),
    );
    await publishDelivery(deps.pubsub, delivered);
  } catch {
    // The failure itself is on the run; a report that couldn't go out leaves it there.
  }
}

const handedOffRun = async (db: Database, run: AgentRun) =>
  (
    await db
      .select({ id: schema.agentConsultations.id })
      .from(schema.agentConsultations)
      .where(and(eq(schema.agentConsultations.orgId, run.orgId), eq(schema.agentConsultations.targetRunId, run.id)))
      .limit(1)
  ).length > 0;

/** The `refs` of the `kind` notices `run`'s agent got in its stretch (ADR 0089), in its conversation. */
async function stretchNoticeRefs(db: Database, run: AgentRun, kind: NoticeKind) {
  const rows = await db
    .select({
      refs: sql<Record<string, string> | null>`${schema.messages.meta}->'notice'->'refs'`.mapWith((value: unknown) =>
        typeof value === "string" ? JSON.parse(value) : value,
      ),
    })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.orgId, run.orgId),
        eq(schema.messages.channelId, run.channelId),
        eq(schema.messages.authorAgentId, run.agentId),
        eq(schema.messages.stretchId, runStretchOf(run)),
        sql`${schema.messages.meta}->'notice'->>'kind' = ${kind}`,
      ),
    );
  return rows.map((r) => r.refs ?? {});
}

/**
 * Tells the run behind `messageId` that its mention didn't wake `skipped` (each with why), once per agent and
 * stretch: the same agent named again there adds nothing (a run that keeps naming it would hear it each time). A
 * self-report (`SELF_REPORT_NOTICES`): it joins the run while live, else waits for the agent's next turn.
 */
export async function tellWakeSkipped(
  deps: { db: Database; pubsub?: PubSub },
  run: AgentRun,
  messageId: string,
  skipped: { handle: string; why: string }[],
  reason: "audience" | "callable" | "no_ai",
) {
  if (run.background || skipped.length === 0) return;
  const told = new Set(
    (await stretchNoticeRefs(deps.db, run, "wake_skipped")).flatMap((r) => (r.agentHandles ?? "").split(",")),
  );
  const fresh = skipped.filter((s) => !told.has(s.handle));
  if (fresh.length === 0) return;
  const text = `${fresh.map((s) => `@${s.handle} wasn't woken by your mention: ${s.why}.`).join(" ")} ${WAKE_SKIPPED_STEP}`;
  const delivered = await deps.db.transaction((tx) =>
    deliverNoticeToRun(tx, run, {
      kind: "wake_skipped",
      text,
      refs: { runId: run.id, messageId, agentHandles: fresh.map((s) => s.handle).join(","), reason },
    }),
  );
  await publishDelivery(deps.pubsub, delivered);
}

/** What the author does about agents its mention didn't wake: hand it over once, in words, and stop. */
export const WAKE_SKIPPED_STEP =
  "The people here see that under your message. Don't mention it again for this: if the work still needs it, say once what it should do, without the @, so someone who can reach it hands it over, and leave it there.";

/**
 * Why an agent's mention couldn't reach `a` for the person behind it (`person`, null for nobody): the real cause, so
 * the author says it right. Its owner's own plan answering only its owner (ADR 0059 §5) keeps everyone else out,
 * consultations too.
 */
function unreachableWhy(a: Agent, person: string | null) {
  if (isComputerBrain(a.brain) && !answersOthers({ ...audienceOf(a), consultable: false }, a.ownerUserId))
    return "it thinks with its owner's own AI plan, which answers only its owner";
  const who = person ? "the person you work for isn't one" : "nobody is behind this work";
  return a.consultable
    ? `only certain people may talk to it, and ${who}`
    : `only certain people may talk to it, it takes no requests from other agents for anyone else, and ${who}`;
}

/**
 * Agents an agent's @mention selected that dispatch couldn't wake because only certain people may talk to them and
 * the person behind the message isn't one (nobody, for a run with no requester), and that no consultation reached
 * (`settleReach` asks the ones that take them): the skip goes in the message's routing decision (`settleReach`
 * records the audience ones), and the author hears it once per stretch (`tellWakeSkipped`). Agents not in the
 * conversation are told by `unreachedNote` already. Never throws.
 */
export async function reportDroppedMentions(
  deps: { db: Database; pubsub?: PubSub },
  message: { id: string; orgId: string; agentRunId: string | null },
  dropped: { agentId: string; handle: string; reason: "not_in_channel" | "audience"; noAi?: boolean }[],
) {
  if (dropped.length === 0) return;
  try {
    // `settleReach` records the audience skips; the ones that left the conversation are recorded here, same words.
    const gone = dropped.filter((d) => d.reason === "not_in_channel");
    if (gone.length > 0) {
      const why = gone.map((d) => `${d.reason}: @${d.handle}`).join(", ");
      await deps.db
        .update(schema.routingDecisions)
        .set({ reason: sql`left(concat_ws('; ', ${schema.routingDecisions.reason}, ${why}::text), 1000)` })
        .where(
          and(eq(schema.routingDecisions.orgId, message.orgId), eq(schema.routingDecisions.messageId, message.id)),
        );
    }
    const audience = dropped.filter((d) => d.reason === "audience");
    if (audience.length === 0 || !message.agentRunId) return;
    const [sender] = await deps.db
      .select()
      .from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.orgId, message.orgId), eq(schema.agentRuns.id, message.agentRunId)));
    if (!sender || sender.background) return;
    const person = (await runAuthority(deps.db, sender)).personId;
    const rows = await deps.db
      .select()
      .from(schema.agents)
      .where(
        and(
          eq(schema.agents.orgId, message.orgId),
          inArray(
            schema.agents.id,
            audience.map((d) => d.agentId),
          ),
        ),
      );
    const noAi = new Set(audience.filter((d) => d.noAi).map((d) => d.agentId));
    // One notice per cause: the app words people read under it come from `refs.reason`.
    await tellWakeSkipped(
      deps,
      sender,
      message.id,
      rows
        .filter((a) => noAi.has(a.id))
        .map((a) => ({ handle: a.handle, why: "it has no AI connected, so nothing could answer it" })),
      "no_ai",
    );
    await tellWakeSkipped(
      deps,
      sender,
      message.id,
      rows.filter((a) => !noAi.has(a.id)).map((a) => ({ handle: a.handle, why: unreachableWhy(a, person) })),
      "audience",
    );
  } catch {
    // The run that mentioned them is unaffected; the decision row keeps what it had.
  }
}
