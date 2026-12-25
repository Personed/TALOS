import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "../sqlite-core";
import { agents } from "./agents";
import { users } from "./auth";
import { crmContacts } from "./crm";
import { organizations } from "./tenancy";

/** What a number answers by rule, with no AI behind it (`engine/src/whatsapp/auto-reply.ts`). */
export interface WhatsAppAutoReplyConfig {
  enabled: boolean;
  /** A message no rule answers goes on to the number's agent. */
  aiFallback: boolean;
  /** An IANA zone: the one the hours below are read in. */
  timezone: string;
  /** How long one conversation waits between two away messages. */
  cooldownMin: number;
  /** What the agent writes goes out without stock AI phrases. */
  humanize: boolean;
  /** Every voice message received is put into words, whoever answers. */
  alwaysTranscribe: boolean;
  welcome: { enabled: boolean; text: string };
  /** The hours the number is open (`HH:MM`, an end before the start runs past midnight), days 0 (Sunday) to 6. */
  away: { enabled: boolean; start: string; end: string; days: number[]; text: string };
  /** `words`: what starts the reply, separated by commas. */
  keywords: { id: string; words: string; reply: string; enabled: boolean }[];
}

/** Where a number's Pix charges are paid to. */
export interface WhatsAppPixConfig {
  key: string;
  merchantName: string;
  city: string;
}

/** One line of a conversation's checklist. */
export interface WhatsAppChatChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

/** What the number's agent does when a contact writes: reply on its own or draft a suggestion for a person to send. */
export type WhatsAppAgentMode = "auto" | "suggest";

/** A reply prepared by an agent inside a conversation for a person to review, edit, and click to send. */
export interface WhatsAppChatSuggestion {
  id: string;
  agentId: string | null;
  messages: string[];
  forMessageId: string | null;
  action: "reply" | "handoff";
  note: string;
  voice?: boolean;
  reviewed?: boolean;
  sourceDigest?: string;
  createdAt: string;
}

/** What is known of a conversation's contact as a deal. Its words come from outside or from a model. */
export interface WhatsAppChatDossier {
  summary?: string;
  pain?: string;
  urgency?: "low" | "normal" | "high";
  nextStep?: string;
  dealValue?: number | null;
  origin?: string | null;
  updatedAt?: string;
}

/**
 * A WhatsApp number the workspace connected through the gateway (`WHATSAPP_GATEWAY_URL`). The gateway keeps the
 * session; this row keeps who may use the number and where its events arrive. These tables are this instance's
 * own, outside the numbered migrations (the SQLite baseline in `client.ts`).
 */
export const whatsappAccounts = pgTable(
  "whatsapp_accounts",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Shown to people ("Comercial", "Suporte"). */
    label: text().notNull(),
    /**
     * `pending` (made, no QR code yet), `qr` (a code is waiting to be read), `connected`, `disconnected` (the
     * session dropped and comes back by itself) or `logged_out` (the phone removed it: only a new code brings it back).
     */
    status: text().$type<"pending" | "qr" | "connected" | "disconnected" | "logged_out">().notNull().default("pending"),
    /** The number's own address once connected, and its digits. */
    jid: text(),
    phone: text(),
    /**
     * The number's hidden id (`…@lid`), learned from what it sends in a group: groups name their members by it, so a
     * mention of this number may carry it instead of `jid` (docs/adr/doug-0007-whatsapp-groups.md). Null: not yet.
     */
    lid: text(),
    /** The name the phone shows for itself. */
    pushName: text().notNull().default(""),
    /** The gateway's id for this number. */
    instanceId: text().notNull(),
    /** The number's token at the gateway, sealed (bound to org and row). */
    tokenCiphertext: text().notNull(),
    wrappedDataKey: text().notNull(),
    kekId: text().notNull(),
    /** SHA-256 of the secret in the address the gateway posts this number's events to. */
    hookHash: text().notNull(),
    /** The QR code to read now, a `data:image/png` address, and when it came. Gone once connected. */
    qrImage: text(),
    qrAt: timestamp({ withTimezone: true }),
    /** The people who may read and answer this number's conversations (user ids). */
    people: text().array().notNull().default(sql`'{}'::text[]`),
    /** The agent that answers this number; null: only people do. */
    agentId: uuid().references(() => agents.id, { onDelete: "set null" }),
    /**
     * How the agent carries itself on this number, in the workspace's own words (Markdown): its tone, what it may
     * promise, when it hands over to a person. On top of the agent's own instructions, for this number alone.
     */
    instructions: text().notNull().default(""),
    /** The agent answers this number's conversations now. Off: it is chosen, and says nothing. */
    agentOn: boolean().notNull().default(false),
    /** How the agent acts when `agentOn`: replies on its own (`auto`) or leaves suggestions for a person (`suggest`). */
    agentMode: text().$type<WhatsAppAgentMode>().notNull().default("auto"),
    /**
     * How the agent talks on this number: how long it waits after a message before reading the conversation
     * (seconds), how fast it "types" (`fast`, `natural`, `slow`), the most messages one answer is split in, and how
     * long it stays quiet in a conversation a person answered (minutes).
     */
    agentWaitSeconds: integer().notNull().default(8),
    agentPace: text().$type<"fast" | "natural" | "slow">().notNull().default("natural"),
    agentMessages: integer().notNull().default(3),
    agentQuietMinutes: integer().notNull().default(60),
    /**
     * The agent sends voice notes now and then (docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-11-15): always to a
     * voice message, sometimes on its own. `agentVoice`: the voice (a provider's id); null: the default one.
     */
    agentVoiceNotes: boolean().notNull().default(true),
    agentVoice: text(),
    /**
     * The AI the number answers with when it isn't its agent's own (docs/adr/doug-0004-whatsapp-bridge.md):
     * `{ brain, model, account, effort }`, read by `whatsappBrainOf`. Null: the agent's own AI.
     */
    brain: jsonb().$type<Record<string, unknown> | null>(),
    /**
     * The workspace's own Doug answers the team on this number (docs/adr/doug-0043-doug-on-whatsapp.md): a member's
     * messages go to their conversation with the right hand, whatever answers everyone else here.
     */
    teamDoug: boolean().notNull().default(false),
    /** What carries the number: the gateway (Evolution) or Meta's own Cloud API. */
    provider: text().$type<"evolution" | "meta">().notNull().default("evolution"),
    /** What the number answers by rule. Null: nothing. */
    autoReply: jsonb().$type<WhatsAppAutoReplyConfig | null>(),
    /** Where the number's Pix charges are paid to. Null: it makes none. */
    pixConfig: jsonb().$type<WhatsAppPixConfig | null>(),
    /** The board its conversations become cards on (`kanban_boards`); no foreign key, so a board may go before it. */
    kanbanBoardId: uuid(),
    lastError: text(),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("whatsapp_accounts_hook").on(t.hookHash), index("whatsapp_accounts_org").on(t.orgId)],
);

/** One conversation of a number: a person or a group. */
export const whatsappChats = pgTable(
  "whatsapp_chats",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    accountId: uuid()
      .notNull()
      .references(() => whatsappAccounts.id, { onDelete: "cascade" }),
    /** The chat's address on WhatsApp. */
    jid: text().notNull(),
    /** The person's or the group's name as WhatsApp tells it (outside text); empty until one arrives. */
    name: text().notNull().default(""),
    /** The person's hidden id on WhatsApp (`…@lid`), when told: messages addressed to it are this conversation's. */
    lid: text(),
    group: boolean().notNull().default(false),
    /** The latest message, for the list: when, its words and whether this number sent it. */
    lastAt: timestamp({ withTimezone: true }),
    lastText: text().notNull().default(""),
    lastKind: text().notNull().default("text"),
    lastFromMe: boolean().notNull().default(false),
    /** Messages received since someone last opened the chat here. */
    unread: integer().notNull().default(0),
    /** Someone turned the number's agent off in this conversation: it stays quiet here until they turn it back on. */
    agentOff: boolean().notNull().default(false),
    /** When a person last wrote here (in the app or on the phone): the agent stays quiet for a while after it. */
    personAt: timestamp({ withTimezone: true }),
    /** The agent left this conversation to a person, and why in its own words (written by a model: shown as text). */
    needsPerson: boolean().notNull().default(false),
    agentNote: text().notNull().default(""),
    /**
     * Who the contact is (docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-11-15): a member of the workspace (their
     * messages go to their conversation with the number's agent, which answers with all it has), or a client of the
     * approval portal (the answers read that client's own work). Null: someone else.
     */
    memberUserId: text(),
    portalClient: text(),
    /**
     * A group only: the agent is in the conversation until then. Called (a mention, its name, a reply to it) opens it;
     * every message in the group moves it to that message plus `WHATSAPP_GROUP_SESSION_MINUTES`; past it the agent
     * waits to be called again (docs/adr/doug-0007-whatsapp-groups.md).
     */
    agentSessionUntil: timestamp({ withTimezone: true }),
    /**
     * Where its profile photo is on WhatsApp's servers, as the gateway last told (null: none, or hidden from this
     * number), and when it was asked: asked again a day later, or when the address stops answering.
     */
    photoUrl: text(),
    photoAt: timestamp({ withTimezone: true }),
    /** Linked CRM contact (docs/adr/doug-0088-flexible-crm-boards.md). */
    crmContactId: uuid().references(() => crmContacts.id, { onDelete: "set null" }),
    /** What the people of the number keep about the conversation; the contact never sees it. */
    tags: text().array().notNull().default(sql`'{}'::text[]`),
    notes: text().notNull().default(""),
    checklist: jsonb().$type<WhatsAppChatChecklistItem[]>().notNull().default([]),
    dossier: jsonb().$type<WhatsAppChatDossier | null>(),
    /** Its card on the number's board (`kanban_cards`); no foreign key, so a card may go before it. */
    kanbanCardId: uuid(),
    /** Nothing answers on its own here until then. Null: not paused. */
    pausedUntil: timestamp({ withTimezone: true }),
    /** Reply suggested by an agent for a person to review and click to send (docs/adr/doug-0141-whatsapp-suggest-mode.md). */
    suggestion: jsonb().$type<WhatsAppChatSuggestion | null>(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("whatsapp_chats_jid").on(t.accountId, t.jid),
    index("whatsapp_chats_recent").on(t.accountId, t.lastAt),
    index("whatsapp_chats_crm_contact").on(t.orgId, t.crmContactId),
  ],
);

/** One message of a conversation, either way. */
export const whatsappMessages = pgTable(
  "whatsapp_messages",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    accountId: uuid()
      .notNull()
      .references(() => whatsappAccounts.id, { onDelete: "cascade" }),
    chatId: uuid()
      .notNull()
      .references(() => whatsappChats.id, { onDelete: "cascade" }),
    /** WhatsApp's own id: an event told twice is one message. */
    waId: text().notNull(),
    fromMe: boolean().notNull(),
    senderJid: text().notNull(),
    senderName: text().notNull().default(""),
    kind: text().notNull().default("text"),
    /** The words: a text, a file's caption. Outside text. */
    body: text().notNull().default(""),
    replyToWaId: text(),
    /** A file's type, name and length. */
    media: jsonb().$type<{ mimeType: string; fileName: string | null; seconds: number | null }>(),
    /** A file's message as WhatsApp carries it: what the gateway needs back to fetch the file. */
    raw: jsonb(),
    /** Ours: `sent`, `delivered`, `read`, `failed` when it never left, or `uncertain` without acknowledgement. Theirs: `received`. */
    status: text().$type<"received" | "sent" | "delivered" | "read" | "failed" | "uncertain">().notNull(),
    /** Why a `failed` one did not leave, as the provider told it. */
    errorText: text(),
    /** Who wrote it in our app; null when it came from the phone or from outside. */
    sentByUserId: text().references(() => users.id, { onDelete: "set null" }),
    /** The agent that wrote it, when the number's agent answered. */
    sentByAgentId: uuid().references(() => agents.id, { onDelete: "set null" }),
    /**
     * What a received file shows or says, in words, for the number's agent (docs/adr/doug-0034-whatsapp-files.md): a
     * picture or a document read by a model that sees, a video's frames and sound. Null: not looked at yet; empty:
     * looked at, nothing could be made of it. Outside text, like the file.
     */
    seen: text(),
    /** The Drive file a received file became, for a member's conversation with the agent; null: none yet. */
    artifactId: uuid(),
    /**
     * Reactions on it, by who reacted (their WhatsApp address, `me` for the number itself): the emoji, as WhatsApp keeps
     * one per person. Null: none.
     */
    reactions: jsonb().$type<Record<string, string>>(),
    at: timestamp({ withTimezone: true }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("whatsapp_messages_wa").on(t.accountId, t.waId),
    index("whatsapp_messages_chat").on(t.chatId, t.at),
  ],
);

/** A text people of the workspace send often, found by its shortcut. */
export const whatsappQuickReplies = pgTable(
  "whatsapp_quick_replies",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The number it is for; null: every number of the workspace. */
    accountId: uuid().references(() => whatsappAccounts.id, { onDelete: "cascade" }),
    shortcut: text().notNull(),
    title: text().notNull().default(""),
    /** The text, with `{nome}` and `{cliente}` filled in as it is sent. */
    body: text().notNull(),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("whatsapp_quick_replies_org_account").on(t.orgId, t.accountId)],
);

/** What a group's agent does once it may speak (docs/adr/doug-0161-whatsapp-group-autopilot.md). */
export const WHATSAPP_GROUP_AUTOPILOT_MODES = ["off", "suggest", "reply_only", "autopilot"] as const;
export type WhatsAppGroupAutopilotMode = (typeof WHATSAPP_GROUP_AUTOPILOT_MODES)[number];
/** When a group message reaches the agent: called, a 30-minute conversation after a call, or every message. */
export const WHATSAPP_GROUP_TRIGGER_MODES = ["mention", "session", "always"] as const;
export type WhatsAppGroupTriggerMode = (typeof WHATSAPP_GROUP_TRIGGER_MODES)[number];
/** Whose group messages may reach the agent: verified members, members and listed addresses, or anyone. */
export const WHATSAPP_GROUP_SENDER_POLICIES = ["team_only", "allowlist", "anyone"] as const;
export type WhatsAppGroupSenderPolicy = (typeof WHATSAPP_GROUP_SENDER_POLICIES)[number];

/**
 * A group's autopilot, opted into one group at a time (docs/adr/doug-0161-whatsapp-group-autopilot.md). A group with no
 * row behaves as doug-0007 says: the number's agent, without tools, when called.
 */
export const whatsappGroupConfigs = pgTable(
  "whatsapp_group_configs",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    accountId: uuid()
      .notNull()
      .references(() => whatsappAccounts.id, { onDelete: "cascade" }),
    chatId: uuid()
      .notNull()
      .references(() => whatsappChats.id, { onDelete: "cascade" }),
    autopilotMode: text().$type<WhatsAppGroupAutopilotMode>().notNull().default("off"),
    triggerMode: text().$type<WhatsAppGroupTriggerMode>().notNull().default("mention"),
    senderPolicy: text().$type<WhatsAppGroupSenderPolicy>().notNull().default("team_only"),
    /** WhatsApp addresses (number or hidden id) allowed besides the verified members, for `allowlist`. */
    allowedSenderJids: jsonb().$type<string[]>().notNull().default([]),
    /** Who answers in this group; null: the number's agent. */
    agentId: uuid().references(() => agents.id, { onDelete: "set null" }),
    /**
     * The workspace's private channel where `autopilot` runs, asks its approvals and keeps its trail; made on the
     * first run. No foreign key in the schema: the channel table lives in another module (the DDL has one).
     */
    linkedChannelId: uuid(),
    /** What the agent follows in this group alone (written by a person of the workspace). */
    instructions: text(),
    /** How long the agent stays quiet after a person writes from the number here; null: the number's own. */
    quietMinutes: integer(),
    /** The last group message an autopilot run already took (claimed by a compare-and-set, so two jobs never take one twice). */
    relayedUntil: timestamp({ withTimezone: true }),
    updatedByUserId: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("whatsapp_group_configs_chat").on(t.chatId),
    index("whatsapp_group_configs_org").on(t.orgId),
    index("whatsapp_group_configs_channel").on(t.linkedChannelId),
  ],
);

/**
 * Another workspace allowed to use a connected WhatsApp number for its Doug (1:1 DMs and explicitly bound groups;
 * docs/adr/doug-0172-shared-doug-whatsapp.md). Never exposes the owning workspace's client chats.
 */
export const whatsappAccountShares = pgTable(
  "whatsapp_account_shares",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    accountId: uuid()
      .notNull()
      .references(() => whatsappAccounts.id, { onDelete: "cascade" }),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    sharedBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("whatsapp_account_shares_account_org").on(t.accountId, t.orgId),
    index("whatsapp_account_shares_org").on(t.orgId),
  ],
);

/**
 * Which workspace a linked member is currently talking to in 1:1 DM on a shared WhatsApp number
 * (docs/adr/doug-0172-shared-doug-whatsapp.md). Switched by linking a code or sending `/ws <name>` on WhatsApp.
 */
export const whatsappSharedMemberRoutes = pgTable(
  "whatsapp_shared_member_routes",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    accountId: uuid()
      .notNull()
      .references(() => whatsappAccounts.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("whatsapp_shared_member_routes_account_user").on(t.accountId, t.userId),
    index("whatsapp_shared_member_routes_org").on(t.orgId),
  ],
);

/**
 * Explicit group-to-workspace binding on a shared WhatsApp number (docs/adr/doug-0172-shared-doug-whatsapp.md).
 * A group with no row belongs to the number's own workspace (`account.orgId`).
 */
export const whatsappSharedGroupRoutes = pgTable(
  "whatsapp_shared_group_routes",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    accountId: uuid()
      .notNull()
      .references(() => whatsappAccounts.id, { onDelete: "cascade" }),
    chatId: uuid()
      .notNull()
      .references(() => whatsappChats.id, { onDelete: "cascade" }),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    linkedBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("whatsapp_shared_group_routes_chat").on(t.chatId),
    index("whatsapp_shared_group_routes_org").on(t.orgId),
    index("whatsapp_shared_group_routes_account_org").on(t.accountId, t.orgId),
  ],
);
