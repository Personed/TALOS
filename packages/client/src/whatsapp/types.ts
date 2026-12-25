import type { AgentBrain, AgentBrainLine, BrainKind } from "../api/types";
/** WhatsApp numbers as the apps read them (`apps/server/src/routes/app/whatsapp.ts`). */

export type WhatsAppStatus = "pending" | "qr" | "connected" | "disconnected" | "logged_out";

/** What carries a WhatsApp number: the server's gateway (`evolution`) or Meta's Cloud API (`meta`). */
export type WhatsAppProvider = "evolution" | "meta";

/** Server-side filters for a number's conversation list (`GET …/accounts/{id}/chats`). */
export type WhatsAppChatFilter =
  | "all"
  | "suggestions"
  | "needs_person"
  | "unread"
  | "awaiting_reply"
  | "groups"
  | "clients";

/** How the number's agent acts when `agentOn`: replies on its own (`auto`) or prepares suggestions (`suggest`). */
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
  createdAt: string;
}

/** Media gallery tabs for a conversation (`GET …/chats/{chatId}/media`). */
export type WhatsAppMediaTab = "media" | "docs" | "links";

/** What a number answers by rule, with no AI behind it. */
export interface WhatsAppAutoReplyConfig {
  enabled: boolean;
  /** A message no rule answers goes on to the number's agent. */
  aiFallback: boolean;
  /** An IANA zone: the one the hours below are read in. */
  timezone: string;
  /** Minutes one conversation waits between two away messages. */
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

/** What is known of a conversation's contact as a deal (outside text, shown as text). */
export interface WhatsAppChatDossier {
  summary?: string;
  pain?: string;
  urgency?: "low" | "normal" | "high";
  nextStep?: string;
  dealValue?: number | null;
  origin?: string | null;
  updatedAt?: string;
}

/** The Pix charge carried by a message. */
export interface WhatsAppMessagePix {
  brCode: string;
  /** In reais; 0: whoever pays types it. */
  amount: number;
  description: string;
  txid: string;
  key: string;
}

/** A text people of the workspace send often, found by its shortcut. */
export interface WhatsAppQuickReply {
  id: string;
  /** Null: every number of the workspace. */
  accountId: string | null;
  /** With no slash. */
  shortcut: string;
  title: string;
  /** `{nome}` and `{cliente}` are filled in as it is sent. */
  body: string;
  createdBy: string | null;
  createdAt: string;
}

export interface WhatsAppAccount {
  id: string;
  label: string;
  status: WhatsAppStatus;
  /** The number's digits once connected. */
  phone: string | null;
  /** The name the phone shows for itself (outside text). */
  pushName: string;
  /** A `data:image/png` address to show now; null when there is none. */
  qr: string | null;
  /** User ids who read and answer its conversations. */
  people: string[];
  /** The agent that answers it; null: only people. */
  agentId: string | null;
  /** How the agent carries itself on this number (Markdown); null for someone who can't change the number. */
  instructions: string | null;
  /** The agent answers this number's conversations now. */
  agentOn: boolean;
  /** How the agent acts when `agentOn`: replies on its own (`auto`) or prepares suggestions (`suggest`). Absent on older servers. */
  agentMode?: WhatsAppAgentMode;
  /** How the agent talks here. */
  agentStyle: WhatsAppAgentStyle;
  /** The number answers with an AI of its own (`brain` calls); false: with its agent's. Absent on older servers. */
  ownAi?: boolean;
  /**
   * The team talks with the workspace's Doug on this number (docs/adr/doug-0043-doug-on-whatsapp.md). Absent on older
   * servers: the choice isn't offered there.
   */
  teamDoug?: boolean;
  /** What carries the number: the whatsmeow gateway (`evolution`, the legacy provider key) or Meta's Cloud API (`meta`). Absent on older servers. */
  provider?: WhatsAppProvider;
  /** Rule-based replies for this number; null when off. Absent on older servers. */
  autoReply?: WhatsAppAutoReplyConfig | null;
  /** Where this number's Pix charges are paid to; null when unset. Absent on older servers. */
  pixConfig?: WhatsAppPixConfig | null;
  /** The board its conversations become cards on; null when unset. Absent on older servers. */
  kanbanBoardId?: string | null;
  /** Unread messages across this number's conversations; 0 when the viewer isn't on its list. */
  unreadCount?: number;
  /** Conversations waiting for a person on this number. */
  needsPersonCount?: number;
  /** Conversations with a pending reply suggestion on this number. Absent on older servers. */
  suggestionsCount?: number;
  /** The person is on its list. */
  mine: boolean;
  /** The person may change or remove it. */
  manage: boolean;
  /** True when this number belongs to another workspace and is shared here for the Doug (`doug-0172`). */
  shared?: boolean;
  sharedFromOrgId?: string | null;
  sharedFromOrgName?: string | null;
  sharedOrgIds?: string[];
  createdAt: string;
}

export type WhatsAppPace = "fast" | "natural" | "slow";

export interface WhatsAppAgentStyle {
  /** Seconds it waits after a message before reading the conversation (3 to 300). */
  waitSeconds: number;
  pace: WhatsAppPace;
  /** The most messages one answer is split in (1 to 3). */
  messages: number;
  /** Minutes it stays quiet in a conversation after a person wrote there (5 to 1440). */
  quietMinutes: number;
  /** It sends voice notes: always to a voice message, now and then on its own. Absent on older servers. */
  voiceNotes?: boolean;
  /** The voice it speaks in (`voices`); null: the default one. */
  voice?: string | null;
}

export interface WhatsAppOverview {
  /** WhatsApp is on: always on current servers (Meta's Cloud API needs no gateway); older ones only with a gateway. */
  on: boolean;
  /**
   * Numbers may be connected by QR code (the server has a gateway). False: only Meta's Cloud API, as on an install with
   * no Docker. Absent on older servers, where `on` meant this.
   */
  qr?: boolean;
  /** The person may connect numbers. */
  manage: boolean;
  accounts: WhatsAppAccount[];
}

export interface WhatsAppChat {
  id: string;
  phone: string | null;
  /** Outside text; empty until WhatsApp tells one. */
  name: string;
  group: boolean;
  lastAt: string | null;
  lastText: string;
  lastKind: string;
  lastFromMe: boolean;
  /** While the latest message is ours: how far it got (the list's ticks). Absent on older servers. */
  lastStatus?: WhatsAppMessageStatus | null;
  unread: number;
  /**
   * Where the number's agent stands here: `on` (it answers), `quiet` (a person wrote here less than an hour ago),
   * `off` (someone turned it off here), `person` (it left the conversation to a person). null: no agent answers it.
   */
  agent: WhatsAppChatAgent | null;
  /** While `quiet`: when it answers again. */
  agentQuietUntil: string | null;
  /** While `person`: why, in the agent's words (a model's: text only), or `limit` or `failed`. */
  agentNote: string;
  /** Its profile photo may be loaded (`whatsappPhotoUrl`); false: draw its initials. Absent on older servers. */
  photo?: boolean;
  /** The contact is this member of the workspace (user id): their messages go to their conversation with the agent. */
  member?: string | null;
  /** The contact is this client of the approval portal: the agent's answers read their own work. */
  client?: string | null;
  /** Linked internal CRM contact id (doug-0088), if any. Absent on older servers. */
  crmContactId?: string | null;
  /** Internal labels kept by the number's people; the contact never sees them. Absent on older servers. */
  tags?: string[];
  /** Internal notes kept by the number's people. Absent on older servers. */
  notes?: string;
  /** Internal checklist kept on the conversation. Absent on older servers. */
  checklist?: WhatsAppChatChecklistItem[];
  /** Structured dossier of the contact as a deal. Absent on older servers. */
  dossier?: WhatsAppChatDossier | null;
  /** Linked card on the number's Kanban board; null when none. Absent on older servers. */
  kanbanCardId?: string | null;
  /** Nothing answers on its own here until then; null when not paused. Absent on older servers. */
  pausedUntil?: string | null;
  /** The latest message is the contact's. Absent on older servers. */
  awaitingReply?: boolean;
  /**
   * The agent left it to a person and nobody wrote or gave it back since, whether or not the agent is still on (`agent`
   * says where it stands now). Absent on older servers.
   */
  needsPerson?: boolean;
  /** Reply prepared by an agent inside the conversation for a person to review and click to send. Absent on older servers. */
  suggestion?: WhatsAppChatSuggestion | null;
  /** For a group on a shared Doug number: which workspace currently owns this group (`doug-0172`). */
  workspaceOrgId?: string | null;
  workspaceName?: string | null;
}

export type WhatsAppChatAgent = "on" | "quiet" | "off" | "person";

export type WhatsAppMessageStatus = "sending" | "received" | "sent" | "delivered" | "read" | "failed" | "uncertain";

export interface WhatsAppMessage {
  id: string;
  chatId: string;
  fromMe: boolean;
  senderName: string;
  senderPhone: string | null;
  kind: string;
  /** Outside text. */
  body: string;
  replyToId: string | null;
  media: { mimeType: string; fileName: string | null; seconds: number | null } | null;
  /** A voice message's bars as WhatsApp draws them, each 0 to 100; null for anything else (or an older server). */
  wave?: number[] | null;
  /** Its file can be loaded (`whatsappFileUrl`). */
  file: boolean;
  status: WhatsAppMessageStatus;
  /** While `failed`: why the provider refused or did not deliver it. */
  errorText?: string | null;
  /** The auto-reply rule that produced this message, when sent by rule. */
  autoRule?: "keyword" | "away" | "welcome" | null;
  /** The Pix charge carried by this message, if any. */
  pix?: WhatsAppMessagePix | null;
  /** Who wrote it in the app; null: from the phone. */
  sentByUserId: string | null;
  /** The agent that wrote it. */
  sentByAgentId: string | null;
  at: string;
  /** The message it answers, as the bubble quotes it. Absent on older servers. */
  quote?: WhatsAppQuote | null;
  /** Reactions on it, each emoji once, the most given first; `mine`: the number gave it. Absent on older servers. */
  reactions?: { emoji: string; count: number; mine: boolean }[];
  /** A photo's or a video's size, to draw its box before it loads. Absent on older servers. */
  size?: { width: number; height: number } | null;
  /** A picture for it loads from `whatsappThumbUrl` (a video's first frame). Absent on older servers. */
  thumb?: boolean;
  /** Client-only optimistic state for messages sent from this device before server confirmation. */
  local?: "pending" | "failed";
  /** Client-only correlation id kept across local → server handoff for a stable React key. */
  clientId?: string;
}

export interface WhatsAppQuote {
  id: string;
  fromMe: boolean;
  senderName: string;
  senderPhone: string | null;
  kind: string;
  /** Outside text. */
  body: string;
}

/** A file to send from a number (`sendFile`). */
export interface WhatsAppFileInput {
  chatId: string;
  file: Blob;
  fileName: string;
  caption?: string;
  /** A recording made in the app: goes as a voice message. */
  voice?: boolean;
  /** Send it as a document whatever it is (a video at its full quality). */
  asDocument?: boolean;
  /** The message it answers. */
  replyToId?: string | null;
}

/** What a file went as; `why`: a photo or a video went as a document because it was too large, or couldn't be made. */
export interface WhatsAppFileSent {
  chatId: string;
  kind: "image" | "video" | "audio" | "document";
  why?: "too_large" | "format" | null;
  messageId?: string | null;
}

/** Where a video's picture (its first frame) loads from. */
export function whatsappThumbUrl(orgId: string, accountId: string, messageId: string, base = "") {
  const path = `/api/app/organizations/${encodeURIComponent(orgId)}/whatsapp/accounts/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(messageId)}/thumb`;
  return `${base.replace(/\/+$/, "")}${path}`;
}

/**
 * Where a message's file loads from: our server, which fetches it from WhatsApp. `base` is the server for the
 * phone app (`""` on the web: the same origin).
 */
export function whatsappFileUrl(
  orgId: string,
  accountId: string,
  messageId: string,
  base = "",
  options: { as?: "m4a" } = {},
) {
  const path = `/api/app/organizations/${encodeURIComponent(orgId)}/whatsapp/accounts/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(messageId)}/file`;
  return `${base.replace(/\/+$/, "")}${path}${options.as ? `?as=${options.as}` : ""}`;
}

/** Where a conversation's profile photo loads from (our server fetches it from WhatsApp); null when it has none. */
export function whatsappPhotoUrl(
  orgId: string,
  accountId: string,
  chat: Pick<WhatsAppChat, "id" | "photo">,
  base = "",
) {
  if (!chat.photo) return null;
  const path = `/api/app/organizations/${encodeURIComponent(orgId)}/whatsapp/accounts/${encodeURIComponent(accountId)}/chats/${encodeURIComponent(chat.id)}/photo`;
  return `${base.replace(/\/+$/, "")}${path}`;
}

/** The voices a number's agent may speak in: `on` false when the server has no voice. */
export interface WhatsAppVoices {
  on: boolean;
  default: string;
  voices: { id: string; name: string; labels: string[] }[];
}

/** Where a voice's sample loads from (our server fetches it from the provider). */
export function whatsappVoicePreviewUrl(orgId: string, voiceId: string, base = "") {
  const path = `/api/app/organizations/${encodeURIComponent(orgId)}/whatsapp/voices/${encodeURIComponent(voiceId)}/preview`;
  return `${base.replace(/\/+$/, "")}${path}`;
}

export interface WhatsAppChatPage {
  chats: WhatsAppChat[];
  next: string | null;
}

export interface WhatsAppMessagePage {
  chat: WhatsAppChat;
  /** The latest first. */
  messages: WhatsAppMessage[];
  next: string | null;
}

export interface WhatsAppAccountPatch {
  label?: string;
  people?: string[];
  agentId?: string | null;
  instructions?: string;
  agentOn?: boolean;
  agentMode?: WhatsAppAgentMode;
  agentStyle?: Partial<WhatsAppAgentStyle>;
  autoReply?: Partial<WhatsAppAutoReplyConfig> | null;
  pixConfig?: WhatsAppPixConfig | null;
  kanbanBoardId?: string | null;
  teamDoug?: boolean;
}

export interface WhatsAppSendInput {
  chatId?: string;
  /** With its country code: starts a conversation. */
  phone?: string;
  text: string;
  replyToId?: string | null;
  /** With `chatId`: keep a text that doesn't leave in the conversation as `failed` instead of returning 502. */
  keepFailed?: boolean;
}

/** Input to `useSendWhatsApp`: wire fields plus an optional client-only quote preview for the optimistic bubble. */
export interface WhatsAppSendVariables extends WhatsAppSendInput {
  /** Client-only preview of the quoted message (never sent over the wire). */
  quote?: WhatsAppQuote | null;
}

/** Server response from `POST …/whatsapp/accounts/{accountId}/messages`. */
export interface WhatsAppSendResult {
  chatId: string;
  failed?: boolean;
  uncertain?: boolean;
  messageId?: string;
  error?: string;
}

/** A conversation's side panel: internal details, its portal client's work, its Kanban card and media counts. */
export interface WhatsAppChatDetails {
  chat: WhatsAppChat;
  portalWork: { id: string; title: string; status: string; type: string | null }[];
  kanbanCard: {
    id: string;
    boardId: string;
    listId: string;
    listName: string;
    title: string;
    due: string | null;
    done: boolean;
  } | null;
  kanbanBoard: {
    id: string;
    name: string;
    lists: { id: string; name: string }[];
  } | null;
  mediaCounts: {
    media: number;
    docs: number;
    links: number;
  };
}

/** What the number would answer to a simulated message (`POST …/accounts/{accountId}/simulate`). */
export interface WhatsAppSimulationResult {
  source: "rule" | "ai" | "none";
  ruleKind?: "keyword" | "away" | "welcome";
  action?: "reply" | "handoff" | "wait";
  messages: string[];
  note?: string;
  voice?: boolean;
  gif?: string;
}

/**
 * What thinks on a number (`GET …/whatsapp/accounts/{id}/brain`, docs/adr/doug-0004-whatsapp-bridge.md): its agent's
 * brain view with the number's own choice in its place. The agent stays who answers; only what thinks changes here.
 */
export interface WhatsAppBrain extends AgentBrain {
  /** The number answers with an AI of its own; false: with its agent's. */
  own: boolean;
  /** The API model the picker marks: the number's, else the agent's. */
  apiModel: string;
  /** What thinks here, as an agent's `brain` line (`agentThinks`). */
  line: AgentBrainLine | null;
}

/** A pick for the number: the model picker's choice for a plan (`brain`) or the API model (`model`). */
export interface WhatsAppBrainInput {
  brain?: { brain?: BrainKind; model?: string | null; account?: string | null; effort?: string | null } | null;
  model?: string;
}

/** A new direction worked into a number's instructions (`POST …/instructions/draft`): to be read, then saved. */
export interface WhatsAppInstructionsDraft {
  /** The recording in words; empty when only text went. */
  heard: string;
  /** The whole instructions with the direction in them. */
  instructions: string;
}

/** A WhatsApp group's autopilot (docs/adr/doug-0161-whatsapp-group-autopilot.md). */
export type WhatsAppGroupAutopilotMode = "off" | "suggest" | "reply_only" | "autopilot";
export type WhatsAppGroupTriggerMode = "mention" | "session" | "always";
export type WhatsAppGroupSenderPolicy = "team_only" | "allowlist" | "anyone";

export interface WhatsAppGroupConfig {
  chatId: string;
  accountId: string;
  /** False: the group follows the number's default (its agent answers when called, without tools). */
  configured: boolean;
  autopilotMode: WhatsAppGroupAutopilotMode;
  triggerMode: WhatsAppGroupTriggerMode;
  senderPolicy: WhatsAppGroupSenderPolicy;
  allowedSenderJids: string[];
  agentId: string | null;
  linkedChannelId: string | null;
  instructions: string;
  quietMinutes: number | null;
  updatedAt: string | null;
  canEdit: boolean;
}

export type WhatsAppGroupConfigInput = Partial<
  Pick<
    WhatsAppGroupConfig,
    "autopilotMode" | "triggerMode" | "senderPolicy" | "allowedSenderJids" | "agentId" | "quietMinutes"
  > & { instructions: string | null }
>;

export interface WhatsAppGroupInfo {
  supported: boolean;
  subject: string;
  description: string;
  participants: {
    jid: string;
    lid: string | null;
    phone: string | null;
    isAdmin: boolean;
    isSuperAdmin: boolean;
    member: { userId: string; name: string } | null;
  }[];
  config: WhatsAppGroupConfig;
}

/** Workspaces a WhatsApp number is shared with and other workspaces the caller manages (`doug-0172`). */
export interface WhatsAppAccountShares {
  accountId: string;
  sharedWith: { orgId: string; name: string; sharedAt: string }[];
  availableOrgs: { orgId: string; name: string }[];
}
