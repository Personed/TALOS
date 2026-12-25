import { createHash, timingSafeEqual } from "node:crypto";
import {
  bareJid,
  jidPhone,
  parseMetaCloudToken,
  parseMetaWebhookEvents,
  parseWhatsmeowEvent,
  verifyMetaWebhookSignature,
  type WhatsAppEvent,
  type WhatsAppHistoryChat,
  type WhatsAppMediaTools,
  type WhatsAppMessage,
  whatsappFileMessage,
  whatsappWaveOf,
} from "@talos/adapters";
import { and, asc, type Database, desc, eq, inArray, or, schema, sql } from "@talos/db";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { can, getMembership } from "../organizations";
import { enqueue } from "../outbox";
import { fireRoutineEvent } from "../routines";
import {
  accountToken,
  gatewayOrNull,
  hookHash,
  inSendTurn,
  publishWhatsAppChanged,
  teamDougHere,
  type WhatsAppAccountRow,
  type WhatsAppDeps,
  whatsappFiles,
  whatsappMedia,
} from "./accounts";
import { queueWhoThisIs } from "./ask-member";
import { pickAutoReplyRule } from "./auto-reply";
import {
  groupAnswerer,
  groupConfigOf,
  groupSenderAllowed,
  groupTriggered,
  keepPollVote,
  resolveGroupSenderMember,
  WHATSAPP_GROUP_AUTOPILOT_JOB,
} from "./groups";
import { claimWhatsAppLinkCode } from "./link-me";
import { probeAudioFacts, withAudioMetadata } from "./media";
import {
  handleSharedWorkspaceCommand,
  hasAccountShares,
  resolveSharedGroupOrg,
  resolveSharedMemberOrg,
} from "./shared";
import { hearWhatsAppAudio, type WhatsAppHearDeps } from "./transcribe";

/** What answers by rule and hears voice messages is optional: without it an event is only stored. */
type InboundDeps = Pick<WhatsAppDeps, "db" | "pubsub"> &
  Partial<Pick<WhatsAppHearDeps, "gateway" | "metaGateway" | "keyWrappers" | "speech" | "media" | "files">>;

const AUDIO_ENRICH_MAX_BYTES = 100 * 1024 * 1024;

/**
 * Extracts duration (`seconds`) and 64 loudness bars (`waveform`) from an audio file already on disk and persists
 * them onto the message row when missing. Never overwrites existing waveform or positive duration.
 */
export async function enrichWhatsAppAudioFromPath(
  db: Database,
  row: Pick<typeof schema.whatsappMessages.$inferSelect, "id" | "raw" | "media">,
  tools: WhatsAppMediaTools,
  path: string,
): Promise<boolean> {
  const facts = await probeAudioFacts(tools, path);
  const nextRaw = withAudioMetadata(row.raw as Record<string, unknown> | null, facts);
  const nextSeconds = row.media?.seconds ?? facts.seconds;
  if (nextRaw === row.raw && nextSeconds === (row.media?.seconds ?? null)) return false;
  await db
    .update(schema.whatsappMessages)
    .set({
      ...(nextRaw !== row.raw ? { raw: nextRaw } : {}),
      ...(row.media && nextSeconds !== row.media.seconds ? { media: { ...row.media, seconds: nextSeconds } } : {}),
    })
    .where(eq(schema.whatsappMessages.id, row.id));
  return true;
}

/**
 * Downloads (and caches) an inbound audio message when the provider didn't supply a waveform (e.g. Meta Cloud API),
 * computes its 64-bar waveform and duration via `ffmpeg`, and notifies listeners if updated.
 */
export async function enrichWhatsAppAudio(
  deps: InboundDeps,
  account: WhatsAppAccountRow,
  chatId: string,
  messageId: string,
): Promise<boolean> {
  const tools = whatsappMedia(deps);
  const gateway = gatewayOrNull(deps, account);
  const keyWrappers = deps.keyWrappers;
  if (!tools || !gateway || account.status !== "connected" || !keyWrappers) return false;
  const [row] = await deps.db
    .select({
      id: schema.whatsappMessages.id,
      kind: schema.whatsappMessages.kind,
      raw: schema.whatsappMessages.raw,
      media: schema.whatsappMessages.media,
    })
    .from(schema.whatsappMessages)
    .where(and(eq(schema.whatsappMessages.accountId, account.id), eq(schema.whatsappMessages.id, messageId)));
  if (!row) return false;
  if (row.kind !== "audio") return false;
  if (whatsappWaveOf(row.raw) && row.media?.seconds != null) return false;
  const message = whatsappFileMessage(row.raw);
  if (!message) return false;
  const cached = await whatsappFiles(deps).through(row.id, async () => {
    const file = await gateway.downloadMedia(await accountToken({ keyWrappers }, account), {
      message,
    });
    return file.bytes.byteLength > AUDIO_ENRICH_MAX_BYTES ? null : file.bytes;
  });
  if (!cached) return false;
  const updated = await enrichWhatsAppAudioFromPath(deps.db, row, tools, cached.path);
  if (updated) await publishWhatsAppChanged(deps, account, { chatId });
  return updated;
}

/** The number's agent answers a conversation (`answerWhatsAppChat`). */
export const WHATSAPP_AGENT_JOB = "whatsapp.agent_reply";

/**
 * Whether anyone answers a new message in this conversation: the number's agent, or the Doug for a member of the
 * team when the number has it on (`teamDougHere`, docs/adr/doug-0043-doug-on-whatsapp.md).
 */
async function someoneAnswers(
  db: Database,
  account: Pick<WhatsAppAccountRow, "id" | "orgId" | "agentId" | "agentOn" | "teamDoug">,
  chatId: string,
) {
  if (account.agentId && account.agentOn) return true;
  const [chat] = await db
    .select({ group: schema.whatsappChats.group, memberUserId: schema.whatsappChats.memberUserId })
    .from(schema.whatsappChats)
    .where(eq(schema.whatsappChats.id, chatId));
  if (!chat || chat.group || !chat.memberUserId) return false;
  if (teamDougHere(account, chat)) return true;
  if (await hasAccountShares(db, account.id)) {
    return (await resolveSharedMemberOrg(db, account, chat.memberUserId)) !== null;
  }
  return false;
}
/**
 * The agent waits the number's own time after a message before it reads the conversation (`agent_wait_seconds`):
 * someone who writes three messages in a row gets one answer, and no answer comes back faster than a person could
 * have read. Plus up to this much more, so the wait is never the same twice.
 */
export const WHATSAPP_AGENT_JITTER_MS = 5_000;
/** A message older than this when it arrives (kept by WhatsApp while the number was out) starts no answer. */
export const WHATSAPP_AGENT_FRESH_MS = 10 * 60_000;
export const WHATSAPP_AGENT_ATTEMPTS = 4;
/**
 * In a group the agent speaks only once called (an @ to the number, its name, a reply to one of its messages), and
 * stays in the conversation, without being called again, until the group goes this long without a message
 * (docs/adr/doug-0007-whatsapp-groups.md).
 */
export const WHATSAPP_GROUP_SESSION_MINUTES = 30;

const plain = (text: string) => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");

/** Whether `text` says `name` as a word of its own ("Doug, me ajuda", "valeu doug"), whatever its accents and case. */
export function namesAgent(text: string, name: string) {
  const wanted = plain(name).trim();
  if (wanted.length < 2) return false;
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}])@?${escaped}($|[^\\p{L}\\p{N}])`, "u").test(plain(text));
}

/**
 * Whether a group message calls the number's agent: an @ to the number (by either of its addresses), the agent's
 * name in the words, or a reply to a message this number sent.
 */
async function callsAgent(
  db: Database,
  account: Pick<WhatsAppAccountRow, "id" | "jid" | "lid" | "agentId">,
  message: WhatsAppMessage,
) {
  const ours = [account.jid, account.lid].filter((jid): jid is string => !!jid).map(bareJid);
  if (message.mentions?.some((jid) => ours.includes(bareJid(jid)))) return true;
  if (account.agentId) {
    const [agent] = await db
      .select({ name: schema.agents.name, handle: schema.agents.handle })
      .from(schema.agents)
      .where(eq(schema.agents.id, account.agentId));
    if (agent && (namesAgent(message.text, agent.name) || namesAgent(message.text, agent.handle))) return true;
  }
  if (message.replyTo) {
    const [quoted] = await db
      .select({ fromMe: schema.whatsappMessages.fromMe })
      .from(schema.whatsappMessages)
      .where(and(eq(schema.whatsappMessages.accountId, account.id), eq(schema.whatsappMessages.waId, message.replyTo)));
    if (quoted?.fromMe) return true;
  }
  return false;
}

/** What the list shows for a message without words. */
export function whatsappPreview(message: Pick<WhatsAppMessage, "kind" | "text">) {
  return message.text.slice(0, 200);
}

/** What the number's people keep about a conversation, from rows that turned out to be one: nothing of it is lost. */
function keptByPeople(rows: (typeof schema.whatsappChats.$inferSelect)[]) {
  const first = <T>(of: (row: (typeof rows)[number]) => T | null) => rows.map(of).find((value) => value !== null);
  const pauses = rows.flatMap((row) => (row.pausedUntil ? [row.pausedUntil.getTime()] : []));
  return {
    tags: [...new Set(rows.flatMap((row) => row.tags))],
    notes: [...new Set(rows.map((row) => row.notes.trim()).filter(Boolean))].join("\n\n"),
    checklist: rows.flatMap((row) => row.checklist),
    dossier: first((row) => row.dossier) ?? null,
    kanbanCardId: first((row) => row.kanbanCardId) ?? null,
    pausedUntil: pauses.length > 0 ? new Date(Math.max(...pauses)) : null,
    suggestion: first((row) => row.suggestion) ?? null,
  };
}

/**
 * The conversation an address belongs to, made when it is new. WhatsApp names one person by two addresses, their
 * number and a hidden id (`lid`), and uses either: a conversation is found by both, kept under the number once it is
 * known, and two rows that turn out to be the same person (made before the pair was told) become one, with all
 * their messages. `name` replaces the one kept, or with `keepName` only fills an empty one.
 */
export async function whatsappChatFor(
  db: Database,
  account: Pick<WhatsAppAccountRow, "id" | "orgId">,
  input: { jid: string; lid?: string | null; name: string; group: boolean; keepName?: boolean },
) {
  const chats = schema.whatsappChats;
  const lid = input.lid && input.lid !== input.jid ? input.lid : input.jid.endsWith("@lid") ? input.jid : null;
  const addresses = lid && lid !== input.jid ? [input.jid, lid] : [input.jid];
  const found = await db
    .select()
    .from(chats)
    .where(and(eq(chats.accountId, account.id), or(inArray(chats.jid, addresses), inArray(chats.lid, addresses))))
    .orderBy(asc(chats.createdAt));
  if (found.length === 0) {
    const [made] = await db
      .insert(chats)
      .values({
        orgId: account.orgId,
        accountId: account.id,
        jid: input.jid,
        lid,
        name: input.name,
        group: input.group,
      })
      .onConflictDoUpdate({ target: [chats.accountId, chats.jid], set: { jid: input.jid } })
      .returning({ id: chats.id });
    if (!made) throw new Error("whatsapp chat not stored");
    return made.id;
  }
  // The row under the person's number is the one kept; else the oldest.
  const kept = found.find((row) => !row.jid.endsWith("@lid")) ?? (found[0] as (typeof found)[number]);
  const extra = found.filter((row) => row.id !== kept.id);
  for (const row of extra) {
    await db.update(schema.whatsappMessages).set({ chatId: kept.id }).where(eq(schema.whatsappMessages.chatId, row.id));
    await db.delete(chats).where(eq(chats.id, row.id));
  }
  const name =
    input.name && (!input.keepName || !kept.name) ? input.name : kept.name || extra.find((r) => r.name)?.name;
  const jid = kept.jid.endsWith("@lid") && !input.jid.endsWith("@lid") ? input.jid : kept.jid;
  const set = {
    ...(jid !== kept.jid ? { jid } : {}),
    ...(lid && lid !== kept.lid ? { lid } : {}),
    ...(name && name !== kept.name ? { name } : {}),
    ...(extra.length > 0
      ? {
          unread: kept.unread + extra.reduce((n, row) => n + row.unread, 0),
          agentOff: kept.agentOff || extra.some((row) => row.agentOff),
          ...keptByPeople([kept, ...extra]),
        }
      : {}),
  };
  if (Object.keys(set).length > 0) await db.update(chats).set(set).where(eq(chats.id, kept.id));
  if (extra.length > 0) {
    // What the list shows comes from the joined conversation's own latest message.
    const [latest] = await db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.chatId, kept.id))
      .orderBy(desc(schema.whatsappMessages.at), desc(schema.whatsappMessages.createdAt))
      .limit(1);
    if (latest) {
      await db
        .update(chats)
        .set({
          lastAt: latest.at,
          lastText: latest.body.slice(0, 200),
          lastKind: latest.kind,
          lastFromMe: latest.fromMe,
        })
        .where(eq(chats.id, kept.id));
    }
  }
  return kept.id;
}

/**
 * One message into its conversation: the chat is made on its first message, an event told twice changes nothing.
 * Returns the chat's id, and whether the message was new.
 */
export async function storeWhatsAppMessage(
  db: Database,
  account: Pick<WhatsAppAccountRow, "id" | "orgId">,
  message: WhatsAppMessage,
  by: {
    userId?: string | null;
    agentId?: string | null;
    failure?: { status: "failed" | "uncertain"; errorText: string | null };
  } = {},
) {
  // The other side's name: in a one-to-one chat, what their phone says when they write; a group's, its own.
  const name = message.group ? message.groupName : message.fromMe ? "" : message.senderName;
  const chat = {
    id: await whatsappChatFor(db, account, { jid: message.chat, lid: message.chatLid, name, group: message.group }),
  };
  const inserted = await db
    .insert(schema.whatsappMessages)
    .values({
      orgId: account.orgId,
      accountId: account.id,
      chatId: chat.id,
      waId: message.id,
      fromMe: message.fromMe,
      senderJid: message.sender,
      senderName: message.senderName,
      kind: message.kind,
      body: message.text,
      replyToWaId: message.replyTo,
      media: message.media,
      raw: message.raw,
      status: message.fromMe ? "sent" : "received",
      ...by.failure,
      sentByUserId: by.userId ?? null,
      sentByAgentId: by.agentId ?? null,
      at: message.at,
    })
    .onConflictDoNothing({ target: [schema.whatsappMessages.accountId, schema.whatsappMessages.waId] })
    .returning({ id: schema.whatsappMessages.id });
  const fresh = inserted.length > 0;
  if (fresh) {
    // Only a message later than the one shown moves the list: history told late doesn't.
    await db
      .update(schema.whatsappChats)
      .set({
        lastAt: message.at,
        lastText: whatsappPreview(message),
        lastKind: message.kind,
        lastFromMe: message.fromMe,
      })
      .where(
        and(
          eq(schema.whatsappChats.id, chat.id),
          sql`(${schema.whatsappChats.lastAt} is null or ${schema.whatsappChats.lastAt} <= ${message.at.toISOString()}::timestamptz)`,
        ),
      );
    if (!message.fromMe) {
      await db
        .update(schema.whatsappChats)
        .set({ unread: sql`${schema.whatsappChats.unread} + 1` })
        .where(eq(schema.whatsappChats.id, chat.id));
    }
  }
  return { chatId: chat.id, fresh, messageId: inserted[0]?.id ?? null };
}

/** Messages written in one statement: a piece of history carries thousands. */
const HISTORY_BATCH = 500;

/**
 * A piece of the number's history into its conversations: what the phone had before it was linked here, or older
 * messages someone asked for. Nothing in it is new to anyone, so it counts as read, starts no answer from the
 * agent and moves a conversation in the list only when it is later than what the list shows. A message already
 * here stays as it is. Returns how many messages were new.
 */
export async function storeWhatsAppHistory(
  db: Database,
  account: Pick<WhatsAppAccountRow, "id" | "orgId" | "jid" | "pushName">,
  chats: WhatsAppHistoryChat[],
  names: { jid: string; name: string }[] = [],
) {
  const nameOf = new Map(names.map((entry) => [entry.jid, entry.name]));
  let added = 0;
  for (const history of chats) {
    const group = history.jid.endsWith("@g.us");
    const name = history.name || nameOf.get(history.jid) || "";
    const chat = {
      id: await whatsappChatFor(db, account, { jid: history.jid, lid: history.lid, name, group, keepName: true }),
    };
    for (let from = 0; from < history.messages.length; from += HISTORY_BATCH) {
      const rows = await db
        .insert(schema.whatsappMessages)
        .values(
          history.messages.slice(from, from + HISTORY_BATCH).map((message) => ({
            orgId: account.orgId,
            accountId: account.id,
            chatId: chat.id,
            waId: message.id,
            fromMe: message.fromMe,
            senderJid: message.fromMe ? (account.jid ?? "") : message.sender,
            senderName: message.fromMe ? account.pushName : message.senderName,
            kind: message.kind,
            body: message.text,
            replyToWaId: message.replyTo,
            media: message.media,
            raw: message.raw,
            status: message.status,
            at: message.at,
          })),
        )
        .onConflictDoNothing({ target: [schema.whatsappMessages.accountId, schema.whatsappMessages.waId] })
        .returning({ id: schema.whatsappMessages.id });
      added += rows.length;
    }
    const latest = history.messages.reduce<(typeof history.messages)[number] | null>(
      (best, message) => (!best || message.at > best.at ? message : best),
      null,
    );
    if (!latest) continue;
    await db
      .update(schema.whatsappChats)
      .set({
        lastAt: latest.at,
        lastText: whatsappPreview(latest),
        lastKind: latest.kind,
        lastFromMe: latest.fromMe,
      })
      .where(
        and(
          eq(schema.whatsappChats.id, chat.id),
          sql`(${schema.whatsappChats.lastAt} is null or ${schema.whatsappChats.lastAt} < ${latest.at.toISOString()}::timestamptz)`,
        ),
      );
  }
  // People's own names, for the conversations that have none yet.
  for (const [jid, name] of nameOf) {
    await db
      .update(schema.whatsappChats)
      .set({ name })
      .where(
        and(
          eq(schema.whatsappChats.accountId, account.id),
          eq(schema.whatsappChats.jid, jid),
          eq(schema.whatsappChats.name, ""),
        ),
      );
  }
  return added;
}

/**
 * One person's reaction on a message of this number (`waId`: WhatsApp's id), kept as WhatsApp keeps it: one emoji per
 * person, an empty one taking theirs back. Answers the conversation it changed; null when the message isn't here.
 */
export async function setWhatsAppReaction(
  db: InboundDeps["db"],
  accountId: string,
  waId: string,
  who: string,
  emoji: string,
): Promise<string | null> {
  const messages = schema.whatsappMessages;
  const [row] = await db
    .select({ id: messages.id, chatId: messages.chatId, reactions: messages.reactions })
    .from(messages)
    .where(and(eq(messages.accountId, accountId), eq(messages.waId, waId)));
  if (!row) return null;
  const next = { ...(row.reactions ?? {}) };
  const said = emoji.trim().slice(0, 16);
  if (said) next[who] = said;
  else delete next[who];
  await db
    .update(messages)
    .set({ reactions: Object.keys(next).length > 0 ? next : null })
    .where(eq(messages.id, row.id));
  return row.chatId;
}

/**
 * The most a conversation is answered by rule in a day: a keyword has no cooldown, so another machine's automatic
 * answer holding one would otherwise be answered forever, and a number that does that gets blocked.
 */
export const WHATSAPP_RULES_PER_CHAT = 30;

/** When each conversation's away message is on its way: a second message meanwhile gets no second one. */
const awaySending = new Map<string, number>();

/**
 * What the number answers by rule (`auto-reply.ts`) to one message a contact just sent: the rule that answered, `held`
 * when none did and the number's agent is not to answer either (`aiFallback` off), or null. Never in a group, never
 * to a member of the workspace (they talk with the agent itself), never where a person took the conversation.
 */
async function answerByRule(
  deps: InboundDeps,
  account: WhatsAppAccountRow,
  chatId: string,
  message: WhatsAppMessage,
): Promise<"keyword" | "away" | "welcome" | "held" | null> {
  const { db } = deps;
  const config = account.autoReply;
  if (!config?.enabled) return null;
  const [chat] = await db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.id, chatId));
  if (!chat || chat.group || chat.memberUserId) return null;
  const otherwise = config.aiFallback === false ? "held" : null;
  const now = Date.now();
  const paused =
    chat.agentOff ||
    chat.needsPerson ||
    (chat.pausedUntil !== null && chat.pausedUntil.getTime() > now) ||
    (chat.personAt !== null && now - chat.personAt.getTime() < account.agentQuietMinutes * 60_000);
  const gateway = gatewayOrNull(deps, account);
  if (paused || !gateway || !deps.keyWrappers) return otherwise;
  const messages = schema.whatsappMessages;
  const [[received], [away], [ruled]] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(messages)
      .where(and(eq(messages.chatId, chatId), eq(messages.fromMe, false))),
    db
      .select({ at: messages.at })
      .from(messages)
      .where(and(eq(messages.chatId, chatId), sql`${messages.raw}->>'_autoRule' = 'away'`))
      .orderBy(desc(messages.at))
      .limit(1),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(messages)
      .where(
        and(
          eq(messages.chatId, chatId),
          sql`${messages.raw} ? '_autoRule'`,
          sql`${messages.at} > ${new Date(now - 24 * 3600_000).toISOString()}::timestamptz`,
        ),
      ),
  ]);
  if ((ruled?.n ?? 0) >= WHATSAPP_RULES_PER_CHAT) return otherwise;
  const lastAwayAt = Math.max(away?.at.getTime() ?? 0, awaySending.get(chatId) ?? 0);
  const rule = pickAutoReplyRule({
    config,
    text: message.text,
    contactName: chat.name,
    isNew: (received?.n ?? 0) <= 1,
    lastAwayAt: lastAwayAt || null,
  });
  if (!rule) return otherwise;
  if (rule.kind === "away") awaySending.set(chatId, now);
  try {
    const token = await accountToken({ keyWrappers: deps.keyWrappers }, account);
    const sent = await inSendTurn(account, chat.jid, () => gateway.sendText(token, { to: chat.jid, text: rule.text }));
    const raw = { _autoRule: rule.kind };
    const stored = await storeWhatsAppMessage(db, account, {
      id: sent.id,
      chat: bareJid(chat.jid),
      sender: account.jid ?? "",
      senderName: account.pushName,
      fromMe: true,
      group: false,
      groupName: "",
      at: sent.at,
      kind: "text",
      text: rule.text,
      replyTo: null,
      media: null,
      raw,
    });
    if (!stored.fresh) {
      // The gateway's own event for it came first and read as a person writing from the phone.
      await db
        .update(messages)
        .set({ raw })
        .where(and(eq(messages.accountId, account.id), eq(messages.waId, sent.id)));
      await db.update(schema.whatsappChats).set({ personAt: chat.personAt }).where(eq(schema.whatsappChats.id, chatId));
    }
    return rule.kind;
  } catch {
    // It didn't leave: whoever else answers here does, and the event is stored all the same.
    return otherwise;
  } finally {
    if (rule.kind === "away") awaySending.delete(chatId);
  }
}

async function apply(deps: InboundDeps, account: WhatsAppAccountRow, event: WhatsAppEvent) {
  const { db } = deps;
  const accounts = schema.whatsappAccounts;
  switch (event.kind) {
    case "qr": {
      // A code that arrives for a connected number is a stale event: the session it would replace is the live one.
      if (account.status === "connected") return null;
      await db
        .update(accounts)
        .set({ status: "qr", qrImage: event.image, qrAt: new Date() })
        .where(eq(accounts.id, account.id));
      return {};
    }
    case "connected": {
      await db
        .update(accounts)
        .set({
          status: "connected",
          jid: event.jid,
          phone: jidPhone(event.jid),
          pushName: event.name || account.pushName,
          qrImage: null,
          qrAt: null,
          lastError: null,
        })
        .where(eq(accounts.id, account.id));
      return {};
    }
    case "disconnected": {
      // A QR code nobody read in time ends as "disconnected" so the UI can offer a new code instead of waiting forever.
      const status =
        event.reason === "logged_out"
          ? "logged_out"
          : event.reason === "dropped" || event.reason === "qr_timeout"
            ? "disconnected"
            : "pending";
      // A code nobody read ends a session that never was: a connected number isn't touched by it.
      if (event.reason === "qr_timeout" && account.status === "connected") return null;
      await db.update(accounts).set({ status, qrImage: null, qrAt: null }).where(eq(accounts.id, account.id));
      return {};
    }
    case "message": {
      // A reaction changes another message: kept on it, by who reacted (an empty one takes theirs back).
      if (event.message.kind === "reaction") {
        const target = event.message.replyTo;
        if (!target) return null;
        const who = event.message.fromMe ? "me" : bareJid(event.message.sender) || bareJid(event.message.chat);
        const changed = await setWhatsAppReaction(db, account.id, target, who, event.message.text);
        if (!changed) return null;
        return { chatId: changed };
      }
      // A vote changes its poll the same way: kept on it by who voted (docs/adr/doug-0161-whatsapp-group-autopilot.md).
      if (event.message.kind === "poll_vote") {
        const vote = event.message.pollVote;
        if (!vote) return null;
        const voter = event.message.fromMe ? "me" : bareJid(event.message.sender) || bareJid(event.message.chat);
        const changed = await keepPollVote(db, account.id, { pollId: vote.pollId, voter, selected: vote.selected });
        return changed ? { chatId: changed } : null;
      }
      // Status updates ("stories") and channels aren't conversations.
      if (event.message.chat.endsWith("@broadcast") || event.message.chat.endsWith("@newsletter")) return null;
      // What this number sends in a group tells its hidden id there (also the agent's own messages, stored before
      // their event comes back): mentions may name it by that.
      const sender = bareJid(event.message.sender);
      if (event.message.group && event.message.fromMe && sender.endsWith("@lid") && sender !== account.lid) {
        await db.update(accounts).set({ lid: sender }).where(eq(accounts.id, account.id));
      }
      const stored = await storeWhatsAppMessage(db, account, event.message);
      if (!stored.fresh) return null;
      if (!event.message.fromMe && stored.messageId) {
        await fireRoutineEvent(
          { db },
          account.orgId,
          "whatsapp.message_received",
          {
            summary: `New WhatsApp message on "${account.label}" (chat ${stored.chatId}, message ${stored.messageId})`,
            accountId: account.id,
            accountLabel: account.label,
            chatId: stored.chatId,
            messageId: stored.messageId,
            group: event.message.group,
          },
          {
            dedupeKey: `whatsapp.message_received:${stored.messageId}`,
            visibleTo: async (userId) => {
              if (account.people.includes(userId)) return true;
              const m = await getMembership(db, userId, account.orgId);
              return Boolean(m && can(m, "manage_connectors"));
            },
          },
        ).catch(() => 0);
      }
      const fresh = Date.now() - event.message.at.getTime() < WHATSAPP_AGENT_FRESH_MS;
      if (event.message.fromMe) {
        // Written on the phone itself (what the app or the agent sends is stored before its event arrives, or
        // put right after): a person took the conversation, so the agent stays quiet there for a while.
        await db
          .update(schema.whatsappChats)
          .set({ personAt: event.message.at, needsPerson: false, agentNote: "", suggestion: null })
          .where(eq(schema.whatsappChats.id, stored.chatId));
        return { chatId: stored.chatId };
      }
      // A person's code from the app says this WhatsApp is theirs (`whatsapp/link-me.ts`): linked and answered, it
      // goes to nobody else.
      if (
        !event.message.group &&
        fresh &&
        event.message.text &&
        (await claimWhatsAppLinkCode(deps, account, stored.chatId, event.message.text))
      ) {
        return { chatId: stored.chatId };
      }
      // On a shared Doug number (`doug-0172`), `/ws` switches the active workspace in 1:1 DM or binds a group.
      if (
        fresh &&
        event.message.text &&
        (await handleSharedWorkspaceCommand(deps, account, stored.chatId, event.message.sender, event.message.text))
      ) {
        return { chatId: stored.chatId };
      }
      let answers = !event.message.group;
      // A group with its own settings decides by them (docs/adr/doug-0161-whatsapp-group-autopilot.md); on a shared
      // number, a group bound to another workspace runs under that workspace (`doug-0172`).
      const groupOrgId = event.message.group ? await resolveSharedGroupOrg(db, account, stored.chatId) : account.orgId;
      const rawGroupConfig = event.message.group ? await groupConfigOf(db, stored.chatId) : null;
      const groupConfig = rawGroupConfig && rawGroupConfig.orgId === groupOrgId ? rawGroupConfig : null;
      let groupJob: { kind: string; payload: Record<string, unknown> } | null = null;
      if (groupConfig) {
        answers = false;
        const answerer = groupAnswerer(groupConfig, account);
        const [chat] = await db
          .select({ until: schema.whatsappChats.agentSessionUntil })
          .from(schema.whatsappChats)
          .where(eq(schema.whatsappChats.id, stored.chatId));
        const open = !!chat?.until && chat.until.getTime() > event.message.at.getTime();
        const live = groupConfig.autopilotMode !== "off" && !!answerer && !event.message.fromMe && fresh;
        const called = live ? await callsAgent(db, { ...account, agentId: answerer }, event.message) : false;
        if (called || (open && groupConfig.triggerMode !== "mention")) {
          await db
            .update(schema.whatsappChats)
            .set({
              agentSessionUntil: new Date(event.message.at.getTime() + WHATSAPP_GROUP_SESSION_MINUTES * 60_000),
            })
            .where(eq(schema.whatsappChats.id, stored.chatId));
        }
        if (live && groupTriggered(groupConfig.triggerMode, { called, sessionOpen: open })) {
          // Who wrote is checked by code, never by the name their phone gives (`resolveGroupSenderMember`).
          const member = await resolveGroupSenderMember(db, groupOrgId, { jid: event.message.sender }, account.id);
          if (groupSenderAllowed(groupConfig, { member, jid: event.message.sender })) {
            answers = true;
            groupJob =
              groupConfig.autopilotMode === "autopilot"
                ? { kind: WHATSAPP_GROUP_AUTOPILOT_JOB, payload: { called } }
                : { kind: WHATSAPP_AGENT_JOB, payload: {} };
          }
        }
      } else if (event.message.group) {
        // Any message keeps an open conversation going; a call opens one. Past it, the agent waits to be called.
        const [chat] = await db
          .select({ until: schema.whatsappChats.agentSessionUntil })
          .from(schema.whatsappChats)
          .where(eq(schema.whatsappChats.id, stored.chatId));
        const open = !!chat?.until && chat.until.getTime() > event.message.at.getTime();
        const called =
          !event.message.fromMe && fresh && account.agentId && account.agentOn
            ? await callsAgent(db, account, event.message)
            : false;
        if (open || called) {
          await db
            .update(schema.whatsappChats)
            .set({
              agentSessionUntil: new Date(event.message.at.getTime() + WHATSAPP_GROUP_SESSION_MINUTES * 60_000),
            })
            .where(eq(schema.whatsappChats.id, stored.chatId));
        }
        answers = open || called;
      }
      // A contact nobody marked, writing for the first time: is it one of the number's people? (`ask-member.ts`)
      if (!event.message.group && fresh) await queueWhoThisIs(db, account, stored.chatId);
      if (
        account.provider === "meta" &&
        event.message.kind === "audio" &&
        stored.messageId &&
        !whatsappWaveOf(event.message.raw) &&
        deps.keyWrappers &&
        whatsappMedia(deps)
      ) {
        // Compute Meta's missing 64-bar waveform & duration in the background and warm the disk cache for playback.
        void enrichWhatsAppAudio(deps, account, stored.chatId, stored.messageId).catch(() => false);
      }
      if (
        account.autoReply?.alwaysTranscribe &&
        event.message.kind === "audio" &&
        !event.message.text &&
        deps.speech &&
        deps.keyWrappers
      ) {
        // Beside the event, which is not kept waiting for it.
        const hear = { ...deps, gateway: deps.gateway ?? null, keyWrappers: deps.keyWrappers, hookBase: "" };
        void hearWhatsAppAudio(hear, account, { id: stored.chatId })
          .then((heard) => (heard > 0 ? publishWhatsAppChanged(deps, account, { chatId: stored.chatId }) : undefined))
          .catch(() => 0);
      }
      const rule =
        fresh && !event.message.group ? await answerByRule(deps, account, stored.chatId, event.message) : null;
      // A welcome is no answer to what they wrote: the agent still gives one, where it may.
      const agentMay = rule === null || (rule === "welcome" && account.autoReply?.aiFallback !== false);
      if (stored.messageId && groupJob) {
        await enqueue(db, {
          orgId: groupOrgId,
          kind: groupJob.kind,
          payload: { chatId: stored.chatId, messageId: stored.messageId, ...groupJob.payload },
          dedupeKey: `${groupJob.kind}:${stored.messageId}`,
          runAt: new Date(
            Date.now() +
              account.agentWaitSeconds * 1000 +
              Math.floor(Math.random() * Math.min(WHATSAPP_AGENT_JITTER_MS, account.agentWaitSeconds * 500)),
          ),
          maxAttempts: WHATSAPP_AGENT_ATTEMPTS,
        });
      } else if (
        !groupConfig &&
        stored.messageId &&
        answers &&
        fresh &&
        agentMay &&
        (await someoneAnswers(db, account, stored.chatId))
      ) {
        let jobOrgId = account.orgId;
        if (!event.message.group) {
          const [chatRow] = await db
            .select({ memberUserId: schema.whatsappChats.memberUserId })
            .from(schema.whatsappChats)
            .where(eq(schema.whatsappChats.id, stored.chatId));
          if (chatRow?.memberUserId) {
            jobOrgId = (await resolveSharedMemberOrg(db, account, chatRow.memberUserId)) ?? account.orgId;
          }
        }
        await enqueue(db, {
          orgId: jobOrgId,
          kind: WHATSAPP_AGENT_JOB,
          payload: { chatId: stored.chatId, messageId: stored.messageId },
          dedupeKey: `whatsapp.agent:${stored.messageId}`,
          // The number's own wait, never the same twice: a little more, up to half of it again.
          runAt: new Date(
            Date.now() +
              account.agentWaitSeconds * 1000 +
              Math.floor(Math.random() * Math.min(WHATSAPP_AGENT_JITTER_MS, account.agentWaitSeconds * 500)),
          ),
          maxAttempts: WHATSAPP_AGENT_ATTEMPTS,
        });
      }
      return { chatId: stored.chatId };
    }
    case "history": {
      const added = await storeWhatsAppHistory(db, account, event.chats, event.names);
      return added > 0 || event.names.length > 0 ? {} : null;
    }
    case "read_self": {
      // Read on the phone: read here too, without telling WhatsApp again.
      const changed = await db
        .update(schema.whatsappChats)
        .set({ unread: 0 })
        .where(
          and(
            eq(schema.whatsappChats.accountId, account.id),
            or(eq(schema.whatsappChats.jid, event.chat), eq(schema.whatsappChats.lid, event.chat)),
            sql`${schema.whatsappChats.unread} > 0`,
          ),
        )
        .returning({ id: schema.whatsappChats.id });
      return changed[0] ? { chatId: changed[0].id } : null;
    }
    case "revoked":
    case "edited": {
      // Its words go (or change) and the row stays: the conversation still says something was there.
      const set =
        event.kind === "revoked"
          ? { kind: "deleted", body: "", media: null, raw: null, replyToWaId: null }
          : { body: event.text };
      const [changed] = await db
        .update(schema.whatsappMessages)
        .set(set)
        .where(and(eq(schema.whatsappMessages.accountId, account.id), eq(schema.whatsappMessages.waId, event.id)))
        .returning({ chatId: schema.whatsappMessages.chatId, at: schema.whatsappMessages.at });
      if (!changed) return null;
      // The list's line follows when it was the conversation's latest message.
      await db
        .update(schema.whatsappChats)
        .set(event.kind === "revoked" ? { lastText: "", lastKind: "deleted" } : { lastText: event.text.slice(0, 200) })
        .where(and(eq(schema.whatsappChats.id, changed.chatId), eq(schema.whatsappChats.lastAt, changed.at)));
      return { chatId: changed.chatId };
    }
    case "receipt": {
      // Delivered never takes back a read, and a message that reached them never turns out not to have left.
      const from = event.state === "read" ? ["sent", "delivered"] : ["sent"];
      const changed = await db
        .update(schema.whatsappMessages)
        .set({ status: event.state, ...(event.state === "failed" ? { errorText: event.error || null } : {}) })
        .where(
          and(
            eq(schema.whatsappMessages.accountId, account.id),
            eq(schema.whatsappMessages.fromMe, true),
            inArray(schema.whatsappMessages.waId, event.ids),
            inArray(schema.whatsappMessages.status, from as ("sent" | "delivered")[]),
          ),
        )
        .returning({ chatId: schema.whatsappMessages.chatId });
      return changed[0] ? { chatId: changed[0].chatId } : null;
    }
  }
}

/** Whether a number of this kind listens at this address: asked before an event's body is read. */
export async function whatsappHookKnown(
  deps: Pick<InboundDeps, "db">,
  secret: string,
  provider: WhatsAppAccountRow["provider"] = "evolution",
) {
  const [account] = await deps.db
    .select({ id: schema.whatsappAccounts.id })
    .from(schema.whatsappAccounts)
    .where(and(eq(schema.whatsappAccounts.hookHash, hookHash(secret)), eq(schema.whatsappAccounts.provider, provider)));
  return account !== undefined;
}

/** Applies one event whose account has already been authenticated. */
async function handleAccountEvent(deps: InboundDeps, account: WhatsAppAccountRow, payload: unknown) {
  const event = parseWhatsmeowEvent(payload);
  if (!event) return { kind: "ignored" as const };
  if (event.instanceId !== account.instanceId) throw new NotFoundError("No WhatsApp number listens at this address");
  const changed = await apply(deps, account, event);
  if (changed) await publishWhatsAppChanged(deps, account, changed);
  return { kind: event.kind };
}

/** Test/helper form for a caller already holding the instance token; the HTTP route reads it from the envelope. */
export async function handleWhatsAppEvent(deps: InboundDeps, instanceToken: string, payload: unknown) {
  const root =
    payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
  return handleTrustedWhatsAppEvent(deps, { ...root, instanceToken });
}

/**
 * One event at the fixed whatsmeow webhook address. The shared secret is the instance token already inside the
 * gateway's event envelope: unlike the legacy per-number URL secret, it never appears in the request path that edge
 * request analytics can show. The token is compared before the event is applied; a Meta number never uses this route.
 */
export async function handleTrustedWhatsAppEvent(deps: InboundDeps, payload: unknown) {
  const root =
    payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
  const instanceId = typeof root.instanceId === "string" ? root.instanceId : "";
  const instanceToken = typeof root.instanceToken === "string" ? root.instanceToken : "";
  if (!instanceId || !instanceToken || !deps.keyWrappers)
    throw new NotFoundError("No WhatsApp number listens at this address");
  const [account] = await deps.db
    .select()
    .from(schema.whatsappAccounts)
    .where(eq(schema.whatsappAccounts.instanceId, instanceId));
  if (!account || account.provider === "meta") throw new NotFoundError("No WhatsApp number listens at this address");
  const expected = await accountToken({ keyWrappers: deps.keyWrappers }, account);
  const givenBytes = Buffer.from(instanceToken);
  const expectedBytes = Buffer.from(expected);
  if (givenBytes.length !== expectedBytes.length || !timingSafeEqual(givenBytes, expectedBytes)) {
    throw new NotFoundError("No WhatsApp number listens at this address");
  }
  return handleAccountEvent(deps, account, payload);
}

/** The Meta number listening at this address, and what Meta's console gave for it. */
async function metaNumber(deps: InboundDeps, secret: string) {
  const [account] = await deps.db
    .select()
    .from(schema.whatsappAccounts)
    .where(eq(schema.whatsappAccounts.hookHash, hookHash(secret)));
  if (account?.provider !== "meta" || !deps.keyWrappers) {
    throw new NotFoundError("No WhatsApp number listens at this address");
  }
  const token = await accountToken({ keyWrappers: deps.keyWrappers }, account);
  return { account, credentials: parseMetaCloudToken(token) };
}

const digest = (text: string) => createHash("sha256").update(text).digest();

/** Meta asking whether this address is the number's: the challenge it wants back, or a refusal. */
export async function verifyMetaWhatsAppWebhook(
  deps: InboundDeps,
  secret: string,
  query: { mode?: string; verifyToken?: string; challenge?: string },
): Promise<string> {
  const { credentials } = await metaNumber(deps, secret);
  const wanted = credentials.verifyToken;
  if (
    query.mode !== "subscribe" ||
    !wanted ||
    !query.verifyToken ||
    !query.challenge ||
    !timingSafeEqual(digest(query.verifyToken), digest(wanted))
  ) {
    throw new ForbiddenError("The verify token doesn't match");
  }
  return query.challenge;
}

/** Only what Meta tells of this number: one app's webhook may carry every number of a business. */
function ofThisNumber(payload: unknown, phoneNumberId: string): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ValidationError("Not a WhatsApp event");
  }
  type Change = { value?: { metadata?: { phone_number_id?: unknown } } } | null;
  const entries = (payload as { entry?: unknown }).entry;
  return {
    ...payload,
    entry: (Array.isArray(entries) ? entries : []).map((entry: { changes?: unknown } | null) => ({
      ...entry,
      changes: (Array.isArray(entry?.changes) ? (entry.changes as Change[]) : []).filter((change) => {
        const told = change?.value?.metadata?.phone_number_id;
        return told === undefined || told === phoneNumberId;
      }),
    })),
  };
}

/**
 * The number's own digits as Meta tells them with every event (`metadata.display_phone_number`): Meta's console gives
 * only an id, and the digits are what a person reads and what the portal's notices find the sending number by
 * (`PORTAL_WHATSAPP_FROM`). Null when this event doesn't say.
 */
function metaPhoneOf(payload: unknown, phoneNumberId: string): string | null {
  type Told = { changes?: { value?: { metadata?: { phone_number_id?: unknown; display_phone_number?: unknown } } }[] };
  const entries = (payload as { entry?: (Told | null)[] }).entry ?? [];
  for (const entry of entries) {
    for (const change of entry?.changes ?? []) {
      const metadata = change?.value?.metadata;
      if (metadata?.phone_number_id !== phoneNumberId || typeof metadata.display_phone_number !== "string") continue;
      const digits = metadata.display_phone_number.replace(/\D/g, "");
      if (digits.length >= 8 && digits.length <= 15) return digits;
    }
  }
  return null;
}

/**
 * What Meta posted to `/api/webhooks/whatsapp-meta/{secret}`. The secret in the address says which number; with its app
 * secret kept, the body must also carry Meta's signature (`ForbiddenError`). Told twice, it changes nothing.
 */
export async function handleMetaWhatsAppWebhook(
  deps: InboundDeps,
  secret: string,
  rawBody: string | Uint8Array,
  signatureHeader: string | undefined,
): Promise<{ events: number }> {
  const { account, credentials } = await metaNumber(deps, secret);
  if (credentials.appSecret && !verifyMetaWebhookSignature(rawBody, signatureHeader, credentials.appSecret)) {
    throw new ForbiddenError("The signature doesn't match");
  }
  const payload: unknown = JSON.parse(typeof rawBody === "string" ? rawBody : new TextDecoder().decode(rawBody));
  const ours = ofThisNumber(payload, account.instanceId);
  const phone = metaPhoneOf(ours, account.instanceId);
  if (phone && phone !== account.phone) {
    await deps.db.update(schema.whatsappAccounts).set({ phone }).where(eq(schema.whatsappAccounts.id, account.id));
    await publishWhatsAppChanged(deps, account);
  }
  const events = parseMetaWebhookEvents(ours, account.instanceId);
  for (const event of events) {
    const changed = await apply(deps, account, event);
    if (changed) await publishWhatsAppChanged(deps, account, changed);
  }
  return { events: events.length };
}
