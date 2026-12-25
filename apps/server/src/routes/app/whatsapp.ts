import { createRoute, z } from "@hono/zod-openapi";
import { DEFAULT_VOICE_OUT, isVoiceOutId, VOICE_OUT_MAX_CHARS, WhatsAppGatewayError } from "@talos/adapters";
import {
  listWhatsAppAccountShares,
  makeWhatsAppLinkCode,
  setSharedGroupWorkspace,
  shareWhatsAppAccount,
  unshareWhatsAppAccount,
} from "@talos/engine";
import { requireActiveMembership, requirePermission } from "@talos/engine/organizations";
import {
  createMetaWhatsAppAccount,
  createWhatsAppAccount,
  listWhatsAppAccounts,
  logoutWhatsAppAccount,
  reconnectWhatsAppAccount,
  removeWhatsAppAccount,
  updateWhatsAppAccount,
  WHATSAPP_AGENT_MODES,
  WHATSAPP_AGENT_STYLE_BOUNDS,
  WHATSAPP_INSTRUCTIONS_MAX,
  WHATSAPP_LABEL_MAX,
} from "@talos/engine/whatsapp/accounts";
import {
  generateWhatsAppDossier,
  pauseWhatsAppChatAgent,
  simulateWhatsAppReply,
  suggestWhatsAppReply,
  WhatsAppAgentBusy,
  type WhatsAppAgentDeps,
} from "@talos/engine/whatsapp/agent";
import {
  clearWhatsAppBrain,
  getWhatsAppBrain,
  setWhatsAppBrain,
  WHATSAPP_BRAIN_KINDS,
} from "@talos/engine/whatsapp/brain";
import { setWhatsAppContact, whatsappPortalClients } from "@talos/engine/whatsapp/contacts";
import {
  createKanbanCardFromWhatsAppChat,
  deleteWhatsAppMessage,
  dismissWhatsAppSuggestion,
  forwardWhatsAppMessage,
  getWhatsAppChatDetails,
  listWhatsAppChatMedia,
  listWhatsAppChats,
  listWhatsAppMessages,
  listWhatsAppStickers,
  reactToWhatsAppMessage,
  readWhatsAppChat,
  requestWhatsAppHistory,
  retryWhatsAppMessage,
  sendWhatsAppDriveFile,
  sendWhatsAppFile,
  sendWhatsAppPix,
  sendWhatsAppSticker,
  sendWhatsAppSuggestion,
  sendWhatsAppText,
  sendWhatsAppVoiceText,
  typingInWhatsAppChat,
  updateWhatsAppChatMeta,
  WHATSAPP_CHAT_FILTERS,
  WHATSAPP_FORWARD_MAX,
  WHATSAPP_MEDIA_TABS,
  WHATSAPP_PAGE_MAX,
  WHATSAPP_TEXT_MAX,
  whatsappChatPhoto,
  whatsappMessageFileOnDisk,
  whatsappMessageThumb,
} from "@talos/engine/whatsapp/conversations";
import {
  getWhatsAppGroupConfig,
  setWhatsAppGroupConfig,
  WHATSAPP_GROUP_ALLOWLIST_MAX,
  WHATSAPP_GROUP_INSTRUCTIONS_MAX,
  WHATSAPP_GROUP_QUIET_MAX,
  whatsappGroupInfo,
} from "@talos/engine/whatsapp/groups";
import {
  draftWhatsAppInstructions,
  WHATSAPP_DIRECTION_AUDIO_MAX_BYTES,
  WHATSAPP_DIRECTION_MAX,
} from "@talos/engine/whatsapp/instructions";
import { WHATSAPP_SEND_FILE_MAX_BYTES } from "@talos/engine/whatsapp/media";
import {
  createWhatsAppQuickReply,
  deleteWhatsAppQuickReply,
  listWhatsAppQuickReplies,
  updateWhatsAppQuickReply,
  WHATSAPP_QUICK_REPLY_MAX,
} from "@talos/engine/whatsapp/quick-replies";
import { transcribeWhatsAppMessage } from "@talos/engine/whatsapp/transcribe";
import type { Context } from "hono";
import { servedFile } from "../../http/byte-range";
import { apiError, errorResponse } from "../../http/errors";
import { BadUpload, readStreamedUpload, type StreamedUpload, UploadTooLarge } from "../../http/multipart-stream";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  MULTIPART_SLACK_BYTES,
  OrgParams,
  requireSession,
  security,
  whatsappDeps,
} from "./context";
import { AgentBrain, BrainKind } from "./schemas";

const tags = ["WhatsApp"];

/** Messages one person may send through the gateway: a conversation's pace, not a broadcast's. */
export const WHATSAPP_SENDS_PER_PERSON = { limit: 30, windowMs: 60_000 };
/**
 * Conversations one number may start with phone numbers it never talked to, a day. Writing first to many strangers
 * is what WhatsApp bans numbers for, whoever types: past this the number only answers and continues conversations.
 */
export const WHATSAPP_NEW_CHATS_PER_NUMBER = { limit: 20, windowMs: 24 * 60 * 60_000 };
/** Drafts of a number's instructions one person may ask for: each one is a call to the number's AI. */
export const WHATSAPP_DRAFTS_PER_PERSON = { limit: 20, windowMs: 60 * 60_000 };
/** Suggestions, dossiers and tries one person may ask for: each one is a call to the number's AI. */
export const WHATSAPP_COPILOT_PER_PERSON = { limit: 60, windowMs: 60 * 60_000 };
/** Times one person may ask the phone for older messages: each one wakes the phone. */
export const WHATSAPP_HISTORY_PER_PERSON = { limit: 20, windowMs: 60_000 };
/** Files one person may load: a conversation full of pictures, opened and scrolled. */
export const WHATSAPP_FILES_PER_PERSON = { limit: 120, windowMs: 60_000 };
/** A list of conversations loads a photo each; the browser keeps them, so this is a first look at a few pages. */
export const WHATSAPP_PHOTOS_PER_PERSON = { limit: 300, windowMs: 60_000 };
/**
 * The types a browser may draw from our address: pictures, sound and video it can't run. Anything else (a PDF, an
 * HTML page, an SVG someone sent) is only ever downloaded: opened here it would run as our own page.
 */
const INLINE_TYPES = /^(image\/(jpeg|png|webp|gif)|audio\/[a-z0-9.+-]+|video\/(mp4|webm|3gpp|quicktime))$/;
const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "video/mp4": "mp4",
  "application/pdf": "pdf",
};

/** "Typing…" signals one person may send: the app tells it every few seconds while they write. */
export const WHATSAPP_TYPING_PER_PERSON = { limit: 60, windowMs: 60_000 };
/** Numbers one person may connect or reconnect: each try makes the gateway open a session with WhatsApp. */
export const WHATSAPP_CONNECTS_PER_PERSON = { limit: 10, windowMs: 60 * 60_000 };

const AccountParams = OrgParams.extend({
  accountId: z.uuid().openapi({ param: { name: "accountId", in: "path" } }),
});
const ChatParams = AccountParams.extend({
  chatId: z.uuid().openapi({ param: { name: "chatId", in: "path" } }),
});
const MessageParams = AccountParams.extend({
  messageId: z.uuid().openapi({ param: { name: "messageId", in: "path" } }),
});
/** A file's form fields besides the file (`POST …/files`), read after the file went to disk. */
const SendFileFields = z.object({
  chatId: z.uuid(),
  caption: z.string().max(WHATSAPP_TEXT_MAX).optional(),
  voice: z.enum(["true", "false"]).optional(),
  as: z.enum(["auto", "document"]).optional(),
  replyToId: z.uuid().optional(),
});

const STYLE = WHATSAPP_AGENT_STYLE_BOUNDS;
const AgentStyle = z
  .object({
    waitSeconds: z.number().int().min(STYLE.waitSeconds.min).max(STYLE.waitSeconds.max).openapi({
      description: "Seconds the agent waits after a message before it reads the conversation.",
    }),
    pace: z.enum(STYLE.paces).openapi({ description: "How fast it types: `fast`, `natural` or `slow`." }),
    messages: z.number().int().min(STYLE.messages.min).max(STYLE.messages.max).openapi({
      description: "The most messages one answer is split in. 1: always a single message.",
    }),
    quietMinutes: z.number().int().min(STYLE.quietMinutes.min).max(STYLE.quietMinutes.max).openapi({
      description: "Minutes it stays quiet in a conversation after a person wrote there.",
    }),
    voiceNotes: z.boolean().openapi({
      description:
        "It sends voice notes: always to a voice message, now and then on its own (needs a voice on the server).",
    }),
    voice: z.string().max(40).nullable().openapi({
      description: "The voice it speaks in (`…/whatsapp/voices`); null: the default one.",
    }),
  })
  .openapi("WhatsAppAgentStyle");

const AutoReply = z
  .object({
    enabled: z.boolean(),
    aiFallback: z.boolean().openapi({ description: "A message no rule answers goes on to the number's agent." }),
    timezone: z.string().max(60).openapi({ description: "An IANA zone, the one the hours are read in." }),
    cooldownMin: z.number().openapi({ description: "Minutes one conversation waits between two away messages." }),
    humanize: z.boolean().openapi({ description: "What the agent writes goes out without stock AI phrases." }),
    alwaysTranscribe: z.boolean().openapi({ description: "Every voice message received is put into words." }),
    welcome: z.object({ enabled: z.boolean(), text: z.string().max(4000) }),
    away: z
      .object({
        enabled: z.boolean(),
        start: z.string().max(5),
        end: z.string().max(5),
        days: z.array(z.number().int().min(0).max(6)).max(7),
        text: z.string().max(4000),
      })
      .openapi({ description: "The hours the number is open (`HH:MM`), days 0 (Sunday) to 6; no day: always closed." }),
    keywords: z
      .array(
        z.object({
          id: z.string().max(64),
          words: z.string().max(4000).openapi({ description: "Separated by commas." }),
          reply: z.string().max(4000),
          enabled: z.boolean(),
        }),
      )
      .max(100),
  })
  .openapi("WhatsAppAutoReply");

const PixConfig = z
  .object({ key: z.string().max(100), merchantName: z.string().max(100), city: z.string().max(100) })
  .openapi("WhatsAppPixConfig");

const Dossier = z
  .object({
    summary: z.string().max(2000).optional(),
    pain: z.string().max(1000).optional(),
    urgency: z.enum(["low", "normal", "high"]).optional(),
    nextStep: z.string().max(1000).optional(),
    dealValue: z.number().nullable().optional(),
    origin: z.string().max(200).nullable().optional(),
    updatedAt: z.string().optional(),
  })
  .openapi("WhatsAppDossier", { description: "What is known of the contact as a deal (outside text, shown as text)." });

const AgentMode = z.enum(WHATSAPP_AGENT_MODES);

const Suggestion = z
  .object({
    id: z.string(),
    agentId: z.string().nullable(),
    messages: z.array(z.string()),
    forMessageId: z.string().nullable(),
    action: z.enum(["reply", "handoff"]),
    note: z.string(),
    voice: z.boolean().optional(),
    createdAt: z.string(),
  })
  .openapi("WhatsAppChatSuggestion");

const Pix = z
  .object({
    brCode: z.string(),
    amount: z.number().openapi({ description: "In reais; 0: whoever pays types it." }),
    description: z.string(),
    txid: z.string(),
    key: z.string(),
  })
  .openapi("WhatsAppPix");

const Account = z
  .object({
    id: z.string(),
    label: z.string(),
    status: z.enum(["pending", "qr", "connected", "disconnected", "logged_out"]).openapi({
      description:
        "`pending`: made, its QR code is on its way. `qr`: a code is waiting to be read. `disconnected`: the session dropped and comes back by itself. `logged_out`: the phone removed it; reconnect for a new code.",
    }),
    phone: z.string().nullable().openapi({ description: "The number's digits once connected." }),
    pushName: z.string().openapi({ description: "The name the phone shows for itself (outside text)." }),
    qr: z.string().nullable().openapi({
      description:
        "A `data:image/png` address to show now, only to someone who may connect numbers; null when there is none or it is over a minute old (a new one follows, told by `whatsapp.changed`).",
    }),
    people: z.array(z.string()).openapi({ description: "User ids who read and answer its conversations." }),
    agentId: z.string().nullable().openapi({ description: "The agent that answers it; null: only people." }),
    instructions: z.string().nullable().openapi({
      description:
        "How the agent carries itself on this number (Markdown), on top of its own instructions; null for someone who can't change the number.",
    }),
    agentOn: z.boolean().openapi({
      description:
        "The agent answers this number's conversations now: only someone who wrote, never a group, and never a conversation where a person wrote in the last hour.",
    }),
    agentMode: AgentMode.openapi({
      description:
        "`auto`: agent sends replies itself. `suggest`: agent leaves a suggestion in the chat for a person to send.",
    }),
    agentStyle: AgentStyle,
    ownAi: z.boolean().openapi({
      description:
        "The number answers with an AI of its own (`GET …/brain`), its agent's untouched; false: with its agent's own.",
    }),
    teamDoug: z.boolean().openapi({
      description:
        "The team talks with the workspace's Doug on this number: a member's messages go to their own conversation with it, with all it can do there; everyone else stays with the number's agent or its people.",
    }),
    provider: z.enum(["evolution", "meta"]).openapi({
      description: "What carries it: the server's gateway (`evolution`) or Meta's own Cloud API.",
    }),
    autoReply: AutoReply.nullable(),
    pixConfig: PixConfig.nullable(),
    kanbanBoardId: z.string().nullable().openapi({ description: "The board its conversations become cards on." }),
    unreadCount: z.number().int().openapi({ description: "Unread messages; 0 for someone not on its list." }),
    needsPersonCount: z.number().int().openapi({ description: "Conversations waiting for a person." }),
    suggestionsCount: z.number().int().openapi({ description: "Conversations with a pending reply suggestion." }),
    mine: z.boolean().openapi({ description: "The asker is on its list." }),
    manage: z.boolean().openapi({ description: "The asker may change or remove it." }),
    shared: z.boolean().optional().openapi({ description: "True when shared from another workspace (doug-0172)." }),
    sharedFromOrgId: z.string().nullable().optional(),
    sharedFromOrgName: z.string().nullable().optional(),
    sharedOrgIds: z.array(z.string()).optional(),
    createdAt: z.string(),
  })
  .openapi("WhatsAppAccount");

const Chat = z
  .object({
    id: z.string(),
    phone: z.string().nullable().openapi({ description: "The other person's digits; null for a group." }),
    name: z.string().openapi({ description: "As WhatsApp tells it (outside text); empty until it does." }),
    group: z.boolean(),
    lastAt: z.string().nullable(),
    lastText: z.string().openapi({ description: "The latest message's words (outside text); empty for a file." }),
    lastKind: z.string(),
    lastFromMe: z.boolean(),
    lastStatus: z.enum(["received", "sent", "delivered", "read", "failed", "uncertain"]).nullable().openapi({
      description: "While the latest message is ours: how far it got (the list's ticks). null for theirs.",
    }),
    unread: z.number().int(),
    agent: z.enum(["on", "quiet", "off", "person"]).nullable().openapi({
      description:
        "Where the number's agent stands here. `on`: it answers. `quiet`: a person wrote here less than an hour ago, it answers again at `agentQuietUntil`. `off`: someone turned it off here. `person`: it left the conversation to a person (`agentNote`). null: no agent answers this conversation (the number has none on, or it is a group).",
    }),
    agentQuietUntil: z.string().nullable(),
    agentNote: z.string().openapi({
      description:
        "While `agent` is `person`: why, in the agent's own words (written by a model: show it as text), or `limit` (it answered as much as it may in a day) or `failed` (its AI account didn't answer).",
    }),
    photo: z.boolean().openapi({
      description:
        "Its profile photo may be loaded (`…/chats/{chatId}/photo`); false: it has none we know of, so draw its initials.",
    }),
    member: z.string().nullable().openapi({
      description:
        "The contact is this member of the workspace: their messages go to their conversation with the number's agent, and its answers come back here.",
    }),
    client: z.string().nullable().openapi({
      description: "The contact is this client of the approval portal: the agent's answers read their own work.",
    }),
    crmContactId: z.uuid().nullable().openapi({
      description: "Linked internal CRM contact id (doug-0088).",
    }),
    tags: z.array(z.string()),
    notes: z.string(),
    checklist: z.array(z.object({ id: z.string(), text: z.string(), done: z.boolean() })),
    dossier: Dossier.nullable(),
    kanbanCardId: z.string().nullable(),
    pausedUntil: z.string().nullable().openapi({ description: "Nothing answers on its own here until then." }),
    awaitingReply: z.boolean().openapi({ description: "The latest message is the contact's." }),
    needsPerson: z.boolean().openapi({
      description: "It waits for a person (`filter=needs_person`), even where the agent has since been turned off.",
    }),
    suggestion: Suggestion.nullable(),
    workspaceOrgId: z.string().nullable().optional(),
    workspaceName: z.string().nullable().optional(),
  })
  .openapi("WhatsAppChat");

const Message = z
  .object({
    id: z.string(),
    chatId: z.string(),
    fromMe: z.boolean(),
    senderName: z.string().openapi({ description: "Outside text." }),
    senderPhone: z.string().nullable(),
    kind: z.string().openapi({
      description:
        "`text`, `image`, `video`, `audio`, `document`, `sticker`, `location`, `contact`, `poll`, `other`, or `deleted` (taken back for everyone: no words, no file).",
    }),
    body: z.string().openapi({ description: "A text, or a file's caption (outside text)." }),
    replyToId: z.string().nullable(),
    media: z
      .object({ mimeType: z.string(), fileName: z.string().nullable(), seconds: z.number().nullable() })
      .nullable(),
    wave: z.array(z.number()).nullable().openapi({
      description: "A voice message's bars as WhatsApp draws them (about 64, each 0 to 100); null for anything else.",
    }),
    file: z.boolean().openapi({
      description: "Its file can be loaded with `GET …/accounts/{accountId}/messages/{messageId}/file`.",
    }),
    status: z.enum(["received", "sent", "delivered", "read", "failed", "uncertain"]),
    errorText: z.string().nullable().optional().openapi({ description: "While `failed`: why it didn't leave." }),
    autoRule: z
      .enum(["keyword", "away", "welcome"])
      .nullable()
      .optional()
      .openapi({ description: "The rule that wrote it." }),
    pix: Pix.nullable().optional().openapi({ description: "The Pix charge it carries." }),
    sentByUserId: z.string().nullable().openapi({ description: "Who wrote it here; null: from the phone." }),
    sentByAgentId: z
      .string()
      .nullable()
      .openapi({ description: "The agent that wrote it, when the number's agent answered." }),
    at: z.string(),
    quote: z
      .object({
        id: z.string(),
        fromMe: z.boolean(),
        senderName: z.string(),
        senderPhone: z.string().nullable(),
        kind: z.string(),
        body: z.string().openapi({ description: "Outside text, at most 300 characters." }),
      })
      .nullable()
      .openapi({ description: "The message it answers, as the bubble quotes it; null: none, or one not kept here." }),
    reactions: z
      .array(z.object({ emoji: z.string(), count: z.number().int(), mine: z.boolean() }))
      .openapi({ description: "Each emoji once, the most given first; `mine`: the number gave it." }),
    size: z
      .object({ width: z.number(), height: z.number() })
      .nullable()
      .openapi({ description: "A photo's or a video's size as WhatsApp told it; null: unknown." }),
    thumb: z.boolean().openapi({
      description: "A picture for it loads with `GET …/messages/{messageId}/thumb` (a video's first frame).",
    }),
  })
  .openapi("WhatsAppMessage");

const Page = z.object({
  before: z.iso.datetime().optional().openapi({ description: "The `next` of the page before." }),
  limit: z.coerce.number().int().min(1).max(WHATSAPP_PAGE_MAX).optional().openapi({ description: "Default 50." }),
});

const gatewayDown = { 502: errorResponse("The WhatsApp gateway refused or didn't answer (`whatsapp.unavailable`)") };
const tooMany = { 429: errorResponse("Too many tries (`rate_limited`)") };
const off =
  "404 while the server has no WhatsApp gateway (`WHATSAPP_GATEWAY_URL`), and for a number the asker isn't listed on.";

/**
 * WhatsApp numbers and their conversations. The gateway is reached only from here, with keys that never leave the
 * server. Connecting and changing a number: `manage_connectors`; its conversations: the people on its list.
 */
export function whatsappRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const wa = whatsappDeps(deps);
  const limited = async (key: string, limit: { limit: number; windowMs: number }) =>
    !(await deps.adapters.rateLimiter.consume(key, limit)).allowed;

  /** Runs a call that reaches the gateway: its refusal is a 502 of ours, never a 500. */
  const reaching = async <T>(c: Context, call: () => Promise<T>) => {
    try {
      return { value: await call() };
    } catch (error) {
      if (!(error instanceof WhatsAppGatewayError)) throw error;
      deps.log?.warn("WhatsApp gateway call failed", { status: error.status, error: error.message });
      return { refused: apiError(c, 502, "whatsapp.unavailable", "WhatsApp isn't answering right now") };
    }
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp",
      tags,
      security,
      summary: "The WhatsApp numbers the asker may use (members)",
      description:
        "`on`: WhatsApp is on (always: a number of Meta's Cloud API needs no gateway). `qr`: the server has a gateway, so numbers may be connected by QR code; false: only Meta's Cloud API (`POST …/whatsapp/accounts/meta`). Someone who manages connectors gets every number (`manage`), anyone else only the ones they are listed on. A change to a number or its conversations is told to its people as the user event `whatsapp.changed` (`accountId`, `chatId` when it is about one conversation).",
      request: { params: OrgParams },
      responses: {
        200: json(z.object({ on: z.boolean(), qr: z.boolean(), manage: z.boolean(), accounts: z.array(Account) })),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(await listWhatsAppAccounts(wa, c.get("user").id, orgId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts",
      tags,
      security,
      summary: "Connect a WhatsApp number (manage_connectors)",
      description: `Makes the number and starts its session; its QR code arrives a moment later (\`whatsapp.changed\`, then \`qr\` on the number). The asker starts on its list. ${off}`,
      request: {
        params: OrgParams,
        body: body(z.object({ label: z.string().trim().min(1).max(WHATSAPP_LABEL_MAX) })),
      },
      responses: { 201: json(Account, "Created"), ...tooMany, ...gatewayDown, ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-connect:${user.id}`, WHATSAPP_CONNECTS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const made = await reaching(c, () => createWhatsAppAccount(wa, user.id, orgId, c.req.valid("json")));
      return made.refused ?? c.json(made.value, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}",
      tags,
      security,
      summary: "Rename a number, choose its people and the agent that answers it (manage_connectors)",
      description: "`people` replaces the list (members of the workspace). `agentId` null: only people answer it.",
      request: {
        params: AccountParams,
        body: body(
          z.object({
            label: z.string().trim().min(1).max(WHATSAPP_LABEL_MAX).optional(),
            people: z.array(z.string().min(1).max(64)).max(50).optional(),
            agentId: z.uuid().nullable().optional(),
            instructions: z.string().max(WHATSAPP_INSTRUCTIONS_MAX).optional(),
            agentOn: z.boolean().optional().openapi({ description: "400 to turn it on with no agent chosen." }),
            agentMode: AgentMode.optional().openapi({
              description: "`auto` to reply automatically, `suggest` to prepare replies for a person to send.",
            }),
            agentStyle: AgentStyle.partial().optional(),
            autoReply: AutoReply.partial().nullable().optional().openapi({
              description: "Replaces the whole configuration: what is left out is the default's. null: none.",
            }),
            pixConfig: PixConfig.nullable().optional(),
            kanbanBoardId: z.uuid().nullable().optional(),
            teamDoug: z
              .boolean()
              .optional()
              .openapi({ description: "Talk with the Doug on this number. 400 `whatsapp.no_doug` without one." }),
          }),
        ),
      },
      responses: { 200: json(Account), ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      return c.json(await updateWhatsAppAccount(wa, c.get("user").id, orgId, accountId, c.req.valid("json")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/reconnect",
      tags,
      security,
      summary: "A new QR code for a number that is out (manage_connectors)",
      description: `400 while the number is connected. ${off}`,
      request: { params: AccountParams },
      responses: { 200: json(Account), ...tooMany, ...gatewayDown, ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-connect:${user.id}`, WHATSAPP_CONNECTS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const again = await reaching(c, () => reconnectWhatsAppAccount(wa, user.id, orgId, accountId));
      return again.refused ?? c.json(again.value, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/logout",
      tags,
      security,
      summary: "Disconnect a number's WhatsApp Web session (manage_connectors)",
      description:
        "Ends the session on the phone and clears the gateway's keys. The number and conversations stay here; reconnecting shows a new QR code. " +
        "`offline` while the gateway doesn't answer.",
      request: { params: AccountParams },
      responses: { 200: json(Account), ...gatewayDown, ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      const out = await reaching(c, () => logoutWhatsAppAccount(wa, c.get("user").id, orgId, accountId));
      return out.refused ?? c.json(out.value, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}",
      tags,
      security,
      summary: "Remove a number and its conversations here (manage_connectors)",
      description:
        "Its session ends on the phone too. `leftover`: why the gateway's side couldn't be cleaned (it didn't answer); the number is gone here all the same.",
      request: { params: AccountParams },
      responses: { 200: json(z.object({ removed: z.boolean(), leftover: z.string().nullable() })), ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      return c.json(await removeWhatsAppAccount(wa, c.get("user").id, orgId, accountId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats",
      tags,
      security,
      summary: "A number's conversations, the latest first (its people)",
      description:
        "`q` finds words in the contact, its tags or any of its messages, or a phone number. `filter` keeps one kind.",
      request: {
        params: AccountParams,
        query: Page.extend({
          q: z.string().max(200).optional(),
          filter: z.enum(WHATSAPP_CHAT_FILTERS).optional(),
        }),
      },
      responses: { 200: json(z.object({ chats: z.array(Chat), next: z.string().nullable() })), ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      return c.json(await listWhatsAppChats(wa, c.get("user").id, orgId, accountId, c.req.valid("query")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/messages",
      tags,
      security,
      summary: "A conversation's messages, the latest first (the number's people)",
      description: "Only what arrived or was sent since the number was connected here: WhatsApp's history isn't read.",
      request: { params: ChatParams, query: Page },
      responses: {
        200: json(z.object({ chat: Chat, messages: z.array(Message), next: z.string().nullable() })),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      return c.json(
        await listWhatsAppMessages(wa, c.get("user").id, orgId, accountId, chatId, c.req.valid("query")),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/messages",
      tags,
      security,
      summary: "Send a text from the number (its people)",
      description: `Into a conversation it has (\`chatId\`) or to a phone number with its country code (\`phone\`), which starts one. 400 while the number isn't connected; 429 past 30 messages a minute, and \`whatsapp.new_chats_limit\` past 20 conversations started by phone number in a day for this number. ${off}`,
      request: {
        params: AccountParams,
        body: body(
          z.object({
            chatId: z.uuid().optional(),
            phone: z.string().max(32).optional(),
            text: z.string().min(1).max(WHATSAPP_TEXT_MAX),
            replyToId: z.uuid().nullable().optional(),
            keepFailed: z.boolean().optional().openapi({
              description:
                "With `chatId`, keep a refused text as `failed` and an unconfirmed one as `uncertain`. Only `failed` allows retry.",
            }),
          }),
        ),
      },
      responses: {
        201: json(
          z.object({
            chatId: z.string(),
            failed: z.boolean().optional(),
            uncertain: z
              .boolean()
              .optional()
              .openapi({ description: "Delivery could not be confirmed. Check WhatsApp before sending again." }),
            messageId: z.string().optional(),
            error: z.string().optional(),
          }),
          "Sent, refused or awaiting verification",
        ),
        ...tooMany,
        ...gatewayDown,
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-send:${user.id}`, WHATSAPP_SENDS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      if (c.req.valid("json").phone && (await limited(`whatsapp-new:${accountId}`, WHATSAPP_NEW_CHATS_PER_NUMBER))) {
        return apiError(c, 429, "whatsapp.new_chats_limit", "This number started too many conversations today");
      }
      const sent = await reaching(c, () => sendWhatsAppText(wa, user.id, orgId, accountId, c.req.valid("json")));
      return sent.refused ?? c.json(sent.value, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/read",
      tags,
      security,
      summary: "The asker opened the conversation: nothing in it is unread (the number's people)",
      description: "The other side sees its messages read, as opening the conversation on the phone does.",
      request: { params: ChatParams },
      responses: { 200: json(z.object({ read: z.number().int() })), ...errors },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      return c.json(await readWhatsAppChat(wa, c.get("user").id, orgId, accountId, chatId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/typing",
      tags,
      security,
      summary: "The asker is writing in the conversation, or stopped (the number's people)",
      description:
        "The other side sees \"typing…\", as when someone writes in WhatsApp's own apps. Tell it every few seconds while the person writes and `typing: false` when they stop. `told` false: the gateway didn't take it, which stops nothing.",
      request: {
        params: ChatParams,
        body: body(
          z.object({
            typing: z.boolean(),
            recording: z.boolean().optional().openapi({
              description: 'With `typing`: "recording audio…" instead, while a voice message is held.',
            }),
          }),
        ),
      },
      responses: { 200: json(z.object({ told: z.boolean() })), ...tooMany, ...errors },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-typing:${user.id}`, WHATSAPP_TYPING_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const { typing, recording } = c.req.valid("json");
      return c.json(await typingInWhatsAppChat(wa, user.id, orgId, accountId, chatId, typing, recording), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/files",
      tags,
      security,
      summary: "Send a file or a voice message from the number (its people)",
      description:
        "A form with the file in `file`, read as it arrives (never whole in memory), up to 2 GB: WhatsApp's own limit for a file. It goes as WhatsApp's app sends it (docs/adr/doug-0034-whatsapp-files.md, addendum 2026-11-21): a photo as a photo (a HEIC made a JPEG), a video as a video (made an MP4 WhatsApp plays, at most 720p when it has to be made again), a recording as a voice message (any audio, or `voice: true`), anything else as a document. `as: document` sends it as a document whatever it is (a video's full quality). A video past 100 MB, which WhatsApp sends only as a document, goes as one: `why` says `too_large` (`format`: it couldn't be made into what WhatsApp plays). `caption` goes with a photo, a video or a document; `replyToId` quotes a message. 413 past 2 GB; 400 while the number isn't connected; 429 past 30 sends a minute.",
      request: {
        params: AccountParams,
        body: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: {
                type: "object" as const,
                required: ["file", "chatId"],
                properties: {
                  file: { type: "string" as const, format: "binary" },
                  chatId: { type: "string" as const, format: "uuid" },
                  caption: { type: "string" as const, description: `At most ${WHATSAPP_TEXT_MAX} characters.` },
                  voice: { type: "string" as const, enum: ["true", "false"] },
                  as: { type: "string" as const, enum: ["auto", "document"] },
                  replyToId: { type: "string" as const, format: "uuid" },
                },
              },
            },
          },
        },
      },
      responses: {
        201: json(
          z.object({
            chatId: z.string(),
            kind: z.enum(["image", "video", "audio", "document"]),
            why: z.enum(["too_large", "format"]).nullable(),
            messageId: z.string().nullable(),
          }),
          "Sent",
        ),
        413: errorResponse("The file is too large (`too_large`)"),
        ...tooMany,
        ...gatewayDown,
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-send:${user.id}`, WHATSAPP_SENDS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      let upload: StreamedUpload;
      try {
        upload = await readStreamedUpload(c.req.raw, {
          maxFileBytes: WHATSAPP_SEND_FILE_MAX_BYTES,
          fieldBytes: MULTIPART_SLACK_BYTES,
        });
      } catch (error) {
        if (error instanceof UploadTooLarge) return apiError(c, 413, "too_large", "The file is too large");
        if (error instanceof BadUpload) return apiError(c, 400, "invalid_request", error.message);
        throw error;
      }
      try {
        const fields = SendFileFields.safeParse(upload.fields);
        if (!fields.success) return apiError(c, 400, "invalid_request", "Send the conversation in chatId");
        const file = upload.file;
        if (!file) return apiError(c, 400, "invalid_request", "Send the file in the field file");
        const form = fields.data;
        const sent = await reaching(c, () =>
          sendWhatsAppFile(wa, user.id, orgId, accountId, {
            chatId: form.chatId,
            path: file.path,
            size: file.size,
            mimeType: file.contentType ?? "",
            fileName: file.name,
            caption: form.caption,
            voice: form.voice === "true",
            document: form.as === "document",
            replyToId: form.replyToId ?? null,
          }),
        );
        return sent.refused ?? c.json(sent.value, 201);
      } finally {
        await upload.discard();
      }
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/stickers",
      tags,
      security,
      summary: "The stickers the number sent or received lately (its people)",
      description:
        "The latest first, each once, up to 60. Each is a message's id: its picture loads with `GET …/messages/{messageId}/file`, and `POST …/stickers` sends it again.",
      request: { params: AccountParams },
      responses: {
        200: json(z.object({ stickers: z.array(z.object({ messageId: z.string(), at: z.string() })) })),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      return c.json(await listWhatsAppStickers(wa, c.get("user").id, orgId, accountId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/stickers",
      tags,
      security,
      summary: "Send a sticker the number already has (its people)",
      description:
        "`messageId`: a message of this number that carried the sticker. It goes as a still sticker: one that moved arrives without its motion. 400 while the number isn't connected, or when the message isn't a sticker of this number; 429 past 30 sends a minute.",
      request: { params: AccountParams, body: body(z.object({ chatId: z.uuid(), messageId: z.uuid() })) },
      responses: { 201: json(z.object({ chatId: z.string() }), "Sent"), ...tooMany, ...gatewayDown, ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-send:${user.id}`, WHATSAPP_SENDS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const sent = await reaching(c, () => sendWhatsAppSticker(wa, user.id, orgId, accountId, c.req.valid("json")));
      return sent.refused ?? c.json(sent.value, 201);
    },
  );

  // A conversation's profile photo, for the number's people: what the list's and the header's `<img>` load. This
  // server fetches it from WhatsApp's own (`whatsappChatPhoto`); the browser keeps it for six hours. 404: none.
  app.get("/organizations/:orgId/whatsapp/accounts/:accountId/chats/:chatId/photo", async (c) => {
    const params = z.object({ orgId: z.uuid(), accountId: z.uuid(), chatId: z.uuid() }).safeParse({
      orgId: c.req.param("orgId"),
      accountId: c.req.param("accountId"),
      chatId: c.req.param("chatId"),
    });
    if (!params.success) return apiError(c, 400, "invalid_request", "Not a conversation");
    const user = c.get("user");
    if (await limited(`whatsapp-photo:${user.id}`, WHATSAPP_PHOTOS_PER_PERSON)) {
      return apiError(c, 429, "rate_limited", "Slow down");
    }
    const { orgId, accountId, chatId } = params.data;
    const got = await reaching(c, () => whatsappChatPhoto(wa, user.id, orgId, accountId, chatId));
    if (got.refused) return got.refused;
    const photo = got.value;
    return new Response(photo.bytes, {
      headers: {
        "Content-Type": photo.mimeType,
        "Content-Length": String(photo.bytes.byteLength),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, max-age=21600",
      },
    });
  });

  const MessageParam = z.object({ orgId: z.uuid(), accountId: z.uuid(), messageId: z.uuid() });
  const messageParams = (c: Context) =>
    MessageParam.safeParse({
      orgId: c.req.param("orgId"),
      accountId: c.req.param("accountId"),
      messageId: c.req.param("messageId"),
    });

  // A message's file, for the number's people: what an `<img>`, an `<audio>`, a player or a download link loads. Kept on
  // this server once fetched from WhatsApp, and served in pieces (`Range`), which a player needs to start at once and
  // to jump anywhere: an iPhone's plays nothing without them. `?as=m4a`: a voice message as AAC, which an iPhone plays
  // (WhatsApp's are Ogg Opus). A range counts once per file against the person's limit: a video asks for dozens.
  // Never drawn as a page (`INLINE_TYPES`).
  app.get("/organizations/:orgId/whatsapp/accounts/:accountId/messages/:messageId/file", async (c) => {
    const params = messageParams(c);
    if (!params.success) return apiError(c, 400, "invalid_request", "Not a message");
    const user = c.get("user");
    const range = c.req.header("range");
    const first = !range || /^bytes=0-/.test(range.trim());
    if (first && (await limited(`whatsapp-file:${user.id}`, WHATSAPP_FILES_PER_PERSON))) {
      return apiError(c, 429, "rate_limited", "Slow down");
    }
    const { orgId, accountId, messageId } = params.data;
    const as = c.req.query("as") === "m4a" ? "m4a" : undefined;
    const got = await reaching(c, () => whatsappMessageFileOnDisk(wa, user.id, orgId, accountId, messageId, { as }));
    if (got.refused) return got.refused;
    const file = got.value;
    const type = file.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
    const inline = INLINE_TYPES.test(type);
    const name = (file.fileName ?? `whatsapp-${messageId.slice(0, 8)}.${EXTENSIONS[type] ?? "bin"}`).replace(
      /[\r\n"\\/]/g,
      "_",
    );
    return servedFile(Bun.file(file.path), file.size, range, {
      "Content-Type": inline ? type : "application/octet-stream",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, max-age=86400, immutable",
    });
  });

  // The picture a video shows before it plays (`whatsappMessageThumb`): its first frame. 404: none.
  app.get("/organizations/:orgId/whatsapp/accounts/:accountId/messages/:messageId/thumb", async (c) => {
    const params = messageParams(c);
    if (!params.success) return apiError(c, 400, "invalid_request", "Not a message");
    const user = c.get("user");
    if (await limited(`whatsapp-photo:${user.id}`, WHATSAPP_PHOTOS_PER_PERSON)) {
      return apiError(c, 429, "rate_limited", "Slow down");
    }
    const { orgId, accountId, messageId } = params.data;
    const got = await reaching(c, () => whatsappMessageThumb(wa, user.id, orgId, accountId, messageId));
    if (got.refused) return got.refused;
    if (!got.value) return apiError(c, 404, "not_found", "This message has no picture");
    const body =
      "bytes" in got.value ? new Blob([got.value.bytes as Uint8Array<ArrayBuffer>]) : Bun.file(got.value.path);
    return new Response(body, {
      headers: {
        "Content-Type": "image/jpeg",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, max-age=86400",
      },
    });
  });

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/messages/{messageId}/reaction",
      tags,
      security,
      summary: "React to a message as the number (its people)",
      description:
        "One emoji, as WhatsApp keeps one per person: a new one replaces the number's, an empty one takes it back. The other side sees it at once. 400 while the number isn't connected.",
      request: {
        params: MessageParams,
        body: body(z.object({ emoji: z.string().max(32) })),
      },
      responses: { 200: json(z.object({ emoji: z.string() })), ...tooMany, ...gatewayDown, ...errors },
    }),
    async (c) => {
      const { orgId, accountId, messageId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-send:${user.id}`, WHATSAPP_SENDS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const { emoji } = c.req.valid("json");
      const done = await reaching(c, () => reactToWhatsAppMessage(wa, user.id, orgId, accountId, messageId, emoji));
      return done.refused ?? c.json(done.value, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/messages/{messageId}",
      tags,
      security,
      summary: "Delete one of the number's own messages for everyone (its people)",
      description:
        "As WhatsApp's \"Delete for everyone\": the other side and this conversation show that it was deleted. Only the number's own messages, in their first two days (400 otherwise).",
      request: { params: MessageParams },
      responses: { 200: json(z.object({ deleted: z.boolean() })), ...gatewayDown, ...errors },
    }),
    async (c) => {
      const { orgId, accountId, messageId } = c.req.valid("param");
      const done = await reaching(c, () => deleteWhatsAppMessage(wa, c.get("user").id, orgId, accountId, messageId));
      return done.refused ?? c.json(done.value, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/messages/{messageId}/forward",
      tags,
      security,
      summary: "Forward a message to other conversations of the number (its people)",
      description: `Its words, or its file as the same kind (a voice message stays one). To 1 to ${WHATSAPP_FORWARD_MAX} conversations, as WhatsApp allows; each counts as a send.`,
      request: {
        params: MessageParams,
        body: body(z.object({ chatIds: z.array(z.uuid()).min(1).max(WHATSAPP_FORWARD_MAX) })),
      },
      responses: { 200: json(z.object({ chatIds: z.array(z.string()) })), ...tooMany, ...gatewayDown, ...errors },
    }),
    async (c) => {
      const { orgId, accountId, messageId } = c.req.valid("param");
      const user = c.get("user");
      const { chatIds } = c.req.valid("json");
      for (const _ of chatIds) {
        if (await limited(`whatsapp-send:${user.id}`, WHATSAPP_SENDS_PER_PERSON)) {
          return apiError(c, 429, "rate_limited", "Slow down");
        }
      }
      const done = await reaching(c, () => forwardWhatsAppMessage(wa, user.id, orgId, accountId, messageId, chatIds));
      return done.refused ?? c.json(done.value, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/history",
      tags,
      security,
      summary: "Ask the phone for the conversation's older messages (the number's people)",
      description:
        "Up to 50 messages from before the oldest one kept here. They arrive a moment later (`whatsapp.changed`), only while the phone is on and still has them: an answer here says the phone was asked, not that anything came. 400 while the number isn't connected.",
      request: { params: ChatParams },
      responses: { 202: json(z.object({ asked: z.number().int() }), "Asked"), ...tooMany, ...gatewayDown, ...errors },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-history:${user.id}`, WHATSAPP_HISTORY_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const asked = await reaching(c, () => requestWhatsAppHistory(wa, user.id, orgId, accountId, chatId));
      return asked.refused ?? c.json(asked.value, 202);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/agent",
      tags,
      security,
      summary: "Turn the number's agent on or off in one conversation (the number's people)",
      description:
        "`on: false`: it says nothing more here until someone turns it back on. `on: true` gives the conversation back to it: whatever kept it quiet (a person who wrote, its own handoff) is cleared, and a message still waiting gets its answer. `on: false` with `pauseMinutes`: quiet for that long, then on again by itself.",
      request: {
        params: ChatParams,
        body: body(
          z.object({
            on: z.boolean(),
            pauseMinutes: z
              .number()
              .int()
              .min(1)
              .max(31 * 24 * 60)
              .nullable()
              .optional(),
          }),
        ),
      },
      responses: { 200: json(z.object({ on: z.boolean(), pausedUntil: z.string().optional() })), ...errors },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      return c.json(
        await pauseWhatsAppChatAgent(wa, c.get("user").id, orgId, accountId, chatId, c.req.valid("json")),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp/clients",
      tags,
      security,
      summary: "The approval portal's clients a contact may be (members of the workspace)",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ clients: z.array(z.string()) })), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      await requireActiveMembership(wa.db, c.get("user").id, orgId);
      return c.json({ clients: await whatsappPortalClients(wa, orgId) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp/voices",
      tags,
      security,
      summary: "The voices a number's agent may speak in (whoever manages connectors)",
      description:
        "`on`: the server has a voice (ElevenLabs). `default`: the one used until a number picks another. 502 when the provider doesn't answer.",
      request: { params: OrgParams },
      responses: {
        200: json(
          z.object({
            on: z.boolean(),
            default: z.string(),
            voices: z.array(z.object({ id: z.string(), name: z.string(), labels: z.array(z.string()) })),
          }),
        ),
        ...gatewayDown,
        ...errors,
      },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      await requirePermission(wa.db, c.get("user").id, orgId, "manage_connectors");
      // A voice paid by the workspace's Doug Wallet is on only while it can pay (docs/adr/doug-0135-doug-wallet.md §8.6).
      const spoken = wa.voiceOut && (!wa.voiceOut.availableFor || (await wa.voiceOut.availableFor(orgId)));
      if (!wa.voiceOut || !spoken) return c.json({ on: false, default: DEFAULT_VOICE_OUT, voices: [] }, 200);
      try {
        return c.json({ on: true, default: DEFAULT_VOICE_OUT, voices: await wa.voiceOut.voices() }, 200);
      } catch (error) {
        deps.log?.warn("Voice list failed", { error: String(error) });
        return apiError(c, 502, "whatsapp.voice_unavailable", "The voice provider isn't answering right now");
      }
    },
  );

  // A voice's sample, for the number's settings: fetched by this server from the provider's own storage.
  app.get("/organizations/:orgId/whatsapp/voices/:voiceId/preview", async (c) => {
    const orgId = c.req.param("orgId");
    const voiceId = c.req.param("voiceId");
    if (!z.uuid().safeParse(orgId).success || !isVoiceOutId(voiceId)) {
      return apiError(c, 400, "invalid_request", "Not a voice");
    }
    await requirePermission(wa.db, c.get("user").id, orgId, "manage_connectors");
    const sample = await wa.voiceOut?.preview(voiceId).catch(() => null);
    if (!sample) return apiError(c, 404, "not_found", "This voice has no sample");
    return new Response(sample.bytes, {
      headers: {
        "Content-Type": sample.mimeType,
        "Content-Length": String(sample.bytes.byteLength),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, max-age=86400",
      },
    });
  });

  app.openapi(
    createRoute({
      method: "put",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/contact",
      tags,
      security,
      summary: "Say who the contact is: a member of the workspace, a portal client, or neither (the number's people)",
      description:
        "`member`: a member's messages go to their own conversation with the number's agent, which answers with all it has, and its answers come back to WhatsApp. Only that member, or someone who manages members, sets it (403). `client`: the agent's answers read that client's own work on the portal's board. One or the other; both null: neither. Audited as `whatsapp.contact_set`. 400 for a group, a non-member or an unknown client.",
      request: {
        params: ChatParams,
        body: body(
          z.object({
            member: z.string().max(100).nullable().optional(),
            client: z.string().max(60).nullable().optional(),
          }),
        ),
      },
      responses: { 200: json(z.object({ member: z.string().nullable(), client: z.string().nullable() })), ...errors },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      return c.json(await setWhatsAppContact(wa, c.get("user").id, orgId, accountId, chatId, c.req.valid("json")), 200);
    },
  );

  // A WhatsApp group's autopilot (docs/adr/doug-0161-whatsapp-group-autopilot.md).
  const GroupChatParams = OrgParams.extend({ chatId: z.uuid().openapi({ param: { name: "chatId", in: "path" } }) });
  const GroupConfig = z
    .object({
      chatId: z.string(),
      accountId: z.string(),
      configured: z.boolean(),
      autopilotMode: z.enum(["off", "suggest", "reply_only", "autopilot"]),
      triggerMode: z.enum(["mention", "session", "always"]),
      senderPolicy: z.enum(["team_only", "allowlist", "anyone"]),
      allowedSenderJids: z.array(z.string()),
      agentId: z.string().nullable(),
      linkedChannelId: z.string().nullable(),
      instructions: z.string(),
      quietMinutes: z.number().int().nullable(),
      updatedAt: z.string().nullable(),
      canEdit: z.boolean(),
    })
    .openapi("WhatsAppGroupConfig");

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp/chats/{chatId}/group-config",
      tags,
      security,
      summary: "A WhatsApp group's autopilot settings (the number's people, or who manages connectors)",
      description:
        "`configured: false`: the group follows the number's default (its agent answers when called, without tools). 400 for a conversation that is no group.",
      request: { params: GroupChatParams },
      responses: { 200: json(GroupConfig), ...errors },
    }),
    async (c) => {
      const { orgId, chatId } = c.req.valid("param");
      return c.json(await getWhatsAppGroupConfig(wa, c.get("user").id, orgId, chatId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/organizations/{orgId}/whatsapp/chats/{chatId}/group-config",
      tags,
      security,
      summary: "Set a WhatsApp group's autopilot (who manages connectors)",
      description:
        "`autopilotMode`: `off` (the agent stays out of the group), `suggest` (a reply waits for a person's click), `reply_only` (answers without tools) or `autopilot` (a run with the agent's tools in the group's private channel, approvals asked there). `triggerMode`: `mention`, `session` (called, then 30 quiet minutes) or `always`. `senderPolicy`: `team_only` (only senders whose number a member linked to themselves), `allowlist` or `anyone`; anything but `team_only` runs under the integration ceiling. Fields left out stay. Audited as `whatsapp.group_config_set`.",
      request: {
        params: GroupChatParams,
        body: body(
          z.object({
            autopilotMode: z.enum(["off", "suggest", "reply_only", "autopilot"]).optional(),
            triggerMode: z.enum(["mention", "session", "always"]).optional(),
            senderPolicy: z.enum(["team_only", "allowlist", "anyone"]).optional(),
            allowedSenderJids: z.array(z.string().max(80)).max(WHATSAPP_GROUP_ALLOWLIST_MAX).optional(),
            agentId: z.uuid().nullable().optional(),
            instructions: z.string().max(WHATSAPP_GROUP_INSTRUCTIONS_MAX).nullable().optional(),
            quietMinutes: z.number().int().min(0).max(WHATSAPP_GROUP_QUIET_MAX).nullable().optional(),
          }),
        ),
      },
      responses: { 200: json(GroupConfig), ...errors },
    }),
    async (c) => {
      const { orgId, chatId } = c.req.valid("param");
      return c.json(await setWhatsAppGroupConfig(wa, c.get("user").id, orgId, chatId, c.req.valid("json")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp/chats/{chatId}/group-info",
      tags,
      security,
      summary: "A WhatsApp group's subject, description and members, each with the workspace member it is linked to",
      description:
        "`supported: false`: the number can't read its groups (not connected, or Meta's Cloud API). A member is someone whose own conversation on a workspace number was linked to them; WhatsApp's names never count.",
      request: { params: GroupChatParams },
      responses: {
        200: json(
          z.object({
            supported: z.boolean(),
            subject: z.string(),
            description: z.string(),
            participants: z.array(
              z.object({
                jid: z.string(),
                lid: z.string().nullable(),
                phone: z.string().nullable(),
                isAdmin: z.boolean(),
                isSuperAdmin: z.boolean(),
                member: z.object({ userId: z.string(), name: z.string() }).nullable(),
              }),
            ),
            config: GroupConfig,
          }),
        ),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, chatId } = c.req.valid("param");
      return c.json(await whatsappGroupInfo(wa, c.get("user").id, orgId, chatId), 200);
    },
  );

  const NumberBrain = AgentBrain.extend({
    own: z.boolean().openapi({ description: "The number answers with an AI of its own; false: with its agent's." }),
    apiModel: z.string().openapi({ description: "The API model the picker marks: the number's, else the agent's." }),
    line: z
      .object({ kind: BrainKind, model: z.string().nullable() })
      .passthrough()
      .nullable()
      .openapi({ description: "What thinks here, as the agent list's `brain` (for the line beside the button)." }),
  }).openapi("WhatsAppBrain");
  const brainSummary =
    "Managers of the number (`manage_connectors`) who may also choose the agent's AI (an admin or its owner). 409 `whatsapp.no_agent` while the number has no agent.";

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/brain",
      tags,
      security,
      summary: "What thinks on the number: its own AI, or its agent's (docs/adr/doug-0004-whatsapp-bridge.md)",
      description: `The agent's brain view (\`GET …/agents/{agentId}/brain\`) with the number's choice in its place. ${brainSummary}`,
      request: { params: AccountParams },
      responses: { 200: json(NumberBrain), ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      return c.json(await getWhatsAppBrain(wa, c.get("user").id, orgId, accountId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/brain",
      tags,
      security,
      summary: "Give the number an AI of its own: an API model, or a Claude or ChatGPT plan on the agent's computer",
      description: `The agent stays who answers (its instructions, memory, skills, budget); only what thinks changes, on this number alone. \`brain\` carries the picker's choice for a plan (its account among the agent's, its model, its effort), \`model\` the API model. Audited as \`whatsapp.brain_changed\`. ${brainSummary}`,
      request: {
        params: AccountParams,
        body: body(
          z.object({
            brain: z
              .object({
                brain: z.enum(WHATSAPP_BRAIN_KINDS).optional(),
                model: z.string().max(80).nullable().optional(),
                account: z.uuid().nullable().optional(),
                effort: z.string().max(10).nullable().optional(),
              })
              .nullable()
              .optional(),
            model: z.string().max(200).optional().openapi({ description: "The API model, for the model brain." }),
          }),
        ),
      },
      responses: { 200: json(NumberBrain), ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      return c.json(await setWhatsAppBrain(wa, c.get("user").id, orgId, accountId, c.req.valid("json")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/brain",
      tags,
      security,
      summary: "The number answers with its agent's own AI again",
      description: brainSummary,
      request: { params: AccountParams },
      responses: { 200: json(NumberBrain), ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      return c.json(await clearWhatsAppBrain(wa, c.get("user").id, orgId, accountId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/instructions/draft",
      tags,
      security,
      summary: "Rewrite the number's instructions with a new direction, typed or recorded",
      description:
        "A form with `text` (typed), `audio` (a recording, put into words by the server's speech engines) or both, and `current`, the instructions as the settings hold them (absent: the saved ones). The AI that answers on the number rewrites the whole Markdown with the direction; nothing is saved: the draft comes back for the person to read and save (`PATCH …/accounts/{id}`). `manage_connectors`. 409 `whatsapp.no_agent` while the number has no agent, `whatsapp.voice_off` for a recording on a server that hears none, `whatsapp.ai_busy` while the plan's account is taken; 400 `whatsapp.unheard` when nothing could be heard; 413 past 7 MB; 429 past 20 drafts an hour. Docs: docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-11-17.",
      request: {
        params: AccountParams,
        body: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: z.object({
                text: z.string().max(WHATSAPP_DIRECTION_MAX).optional(),
                audio: z.any().optional().openapi({ type: "string", format: "binary" }),
                seconds: z.string().max(10).optional().openapi({ description: "The recording's length, in seconds." }),
                current: z.string().max(WHATSAPP_INSTRUCTIONS_MAX).optional(),
              }),
            },
          },
        },
      },
      responses: {
        200: json(
          z.object({
            heard: z.string().openapi({ description: "The recording in words; empty when only text came." }),
            instructions: z.string().openapi({ description: "The whole instructions with the direction in them." }),
          }),
          "The draft",
        ),
        413: errorResponse("The recording is too large (`too_large`)"),
        ...tooMany,
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      const user = c.get("user");
      const agentDeps = deps.extras?.whatsappAgent;
      if (!agentDeps) return apiError(c, 404, "not_found", "WhatsApp isn't set up on this server");
      if (await limited(`whatsapp-draft:${user.id}`, WHATSAPP_DRAFTS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const form = c.req.valid("form");
      const file: unknown = form.audio;
      let audio: { bytes: Uint8Array; contentType: string; durationMs?: number } | undefined;
      if (file instanceof File && file.size > 0) {
        if (file.size > WHATSAPP_DIRECTION_AUDIO_MAX_BYTES)
          return apiError(c, 413, "too_large", "The recording is too large");
        const seconds = Number(form.seconds);
        audio = {
          bytes: new Uint8Array(await file.arrayBuffer()),
          contentType: file.type || "audio/mp4",
          ...(Number.isFinite(seconds) && seconds > 0 ? { durationMs: Math.round(seconds * 1000) } : {}),
        };
      }
      try {
        const draft = await draftWhatsAppInstructions(agentDeps, user.id, orgId, accountId, {
          text: form.text,
          current: form.current,
          audio,
        });
        return c.json(draft, 200);
      } catch (error) {
        if (!(error instanceof WhatsAppAgentBusy)) throw error;
        return apiError(c, 409, "whatsapp.ai_busy", "The number's AI account is busy: try again in a moment");
      }
    },
  );

  // ── A number of Meta's Cloud API, and what its people do beside a conversation ──────────────────────────────────

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/meta",
      tags,
      security,
      summary: "Connect a number of Meta's WhatsApp Cloud API (manage_connectors)",
      description:
        "No QR code: what Meta's console gives. Paste `webhookPath` (after this server's address) and `verifyToken` there; both are told only in this answer. With `appSecret`, events must carry Meta's signature.",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            label: z.string().trim().min(1).max(WHATSAPP_LABEL_MAX),
            phoneNumberId: z.string().trim().min(1).max(32),
            accessToken: z.string().trim().min(1).max(2000),
            verifyToken: z.string().max(2000).optional(),
            appSecret: z.string().max(2000).optional(),
          }),
        ),
      },
      responses: {
        201: json(z.object({ account: Account, webhookPath: z.string(), verifyToken: z.string() }), "Created"),
        ...tooMany,
        ...errors,
      },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-connect:${user.id}`, WHATSAPP_CONNECTS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      return c.json(await createMetaWhatsAppAccount(wa, user.id, orgId, c.req.valid("json")), 201);
    },
  );

  const KanbanCard = z.object({
    id: z.string(),
    boardId: z.string(),
    listId: z.string(),
    title: z.string(),
    due: z.string().nullable(),
    done: z.boolean(),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/details",
      tags,
      security,
      summary: "A conversation's panel: what is kept about it, its client's work, its card (the number's people)",
      description: "`kanbanBoard` with no `kanbanCard`: the number's own board, to make a card on.",
      request: { params: ChatParams },
      responses: {
        200: json(
          z.object({
            chat: Chat,
            portalWork: z.array(
              z.object({ id: z.string(), title: z.string(), status: z.string(), type: z.string().nullable() }),
            ),
            kanbanCard: KanbanCard.extend({ listName: z.string() }).nullable(),
            kanbanBoard: z
              .object({
                id: z.string(),
                name: z.string(),
                lists: z.array(z.object({ id: z.string(), name: z.string() })),
              })
              .nullable(),
            mediaCounts: z.object({
              media: z.number().int(),
              docs: z.number().int(),
              links: z.number().int(),
            }),
          }),
        ),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      return c.json(await getWhatsAppChatDetails(wa, c.get("user").id, orgId, accountId, chatId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/meta",
      tags,
      security,
      summary: "What the number's people keep about a conversation (its people)",
      description: "Each part given replaces the one kept, a dossier field by field. The contact never sees any of it.",
      request: {
        params: ChatParams,
        body: body(
          z.object({
            tags: z.array(z.string().max(200)).max(100).optional(),
            notes: z.string().max(40_000).optional(),
            checklist: z
              .array(
                z.object({
                  id: z.string().max(64).optional(),
                  text: z.string().max(2000),
                  done: z.boolean().optional(),
                }),
              )
              .max(200)
              .optional(),
            dossier: Dossier.nullable().optional(),
            kanbanCardId: z.uuid().nullable().optional(),
          }),
        ),
      },
      responses: { 200: json(Chat), ...errors },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      return c.json(
        await updateWhatsAppChatMeta(wa, c.get("user").id, orgId, accountId, chatId, c.req.valid("json")),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/media",
      tags,
      security,
      summary: "A conversation's pictures and videos, its documents or its links (the number's people)",
      description: "The latest 100, the newest first.",
      request: { params: ChatParams, query: z.object({ tab: z.enum(WHATSAPP_MEDIA_TABS).default("media") }) },
      responses: { 200: json(z.object({ items: z.array(Message) })), ...errors },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      const { tab } = c.req.valid("query");
      return c.json(await listWhatsAppChatMedia(wa, c.get("user").id, orgId, accountId, chatId, tab), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/kanban-card",
      tags,
      security,
      summary: "Make the conversation a card on a board (the number's people who may post)",
      request: {
        params: ChatParams,
        body: body(
          z.object({
            boardId: z.uuid(),
            listId: z.uuid(),
            title: z.string().max(500).optional(),
            description: z.string().max(20_000).optional(),
          }),
        ),
      },
      responses: { 201: json(KanbanCard, "Created"), ...errors },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      return c.json(
        await createKanbanCardFromWhatsAppChat(wa, c.get("user").id, orgId, accountId, chatId, c.req.valid("json")),
        201,
      );
    },
  );

  /** Runs a call to the number's AI: 404 where the server has none, 429 past the hour's, 409 while it is taken. */
  const thinking = async <T>(c: Context, userId: string, call: (agent: WhatsAppAgentDeps) => Promise<T>) => {
    const agent = deps.extras?.whatsappAgent;
    if (!agent) return { refused: apiError(c, 404, "not_found", "WhatsApp isn't set up on this server") };
    if (await limited(`whatsapp-copilot:${userId}`, WHATSAPP_COPILOT_PER_PERSON)) {
      return { refused: apiError(c, 429, "rate_limited", "Slow down") };
    }
    try {
      return { value: await call(agent) };
    } catch (error) {
      if (!(error instanceof WhatsAppAgentBusy)) throw error;
      return {
        refused: apiError(c, 409, "whatsapp.ai_busy", "The number's AI account is busy: try again in a moment"),
      };
    }
  };
  const aiSummary =
    "The number's agent thinks, else the workspace's right hand. 409 `whatsapp.no_agent`, `whatsapp.ai_busy` or `whatsapp.ai_failed`; 429 past 60 an hour.";

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/suggest",
      tags,
      security,
      summary: "Suggest a message for the person to send (the number's people)",
      description: `An answer (\`reply\`) or a follow-up to someone gone quiet (\`followup\`). With \`save: true\`, saves the suggestion on the conversation. Nothing is sent. ${aiSummary}`,
      request: {
        params: ChatParams,
        body: body(
          z.object({
            kind: z.enum(["reply", "followup"]),
            direction: z.string().max(1000).optional(),
            save: z.boolean().optional(),
          }),
        ),
      },
      responses: {
        200: json(z.object({ text: z.string(), suggestion: Suggestion.optional() })),
        ...tooMany,
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      const user = c.get("user");
      const got = await thinking(c, user.id, (agent) =>
        suggestWhatsAppReply(agent, user.id, orgId, accountId, chatId, c.req.valid("json")),
      );
      return got.refused ?? c.json(got.value, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/suggestion/send",
      tags,
      security,
      summary: "Send the conversation's pending reply suggestion as the person (the number's people)",
      description:
        "Sends the saved suggestion (or edited texts) through WhatsApp as the logged-in user and clears it atomically. 409 `whatsapp.suggestion_stale` if already sent or changed.",
      request: {
        params: ChatParams,
        body: body(
          z.object({
            suggestionId: z.string().max(64).optional(),
            messages: z.array(z.string().min(1).max(WHATSAPP_TEXT_MAX)).min(1).max(3).optional(),
            asVoice: z.boolean().optional(),
            voice: z.string().max(40).nullable().optional(),
            keepFailed: z.boolean().optional(),
          }),
        ),
      },
      responses: {
        200: json(
          z.object({
            chatId: z.string(),
            sentCount: z.number().int(),
            messageIds: z.array(z.string()),
            failed: z.boolean().optional(),
            uncertain: z
              .boolean()
              .optional()
              .openapi({ description: "Delivery could not be confirmed. Check WhatsApp before sending again." }),
            error: z.string().optional(),
          }),
        ),
        ...tooMany,
        ...gatewayDown,
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-send:${user.id}`, WHATSAPP_SENDS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const sent = await reaching(c, () =>
        sendWhatsAppSuggestion(wa, user.id, orgId, accountId, chatId, c.req.valid("json")),
      );
      return sent.refused ?? c.json(sent.value, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/suggestion",
      tags,
      security,
      summary: "Discard the conversation's pending reply suggestion (the number's people)",
      request: { params: ChatParams },
      responses: { 200: json(z.object({ dismissed: z.boolean() })), ...errors },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      return c.json(await dismissWhatsAppSuggestion(wa, c.get("user").id, orgId, accountId, chatId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/dossier",
      tags,
      security,
      summary: "Fill in the contact's dossier from the conversation (the number's people)",
      description: `Kept on the conversation, in place of the one there. ${aiSummary}`,
      request: { params: ChatParams },
      responses: { 200: json(z.object({ dossier: Dossier })), ...tooMany, ...errors },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      const user = c.get("user");
      const got = await thinking(c, user.id, (agent) =>
        generateWhatsAppDossier(agent, user.id, orgId, accountId, chatId),
      );
      return got.refused ?? c.json(got.value, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/simulate",
      tags,
      security,
      summary: "What the number would answer (its people, or manage_connectors)",
      description:
        "Its rules first, else its agent with the prompt it really reads, turned on or not. Nothing is kept or sent. 409 `whatsapp.ai_busy`; 429 past 60 an hour.",
      request: {
        params: AccountParams,
        body: body(
          z.object({
            text: z.string().min(1).max(4000),
            contactName: z.string().max(120).optional(),
            isNew: z.boolean().optional().openapi({ description: "The contact's first message." }),
            portalClient: z.string().max(60).nullable().optional(),
            simulateOutsideHours: z.boolean().optional().openapi({ description: "As if the number were closed." }),
          }),
        ),
      },
      responses: {
        200: json(
          z.object({
            source: z.enum(["rule", "ai", "none"]),
            ruleKind: z.enum(["keyword", "away", "welcome"]).optional(),
            action: z.enum(["reply", "handoff", "wait"]).optional(),
            messages: z.array(z.string()),
            note: z.string().optional(),
            voice: z.boolean().optional(),
            gif: z.string().optional(),
          }),
        ),
        ...tooMany,
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      const user = c.get("user");
      const got = await thinking(c, user.id, (agent) =>
        simulateWhatsAppReply(agent, user.id, orgId, accountId, c.req.valid("json")),
      );
      return got.refused ?? c.json(got.value, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/pix",
      tags,
      security,
      summary: "Send a Pix charge (the number's people)",
      description:
        'Its "copia e cola" code, to the key given or the number\'s own (400 `whatsapp.no_pix` with neither). No bank is called: nothing here knows whether it was paid.',
      request: {
        params: ChatParams,
        body: body(
          z.object({
            amount: z.number().min(0).openapi({ description: "In reais; 0: whoever pays types it." }),
            description: z.string().max(200).optional(),
            key: z.string().max(100).optional(),
            merchantName: z.string().max(100).optional(),
            city: z.string().max(100).optional(),
          }),
        ),
      },
      responses: {
        201: json(z.object({ chatId: z.string(), messageId: z.string().nullable(), pix: Pix }), "Sent"),
        ...tooMany,
        ...gatewayDown,
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-send:${user.id}`, WHATSAPP_SENDS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const sent = await reaching(c, () =>
        sendWhatsAppPix(wa, user.id, orgId, accountId, { ...c.req.valid("json"), chatId }),
      );
      return sent.refused ?? c.json(sent.value, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/drive-file",
      tags,
      security,
      summary: "Send a file of the Drive the asker may read (the number's people)",
      description: "As WhatsApp shows its type; a written document or a table goes as its PDF.",
      request: {
        params: ChatParams,
        body: body(z.object({ artifactId: z.uuid(), caption: z.string().max(1000).optional() })),
      },
      responses: {
        201: json(
          z.object({
            chatId: z.string(),
            kind: z.enum(["image", "video", "audio", "document"]),
            messageId: z.string().nullable(),
          }),
          "Sent",
        ),
        ...tooMany,
        ...gatewayDown,
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-send:${user.id}`, WHATSAPP_SENDS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const sent = await reaching(c, () =>
        sendWhatsAppDriveFile(wa, user.id, orgId, accountId, { ...c.req.valid("json"), chatId }),
      );
      return sent.refused ?? c.json(sent.value, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/voice-text",
      tags,
      security,
      summary: "Send a text as a voice message in the server's voice (the number's people)",
      description:
        "`voice`: one of `…/whatsapp/voices`; null: the number's. 409 `whatsapp.voice_off` on a server with no voice, `whatsapp.voice_unavailable` when its provider doesn't answer.",
      request: {
        params: ChatParams,
        body: body(
          z.object({
            text: z.string().min(1).max(VOICE_OUT_MAX_CHARS),
            voice: z.string().max(40).nullable().optional(),
          }),
        ),
      },
      responses: {
        201: json(z.object({ chatId: z.string(), messageId: z.string().nullable() }), "Sent"),
        ...tooMany,
        ...gatewayDown,
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-send:${user.id}`, WHATSAPP_SENDS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const sent = await reaching(c, () =>
        sendWhatsAppVoiceText(wa, user.id, orgId, accountId, { ...c.req.valid("json"), chatId }),
      );
      return sent.refused ?? c.json(sent.value, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/messages/{messageId}/retry",
      tags,
      security,
      summary: "Send a failed text again (the number's people)",
      description:
        "400 for a sent message. 409 for uncertain delivery. After a 502, refresh the conversation to check retry eligibility.",
      request: { params: MessageParams },
      responses: {
        200: json(
          z.object({
            id: z.string(),
            chatId: z.string(),
            status: z.enum(["received", "sent", "delivered", "read", "failed", "uncertain"]),
          }),
        ),
        ...tooMany,
        ...gatewayDown,
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, accountId, messageId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-send:${user.id}`, WHATSAPP_SENDS_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const sent = await reaching(c, () => retryWhatsAppMessage(wa, user.id, orgId, accountId, messageId));
      return sent.refused ?? c.json(sent.value, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/messages/{messageId}/transcribe",
      tags,
      security,
      summary: "Put a voice message into words (the number's people)",
      description:
        "Kept as the message's `body`, so it is heard once. 409 `whatsapp.voice_off` on a server that hears none; 400 `whatsapp.unheard` when nothing could be heard.",
      request: { params: MessageParams },
      responses: { 200: json(z.object({ text: z.string() })), ...tooMany, ...gatewayDown, ...errors },
    }),
    async (c) => {
      const { orgId, accountId, messageId } = c.req.valid("param");
      const user = c.get("user");
      if (await limited(`whatsapp-copilot:${user.id}`, WHATSAPP_COPILOT_PER_PERSON)) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const heard = await reaching(c, () => transcribeWhatsAppMessage(wa, user.id, orgId, accountId, messageId));
      return heard.refused ?? c.json(heard.value, 200);
    },
  );

  const QuickReply = z
    .object({
      id: z.string(),
      accountId: z.string().nullable().openapi({ description: "null: every number of the workspace." }),
      shortcut: z.string().openapi({ description: "With no slash." }),
      title: z.string(),
      body: z.string().openapi({ description: "`{nome}` and `{cliente}` are filled in as it is sent." }),
      createdBy: z.string().nullable(),
      createdAt: z.string(),
    })
    .openapi("WhatsAppQuickReply");
  const QuickReplyFields = z.object({
    shortcut: z
      .string()
      .min(1)
      .max(WHATSAPP_QUICK_REPLY_MAX.shortcut + 8),
    title: z.string().max(WHATSAPP_QUICK_REPLY_MAX.title).optional(),
    body: z.string().min(1).max(WHATSAPP_QUICK_REPLY_MAX.body),
  });
  const QuickReplyParams = OrgParams.extend({
    replyId: z.uuid().openapi({ param: { name: "replyId", in: "path" } }),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp/quick-replies",
      tags,
      security,
      summary: "The workspace's quick replies, and with `accountId` that number's too (its people)",
      description: "Without `accountId`: whoever is on some number or manages connectors.",
      request: { params: OrgParams, query: z.object({ accountId: z.uuid().optional() }) },
      responses: { 200: json(z.object({ replies: z.array(QuickReply) })), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const { accountId } = c.req.valid("query");
      return c.json({ replies: await listWhatsAppQuickReplies(wa, c.get("user").id, orgId, accountId) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/quick-replies",
      tags,
      security,
      summary: "Make a quick reply, for one number or the whole workspace",
      description:
        "A number's: its people. The workspace's: whoever is on some number or manages connectors. 409 `whatsapp.shortcut_taken`.",
      request: {
        params: OrgParams,
        body: body(QuickReplyFields.extend({ accountId: z.uuid().nullable().optional() })),
      },
      responses: { 201: json(QuickReply, "Created"), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(await createWhatsAppQuickReply(wa, c.get("user").id, orgId, c.req.valid("json")), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/whatsapp/quick-replies/{replyId}",
      tags,
      security,
      summary: "Change a quick reply",
      request: { params: QuickReplyParams, body: body(QuickReplyFields.partial()) },
      responses: { 200: json(QuickReply), ...errors },
    }),
    async (c) => {
      const { orgId, replyId } = c.req.valid("param");
      return c.json(await updateWhatsAppQuickReply(wa, c.get("user").id, orgId, replyId, c.req.valid("json")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/whatsapp/quick-replies/{replyId}",
      tags,
      security,
      summary: "Delete a quick reply",
      request: { params: QuickReplyParams },
      responses: { 200: json(z.object({ deleted: z.boolean() })), ...errors },
    }),
    async (c) => {
      const { orgId, replyId } = c.req.valid("param");
      return c.json(await deleteWhatsAppQuickReply(wa, c.get("user").id, orgId, replyId), 200);
    },
  );

  // Shared Doug WhatsApp number across workspaces (docs/adr/doug-0172-shared-doug-whatsapp.md).
  const SharedOrgOption = z.object({ orgId: z.string(), name: z.string() });
  const SharesResponse = z
    .object({
      accountId: z.string(),
      sharedWith: z.array(SharedOrgOption.extend({ sharedAt: z.string() })),
      availableOrgs: z.array(SharedOrgOption),
    })
    .openapi("WhatsAppAccountShares");
  const ShareTargetParams = AccountParams.extend({
    targetOrgId: z.uuid().openapi({ param: { name: "targetOrgId", in: "path" } }),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/shares",
      tags,
      security,
      summary: "Workspaces this number is shared with and other workspaces you manage",
      request: { params: AccountParams },
      responses: { 200: json(SharesResponse), ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      return c.json(await listWhatsAppAccountShares(deps.db, c.get("user").id, orgId, accountId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/shares",
      tags,
      security,
      summary: "Share this Doug WhatsApp number with another workspace you manage",
      request: { params: AccountParams, body: body(z.object({ targetOrgId: z.uuid() })) },
      responses: { 200: json(SharesResponse), ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      const { targetOrgId } = c.req.valid("json");
      return c.json(await shareWhatsAppAccount(wa, c.get("user").id, orgId, accountId, targetOrgId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/shares/{targetOrgId}",
      tags,
      security,
      summary: "Stop sharing this WhatsApp number with a workspace",
      request: { params: ShareTargetParams },
      responses: { 200: json(z.object({ ok: z.boolean() })), ...errors },
    }),
    async (c) => {
      const { orgId, accountId, targetOrgId } = c.req.valid("param");
      return c.json(await unshareWhatsAppAccount(wa, c.get("user").id, orgId, accountId, targetOrgId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/workspace",
      tags,
      security,
      summary: "Bind a WhatsApp group on a shared number to a specific workspace",
      request: { params: ChatParams, body: body(z.object({ targetOrgId: z.uuid() })) },
      responses: { 200: json(z.object({ chatId: z.string(), orgId: z.string(), orgName: z.string() })), ...errors },
    }),
    async (c) => {
      const { orgId, accountId, chatId } = c.req.valid("param");
      const { targetOrgId } = c.req.valid("json");
      return c.json(await setSharedGroupWorkspace(wa, c.get("user").id, orgId, accountId, chatId, targetOrgId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/whatsapp/link-code",
      tags,
      security,
      summary: "Generate a one-use code to link your WhatsApp phone to your member account in this workspace",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ code: z.string(), expiresAt: z.string() })), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const made = await makeWhatsAppLinkCode(deps.db, orgId, c.get("user").id);
      return c.json({ code: made.code, expiresAt: made.expiresAt.toISOString() }, 200);
    },
  );

  return app;
}
