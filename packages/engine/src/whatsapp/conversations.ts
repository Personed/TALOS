import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bareJid,
  isGroupJid,
  isVoiceOutId,
  VOICE_OUT_MAX_CHARS,
  WhatsAppGatewayError,
  type WhatsAppMessage,
  whatsappFileMessage,
  whatsappMediaOf,
  whatsappWaveOf,
} from "@talos/adapters";
import { and, asc, desc, eq, inArray, lt, or, schema, sql } from "@talos/db";
import type { ArtifactDeps } from "../artifacts";
import { sniffImage } from "../avatars";
import { ConflictError, NotFoundError, ValidationError } from "../errors";
import { createCard } from "../kanban";
import { resolveWhatsAppNeedsPerson } from "../notification-producers";
import {
  accountToken,
  gatewayForAccount,
  gatewayOrNull,
  inSendTurn,
  publishWhatsAppChanged,
  requireWhatsAppAccountForOrg,
  requireWhatsAppUse,
  type WhatsAppAccountRow,
  type WhatsAppDeps,
  whatsappFiles,
  whatsappMedia,
} from "./accounts";
import { cleanWhatsAppDossier, type WhatsAppAgentState, whatsappAgentState } from "./agent";
import { sendWhatsAppArtifact } from "./files";
import { enrichWhatsAppAudioFromPath, setWhatsAppReaction, storeWhatsAppMessage } from "./inbound";
import {
  bareType,
  completeAudioRaw,
  META_DOCUMENT_MAX_BYTES,
  planWhatsAppSend,
  prepareWhatsAppFile,
  renamed,
  sentMedia,
  WHATSAPP_SEND_FILE_MAX_BYTES,
} from "./media";
import { buildPixPayload, formatPixWhatsAppMessage } from "./pix";
import { resolveSharedGroupOrg } from "./shared";
import { sendVoiceNote } from "./voice-notes";

export const WHATSAPP_PAGE = 50;
export const WHATSAPP_PAGE_MAX = 100;
/** WhatsApp's own limit for a text. */
export const WHATSAPP_TEXT_MAX = 4096;

/** The inbound message a reviewed draft must still answer. */
export function latestWhatsAppInboundSource(db: WhatsAppDeps["db"], accountId: string, chatId: string) {
  const m = schema.whatsappMessages;
  return db
    .select({
      id: m.id,
      digest: sql<string | null>`case when ${m.kind} <> 'deleted' then
        encode(sha256(convert_to(${m.kind} || ':' || ${m.body}, 'UTF8')), 'hex') end`.as("source_digest"),
    })
    .from(m)
    .where(and(eq(m.accountId, accountId), eq(m.chatId, chatId), eq(m.fromMe, false)))
    .orderBy(desc(m.at), desc(m.createdAt), desc(m.id))
    .limit(1);
}
/** Read receipts sent when a chat is opened: the latest ones are what the other side's ticks follow. */
const READ_BATCH = 50;

type ChatRow = typeof schema.whatsappChats.$inferSelect;
type MessageRow = typeof schema.whatsappMessages.$inferSelect;

export interface WhatsAppChatView {
  id: string;
  /** The other person's digits; null for a group or a hidden number. */
  phone: string | null;
  /** Outside text; empty until WhatsApp tells one. */
  name: string;
  group: boolean;
  lastAt: string | null;
  lastText: string;
  lastKind: string;
  lastFromMe: boolean;
  /** While the latest message is ours: how far it got (the list's ticks); null for theirs. */
  lastStatus: MessageRow["status"] | null;
  unread: number;
  /** Where the number's agent stands here (`whatsappAgentState`); null: no agent answers this conversation. */
  agent: WhatsAppAgentState;
  /** While `agent` is `quiet`: when it answers again. */
  agentQuietUntil: string | null;
  /** While `agent` is `person`: why it left, in its own words, or `limit` / `failed`. */
  agentNote: string;
  /** Its profile photo may be loaded (`whatsappChatPhoto`); false: it has none we know of, so draw its initials. */
  photo: boolean;
  /** Who the contact is (`whatsapp/contacts.ts`): a member of the workspace (their user id), or a portal client. */
  member: string | null;
  client: string | null;
  /** Linked internal CRM contact id (doug-0088), if any. */
  crmContactId: string | null;
  /** What the number's people keep about it; the contact never sees any of it. */
  tags: string[];
  notes: string;
  checklist: schema.WhatsAppChatChecklistItem[];
  dossier: schema.WhatsAppChatDossier | null;
  kanbanCardId: string | null;
  /** Nothing answers on its own here until then. */
  pausedUntil: string | null;
  /** The latest message is the contact's. */
  awaitingReply: boolean;
  /** Waits for a person (the `needs_person` filter and count), whatever the agent's state is now. */
  needsPerson: boolean;
  /** Reply prepared by an agent inside the conversation for a person to review and click to send. */
  suggestion: schema.WhatsAppChatSuggestion | null;
  /** For a group on a shared Doug number: which workspace currently owns this group (`doug-0172`). */
  workspaceOrgId?: string | null;
  workspaceName?: string | null;
}

export interface WhatsAppPixView {
  brCode: string;
  amount: number;
  description: string;
  txid: string;
  key: string;
}

export interface WhatsAppMessageView {
  id: string;
  chatId: string;
  fromMe: boolean;
  /** In a group, who wrote it (outside text). */
  senderName: string;
  senderPhone: string | null;
  kind: string;
  /** Outside text. */
  body: string;
  /** The message this one answers, by this API's id; null when it isn't here. */
  replyToId: string | null;
  media: MessageRow["media"];
  /** A voice message's bars as WhatsApp draws them, each 0 to 100 (`whatsappWaveOf`); null for anything else. */
  wave: number[] | null;
  /** Its file can be asked for (`whatsappMessageFile`): it arrived with one and we kept what fetches it. */
  file: boolean;
  status: MessageRow["status"];
  /** While `failed`: why it didn't leave, as the provider told it. */
  errorText?: string | null;
  /** The rule that wrote it (`auto-reply.ts`). */
  autoRule?: "keyword" | "away" | "welcome" | null;
  /** The Pix charge it carries. */
  pix?: WhatsAppPixView | null;
  /** Who wrote it in our app. */
  sentByUserId: string | null;
  /** The agent that wrote it. */
  sentByAgentId: string | null;
  at: string;
  /** The message it answers, as the bubble quotes it; null when it answers none, or one not kept here. */
  quote: WhatsAppQuoteView | null;
  /** Reactions on it, each emoji once with how many gave it and whether the number did (`mine`). */
  reactions: { emoji: string; count: number; mine: boolean }[];
  /** A photo's or a video's size as WhatsApp told it, to draw its box before it loads; null: unknown. */
  size: { width: number; height: number } | null;
  /** A picture for it before it loads (`whatsappMessageThumb`): a video's first frame. */
  thumb: boolean;
}

export interface WhatsAppQuoteView {
  id: string;
  fromMe: boolean;
  senderName: string;
  senderPhone: string | null;
  kind: string;
  /** Outside text. */
  body: string;
}

/** Reactions as a bubble shows them: each emoji once, the most given first. */
export function reactionsView(reactions: Record<string, string> | null): WhatsAppMessageView["reactions"] {
  const by = new Map<string, { emoji: string; count: number; mine: boolean }>();
  for (const [who, emoji] of Object.entries(reactions ?? {})) {
    const entry = by.get(emoji) ?? { emoji, count: 0, mine: false };
    entry.count += 1;
    if (who === "me") entry.mine = true;
    by.set(emoji, entry);
  }
  return [...by.values()].sort((a, b) => b.count - a.count);
}

const phoneOf = (jid: string) => /^(\d{6,20})@s\.whatsapp\.net$/.exec(jid)?.[1] ?? null;

type AgentOf = Pick<
  typeof schema.whatsappAccounts.$inferSelect,
  "agentId" | "agentOn" | "agentMode" | "agentQuietMinutes" | "teamDoug"
>;

const chatView = (
  row: ChatRow,
  account: AgentOf,
  now = new Date(),
  lastStatus: MessageRow["status"] | null = null,
  workspace?: { orgId: string; name: string } | null,
): WhatsAppChatView => {
  const agent = whatsappAgentState(account, row, now);
  return {
    id: row.id,
    phone: phoneOf(row.jid),
    name: row.name,
    group: row.group,
    lastAt: row.lastAt?.toISOString() ?? null,
    lastText: row.lastText,
    lastKind: row.lastKind,
    lastFromMe: row.lastFromMe,
    lastStatus: row.lastFromMe ? lastStatus : null,
    unread: row.unread,
    agent: agent.state,
    agentQuietUntil: agent.quietUntil?.toISOString() ?? null,
    agentNote: agent.state === "person" ? row.agentNote : "",
    photo: !(row.photoUrl === null && photoFresh(row, now)),
    member: row.memberUserId,
    client: row.portalClient,
    crmContactId: row.crmContactId ?? null,
    tags: row.tags,
    notes: row.notes,
    checklist: row.checklist,
    dossier: row.dossier ?? null,
    kanbanCardId: row.kanbanCardId,
    pausedUntil: row.pausedUntil?.toISOString() ?? null,
    awaitingReply: !row.lastFromMe && row.lastAt !== null,
    needsPerson: row.needsPerson,
    suggestion: row.suggestion ?? null,
    ...(workspace ? { workspaceOrgId: workspace.orgId, workspaceName: workspace.name } : {}),
  };
};

/** How long what the gateway told of a conversation's photo holds before it is asked again. */
export const WHATSAPP_PHOTO_FRESH_MS = 24 * 60 * 60_000;
/** A profile photo's preview is about 5 KB; anything near this isn't one. */
const PHOTO_MAX_BYTES = 512 * 1024;
const PHOTO_TIMEOUT_MS = 15_000;

const photoFresh = (row: Pick<ChatRow, "photoAt">, now = new Date()) =>
  row.photoAt !== null && now.getTime() - row.photoAt.getTime() < WHATSAPP_PHOTO_FRESH_MS;

/** Only WhatsApp's own servers, over HTTPS: the address comes from the gateway, never from a person. */
function whatsappPhotoAddress(url: string): URL | null {
  try {
    const address = new URL(url);
    const host = address.hostname.toLowerCase();
    return address.protocol === "https:" && (host === "whatsapp.net" || host.endsWith(".whatsapp.net"))
      ? address
      : null;
  } catch {
    return null;
  }
}

/**
 * A conversation's profile photo, for the number's people: the small one WhatsApp shows in its list, fetched by
 * this server from WhatsApp's own (never by the browser: its address tells WhatsApp nothing of who looks). Where it
 * is gets asked of the gateway once a day, or again when the address stops answering. `NotFoundError`: none, or
 * hidden from this number.
 */
export async function whatsappChatPhoto(
  deps: WhatsAppDeps & { fetch?: typeof fetch },
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
) {
  const { account, chat } = await requireReadableChat(deps, userId, orgId, accountId, chatId);
  const http = deps.fetch ?? fetch;
  const ask = async () => {
    if (account.status !== "connected") return null;
    // A token this server can't open (its key wrapper gone, a copied database) asks nothing: the conversation draws
    // its initials (404), never an error page for each photo in a list. Not remembered, so a fixed key asks again.
    const token = await accountToken(deps, account).catch(() => null);
    if (!token) return undefined;
    const gateway = gatewayForAccount(deps, account);
    // A photo WhatsApp never answers for (its own `0@s.whatsapp.net`, which the gateway waits 75 s on) counts as
    // none for the day, so the list doesn't ask for it again each time it opens.
    const url = await gateway.profilePhoto(token, { jid: chat.jid }).catch((error: unknown) => {
      if (error instanceof WhatsAppGatewayError && /timed? ?out/i.test(error.message)) return null;
      throw error;
    });
    const photoUrl = url && whatsappPhotoAddress(url) ? url : null;
    await deps.db
      .update(schema.whatsappChats)
      .set({ photoUrl, photoAt: new Date() })
      .where(eq(schema.whatsappChats.id, chat.id));
    return photoUrl;
  };
  const load = async (url: string) => {
    const address = whatsappPhotoAddress(url);
    if (!address) return null;
    try {
      const res = await http(address, { redirect: "error", signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS) });
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      const mimeType = bytes.byteLength <= PHOTO_MAX_BYTES ? sniffImage(bytes) : null;
      return mimeType ? { bytes, mimeType } : null;
    } catch {
      return null;
    }
  };
  const fresh = photoFresh(chat);
  let url = fresh ? chat.photoUrl : await ask();
  let photo = url ? await load(url) : null;
  // A known address that stopped answering: WhatsApp moved the photo, so ask where it is now (once).
  if (!photo && fresh && url) {
    url = await ask();
    photo = url ? await load(url) : null;
  }
  if (!photo) throw new NotFoundError("This conversation has no photo");
  return photo;
}

export const WHATSAPP_CHAT_FILTERS = [
  "all",
  "suggestions",
  "needs_person",
  "unread",
  "awaiting_reply",
  "groups",
  "clients",
] as const;
export type WhatsAppChatFilter = (typeof WHATSAPP_CHAT_FILTERS)[number];

function filtered(filter: WhatsAppChatFilter | undefined) {
  const chats = schema.whatsappChats;
  switch (filter) {
    case "suggestions":
      return sql`${chats.suggestion} is not null`;
    case "needs_person":
      return eq(chats.needsPerson, true);
    case "unread":
      return sql`${chats.unread} > 0`;
    case "awaiting_reply":
      return eq(chats.lastFromMe, false);
    case "groups":
      return eq(chats.group, true);
    case "clients":
      return sql`${chats.portalClient} is not null`;
    default:
      return undefined;
  }
}

/** Conversations whose contact, number, tags or messages hold these words. */
function searched(q: string | undefined) {
  const words = q?.trim().slice(0, 200);
  if (!words) return undefined;
  const chats = schema.whatsappChats;
  const messages = schema.whatsappMessages;
  const pattern = `%${words.replace(/[\\%_]/g, "\\$&")}%`;
  // A phone number typed with its spaces and dashes is found by its digits.
  const digits = /^[\d\s()+.-]+$/.test(words) ? words.replace(/\D/g, "") : "";
  return or(
    sql`${chats.name} ilike ${pattern}`,
    sql`${chats.jid} ilike ${pattern}`,
    digits.length >= 4 ? sql`${chats.jid} like ${`%${digits}%`}` : undefined,
    sql`array_to_string(${chats.tags}, ' ') ilike ${pattern}`,
    sql`exists (select 1 from ${messages} where ${messages.chatId} = ${chats.id} and ${messages.body} ilike ${pattern})`,
  );
}

/**
 * A number's conversations, the latest first. `before`: the `lastAt` of the page before's last one. `q` finds words in
 * the contact, the tags or any message.
 */
export async function listWhatsAppChats(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  page: { before?: string; limit?: number; q?: string; filter?: WhatsAppChatFilter } = {},
) {
  const { account, shared } = await requireWhatsAppAccountForOrg(deps.db, userId, orgId, accountId);
  const limit = Math.min(page.limit ?? WHATSAPP_PAGE, WHATSAPP_PAGE_MAX);
  const chats = schema.whatsappChats;
  const routes = schema.whatsappSharedGroupRoutes;
  // On a shared Doug number, an adopted workspace ONLY sees the caller's own linked 1:1 DM and groups explicitly
  // bound to `orgId` — never the owning workspace's client chats or unshared groups (`doug-0172`).
  const sharedScope = shared
    ? or(
        and(eq(chats.group, false), eq(chats.memberUserId, userId)),
        and(
          eq(chats.group, true),
          sql`exists (select 1 from ${routes} where ${routes.chatId} = ${chats.id} and ${routes.orgId} = ${orgId})`,
        ),
      )
    : undefined;
  const rows = await deps.db
    .select()
    .from(chats)
    .where(
      and(
        eq(chats.accountId, accountId),
        sql`${chats.lastAt} is not null`,
        sharedScope,
        page.before ? lt(chats.lastAt, new Date(page.before)) : undefined,
        filtered(page.filter),
        searched(page.q),
      ),
    )
    .orderBy(desc(chats.lastAt), desc(chats.id))
    .limit(limit + 1);
  const shown = rows.slice(0, limit);
  const groupIds = shown.filter((row) => row.group).map((row) => row.id);
  const [statuses, groupRoutes] = await Promise.all([
    lastStatuses(
      deps,
      shown.filter((row) => row.lastFromMe).map((row) => row.id),
    ),
    groupIds.length > 0
      ? deps.db
          .select({
            chatId: routes.chatId,
            orgId: routes.orgId,
            name: schema.organizations.name,
          })
          .from(routes)
          .innerJoin(schema.organizations, eq(schema.organizations.id, routes.orgId))
          .where(inArray(routes.chatId, groupIds))
      : Promise.resolve([]),
  ]);
  const routeByChat = new Map(groupRoutes.map((r) => [r.chatId, { orgId: r.orgId, name: r.name }]));
  const now = new Date();
  return {
    chats: shown.map((row) => chatView(row, account, now, statuses.get(row.id) ?? null, routeByChat.get(row.id))),
    next: rows.length > limit ? (shown.at(-1)?.lastAt?.toISOString() ?? null) : null,
  };
}

/** How far each conversation's latest message got (its ticks in the list), for the ones whose latest is ours. */
async function lastStatuses(deps: WhatsAppDeps, chatIds: string[]) {
  const found = new Map<string, MessageRow["status"]>();
  if (chatIds.length === 0) return found;
  const messages = schema.whatsappMessages;
  const rows = await deps.db
    .selectDistinctOn([messages.chatId], { chatId: messages.chatId, status: messages.status })
    .from(messages)
    .where(inArray(messages.chatId, chatIds))
    .orderBy(messages.chatId, desc(messages.at), desc(messages.createdAt));
  for (const row of rows) found.set(row.chatId, row.status);
  return found;
}

async function chatOf(deps: WhatsAppDeps, accountId: string, chatId: string) {
  const [chat] = await deps.db
    .select()
    .from(schema.whatsappChats)
    .where(and(eq(schema.whatsappChats.accountId, accountId), eq(schema.whatsappChats.id, chatId)));
  if (!chat) throw new NotFoundError("Conversation not found");
  return chat;
}

async function requireReadableChat(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
) {
  const { account, shared } = await requireWhatsAppAccountForOrg(deps.db, userId, orgId, accountId);
  const chat = await chatOf(deps, accountId, chatId);
  if (shared) {
    const allowed = chat.group
      ? (await resolveSharedGroupOrg(deps.db, account, chat.id)) === orgId
      : chat.memberUserId === userId;
    if (!allowed) throw new NotFoundError("Conversation not found");
  }
  return { account, chat, shared };
}

/** A conversation's messages, the latest first. `before`: the `at` of the page before's last one. */
export async function listWhatsAppMessages(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
  page: { before?: string; limit?: number } = {},
) {
  const { account, chat } = await requireReadableChat(deps, userId, orgId, accountId, chatId);
  const limit = Math.min(page.limit ?? WHATSAPP_PAGE, WHATSAPP_PAGE_MAX);
  const messages = schema.whatsappMessages;
  const rows = await deps.db
    .select()
    .from(messages)
    .where(and(eq(messages.chatId, chatId), page.before ? lt(messages.at, new Date(page.before)) : undefined))
    .orderBy(desc(messages.at), desc(messages.id))
    .limit(limit + 1);
  const shown = rows.slice(0, limit);
  return {
    chat: chatView(chat, account),
    messages: await messageViews(deps, account, shown),
    next: rows.length > limit ? (shown.at(-1)?.at.toISOString() ?? null) : null,
  };
}

const AUTO_RULES = ["keyword", "away", "welcome"] as const;

/** What this server keeps on a message of its own making: the rule that wrote it, the Pix charge it carries. */
function ownMarks(raw: unknown): Pick<WhatsAppMessageView, "autoRule" | "pix"> {
  const marks = (raw ?? {}) as { _autoRule?: unknown; _pix?: WhatsAppPixView };
  const autoRule = AUTO_RULES.find((rule) => rule === marks._autoRule);
  return { ...(autoRule ? { autoRule } : {}), ...(marks._pix ? { pix: marks._pix } : {}) };
}

/** Stored messages of one number as the API tells them. */
async function messageViews(
  deps: WhatsAppDeps,
  account: WhatsAppAccountRow,
  shown: MessageRow[],
): Promise<WhatsAppMessageView[]> {
  const messages = schema.whatsappMessages;
  const replies = [...new Set(shown.flatMap((row) => (row.replyToWaId ? [row.replyToWaId] : [])))];
  const answered = replies.length
    ? await deps.db
        .select({
          id: messages.id,
          waId: messages.waId,
          fromMe: messages.fromMe,
          senderName: messages.senderName,
          senderJid: messages.senderJid,
          kind: messages.kind,
          body: messages.body,
        })
        .from(messages)
        .where(and(eq(messages.accountId, account.id), inArray(messages.waId, replies)))
    : [];
  const quoteOf = new Map(
    answered.map((row): [string, WhatsAppQuoteView] => [
      row.waId,
      {
        id: row.id,
        fromMe: row.fromMe,
        senderName: row.senderName,
        senderPhone: phoneOf(row.senderJid),
        kind: row.kind,
        body: row.body.slice(0, 300),
      },
    ]),
  );
  return shown.map(
    (row): WhatsAppMessageView => ({
      id: row.id,
      chatId: row.chatId,
      fromMe: row.fromMe,
      senderName: row.senderName,
      senderPhone: phoneOf(row.senderJid),
      kind: row.kind,
      body: row.body,
      replyToId: row.replyToWaId ? (quoteOf.get(row.replyToWaId)?.id ?? null) : null,
      media: row.media ? fileMedia(row.media, row.raw) : null,
      wave: row.kind === "audio" ? whatsappWaveOf(row.raw) : null,
      file: row.media !== null && whatsappFileMessage(row.raw) !== null,
      status: row.status,
      ...(row.errorText ? { errorText: row.errorText } : {}),
      ...ownMarks(row.raw),
      sentByUserId: row.sentByUserId,
      sentByAgentId: row.sentByAgentId,
      at: row.at.toISOString(),
      quote: row.replyToWaId ? (quoteOf.get(row.replyToWaId) ?? null) : null,
      reactions: reactionsView(row.reactions),
      size: row.kind === "image" || row.kind === "video" ? whatsappMediaSize(row.raw) : null,
      thumb: row.kind === "video" && whatsappFileMessage(row.raw) !== null,
    }),
  );
}

/** A phone number as people type it, to WhatsApp's address: digits only, country code included. */
export function whatsappJidOf(phone: string) {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) throw new ValidationError("Type the number with its country code");
  return `${digits}@s.whatsapp.net`;
}

/**
 * A text out through the gateway and into its conversation here, as the number's own (`fromMe`): the one way a text
 * leaves, whoever asked for it (a person in the app, or the approval portal's notice in `portal-notice.ts`). The
 * conversation is made on its first message. Nothing here wakes the number's agent: only what the other side writes
 * does (`inbound.ts`).
 */
export async function deliverWhatsAppText(
  deps: WhatsAppDeps,
  account: WhatsAppAccountRow,
  input: { to: string; text: string; replyTo?: string | null; raw?: Record<string, unknown> },
  by: { userId?: string | null; agentId?: string | null } = {},
) {
  const gateway = gatewayForAccount(deps, account);
  const replyTo = input.replyTo ?? null;
  const token = await accountToken(deps, account);
  const sent = await inSendTurn(account, input.to, () =>
    gateway.sendText(token, { to: input.to, text: input.text, replyTo }),
  );
  const message: WhatsAppMessage = {
    id: sent.id,
    chat: bareJid(input.to),
    sender: account.jid ?? "",
    senderName: account.pushName,
    fromMe: true,
    group: isGroupJid(input.to),
    groupName: "",
    at: sent.at,
    kind: "text",
    text: input.text,
    replyTo,
    media: null,
    raw: input.raw ?? null,
  };
  return { sent, stored: await storeWhatsAppMessage(deps.db, account, message, by) };
}

/**
 * Sends a text from the number: into a conversation it has (`chatId`), or to a phone number it never talked to
 * (`phone`), which starts one. The message is kept as the person's (`sentByUserId`). `keepFailed`: one into a
 * conversation is kept as `failed` only on refusal. A missing acknowledgement is `uncertain` and cannot be retried.
 */
export async function sendWhatsAppText(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  input: { chatId?: string; phone?: string; text: string; replyToId?: string | null; keepFailed?: boolean },
): Promise<{ chatId: string; failed?: boolean; uncertain?: boolean; messageId?: string; error?: string }> {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  // Without a gateway, the refusal comes before anything is read.
  gatewayForAccount(deps, account);
  if (account.status !== "connected") throw new ValidationError("This number isn't connected");
  const text = input.text.trim();
  if (!text) throw new ValidationError("Write a message");
  if (text.length > WHATSAPP_TEXT_MAX)
    throw new ValidationError(`A message has at most ${WHATSAPP_TEXT_MAX} characters`);
  const to = input.chatId
    ? (await chatOf(deps, accountId, input.chatId)).jid
    : input.phone
      ? whatsappJidOf(input.phone)
      : null;
  if (!to) throw new ValidationError("Say which conversation");
  let replyTo: string | null = null;
  if (input.replyToId) {
    const [answered] = await deps.db
      .select({ waId: schema.whatsappMessages.waId })
      .from(schema.whatsappMessages)
      .where(and(eq(schema.whatsappMessages.accountId, accountId), eq(schema.whatsappMessages.id, input.replyToId)));
    if (!answered) throw new ValidationError("That message isn't in this number's conversations");
    replyTo = answered.waId;
  }
  let delivered: Awaited<ReturnType<typeof deliverWhatsAppText>>;
  try {
    delivered = await deliverWhatsAppText(deps, account, { to, text, replyTo }, { userId });
  } catch (error) {
    if (!input.keepFailed || !input.chatId || !(error instanceof WhatsAppGatewayError)) throw error;
    return keepFailedText(deps, account, userId, { to, text, replyTo }, textFailure(account, error));
  }
  const { sent, stored } = delivered;
  let messageId = stored.messageId ?? undefined;
  // The gateway's own event for this message may have arrived first: it is the person's all the same.
  if (!stored.fresh) {
    const [updated] = await deps.db
      .update(schema.whatsappMessages)
      .set({ sentByUserId: userId })
      .where(and(eq(schema.whatsappMessages.accountId, accountId), eq(schema.whatsappMessages.waId, sent.id)))
      .returning({ id: schema.whatsappMessages.id });
    if (updated) messageId = updated.id;
  }
  // A person took the conversation: the number's agent stays quiet in it for a while (`whatsappAgentState`).
  await personWrote(deps, account, stored.chatId);
  return { chatId: stored.chatId, ...(messageId ? { messageId } : {}) };
}

const whyFailed = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

/** A timeout or missing provider id may follow acceptance. Only a definite refusal permits another send. */
type TextFailure = { status: "failed" | "uncertain"; errorText: string | null };
function textFailure(account: WhatsAppAccountRow, error: unknown): TextFailure {
  const refused =
    error instanceof WhatsAppGatewayError &&
    ((error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 499) ||
      (account.provider === "evolution" &&
        error.status === 503 &&
        error.message === "whatsapp session is not connected"));
  return refused ? { status: "failed", errorText: whyFailed(error) } : { status: "uncertain", errorText: null };
}

const uncertainDelivery = () =>
  new ConflictError("Delivery unconfirmed. Check WhatsApp before sending again.", "whatsapp.delivery_uncertain");

/** Store the outcome with the message so even the first read sees its real retry eligibility. */
async function keepFailedText(
  deps: WhatsAppDeps,
  account: WhatsAppAccountRow,
  userId: string,
  input: { to: string; text: string; replyTo: string | null },
  failure: TextFailure,
) {
  const waId = `failed:${Bun.randomUUIDv7()}`;
  const stored = await storeWhatsAppMessage(
    deps.db,
    account,
    {
      id: waId,
      chat: bareJid(input.to),
      sender: account.jid ?? "",
      senderName: account.pushName,
      fromMe: true,
      group: isGroupJid(input.to),
      groupName: "",
      at: new Date(),
      kind: "text",
      text: input.text,
      replyTo: input.replyTo,
      media: null,
      raw: null,
    },
    { userId, failure },
  );
  if (!stored.messageId) throw new Error("whatsapp message not stored");
  await publishWhatsAppChanged(deps, account, { chatId: stored.chatId });
  return {
    chatId: stored.chatId,
    failed: true,
    messageId: stored.messageId,
    ...(failure.status === "uncertain" ? { uncertain: true } : {}),
    error: failure.errorText ?? undefined,
  };
}

/** Sends again a text that didn't leave. Pressed twice, it goes once: the second finds it sent. */
export async function retryWhatsAppMessage(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  messageId: string,
): Promise<{ id: string; chatId: string; status: MessageRow["status"] }> {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const gateway = gatewayForAccount(deps, account);
  if (account.status !== "connected") throw new ValidationError("This number isn't connected");
  const { message: asked, jid } = await messageOf(deps, accountId, messageId);
  if (asked.status === "uncertain") throw uncertainDelivery();
  if (asked.status !== "failed") throw new ValidationError("This message was sent");
  // A file Meta refused after accepting it keeps only its caption here: sending that alone would not be it again.
  if (asked.kind !== "text") throw new ValidationError("Only a text can be sent again: attach the file once more");
  const token = await accountToken(deps, account);
  const messages = schema.whatsappMessages;
  // Within the conversation's turn, so two presses look one after the other.
  const at = await inSendTurn(account, jid, async () => {
    // Claim before crossing the network. A second worker, a crash or a failed local commit must never
    // leave a possibly accepted text available for another retry.
    const [row] = await deps.db
      .update(messages)
      .set({ status: "uncertain", errorText: null })
      .where(and(eq(messages.accountId, accountId), eq(messages.id, messageId), eq(messages.status, "failed")))
      .returning({ id: messages.id, chatId: messages.chatId, body: messages.body, replyToWaId: messages.replyToWaId });
    if (!row) {
      const current = await messageOf(deps, accountId, messageId);
      if (current.message.status === "uncertain") throw uncertainDelivery();
      return null;
    }
    const sent = await gateway
      .sendText(token, { to: jid, text: row.body, replyTo: row.replyToWaId })
      .catch(async (error: unknown) => {
        await deps.db
          .update(messages)
          .set(textFailure(account, error))
          .where(and(eq(messages.id, row.id), eq(messages.status, "uncertain")));
        await publishWhatsAppChanged(deps, account, { chatId: row.chatId });
        throw error;
      });
    await deps.db.transaction(async (tx) => {
      // The gateway's own event for it may have come first, as a message of its own: this row is that one.
      await tx.delete(messages).where(and(eq(messages.accountId, accountId), eq(messages.waId, sent.id)));
      await tx
        .update(messages)
        .set({ waId: sent.id, status: "sent", errorText: null, at: sent.at, sentByUserId: userId })
        .where(eq(messages.id, row.id));
    });
    return sent.at;
  });
  if (at) {
    await deps.db
      .update(schema.whatsappChats)
      .set({ lastAt: at, lastText: asked.body.slice(0, 200), lastKind: asked.kind, lastFromMe: true })
      .where(
        and(
          eq(schema.whatsappChats.id, asked.chatId),
          sql`(${schema.whatsappChats.lastAt} is null or ${schema.whatsappChats.lastAt} <= ${at.toISOString()}::timestamptz)`,
        ),
      );
    await personWrote(deps, account, asked.chatId, { quiet: true });
  }
  await publishWhatsAppChanged(deps, account, { chatId: asked.chatId });
  return { id: asked.id, chatId: asked.chatId, status: "sent" };
}

/**
 * Sends a file into a conversation, as the person (docs/adr/doug-0034-whatsapp-files.md, addendum 2026-11-21): a
 * photo as a photo, a video as a video, a recording as a voice message (`voice`), anything else as a document, by
 * what the file is (`planWhatsAppSend`), made into what WhatsApp takes first where it needs to be
 * (`prepareWhatsAppFile`). `document`: the person chose to send it as a document. The file is on disk (`path`, as an
 * upload arrives) or bytes; either way it goes to the gateway read from disk, never whole in memory twice. Answers
 * what it went as, and why a photo or a video went as a document (`why`).
 */
export async function sendWhatsAppFile(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  input: {
    chatId: string;
    mimeType: string;
    fileName: string;
    caption?: string;
    voice?: boolean;
    document?: boolean;
    replyToId?: string | null;
  } & ({ bytes: Uint8Array } | { path: string; size: number }),
) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const gateway = gatewayForAccount(deps, account);
  if (account.status !== "connected") throw new ValidationError("This number isn't connected");
  const size = "bytes" in input ? input.bytes.byteLength : input.size;
  if (size === 0) throw new ValidationError("The file is empty");
  const maxBytes = account.provider === "meta" ? META_DOCUMENT_MAX_BYTES : WHATSAPP_SEND_FILE_MAX_BYTES;
  if (size > maxBytes) throw new ValidationError("The file is too large to send");
  const chat = await chatOf(deps, accountId, input.chatId);
  const replyTo = input.replyToId ? await waIdOf(deps, accountId, input.replyToId) : null;
  const tools = whatsappMedia(deps);
  const mimeType = bareType(input.mimeType) || "application/octet-stream";
  const plan = planWhatsAppSend({
    mimeType,
    size,
    voice: input.voice,
    document: input.document,
    canPrep: !!tools,
    provider: account.provider,
  });
  // Bytes go to disk first: what is prepared and what is kept to play here are files.
  const scratch = "bytes" in input ? await mkdtemp(join(tmpdir(), "wa-out-")) : null;
  try {
    const source = scratch ? join(scratch, "file") : (input as { path: string }).path;
    if (scratch) await writeFile(source, (input as { bytes: Uint8Array }).bytes);
    const ready = await prepareWhatsAppFile(tools, { path: source, mimeType, size }, plan, {
      provider: account.provider,
    });
    try {
      const { kind, why } = ready;
      const fileName = renamed(input.fileName.replace(/[\\/\r\n]/g, "_").slice(0, 200) || "file", ready.ext);
      // A voice message carries no words, and a caption is at most a message long.
      const caption = kind === "audio" ? "" : (input.caption ?? "").trim().slice(0, WHATSAPP_TEXT_MAX);
      const sent = await inSendTurn(account, chat.jid, async () =>
        gateway.sendFile(await accountToken(deps, account), {
          to: chat.jid,
          kind,
          bytes: Bun.file(ready.path),
          mimeType: ready.mimeType,
          fileName,
          caption,
          replyTo,
          ...(ready.gif ? { gif: true } : {}),
          ...(input.voice ? { voice: true } : {}),
        }),
      );
      const audioOut =
        kind === "audio"
          ? await completeAudioRaw(sent.message, tools, ready.path, {
              seconds: ready.seconds ?? null,
              waveform: ready.waveform ?? null,
            })
          : { raw: sent.message, seconds: ready.seconds ?? null };
      const message: WhatsAppMessage = {
        id: sent.id,
        chat: bareJid(chat.jid),
        sender: account.jid ?? "",
        senderName: account.pushName,
        fromMe: true,
        group: isGroupJid(chat.jid),
        groupName: "",
        at: sent.at,
        kind,
        text: caption,
        replyTo,
        // What WhatsApp says the file is now: Evolution turns a recording into Ogg Opus; Meta uses our Ogg Opus as sent.
        media: sentMedia(audioOut.raw, ready.mimeType, kind === "document" ? fileName : null, audioOut.seconds),
        // What the gateway sent (enriched with local audio waveform/duration if the provider omitted them).
        raw: audioOut.raw,
      };
      const stored = await storeWhatsAppMessage(deps.db, account, message, { userId });
      if (!stored.fresh) {
        await deps.db
          .update(schema.whatsappMessages)
          .set({ sentByUserId: userId })
          .where(and(eq(schema.whatsappMessages.accountId, accountId), eq(schema.whatsappMessages.waId, sent.id)));
      }
      // What went is kept here as it went, so it plays at once (on Evolution, audio is re-encoded by the gateway).
      const messageId = stored.messageId ?? (await idOfWa(deps, accountId, sent.id));
      if (messageId && (kind !== "audio" || account.provider === "meta")) {
        await whatsappFiles(deps)
          .put(messageId, { path: ready.path })
          .catch(() => undefined);
      }
      await personWrote(deps, account, stored.chatId);
      return { chatId: stored.chatId, kind, why, messageId: messageId ?? null };
    } finally {
      await ready.done();
    }
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** WhatsApp's id of one of this number's messages (by this API's id), for a reply; refused when it isn't here. */
async function waIdOf(deps: WhatsAppDeps, accountId: string, messageId: string) {
  const [row] = await deps.db
    .select({ waId: schema.whatsappMessages.waId })
    .from(schema.whatsappMessages)
    .where(and(eq(schema.whatsappMessages.accountId, accountId), eq(schema.whatsappMessages.id, messageId)));
  if (!row) throw new ValidationError("That message isn't in this number's conversations");
  return row.waId;
}

/** This API's id of a message by WhatsApp's. */
async function idOfWa(deps: WhatsAppDeps, accountId: string, waId: string) {
  const [row] = await deps.db
    .select({ id: schema.whatsappMessages.id })
    .from(schema.whatsappMessages)
    .where(and(eq(schema.whatsappMessages.accountId, accountId), eq(schema.whatsappMessages.waId, waId)));
  return row?.id ?? null;
}

/** Stickers offered to send again: the number's latest ones, each once. */
export const WHATSAPP_STICKERS = 60;
/** How long the gateway has to fetch a sticker it was asked to send. */
const STICKER_LINK_MS = 2 * 60_000;

type AccountRow = typeof schema.whatsappAccounts.$inferSelect;

/**
 * The signature on a sticker's one-use address: the gateway fetches the picture itself, with no session, so the
 * address carries the proof. Keyed by the number's own `hook_hash`, which only this server holds.
 */
const stickerSignature = (account: Pick<AccountRow, "hookHash">, messageId: string, expires: number) =>
  createHmac("sha256", account.hookHash).update(`${messageId}:${expires}`).digest("hex");

/**
 * The stickers this number sent or received lately, the latest first and each once: what its people pick from to
 * send one again. Each is a message's id, loaded like any message's file.
 */
export async function listWhatsAppStickers(deps: WhatsAppDeps, userId: string, orgId: string, accountId: string) {
  await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const messages = schema.whatsappMessages;
  const rows = await deps.db
    .select({ id: messages.id, raw: messages.raw, at: messages.at })
    .from(messages)
    .where(and(eq(messages.accountId, accountId), eq(messages.kind, "sticker"), sql`${messages.raw} is not null`))
    .orderBy(desc(messages.at))
    .limit(WHATSAPP_STICKERS * 5);
  const seen = new Set<string>();
  const stickers: { messageId: string; at: string }[] = [];
  for (const row of rows) {
    const part = (whatsappFileMessage(row.raw)?.stickerMessage ?? {}) as Record<string, unknown>;
    // The same sticker sent twice is one file: WhatsApp names it by its hash.
    const key = typeof part.fileSHA256 === "string" && part.fileSHA256 ? part.fileSHA256 : row.id;
    if (seen.has(key)) continue;
    seen.add(key);
    stickers.push({ messageId: row.id, at: row.at.toISOString() });
    if (stickers.length >= WHATSAPP_STICKERS) break;
  }
  return { stickers };
}

/**
 * Sends a sticker this number already has (`messageId`: a message that carried it) into a conversation. The
 * gateway fetches the picture from this server, at an address signed for two minutes (`whatsappStickerFile`).
 */
export async function sendWhatsAppSticker(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  input: { chatId: string; messageId: string },
) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  requireGatewayNumber(account, "send stickers");
  const gateway = gatewayForAccount(deps, account);
  if (account.status !== "connected") throw new ValidationError("This number isn't connected");
  const chat = await chatOf(deps, accountId, input.chatId);
  const [source] = await deps.db
    .select({ id: schema.whatsappMessages.id, raw: schema.whatsappMessages.raw, kind: schema.whatsappMessages.kind })
    .from(schema.whatsappMessages)
    .where(and(eq(schema.whatsappMessages.accountId, accountId), eq(schema.whatsappMessages.id, input.messageId)));
  if (source?.kind !== "sticker" || !whatsappFileMessage(source.raw)) {
    throw new ValidationError("That message isn't a sticker of this number");
  }
  const expires = Date.now() + STICKER_LINK_MS;
  const url = `${deps.hookBase}/api/webhooks/whatsapp-sticker/${source.id}?e=${expires}&s=${stickerSignature(account, source.id, expires)}`;
  const sent = await gateway.sendSticker(await accountToken(deps, account), { to: chat.jid, url });
  const message: WhatsAppMessage = {
    id: sent.id,
    chat: bareJid(chat.jid),
    sender: account.jid ?? "",
    senderName: account.pushName,
    fromMe: true,
    group: isGroupJid(chat.jid),
    groupName: "",
    at: sent.at,
    kind: "sticker",
    text: "",
    replyTo: null,
    media: { mimeType: "image/webp", fileName: null, seconds: null },
    raw: sent.message,
  };
  const stored = await storeWhatsAppMessage(deps.db, account, message, { userId });
  if (!stored.fresh) {
    await deps.db
      .update(schema.whatsappMessages)
      .set({ sentByUserId: userId })
      .where(and(eq(schema.whatsappMessages.accountId, accountId), eq(schema.whatsappMessages.waId, sent.id)));
  }
  await personWrote(deps, account, stored.chatId);
  return { chatId: stored.chatId };
}

/**
 * A sticker's picture for the gateway, at the address `sendWhatsAppSticker` signed: no session, only the
 * signature, and only until it expires. `NotFoundError` for anything else.
 */
export async function whatsappStickerFile(
  deps: WhatsAppDeps,
  messageId: string,
  expires: number,
  signature: string,
  now = Date.now(),
) {
  const gone = new NotFoundError("No sticker at this address");
  if (!Number.isFinite(expires) || expires < now) throw gone;
  const [row] = await deps.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.id, messageId));
  const message = row?.kind === "sticker" ? whatsappFileMessage(row.raw) : null;
  if (!row || !message) throw gone;
  const [account] = await deps.db
    .select()
    .from(schema.whatsappAccounts)
    .where(eq(schema.whatsappAccounts.id, row.accountId));
  if (!account) throw gone;
  const expected = Buffer.from(stickerSignature(account, messageId, expires));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw gone;
  return gatewayForAccount(deps, account).downloadMedia(await accountToken(deps, account), { message });
}

/** What Meta's Cloud API can't do, said as that rather than as a gateway that isn't answering. */
function requireGatewayNumber(account: Pick<WhatsAppAccountRow, "provider">, what: string) {
  if (account.provider !== "meta") return;
  throw new ValidationError(`A number on Meta's Cloud API can't ${what}`, "whatsapp.meta_unsupported");
}

/** Older messages asked of the phone at a time: what WhatsApp's own apps ask for. */
export const WHATSAPP_HISTORY_COUNT = 50;

/**
 * Asks the phone for the messages before the oldest one we have of a conversation. They arrive as a piece of
 * history a moment later (told by `whatsapp.changed`), only while the phone is on and has them.
 */
export async function requestWhatsAppHistory(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  requireGatewayNumber(account, "ask the phone for older messages");
  const gateway = gatewayForAccount(deps, account);
  const chat = await chatOf(deps, accountId, chatId);
  if (account.status !== "connected") throw new ValidationError("This number isn't connected");
  const messages = schema.whatsappMessages;
  const [oldest] = await deps.db
    .select({ waId: messages.waId, fromMe: messages.fromMe, at: messages.at })
    .from(messages)
    .where(eq(messages.chatId, chatId))
    .orderBy(messages.at, messages.id)
    .limit(1);
  if (!oldest) throw new ValidationError("This conversation has no message to look before");
  await gateway.requestHistory(await accountToken(deps, account), {
    chat: chat.jid,
    before: { id: oldest.waId, fromMe: oldest.fromMe, at: oldest.at },
    count: WHATSAPP_HISTORY_COUNT,
  });
  return { asked: WHATSAPP_HISTORY_COUNT };
}

/**
 * The largest file fetched back from WhatsApp to open or play here: the gateway answers it as base64 in one piece,
 * held in memory once. A larger document opens on the phone. (A video sent as one is at most 100 MB.)
 */
export const WHATSAPP_FILE_MAX_BYTES = 160 * 1024 * 1024;

/**
 * A message's file, for the number's people: fetched from WhatsApp by the gateway each time (nothing of it is
 * kept here). `NotFoundError` for a message without one; the gateway refuses a file WhatsApp no longer has.
 */
export async function whatsappMessageFile(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  messageId: string,
) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const gateway = gatewayForAccount(deps, account);
  const [row] = await deps.db
    .select()
    .from(schema.whatsappMessages)
    .where(and(eq(schema.whatsappMessages.accountId, accountId), eq(schema.whatsappMessages.id, messageId)));
  const message = row ? whatsappFileMessage(row.raw) : null;
  if (!row || !message) throw new NotFoundError("This message has no file");
  if (account.status !== "connected") throw new ValidationError("This number isn't connected");
  const file = await gateway.downloadMedia(await accountToken(deps, account), { message });
  if (file.bytes.byteLength > WHATSAPP_FILE_MAX_BYTES) throw new ValidationError("This file is too large to open here");
  return {
    bytes: file.bytes,
    // What the message itself says it is (WhatsApp's own description first: a voice message we sent was kept with the
    // type it was handed, not the Ogg Opus the gateway made of it); the gateway's answer names the same, less reliably.
    mimeType: (row.media ? fileMedia(row.media, row.raw).mimeType : "") || file.mimeType,
    fileName: row.media?.fileName ?? null,
    kind: row.kind,
  };
}

/**
 * A kept file's description, corrected by WhatsApp's own (`raw`): its type and length where the row has another
 * type or none. Rows of voice messages sent before the fix were kept as `audio/x-m4a` with no length.
 */
function fileMedia(media: NonNullable<WhatsAppMessage["media"]>, raw: unknown): NonNullable<WhatsAppMessage["media"]> {
  const told = whatsappMediaOf(raw);
  if (!told) return media;
  const toldType = told.mimeType !== "application/octet-stream" ? told.mimeType : null;
  return { ...media, mimeType: toldType ?? media.mimeType, seconds: media.seconds ?? told.seconds };
}

/** Audio every phone's player opens as it is; anything else (WhatsApp's Ogg Opus) is made an M4A for `as: "m4a"`. */
const PLAYS_ANYWHERE = new Set([
  "audio/mp4",
  "audio/x-m4a",
  "audio/m4a",
  "audio/aac",
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
]);

/** A stored message of this number (by this API's id) with its conversation's address; refused when it isn't here. */
async function messageOf(deps: WhatsAppDeps, accountId: string, messageId: string) {
  const messages = schema.whatsappMessages;
  const [row] = await deps.db
    .select({ message: messages, jid: schema.whatsappChats.jid, group: schema.whatsappChats.group })
    .from(messages)
    .innerJoin(schema.whatsappChats, eq(schema.whatsappChats.id, messages.chatId))
    .where(and(eq(messages.accountId, accountId), eq(messages.id, messageId)));
  if (!row) throw new NotFoundError("Message not found");
  return row;
}

/**
 * A message's file on this server's disk (docs/adr/doug-0034-whatsapp-files.md, addendum 2026-11-21): fetched from
 * WhatsApp once and kept (`whatsappFiles`), so a player reads it in pieces (`Range`) without the gateway fetching the
 * whole file for each. `as: "m4a"`: a voice message as AAC, which an iPhone plays (WhatsApp's are Ogg Opus, which it
 * can't); where ffmpeg is missing or fails, the file as it is.
 */
export async function whatsappMessageFileOnDisk(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  messageId: string,
  options: { as?: "m4a" } = {},
) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const { message: row } = await messageOf(deps, accountId, messageId);
  const message = whatsappFileMessage(row.raw);
  if (!message) throw new NotFoundError("This message has no file");
  const files = whatsappFiles(deps);
  const original = await files.through(row.id, async () => {
    if (account.status !== "connected") throw new ValidationError("This number isn't connected");
    const file = await gatewayForAccount(deps, account).downloadMedia(await accountToken(deps, account), { message });
    if (file.bytes.byteLength > WHATSAPP_FILE_MAX_BYTES) {
      throw new ValidationError("This file is too large to open here");
    }
    return file.bytes;
  });
  if (!original) throw new NotFoundError("This message has no file");
  const mimeType = (row.media ? fileMedia(row.media, row.raw).mimeType : "") || "application/octet-stream";
  const about = { fileName: row.media?.fileName ?? null, kind: row.kind };
  const type = bareType(mimeType);
  const tools = whatsappMedia(deps);
  if (row.kind === "audio" && tools && (!whatsappWaveOf(row.raw) || row.media?.seconds == null)) {
    const enriched = await enrichWhatsAppAudioFromPath(deps.db, row, tools, original.path).catch(() => false);
    if (enriched) await publishWhatsAppChanged(deps, account, { chatId: row.chatId }).catch(() => undefined);
  }
  if (
    options.as === "m4a" &&
    tools &&
    (row.kind === "audio" || type.startsWith("audio/")) &&
    !PLAYS_ANYWHERE.has(type)
  ) {
    const made = await files
      .through(`${row.id}.m4a`, async () => {
        const dir = await mkdtemp(join(tmpdir(), "wa-voice-"));
        try {
          const out = join(dir, "voice.m4a");
          return (await tools.voice(original.path, out)) ? new Uint8Array(await Bun.file(out).arrayBuffer()) : null;
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
      })
      .catch(() => null);
    if (made) return { ...made, mimeType: "audio/mp4", ...about };
  }
  return { ...original, mimeType, ...about };
}

/** The picture WhatsApp sends inside a photo's or a video's message (`JPEGThumbnail`): small, there with no fetch. */
function inlineThumb(raw: unknown): Uint8Array | null {
  const part = Object.values(whatsappFileMessage(raw) ?? {})[0] as Record<string, unknown> | undefined;
  const coded = part?.JPEGThumbnail ?? part?.jpegThumbnail;
  if (typeof coded !== "string" || coded.length < 100) return null;
  const bytes = new Uint8Array(Buffer.from(coded, "base64"));
  return bytes[0] === 0xff && bytes[1] === 0xd8 ? bytes : null;
}

/** A photo's or a video's size as WhatsApp tells it (`width`, `height`); null when it doesn't. */
export function whatsappMediaSize(raw: unknown): { width: number; height: number } | null {
  const part = Object.values(whatsappFileMessage(raw) ?? {})[0] as Record<string, unknown> | undefined;
  const width = Number(part?.width ?? part?.Width);
  const height = Number(part?.height ?? part?.Height);
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * The picture a video shows before it plays: its first frame from the copy kept here (sent from the app, or played
 * once), else the small one WhatsApp sent with it, else its first frame once fetched. Null: none (not a video, or
 * nothing could be made).
 */
export async function whatsappMessageThumb(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  messageId: string,
): Promise<{ path: string; size: number } | { bytes: Uint8Array } | null> {
  await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const { message: row } = await messageOf(deps, accountId, messageId);
  if (row.kind !== "video" && row.kind !== "image") return null;
  const files = whatsappFiles(deps);
  const tools = whatsappMedia(deps);
  const poster = (from: { path: string }) =>
    files
      .through(`${row.id}.jpg`, async () => {
        if (!tools) return null;
        const dir = await mkdtemp(join(tmpdir(), "wa-poster-"));
        try {
          const out = join(dir, "poster.jpg");
          return (await tools.poster(from.path, out)) ? new Uint8Array(await Bun.file(out).arrayBuffer()) : null;
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
      })
      .catch(() => null);
  const kept = await files.get(`${row.id}.jpg`);
  if (kept) return kept;
  const original = row.kind === "video" ? await files.get(row.id) : null;
  if (original) {
    const made = await poster(original);
    if (made) return made;
  }
  const small = inlineThumb(row.raw);
  if (small) return { bytes: small };
  if (row.kind !== "video" || !tools) return null;
  const fetched = await whatsappMessageFileOnDisk(deps, userId, orgId, accountId, messageId).catch(() => null);
  return fetched ? poster(fetched) : null;
}

/**
 * Reacts to a message as the number, as WhatsApp's own apps do: one emoji per person, an empty one takes it back.
 * The other side sees it at once; here it is kept on the message (`reactions`, `me`).
 */
export async function reactToWhatsAppMessage(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  messageId: string,
  emoji: string,
) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  if (account.status !== "connected") throw new ValidationError("This number isn't connected");
  const said = emoji.trim();
  if ([...said].length > 8) throw new ValidationError("A reaction is one emoji");
  const { message: row, jid, group } = await messageOf(deps, accountId, messageId);
  if (row.kind === "deleted") throw new ValidationError("This message was deleted");
  await gatewayForAccount(deps, account).react(await accountToken(deps, account), {
    chat: jid,
    id: row.waId,
    fromMe: row.fromMe,
    emoji: said,
    participant: group && !row.fromMe ? row.senderJid : null,
  });
  await setWhatsAppReaction(deps.db, accountId, row.waId, "me", said);
  await publishWhatsAppChanged(deps, account, { chatId: row.chatId });
  return { emoji: said };
}

/** How long after it went WhatsApp still deletes a message for everyone. */
export const WHATSAPP_DELETE_WINDOW_MS = 2 * 24 * 60 * 60_000;

/**
 * Deletes one of the number's own messages for everyone, as WhatsApp's "Delete for everyone": the other side sees
 * "This message was deleted", and so does the conversation here. Only the number's own, and within two days.
 */
export async function deleteWhatsAppMessage(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  messageId: string,
) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  requireGatewayNumber(account, "delete a message for everyone");
  if (account.status !== "connected") throw new ValidationError("This number isn't connected");
  const { message: row, jid } = await messageOf(deps, accountId, messageId);
  if (!row.fromMe) throw new ValidationError("Only the number's own messages are deleted for everyone");
  if (row.kind === "deleted") return { deleted: true };
  if (Date.now() - row.at.getTime() > WHATSAPP_DELETE_WINDOW_MS) {
    throw new ValidationError("WhatsApp deletes a message for everyone only in its first two days");
  }
  await gatewayForAccount(deps, account).revoke(await accountToken(deps, account), { chat: jid, id: row.waId });
  await deps.db
    .update(schema.whatsappMessages)
    .set({ kind: "deleted", body: "", media: null, raw: null, replyToWaId: null, reactions: null })
    .where(eq(schema.whatsappMessages.id, row.id));
  // The list's line follows when it was the conversation's latest message.
  await deps.db
    .update(schema.whatsappChats)
    .set({ lastText: "", lastKind: "deleted" })
    .where(and(eq(schema.whatsappChats.id, row.chatId), eq(schema.whatsappChats.lastAt, row.at)));
  await publishWhatsAppChanged(deps, account, { chatId: row.chatId });
  return { deleted: true };
}

/** WhatsApp forwards one message to at most five conversations at a time. */
export const WHATSAPP_FORWARD_MAX = 5;

/**
 * Forwards a message to other conversations of the same number, as the person: its words, or its file as the same
 * kind (a voice message stays one, a sticker a sticker). Answers the conversations it reached.
 */
export async function forwardWhatsAppMessage(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  messageId: string,
  chatIds: string[],
) {
  await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const targets = [...new Set(chatIds)];
  if (targets.length === 0 || targets.length > WHATSAPP_FORWARD_MAX) {
    throw new ValidationError(`Forward to 1 to ${WHATSAPP_FORWARD_MAX} conversations`);
  }
  const { message: row } = await messageOf(deps, accountId, messageId);
  if (row.kind === "deleted") throw new ValidationError("This message was deleted");
  const hasFile = row.media !== null && whatsappFileMessage(row.raw) !== null;
  if (!hasFile && !row.body) throw new ValidationError("There is nothing in this message to forward");
  for (const chatId of targets) await chatOf(deps, accountId, chatId);
  const file =
    hasFile && row.kind !== "sticker"
      ? await whatsappMessageFileOnDisk(deps, userId, orgId, accountId, messageId)
      : null;
  const reached: string[] = [];
  for (const chatId of targets) {
    if (row.kind === "sticker" && hasFile) {
      await sendWhatsAppSticker(deps, userId, orgId, accountId, { chatId, messageId });
    } else if (file) {
      await sendWhatsAppFile(deps, userId, orgId, accountId, {
        chatId,
        path: file.path,
        size: file.size,
        mimeType: file.mimeType,
        fileName: file.fileName ?? `whatsapp.${bareType(file.mimeType).split("/")[1] ?? "bin"}`,
        caption: row.body,
        voice: row.kind === "audio",
        document: row.kind === "document",
      });
    } else {
      await sendWhatsAppText(deps, userId, orgId, accountId, { chatId, text: row.body });
    }
    reached.push(chatId);
  }
  return { chatIds: reached };
}

/**
 * The person opened the conversation: nothing in it is unread here, and the other side sees it read (as opening
 * it on the phone does). A gateway that doesn't answer keeps the receipts from going, never the chat from opening.
 */
export async function readWhatsAppChat(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const chat = await chatOf(deps, accountId, chatId);
  if (chat.unread === 0) return { read: 0 };
  const messages = schema.whatsappMessages;
  const unread = await deps.db
    .select({ waId: messages.waId })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.fromMe, false)))
    .orderBy(desc(messages.at))
    .limit(Math.min(chat.unread, READ_BATCH));
  await deps.db.update(schema.whatsappChats).set({ unread: 0 }).where(eq(schema.whatsappChats.id, chatId));
  const gateway = gatewayOrNull(deps, account);
  if (gateway && account.status === "connected" && unread.length > 0) {
    await gateway
      .markRead(await accountToken(deps, account), { chat: chat.jid, ids: unread.map((row) => row.waId) })
      .catch(() => {});
  }
  await publishWhatsAppChanged(deps, account, { chatId });
  return { read: unread.length };
}

/**
 * The person is writing in the conversation (or stopped): the other side sees "typing…", as it does when someone
 * writes in WhatsApp's own apps (`recording`: "recording audio…", while a voice message is held). Best effort: a gateway that doesn't answer never stops anyone from writing.
 */
export async function typingInWhatsAppChat(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
  typing: boolean,
  recording = false,
) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const chat = await chatOf(deps, accountId, chatId);
  const gateway = gatewayOrNull(deps, account);
  if (!gateway || account.status !== "connected") return { told: false };
  const told = await gateway
    .setTyping(await accountToken(deps, account), { chat: chat.jid, typing, ...(recording ? { recording } : {}) })
    .then(() => true)
    .catch(() => false);
  return { told };
}

// ── What the number's people keep about a conversation, and what they send from it ────────────────────────────────

export const WHATSAPP_CHAT_META_MAX = { tags: 20, tag: 40, notes: 20_000, checklist: 100, item: 500 } as const;
/** A client's own posts listed beside the conversation. */
const PORTAL_WORK_ITEMS = 40;

/** A client's own posts, from the workspace's tasks: what the portal has of them, whichever portal it is. */
async function portalWorkOf(deps: Pick<WhatsAppDeps, "db">, orgId: string, client: string) {
  const { issues } = schema;
  const rows = await deps.db
    .select({ id: issues.id, title: issues.title, status: issues.status, source: issues.source })
    .from(issues)
    .where(
      and(
        eq(issues.orgId, orgId),
        sql`${issues.source}->>'type' = 'portal'`,
        sql`${issues.source}->>'client' = ${client}`,
        sql`${issues.status} <> 'canceled'`,
      ),
    )
    .orderBy(sql`(${issues.status} = 'done')`, sql`${issues.dueDate} asc nulls last`, desc(issues.updatedAt))
    .limit(PORTAL_WORK_ITEMS);
  return rows.map((row) => {
    const card = (row.source as { synced?: { card?: { stage?: string; kind?: string } } } | null)?.synced?.card;
    return { id: row.id, title: row.title, status: card?.stage ?? (row.status as string), type: card?.kind ?? null };
  });
}

/** The conversation's card and its board; with no card, the number's own board, to make one on. */
async function kanbanOf(
  deps: Pick<WhatsAppDeps, "db">,
  account: WhatsAppAccountRow,
  chat: Pick<ChatRow, "kanbanCardId">,
) {
  const { kanbanBoards, kanbanCards, kanbanLists } = schema;
  const [card] = chat.kanbanCardId
    ? await deps.db
        .select()
        .from(kanbanCards)
        .where(and(eq(kanbanCards.orgId, account.orgId), eq(kanbanCards.id, chat.kanbanCardId)))
    : [];
  const boardId = card?.boardId ?? account.kanbanBoardId;
  const [board] = boardId
    ? await deps.db
        .select({ id: kanbanBoards.id, name: kanbanBoards.name })
        .from(kanbanBoards)
        .where(and(eq(kanbanBoards.orgId, account.orgId), eq(kanbanBoards.id, boardId)))
    : [];
  const lists = board
    ? await deps.db
        .select({ id: kanbanLists.id, name: kanbanLists.name })
        .from(kanbanLists)
        .where(eq(kanbanLists.boardId, board.id))
        .orderBy(asc(kanbanLists.position), asc(kanbanLists.createdAt))
    : [];
  return {
    kanbanCard: card
      ? {
          id: card.id,
          boardId: card.boardId,
          listId: card.listId,
          listName: lists.find((list) => list.id === card.listId)?.name ?? "",
          title: card.title,
          due: card.due,
          done: card.done,
        }
      : null,
    kanbanBoard: board ? { ...board, lists } : null,
  };
}

const LINK = "https?://";

/** A conversation's panel: what is kept about it, its client's work, its card and how many files and links it has. */
export async function getWhatsAppChatDetails(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const chat = await chatOf(deps, accountId, chatId);
  const messages = schema.whatsappMessages;
  const [[counts], portalWork, kanban, statuses] = await Promise.all([
    deps.db
      .select({
        media: sql<number>`(count(*) filter (where ${messages.kind} in ('image', 'video')))::int`,
        docs: sql<number>`(count(*) filter (where ${messages.kind} = 'document'))::int`,
        links: sql<number>`(count(*) filter (where ${messages.body} ~* ${LINK}))::int`,
      })
      .from(messages)
      .where(eq(messages.chatId, chatId)),
    chat.portalClient ? portalWorkOf(deps, orgId, chat.portalClient) : [],
    kanbanOf(deps, account, chat),
    lastStatuses(deps, [chatId]),
  ]);
  return {
    chat: chatView(chat, account, new Date(), statuses.get(chatId) ?? null),
    portalWork,
    ...kanban,
    mediaCounts: { media: counts?.media ?? 0, docs: counts?.docs ?? 0, links: counts?.links ?? 0 },
  };
}

/** What the number's people keep about a conversation: each part given replaces the one kept. */
export async function updateWhatsAppChatMeta(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
  patch: {
    tags?: string[];
    notes?: string;
    checklist?: { id?: string; text: string; done?: boolean }[];
    dossier?: schema.WhatsAppChatDossier | null;
    kanbanCardId?: string | null;
  },
): Promise<WhatsAppChatView> {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const chat = await chatOf(deps, accountId, chatId);
  const max = WHATSAPP_CHAT_META_MAX;
  const set: Partial<ChatRow> = {};
  if (patch.tags !== undefined) {
    const byName = new Map<string, string>();
    for (const tag of patch.tags) {
      const clean = tag.replace(/\s+/g, " ").trim();
      if (clean.length > max.tag) throw new ValidationError(`A tag has at most ${max.tag} characters`);
      if (clean && !byName.has(clean.toLowerCase())) byName.set(clean.toLowerCase(), clean);
    }
    if (byName.size > max.tags) throw new ValidationError(`A conversation has at most ${max.tags} tags`);
    set.tags = [...byName.values()];
  }
  if (patch.notes !== undefined) {
    const notes = patch.notes.replace(/\r\n?/g, "\n").trim();
    if (notes.length > max.notes) throw new ValidationError(`Notes have at most ${max.notes} characters`);
    set.notes = notes;
  }
  if (patch.checklist !== undefined) {
    if (patch.checklist.length > max.checklist) {
      throw new ValidationError(`A checklist has at most ${max.checklist} lines`);
    }
    const seen = new Set<string>();
    set.checklist = patch.checklist.flatMap((item) => {
      const text = item.text.replace(/\s+/g, " ").trim().slice(0, max.item);
      if (!text) return [];
      const id = item.id && /^[\w-]{1,64}$/.test(item.id) && !seen.has(item.id) ? item.id : Bun.randomUUIDv7();
      seen.add(id);
      return [{ id, text, done: item.done === true }];
    });
  }
  if (patch.dossier !== undefined) {
    set.dossier = patch.dossier === null ? null : cleanWhatsAppDossier({ ...(chat.dossier ?? {}), ...patch.dossier });
  }
  if (patch.kanbanCardId !== undefined) {
    if (patch.kanbanCardId !== null) {
      const [card] = await deps.db
        .select({ id: schema.kanbanCards.id })
        .from(schema.kanbanCards)
        .where(and(eq(schema.kanbanCards.orgId, orgId), eq(schema.kanbanCards.id, patch.kanbanCardId)));
      if (!card) throw new ValidationError("That card isn't in this workspace");
    }
    set.kanbanCardId = patch.kanbanCardId;
  }
  if (Object.keys(set).length === 0) return chatView(chat, account);
  const [row] = await deps.db
    .update(schema.whatsappChats)
    .set(set)
    .where(eq(schema.whatsappChats.id, chatId))
    .returning();
  if (!row) throw new NotFoundError("Conversation not found");
  await publishWhatsAppChanged(deps, account, { chatId });
  return chatView(row, account, new Date(), (await lastStatuses(deps, [chatId])).get(chatId) ?? null);
}

/** A card for the conversation, on a board the person may change (docs/adr/doug-0050-boards.md). */
export async function createKanbanCardFromWhatsAppChat(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
  input: { boardId: string; listId: string; title?: string; description?: string },
) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  const chat = await chatOf(deps, accountId, chatId);
  const phone = phoneOf(chat.jid);
  const card = await createCard(
    { db: deps.db, pubsub: deps.pubsub },
    { type: "person", userId },
    orgId,
    input.boardId,
    {
      listId: input.listId,
      title: input.title?.trim() || chat.name.trim() || (phone ? `+${phone}` : "WhatsApp"),
      description: input.description?.trim() || (phone ? `WhatsApp: +${phone}` : ""),
    },
  );
  await deps.db.update(schema.whatsappChats).set({ kanbanCardId: card.id }).where(eq(schema.whatsappChats.id, chatId));
  await publishWhatsAppChanged(deps, account, { chatId });
  return { id: card.id, boardId: card.boardId, listId: card.listId, title: card.title, due: card.due, done: card.done };
}

export const WHATSAPP_MEDIA_TABS = ["media", "docs", "links"] as const;
export type WhatsAppMediaTab = (typeof WHATSAPP_MEDIA_TABS)[number];

/** A conversation's pictures and videos, its documents or its links, the latest first. */
export async function listWhatsAppChatMedia(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
  tab: WhatsAppMediaTab,
): Promise<{ items: WhatsAppMessageView[] }> {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  await chatOf(deps, accountId, chatId);
  const messages = schema.whatsappMessages;
  const of =
    tab === "media"
      ? inArray(messages.kind, ["image", "video"])
      : tab === "docs"
        ? eq(messages.kind, "document")
        : sql`${messages.body} ~* ${LINK}`;
  const rows = await deps.db
    .select()
    .from(messages)
    .where(and(eq(messages.chatId, chatId), of))
    .orderBy(desc(messages.at), desc(messages.id))
    .limit(WHATSAPP_PAGE_MAX);
  return { items: await messageViews(deps, account, rows) };
}

/**
 * A person took the conversation: the number's agent stays quiet in it for a while (`whatsappAgentState`), and a
 * notice that it waited on a person is settled. `quiet`: the caller tells the apps itself.
 */
async function personWrote(
  deps: WhatsAppDeps,
  account: WhatsAppAccountRow,
  chatId: string,
  options: { quiet?: boolean } = {},
) {
  await deps.db
    .update(schema.whatsappChats)
    .set({ personAt: new Date(), needsPerson: false, agentNote: "", suggestion: null })
    .where(eq(schema.whatsappChats.id, chatId));
  await resolveWhatsAppNeedsPerson(deps, account.orgId, chatId).catch(() => {});
  if (!options.quiet) await publishWhatsAppChanged(deps, account, { chatId });
}

/** Where a person sends from: the number, connected, and the conversation. */
async function sendingFrom(deps: WhatsAppDeps, userId: string, orgId: string, accountId: string, chatId: string) {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  gatewayForAccount(deps, account);
  if (account.status !== "connected") throw new ValidationError("This number isn't connected");
  return { account, chat: await chatOf(deps, accountId, chatId) };
}

/** A file of the Drive the person may read, sent as WhatsApp shows its type (`files.ts`). */
export async function sendWhatsAppDriveFile(
  deps: WhatsAppDeps & { artifacts?: ArtifactDeps },
  userId: string,
  orgId: string,
  accountId: string,
  input: { chatId: string; artifactId: string; caption?: string },
) {
  const { account, chat } = await sendingFrom(deps, userId, orgId, accountId, input.chatId);
  const sent = await sendWhatsAppArtifact(
    deps,
    account,
    chat,
    { artifactId: input.artifactId, actor: { type: "person", userId }, caption: input.caption },
    { userId },
  );
  await personWrote(deps, account, chat.id);
  return { chatId: chat.id, kind: sent.kind, messageId: await idOfWa(deps, accountId, sent.id) };
}

/** A text spoken by the server's voice and sent as a voice message, its words kept beside it. */
export async function sendWhatsAppVoiceText(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  input: { chatId: string; text: string; voice?: string | null },
) {
  const { account, chat } = await sendingFrom(deps, userId, orgId, accountId, input.chatId);
  const voiceOut = deps.voiceOut;
  if (!voiceOut) throw new ConflictError("This server has no voice", "whatsapp.voice_off");
  const text = input.text.trim();
  if (!text) throw new ValidationError("Write what the voice says");
  if (text.length > VOICE_OUT_MAX_CHARS) {
    throw new ValidationError(`A voice message has at most ${VOICE_OUT_MAX_CHARS} characters`);
  }
  if (input.voice && !isVoiceOutId(input.voice)) throw new ValidationError("Not a voice");
  // The provider's own failure is told apart from WhatsApp's.
  const spoken: typeof voiceOut = {
    ...voiceOut,
    speak: (say) =>
      voiceOut.speak(say).catch(() => {
        throw new ConflictError("The voice provider isn't answering right now", "whatsapp.voice_unavailable");
      }),
  };
  const sent = await sendVoiceNote(
    { ...deps, voiceOut: spoken },
    account,
    chat,
    { userId },
    text,
    input.voice ?? account.agentVoice,
  );
  await deps.db
    .update(schema.whatsappMessages)
    .set({ body: text })
    .where(and(eq(schema.whatsappMessages.accountId, accountId), eq(schema.whatsappMessages.waId, sent.id)));
  await personWrote(deps, account, chat.id);
  return { chatId: chat.id, messageId: await idOfWa(deps, accountId, sent.id) };
}

/** A Pix charge as its "copia e cola" code, to the key given or the number's own. No bank is called. */
export async function sendWhatsAppPix(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  input: {
    chatId: string;
    amount: number;
    description?: string;
    key?: string;
    merchantName?: string;
    city?: string;
  },
): Promise<{ chatId: string; messageId: string | null; pix: WhatsAppPixView }> {
  const { account, chat } = await sendingFrom(deps, userId, orgId, accountId, input.chatId);
  const key = input.key?.trim() || account.pixConfig?.key;
  if (!key) throw new ValidationError("This number has no Pix key", "whatsapp.no_pix");
  const charge = buildPixPayload({
    key,
    amount: input.amount,
    description: input.description,
    merchantName: input.merchantName?.trim() || account.pixConfig?.merchantName,
    city: input.city?.trim() || account.pixConfig?.city,
  });
  const pix: WhatsAppPixView = {
    brCode: charge.brCode,
    amount: charge.amount,
    description: charge.description,
    txid: charge.txid,
    key: charge.key,
  };
  const text = formatPixWhatsAppMessage(charge);
  const { sent, stored } = await deliverWhatsAppText(
    deps,
    account,
    { to: chat.jid, text, raw: { _pix: pix } },
    { userId },
  );
  if (!stored.fresh) {
    await deps.db
      .update(schema.whatsappMessages)
      .set({ sentByUserId: userId, raw: { _pix: pix } })
      .where(and(eq(schema.whatsappMessages.accountId, accountId), eq(schema.whatsappMessages.waId, sent.id)));
  }
  await personWrote(deps, account, stored.chatId);
  return { chatId: stored.chatId, messageId: stored.messageId ?? (await idOfWa(deps, accountId, sent.id)), pix };
}

/**
 * Sends a conversation's pending suggestion (optionally edited or spoken as an AI voice note) as the person who
 * clicked Send. Atomically clears the suggestion before sending to avoid duplicate sends when two people click at
 * once, restoring it if sending fails before anything leaves (docs/adr/doug-0141-whatsapp-suggest-mode.md).
 */
export async function sendWhatsAppSuggestion(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
  input: {
    suggestionId?: string;
    messages?: string[];
    asVoice?: boolean;
    voice?: string | null;
    keepFailed?: boolean;
  } = {},
): Promise<{
  chatId: string;
  sentCount: number;
  messageIds: string[];
  failed?: boolean;
  uncertain?: boolean;
  error?: string;
}> {
  const { account, chat } = await sendingFrom(deps, userId, orgId, accountId, chatId);
  const previous = chat.suggestion;
  const reviewed = previous?.reviewed === true;
  const stale = () => new ConflictError("This suggestion was already sent or changed", "whatsapp.suggestion_stale");
  if (reviewed && (!input.suggestionId || input.messages || input.asVoice)) throw stale();
  if (input.suggestionId && chat.suggestion?.id !== input.suggestionId) {
    throw new ConflictError("This suggestion was already sent or changed", "whatsapp.suggestion_stale");
  }
  if (!chat.suggestion && (!input.messages || input.messages.length === 0)) {
    throw new ConflictError("This suggestion was already sent or changed", "whatsapp.suggestion_stale");
  }
  const texts = (input.messages ?? chat.suggestion?.messages ?? [])
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 3);
  if (reviewed && texts.length !== 1) throw stale();
  if (texts.length === 0) throw new ValidationError("Write a message");
  for (const t of texts) {
    if (t.length > WHATSAPP_TEXT_MAX) {
      throw new ValidationError(`A message has at most ${WHATSAPP_TEXT_MAX} characters`);
    }
  }
  if (input.asVoice) {
    if (!deps.voiceOut) throw new ConflictError("This server has no voice", "whatsapp.voice_off");
    const spoken = texts.join(" ").trim();
    if (spoken.length > VOICE_OUT_MAX_CHARS) {
      throw new ValidationError(`A voice message has at most ${VOICE_OUT_MAX_CHARS} characters`);
    }
    if (input.voice && !isVoiceOutId(input.voice)) throw new ValidationError("Not a voice");
  }
  if (previous) {
    const source = reviewed ? latestWhatsAppInboundSource(deps.db, account.id, chatId).as("source") : undefined;
    const claimed = await deps.db
      .update(schema.whatsappChats)
      .set({ suggestion: null })
      .where(
        and(
          eq(schema.whatsappChats.id, chatId),
          eq(schema.whatsappChats.accountId, account.id),
          sql`${schema.whatsappChats.suggestion}->>'id' = ${previous.id}`,
          source
            ? sql`exists (select 1 from ${source} where ${source.id} = ${previous.forMessageId}::uuid
                and ${source.digest} = ${previous.sourceDigest ?? null})`
            : undefined,
        ),
      )
      .returning({ id: schema.whatsappChats.id });
    if (claimed.length === 0) {
      throw new ConflictError("This suggestion was already sent or changed", "whatsapp.suggestion_stale");
    }
  }
  const restoreIfEmpty = async () => {
    if (!previous) return;
    await deps.db
      .update(schema.whatsappChats)
      .set({ suggestion: previous })
      .where(and(eq(schema.whatsappChats.id, chatId), sql`${schema.whatsappChats.suggestion} is null`))
      .catch(() => {});
  };
  if (input.asVoice) {
    try {
      const res = await sendWhatsAppVoiceText(deps, userId, orgId, accountId, {
        chatId,
        text: texts.join(" "),
        voice: input.voice,
      });
      return { chatId, sentCount: 1, messageIds: res.messageId ? [res.messageId] : [] };
    } catch (error) {
      await restoreIfEmpty();
      throw error;
    }
  }
  const messageIds: string[] = [];
  let sentCount = 0;
  try {
    for (const text of texts) {
      const { sent, stored } = await deliverWhatsAppText(deps, account, { to: chat.jid, text }, { userId });
      sentCount++;
      if (!stored.fresh) {
        await deps.db
          .update(schema.whatsappMessages)
          .set({ sentByUserId: userId })
          .where(and(eq(schema.whatsappMessages.accountId, accountId), eq(schema.whatsappMessages.waId, sent.id)));
      }
      const msgId = stored.messageId ?? (await idOfWa(deps, accountId, sent.id));
      if (msgId) messageIds.push(msgId);
    }
  } catch (error) {
    const failure = textFailure(account, error);
    if (sentCount > 0) await personWrote(deps, account, chatId);
    // A reviewed draft must always go through its original account, source and content checks.
    if (reviewed || !input.keepFailed || !(error instanceof WhatsAppGatewayError)) {
      if (sentCount === 0 && failure.status === "failed") await restoreIfEmpty();
      else if (sentCount === 0) await publishWhatsAppChanged(deps, account, { chatId });
      throw error;
    }
    const keep = async (text: string, outcome: TextFailure) => {
      const kept = await keepFailedText(deps, account, userId, { to: chat.jid, text, replyTo: null }, outcome);
      messageIds.push(kept.messageId);
    };
    // Count acknowledgements independently of local ids. Never mix a possibly delivered text with the
    // untouched tail, which the person may choose to send later.
    if (failure.status === "uncertain") {
      const pending = texts[sentCount];
      if (pending) await keep(pending, failure);
      for (const text of texts.slice(sentCount + 1)) await keep(text, { status: "failed", errorText: null });
      return { chatId, sentCount, messageIds, failed: true, uncertain: true };
    }
    await keep(texts.slice(sentCount).join("\n\n"), failure);
    return { chatId, sentCount, messageIds, failed: true, error: failure.errorText ?? undefined };
  }
  await personWrote(deps, account, chatId);
  return { chatId, sentCount, messageIds };
}

/** Discards the pending suggestion in a conversation without sending anything to WhatsApp. */
export async function dismissWhatsAppSuggestion(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  accountId: string,
  chatId: string,
): Promise<{ dismissed: boolean }> {
  const account = await requireWhatsAppUse(deps.db, userId, orgId, accountId);
  await chatOf(deps, accountId, chatId);
  await deps.db.update(schema.whatsappChats).set({ suggestion: null }).where(eq(schema.whatsappChats.id, chatId));
  await publishWhatsAppChanged(deps, account, { chatId });
  return { dismissed: true };
}
