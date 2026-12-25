import { bareJid, type WhatsAppMessage } from "@talos/adapters";
import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, notInArray, schema, sql } from "@talos/db";
import { type AnswerCard, answerCardsAsText } from "@talos/ui/answer/cards";
import { getAgent } from "../agents";
import type { ArtifactDeps } from "../artifacts";
import { publishChannelEvent, publishMessageCreated } from "../events";
import { checkGuardrailPause } from "../guardrails";
import { hiddenInstructionsText } from "../message-preview";
import { insertMessageWithRuns, messageView } from "../messages";
import { isAutoMovedWork } from "../notices";
import { PermanentJobError } from "../outbox";
import { checkUsageCap } from "../usage-caps";
import { accountToken, gatewayOrNull, inSendTurn, publishWhatsAppChanged, type WhatsAppAccountRow } from "./accounts";
import { WHATSAPP_AGENT_PER_NUMBER, type WhatsAppAgentDeps, whatsappLine } from "./agent";
import { whatsappMind } from "./brain";

/**
 * A group in autopilot has no daily ceiling of its own (Zim, 10/12/2026): a busy group keeps its agent all day.
 * What stays is a loop guard: two machines answering each other send far more than this in an hour, people don't.
 */
export const WHATSAPP_GROUP_LOOP_PER_HOUR = 60;

import { cardLine, whatsappPieces, whatsappText } from "./contacts";
import { keepWhatsAppFile, seeWhatsAppFiles, sendWhatsAppArtifact, WHATSAPP_CAPTION_MAX } from "./files";
import { GROUP_TRANSCRIPT_MAX, type WhatsAppGroupTurnMeta, whatsappGroupMetaOf } from "./group-line";
import {
  ensureGroupChannel,
  groupAgentState,
  groupAnswerer,
  groupConfigOf,
  groupConfigOfChannel,
  groupSenderAllowed,
  placeInGroupChannel,
  resolveGroupSenderMember,
  screenGroupOutbound,
  type WhatsAppGroupConfigRow,
} from "./groups";
import { storeWhatsAppMessage, WHATSAPP_GROUP_SESSION_MINUTES } from "./inbound";
import { hearWhatsAppAudio } from "./transcribe";

/**
 * A WhatsApp group's autopilot (docs/adr/doug-0161-whatsapp-group-autopilot.md): what the group said becomes a message
 * in the group's private channel of the workspace, mentioning its agent, and the run that starts there is an ordinary
 * run with the agent's tools, its approvals asked in that channel. Its final words (and files) go back to the group,
 * through the workspace's DLP. Who asked decides under whose rights it runs:
 *
 * - `team_only`: only checked members' messages count, and the message is theirs (posted as them), so the run has
 *   exactly their rights, as when they write in the app.
 * - `allowlist` and `anyone`: the message is the group's own (an app message, ADR 0251), so the run is unattended
 *   with the integration ceiling (ADR 0252): reading what isn't public and changing anything inside the workspace
 *   needs a person's approval in the channel.
 *
 * Nothing written in a group approves, decides or hands over a secret: a run parked on an approval or a secret takes
 * a new message as a run of its own (`run-hold.ts`), and the group hears only that it waits in the app.
 */

type ChatRow = typeof schema.whatsappChats.$inferSelect;

/** The most lines of the group a turn carries. */
export const GROUP_TRANSCRIPT_LINES = 30;
/** The words the posted message shows in the channel (the group's own words are in its meta, for the agent). */
const POSTED_WORDS = 1500;
/** Kinds of file a turn looks at and, for a member, attaches: what the team sends as a reference or a brief. */
const GROUP_FILE_KINDS: readonly string[] = ["image", "video", "document"];
/** The most files one turn's message carries (a message takes ten). */
const GROUP_FILES_MAX = 10;
/** WhatsApp's own green, for the app message's mark. */
const WHATSAPP_GREEN = "#25D366";

export type GroupAutopilotOutcome =
  | "gone"
  | "not_on"
  | "no_agent"
  | "stale"
  | "limit"
  | "usage_cap"
  | "guardrail_paused"
  | "no_relay"
  | "posted";

async function countAgentSent(deps: Pick<WhatsAppAgentDeps, "db">, where: ReturnType<typeof eq>, since: Date) {
  const messages = schema.whatsappMessages;
  const [row] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(messages)
    .where(and(where, isNotNull(messages.sentByAgentId), gt(messages.at, since)));
  return row?.n ?? 0;
}

/** The loop guard (the agent's messages in this group within the last hour) or the number's own day. */
async function atGroupCeiling(deps: Pick<WhatsAppAgentDeps, "db">, chatId: string, accountId: string, now: Date) {
  const messages = schema.whatsappMessages;
  const [inHour, onNumber] = await Promise.all([
    countAgentSent(deps, eq(messages.chatId, chatId), new Date(now.getTime() - 3600_000)),
    countAgentSent(deps, eq(messages.accountId, accountId), new Date(now.getTime() - 24 * 3600_000)),
  ]);
  return inHour >= WHATSAPP_GROUP_LOOP_PER_HOUR || onNumber >= WHATSAPP_AGENT_PER_NUMBER;
}

async function loadGroup(deps: Pick<WhatsAppAgentDeps, "db">, chatId: string) {
  const [chat] = await deps.db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.id, chatId));
  if (!chat?.group) return null;
  const [account] = await deps.db
    .select()
    .from(schema.whatsappAccounts)
    .where(eq(schema.whatsappAccounts.id, chat.accountId));
  const config = await groupConfigOf(deps.db, chat.id);
  return account && config ? { chat, account, config } : null;
}

/** Whether the agent may speak in the group now: its mode, the number connected, nobody quieting it. */
function speaks(
  deps: Pick<WhatsAppAgentDeps, "gateway" | "metaGateway">,
  account: WhatsAppAccountRow,
  chat: ChatRow,
  config: WhatsAppGroupConfigRow,
  now: Date,
) {
  return (
    config.autopilotMode === "autopilot" &&
    account.status === "connected" &&
    !!gatewayOrNull(deps, account) &&
    groupAgentState(account, chat, config, now) === "on"
  );
}

/**
 * Job `whatsapp.group_autopilot`: takes the group's messages since the last turn (claimed by compare-and-set, so a
 * burst gives one turn) and posts them in the group's channel for its agent.
 */
export async function runGroupAutopilot(
  deps: WhatsAppAgentDeps,
  input: { chatId: string; messageId: string; called?: boolean },
): Promise<GroupAutopilotOutcome> {
  const now = deps.now?.() ?? new Date();
  const found = await loadGroup(deps, input.chatId);
  if (!found) return "gone";
  const { chat, account, config } = found;
  if (!speaks(deps, account, chat, config, now)) return "not_on";
  const targetOrgId = config.orgId;
  const agentId = groupAnswerer(config, account);
  const agent = agentId ? await getAgent(deps.db, targetOrgId, agentId) : null;
  if (!agent || agent.archivedAt) return "no_agent";

  const messages = schema.whatsappMessages;
  const [trigger] = await deps.db
    .select()
    .from(messages)
    .where(and(eq(messages.chatId, chat.id), eq(messages.id, input.messageId)));
  if (!trigger || trigger.fromMe) return "stale";
  if (config.relayedUntil && trigger.at <= config.relayedUntil) return "stale";

  if (await checkGuardrailPause(deps.db, targetOrgId, { agentId: agent.id, personWaiting: false })) {
    return "guardrail_paused";
  }
  const cap = await checkUsageCap(deps.db, targetOrgId, { agentId: agent.id, personWaiting: false, now });
  if (cap.blocked) return "usage_cap";
  if (await atGroupCeiling(deps, chat.id, account.id, now)) return "limit";

  // Who asked, checked by code: a member only through an address a member linked to themselves.
  const requesterMember = await resolveGroupSenderMember(deps.db, targetOrgId, { jid: trigger.senderJid }, account.id);
  if (config.senderPolicy === "team_only" && !requesterMember) return "stale";
  if (!groupSenderAllowed(config, { member: requesterMember, jid: trigger.senderJid })) return "stale";
  if (config.senderPolicy === "team_only" && !deps.relay) return "no_relay";

  // Voice messages as words first, so the turn reads what was said.
  await hearWhatsAppAudio(deps, account, chat, [agent.name]);
  // Pictures, videos and documents looked at once, as in a one-to-one conversation (`whatsapp/files.ts`): the turn
  // reads "[image] … (what it shows …)" and a document's text. Only files of senders the group lets in get a look.
  await seeWhatsAppFiles(deps, account, chat, await whatsappMind(deps.db, agent, account), {
    conversation: trigger.body,
    terms: [agent.name],
    senders: await fileSendersLetIn(deps, account.orgId, chat.id, config),
  });

  // The newest message now is where this turn ends; the claim keeps a second job from taking the same lines.
  const [newest] = await deps.db
    .select({ at: messages.at })
    .from(messages)
    .where(and(eq(messages.chatId, chat.id), eq(messages.fromMe, false)))
    .orderBy(desc(messages.at))
    .limit(1);
  const upTo = newest && newest.at > trigger.at ? newest.at : trigger.at;
  const claimed = await deps.db
    .update(schema.whatsappGroupConfigs)
    .set({ relayedUntil: upTo })
    .where(
      and(
        eq(schema.whatsappGroupConfigs.id, config.id),
        config.relayedUntil
          ? eq(schema.whatsappGroupConfigs.relayedUntil, config.relayedUntil)
          : sql`${schema.whatsappGroupConfigs.relayedUntil} is null`,
      ),
    )
    .returning({ id: schema.whatsappGroupConfigs.id });
  if (claimed.length === 0) return "stale";

  // The group's latest lines up to this turn: the number's own, and those of senders the group lets in.
  const rows = await deps.db
    .select()
    .from(messages)
    .where(
      and(eq(messages.chatId, chat.id), lte(messages.at, upTo), notInArray(messages.status, ["failed", "uncertain"])),
    )
    .orderBy(desc(messages.at), desc(messages.createdAt))
    .limit(GROUP_TRANSCRIPT_LINES * 2);
  const members = new Map<string, string | null>();
  const allowedRows: typeof rows = [];
  for (const row of rows.reverse()) {
    if (row.kind === "reaction" || row.kind === "poll_vote") continue;
    if (!row.fromMe) {
      if (!members.has(row.senderJid)) {
        members.set(
          row.senderJid,
          await resolveGroupSenderMember(deps.db, targetOrgId, { jid: row.senderJid }, account.id),
        );
      }
      const member = members.get(row.senderJid) ?? null;
      if (!groupSenderAllowed(config, { member, jid: row.senderJid })) continue;
    }
    allowedRows.push(row);
  }
  const lines = allowedRows.slice(-GROUP_TRANSCRIPT_LINES).map((row) => whatsappLine(row, true));
  let transcript = lines.join("\n");
  while (transcript.length > GROUP_TRANSCRIPT_MAX && lines.length > 1) {
    lines.shift();
    transcript = lines.join("\n");
  }
  // What the one who asked wrote since the last turn: the posted message's own words.
  const theirs = allowedRows
    .filter(
      (row) =>
        !row.fromMe &&
        row.senderJid === trigger.senderJid &&
        (!config.relayedUntil || row.at > config.relayedUntil) &&
        row.body.trim(),
    )
    .map((row) => row.body.trim())
    .join("\n")
    .slice(0, POSTED_WORDS);

  const channelId = await ensureGroupChannel(deps, config, chat, account, agent.id);
  const mixed = config.senderPolicy !== "team_only";
  const called = input.called === true;
  const turn: WhatsAppGroupTurnMeta = {
    accountId: account.id,
    chatId: chat.id,
    configId: config.id,
    groupName: chat.name,
    requester: { jid: bareJid(trigger.senderJid), name: trigger.senderName.slice(0, 60), member: !!requesterMember },
    transcript,
    instructions: config.instructions ?? "",
    mayPass: config.triggerMode === "always" || !called,
    mixed,
    upTo: upTo.toISOString(),
  };
  const body = `@${agent.handle} ${theirs || `(${trigger.kind})`}`;

  // Read, as a person would: the group's ticks turn blue.
  const gateway = gatewayOrNull(deps, account);
  if (gateway && chat.unread > 0) {
    const token = await accountToken(deps, account);
    const unread = await deps.db
      .select({ waId: messages.waId })
      .from(messages)
      .where(and(eq(messages.chatId, chat.id), eq(messages.fromMe, false)))
      .orderBy(desc(messages.at))
      .limit(Math.min(chat.unread, 50));
    await deps.db.update(schema.whatsappChats).set({ unread: 0 }).where(eq(schema.whatsappChats.id, chat.id));
    await gateway.markRead(token, { chat: chat.jid, ids: unread.map((m) => m.waId) }).catch(() => {});
  }

  if (!mixed && requesterMember && deps.relay) {
    await placeInGroupChannel(deps.db, targetOrgId, channelId, { userId: requesterMember });
    // Only members are in the group's turn: the files of this turn go with the message, as the one who asked uploads
    // them, so the run opens each whole (a PDF's every page, the picture itself). A mixed group gets the words alone.
    const attachments: string[] = [];
    for (const row of allowedRows) {
      if (attachments.length >= GROUP_FILES_MAX) break;
      if (row.fromMe || !GROUP_FILE_KINDS.includes(row.kind)) continue;
      if (config.relayedUntil && row.at <= config.relayedUntil) continue;
      const kept = await keepWhatsAppFile(deps, account, row, {
        userId: requesterMember,
        channelId,
        orgId: targetOrgId,
      });
      if (kept && !attachments.includes(kept)) attachments.push(kept);
    }
    const input = { body, origin: "whatsapp" as const, meta: { readOutside: true, whatsappGroup: turn } };
    // A file kept before somewhere this message can't carry it: the turn still goes, with what the files say.
    await (attachments.length > 0
      ? deps
          .relay(requesterMember, targetOrgId, channelId, { ...input, attachments })
          .catch(() => (deps.relay as NonNullable<typeof deps.relay>)(requesterMember, targetOrgId, channelId, input))
      : deps.relay(requesterMember, targetOrgId, channelId, input));
  } else {
    const { message, runs, steered } = await insertMessageWithRuns(
      deps.db,
      {
        orgId: targetOrgId,
        channelId,
        threadId: null,
        author: { type: "app", appId: config.id },
        body,
        origin: "integration",
        meta: {
          app: {
            id: config.id,
            name: `WhatsApp · ${chat.name}`.slice(0, 80),
            color: WHATSAPP_GREEN,
            sender: turn.requester.name,
          },
          readOutside: true,
          whatsappGroup: turn,
        },
      },
      { startRuns: true },
    );
    if (deps.pubsub) await publishMessageCreated(deps.pubsub, messageView(message));
    const answering = [
      ...runs.map((r) => ({ agentId: r.agentId, runId: r.id })),
      ...steered.map((s) => ({ agentId: s.agentId, runId: s.id })),
    ];
    if (answering.length > 0) {
      await publishChannelEvent(deps.pubsub, {
        type: "message.routed",
        channelId,
        messageId: message.id,
        seenBy: [...new Set([...message.mentionedAgentIds, ...answering.map((r) => r.agentId)])],
        pickedBy: answering.map((r) => r.agentId),
        runs: answering,
        strategy: "mention",
      });
    }
    for (const run of runs) {
      await publishChannelEvent(deps.pubsub, {
        type: "agent.thinking",
        channelId,
        threadId: message.threadId,
        agentId: run.agentId,
        runId: run.id,
      });
    }
  }
  await publishWhatsAppChanged(deps, account, { chatId: chat.id });
  return "posted";
}

/** The senders of files not looked at yet whom the group lets in: a look costs, and nobody else's file is read. */
async function fileSendersLetIn(
  deps: Pick<WhatsAppAgentDeps, "db">,
  orgId: string,
  chatId: string,
  config: WhatsAppGroupConfigRow,
): Promise<string[]> {
  const messages = schema.whatsappMessages;
  const rows = await deps.db
    .selectDistinct({ jid: messages.senderJid })
    .from(messages)
    .where(
      and(
        eq(messages.chatId, chatId),
        eq(messages.fromMe, false),
        inArray(messages.kind, ["image", "sticker", "video", "document"]),
        isNull(messages.seen),
      ),
    )
    .limit(50);
  const out: string[] = [];
  for (const { jid } of rows) {
    const member = await resolveGroupSenderMember(deps.db, orgId, { jid });
    if (groupSenderAllowed(config, { member, jid })) out.push(jid);
  }
  return out;
}

/** What a card says in a group: it waits in the app, and nobody gives an approval or a secret by WhatsApp. */
function groupCardLine(meta: unknown): string | null | undefined {
  const m = (meta ?? {}) as Record<string, unknown>;
  if (typeof m.approvalId === "string") {
    return "Isso precisa de uma aprovação da equipe antes de eu seguir. A aprovação é dada no app, não por aqui.";
  }
  if (typeof m.secretRequestId === "string") {
    return "Para seguir, a equipe precisa colocar uma senha ou chave no app. Por segurança, ninguém mande senhas aqui no grupo.";
  }
  if (m.actionCard) return "Isso está esperando a equipe no app. Assim que resolverem, eu continuo.";
  return cardLine(meta);
}

/** The ids of the files on a message (`meta.artifacts`), in order; a connected app's view lives in the app only. */
function filesOf(meta: unknown): string[] {
  const list = (meta as { artifacts?: unknown } | null | undefined)?.artifacts;
  if (!Array.isArray(list)) return [];
  return list.flatMap((f) => {
    const file = f as { id?: unknown; app?: unknown } | null;
    return file && typeof file.id === "string" && file.app !== true ? [file.id] : [];
  });
}

/**
 * An agent spoke in a group's channel: when the run's own trigger came from the group (`meta.whatsappGroup`), its
 * words go back there as the number, through the DLP, with an @ to whoever asked. The line it says before slow work
 * (`say_now`) and its quick acknowledgment stay in the app; so do notes for the agent. Returns how many went.
 */
export async function mirrorGroupAgentReply(
  deps: WhatsAppAgentDeps & { artifacts?: ArtifactDeps },
  message: Pick<
    typeof schema.messages.$inferSelect,
    "id" | "orgId" | "channelId" | "threadId" | "authorType" | "authorAgentId" | "agentRunId" | "body" | "createdAt"
  > &
    Partial<Pick<typeof schema.messages.$inferSelect, "meta">>,
): Promise<number> {
  if (message.authorType !== "agent" || !message.authorAgentId || message.threadId || !message.agentRunId) return 0;
  const meta = (message.meta ?? {}) as Record<string, unknown>;
  if (meta.sayNow || meta.ack || meta.mediaAfter || meta.silent || isAutoMovedWork(meta)) return 0;
  const config = await groupConfigOfChannel(deps.db, message.orgId, message.channelId);
  if (!config) return 0;
  const [run] = await deps.db
    .select({ triggerMessageId: schema.agentRuns.triggerMessageId })
    .from(schema.agentRuns)
    .where(and(eq(schema.agentRuns.orgId, message.orgId), eq(schema.agentRuns.id, message.agentRunId)));
  if (!run) return 0;
  const [asked] = await deps.db
    .select({ meta: schema.messages.meta })
    .from(schema.messages)
    .where(and(eq(schema.messages.orgId, message.orgId), eq(schema.messages.id, run.triggerMessageId)));
  const turn = whatsappGroupMetaOf(asked?.meta as Record<string, unknown> | undefined);
  if (!turn || turn.configId !== config.id || turn.chatId !== config.chatId) return 0;
  const card = groupCardLine(meta);
  if (card === null) return 0;
  const files = card ? [] : filesOf(meta);
  if (!card && !message.body.trim() && files.length === 0) return 0;

  const found = await loadGroup(deps, config.chatId);
  if (!found) return 0;
  const { chat, account } = found;
  const now = deps.now?.() ?? new Date();
  if (!speaks(deps, account, chat, found.config, now)) return 0;
  if (message.authorAgentId !== groupAnswerer(found.config, account)) return 0;
  if (await atGroupCeiling(deps, chat.id, account.id, now)) return 0;

  const shownCards = Array.isArray(meta.cards) ? (meta.cards as AnswerCard[]) : null;
  const words = [card ?? whatsappText(answerCardsAsText(message.body, shownCards)), hiddenInstructionsText(meta)]
    .filter(Boolean)
    .join("\n\n");
  const screened = words
    ? await screenGroupOutbound(deps.db, { ...account, orgId: config.orgId }, chat.id, words, {
        agentId: message.authorAgentId,
      })
    : { text: "" };
  if (screened.text === null) {
    await deps.db
      .update(schema.whatsappChats)
      .set({ needsPerson: true, agentNote: "dlp" })
      .where(eq(schema.whatsappChats.id, chat.id));
    await publishWhatsAppChanged(deps, account, { chatId: chat.id });
    return 0;
  }
  const requester = turn.requester.jid;
  const tag = requester && !requester.endsWith("@lid") ? `@${requester.split("@")[0]} ` : "";
  const said = screened.text ? `${tag}${screened.text}` : "";
  const mentions = tag ? [requester] : [];

  const gateway = gatewayOrNull(deps, account);
  if (!gateway) return 0;
  const token = await accountToken(deps, account);
  const actor = {
    type: "agent" as const,
    agentId: message.authorAgentId,
    channelId: message.channelId,
    runId: message.agentRunId,
  };
  let sent = 0;
  let caption = files.length === 1 && said && said.length <= WHATSAPP_CAPTION_MAX ? said : "";
  if (caption) {
    const out = await sendWhatsAppArtifact(
      deps,
      account,
      chat,
      { artifactId: files[0] as string, actor, caption, orgId: config.orgId },
      { agentId: message.authorAgentId },
    ).catch(() => null);
    if (out) sent++;
    else caption = "";
  }
  const store = async (out: { id: string; at: Date }, text: string) => {
    const stored: WhatsAppMessage = {
      id: out.id,
      chat: bareJid(chat.jid),
      sender: account.jid ?? "",
      senderName: account.pushName,
      fromMe: true,
      group: true,
      groupName: chat.name,
      at: out.at,
      kind: "text",
      text,
      replyTo: null,
      media: null,
      raw: null,
    };
    const kept = await storeWhatsAppMessage(deps.db, account, stored, { agentId: message.authorAgentId });
    if (!kept.fresh) {
      await deps.db
        .update(schema.whatsappMessages)
        .set({ sentByAgentId: message.authorAgentId })
        .where(and(eq(schema.whatsappMessages.accountId, account.id), eq(schema.whatsappMessages.waId, out.id)));
      await deps.db
        .update(schema.whatsappChats)
        .set({ personAt: chat.personAt })
        .where(eq(schema.whatsappChats.id, chat.id));
    }
  };
  const pieces = caption || !said ? [] : whatsappPieces(said);
  for (const [i, text] of pieces.entries()) {
    const out = await inSendTurn(account, chat.jid, () =>
      gateway.sendText(token, { to: chat.jid, text, ...(i === 0 && mentions.length ? { mentions } : {}) }),
    );
    await store(out, text);
    sent++;
  }
  for (const artifactId of caption ? [] : files) {
    const out = await sendWhatsAppArtifact(
      deps,
      account,
      chat,
      { artifactId, actor, orgId: config.orgId },
      { agentId: message.authorAgentId },
    ).catch(() => null);
    if (out) sent++;
  }
  if (sent > 0) {
    // The agent's own words keep the group's conversation going, as anyone's do.
    await deps.db
      .update(schema.whatsappChats)
      .set({ agentSessionUntil: new Date(now.getTime() + WHATSAPP_GROUP_SESSION_MINUTES * 60_000) })
      .where(eq(schema.whatsappChats.id, chat.id));
  }
  await publishWhatsAppChanged(deps, account, { chatId: chat.id });
  return sent;
}

/** The job's handler, as `jobs.ts` wires it. */
export async function groupAutopilotJob(deps: WhatsAppAgentDeps | undefined, payload: Record<string, unknown>) {
  if (!deps) throw new PermanentJobError("no WhatsApp gateway configured");
  return runGroupAutopilot(deps, {
    chatId: String(payload.chatId),
    messageId: String(payload.messageId),
    called: payload.called === true,
  });
}
