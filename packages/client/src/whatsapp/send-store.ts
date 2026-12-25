import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "../api/client";
import { ApiError } from "../api/http";
import { keys, ME_HASH } from "../api/keys";
import { newClientId } from "../api/queries";
import type { Me } from "../api/types";
import type {
  WhatsAppChat,
  WhatsAppChatPage,
  WhatsAppMessage,
  WhatsAppMessagePage,
  WhatsAppQuote,
  WhatsAppSendInput,
  WhatsAppSendResult,
  WhatsAppSendVariables,
} from "./types";

/*
 * Per-chat optimistic send queue and local message store for WhatsApp conversations.
 *
 * Scoped per `QueryClient` via a WeakMap so it survives chat switching and component remounts within a running app
 * while staying automatically isolated between test QueryClients.
 *
 * Design invariants:
 * - Rapid Enter presses in the same chat execute strictly one at a time in FIFO order (never reordering over the wire).
 * - If one send fails (network/429/500), it turns local-failed while subsequent queued items keep draining.
 * - Refetches (`whatsapp.changed`, mobile polling) merge active local entries into page 0 (latest-first) so pending
 *   and local-failed bubbles are never erased mid-flight.
 * - Deduplication uses server `messageId` when returned and never compares message `body` text (sending "ok" twice
 *   renders two bubbles). For older servers/fakes that omit `messageId`, `"sent"` entries clear only once a refetch
 *   that started after the send completed settles.
 * - Local → server handoff keeps a stable React key (`whatsappMessageKey`) via a bounded `serverToClient` map.
 */

type LocalEntryPhase = "pending" | "sent" | "failed";

interface LocalWhatsAppEntry {
  clientId: string;
  localId: string;
  serverId: string | null;
  phase: LocalEntryPhase;
  /** True when the server stored a failed row (`keepFailed: true`) and returned `messageId`. */
  serverFailed: boolean;
  /** Monotonic lane epoch when the entry moved to `sent` (or `serverFailed`). */
  sentAtEpoch: number | null;
  wireInput: WhatsAppSendInput & { chatId: string };
  message: WhatsAppMessage;
}

interface QueuedSendTask {
  entry: LocalWhatsAppEntry;
  api: ApiClient;
  formatError?: (error: unknown) => string;
  resolve: (result: WhatsAppSendResult) => void;
  reject: (error: unknown) => void;
}

interface ChatSendLane {
  key: string;
  orgId: string;
  accountId: string;
  chatId: string;
  /** Active entries in oldest-enqueued → newest-enqueued order. */
  entries: LocalWhatsAppEntry[];
  /** Pending HTTP sends waiting for their FIFO turn in this chat. */
  queue: QueuedSendTask[];
  draining: boolean;
  /** Monotonic counter for fetch-start vs send-complete ordering (fallback when `messageId` is absent). */
  epoch: number;
  /** Incremented whenever `entries` changes so subscribed `useWhatsAppMessages` hooks re-select. */
  version: number;
  listeners: Set<() => void>;
}

interface WhatsAppSendStore {
  lanes: Map<string, ChatSendLane>;
  /** Bounded map of recent server message UUID → clientId so React keys stay stable across handoff. */
  serverToClient: Map<string, string>;
}

const MAX_REMEMBERED_KEYS = 500;
const stores = new WeakMap<QueryClient, WhatsAppSendStore>();

const laneKey = (orgId: string, accountId: string, chatId: string) => `${orgId}\0${accountId}\0${chatId}`;

function storeFor(qc: QueryClient): WhatsAppSendStore {
  const current = stores.get(qc);
  if (current) return current;
  const store: WhatsAppSendStore = { lanes: new Map(), serverToClient: new Map() };
  stores.set(qc, store);

  // Sign-in and sign-out reuse the QueryClient. An old lane must never issue its next request
  // with the new person's cookies, even when both have access to this same business number.
  const userId = () => qc.getQueryData<Me | null>(keys.me)?.user.id ?? null;
  const owner = userId();
  const unsubscribe = qc.getQueryCache().subscribe(({ query, type }) => {
    if (query.queryHash !== ME_HASH || (type !== "removed" && (type !== "updated" || userId() === owner))) return;
    unsubscribe();
    stores.delete(qc);
    for (const lane of store.lanes.values()) {
      lane.entries.length = 0;
      for (const task of lane.queue.splice(0)) task.reject(new Error("Session ended"));
    }
    store.lanes.clear();
    store.serverToClient.clear();
    // A switch can replace the current user directly, without clearing the other query results.
    qc.removeQueries({ predicate: ({ queryKey }) => queryKey[0] === "org" && queryKey[2] === "whatsapp" });
  });
  return store;
}

function laneFor(store: WhatsAppSendStore, orgId: string, accountId: string, chatId: string): ChatSendLane {
  const key = laneKey(orgId, accountId, chatId);
  let lane = store.lanes.get(key);
  if (!lane) {
    lane = {
      key,
      orgId,
      accountId,
      chatId,
      entries: [],
      queue: [],
      draining: false,
      epoch: 0,
      version: 0,
      listeners: new Set(),
    };
    store.lanes.set(key, lane);
  }
  return lane;
}

function rememberClientKey(store: WhatsAppSendStore, serverId: string, clientId: string) {
  store.serverToClient.set(serverId, clientId);
  if (store.serverToClient.size > MAX_REMEMBERED_KEYS) {
    const oldest = store.serverToClient.keys().next().value;
    if (oldest !== undefined) store.serverToClient.delete(oldest);
  }
}

function maybePruneLane(store: WhatsAppSendStore, lane: ChatSendLane) {
  if (lane.entries.length === 0 && lane.queue.length === 0 && !lane.draining && lane.listeners.size === 0) {
    store.lanes.delete(lane.key);
  }
}

function bumpLane(store: WhatsAppSendStore, lane: ChatSendLane) {
  lane.version += 1;
  for (const listener of lane.listeners) listener();
  maybePruneLane(store, lane);
}

/** True for an optimistic/local message that does not yet have a server message UUID. */
export const isLocalWhatsAppMessage = (m: Pick<WhatsAppMessage, "id" | "local">): boolean =>
  Boolean(m.local) || m.id.startsWith("local-");

/** Stable React key across optimistic → server handoff (`c:<clientId>` when sent from this client). */
export const whatsappMessageKey = (m: Pick<WhatsAppMessage, "id" | "clientId">): string =>
  m.clientId ? `c:${m.clientId}` : m.id;

/**
 * Matches only `keys.whatsappChats(orgId, accountId, options?)` list queries, avoiding the `keys.ts` prefix trap where
 * `whatsappMessages`, `whatsappChatDetails`, and `whatsappChatMedia` share `["org", orgId, "whatsapp", accountId, "chats", ...]`.
 */
export function isWhatsAppChatsListQueryKey(queryKey: readonly unknown[], orgId: string, accountId: string): boolean {
  if (
    queryKey[0] !== "org" ||
    queryKey[1] !== orgId ||
    queryKey[2] !== "whatsapp" ||
    queryKey[3] !== accountId ||
    queryKey[4] !== "chats"
  ) {
    return false;
  }
  return queryKey.length === 5 || (queryKey.length === 6 && typeof queryKey[5] === "object" && queryKey[5] !== null);
}

/** Invalidates only this conversation's messages and the number's chat-list queries (never details/media/overview). */
export function invalidateWhatsAppChatSend(qc: QueryClient, orgId: string, accountId: string, chatId: string) {
  void qc.invalidateQueries({ queryKey: keys.whatsappMessages(orgId, accountId, chatId), exact: true });
  void qc.invalidateQueries({
    queryKey: keys.whatsappChats(orgId, accountId),
    predicate: (q) => isWhatsAppChatsListQueryKey(q.queryKey, orgId, accountId),
  });
}

function errorMessageOf(error: unknown, formatError?: (error: unknown) => string): string | null {
  if (formatError) {
    const formatted = formatError(error);
    if (formatted) return formatted;
  }
  if (error instanceof Error) return error.message || null;
  const text = String(error ?? "").trim();
  return text || null;
}

function lookupQuoteFromCache(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  replyToId: string | null | undefined,
): WhatsAppQuote | null {
  if (!replyToId) return null;
  const cached = qc.getQueryData<InfiniteData<WhatsAppMessagePage>>(keys.whatsappMessages(orgId, accountId, chatId));
  if (!cached) return null;
  for (const page of cached.pages) {
    const found = page.messages.find((m) => m.id === replyToId);
    if (found) {
      return {
        id: found.id,
        fromMe: found.fromMe,
        senderName: found.senderName,
        senderPhone: found.senderPhone,
        kind: found.kind,
        body: found.body.slice(0, 300),
      };
    }
  }
  return null;
}

function patchChatWithLane(chat: WhatsAppChat, lane: ChatSendLane | undefined): WhatsAppChat {
  const newest = lane?.entries.at(-1);
  if (!newest) return chat;
  // A pending send is always the newest activity; a failed/sent local copy only leads if no newer inbound arrived.
  if (newest.phase !== "pending" && chat.lastAt && !chat.lastFromMe && chat.lastAt > newest.message.at) {
    return chat;
  }
  const lastText = newest.message.body.slice(0, 200);
  const lastAt = newest.message.at;
  const lastStatus = newest.message.status;
  if (
    chat.lastText === lastText &&
    chat.lastAt === lastAt &&
    chat.lastKind === "text" &&
    chat.lastFromMe === true &&
    chat.lastStatus === lastStatus
  ) {
    return chat;
  }
  return {
    ...chat,
    lastAt,
    lastText,
    lastKind: "text",
    lastFromMe: true,
    lastStatus,
  };
}

function mergePage0(
  store: WhatsAppSendStore,
  lane: ChatSendLane | undefined,
  page: WhatsAppMessagePage,
): WhatsAppMessagePage {
  const entries = lane?.entries ?? [];
  const activeIds = new Set<string>();
  for (const entry of entries) {
    activeIds.add(entry.localId);
    if (entry.serverId) activeIds.add(entry.serverId);
  }
  const base: WhatsAppMessage[] = [];
  for (const m of page.messages) {
    if (m.id.startsWith("local-") || m.local || activeIds.has(m.id)) continue;
    const mapped = m.clientId ?? store.serverToClient.get(m.id);
    base.push(mapped && mapped !== m.clientId ? { ...m, clientId: mapped } : m);
  }
  // Prepend active local entries in reverse enqueue order (newest at index 0) so latest-first pages render FIFO.
  const prepended = entries.length > 0 ? [...entries].reverse().map((e) => e.message) : [];
  const nextMessages = prepended.length > 0 ? [...prepended, ...base] : base;
  const nextChat = patchChatWithLane(page.chat, lane);
  if (
    nextChat === page.chat &&
    nextMessages.length === page.messages.length &&
    nextMessages.every((m, i) => m === page.messages[i])
  ) {
    return page;
  }
  return {
    ...page,
    chat: nextChat,
    messages: nextMessages,
  };
}

function hasServerMessageInCache(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  serverId: string,
): boolean {
  const cached = qc.getQueryData<InfiniteData<WhatsAppMessagePage>>(keys.whatsappMessages(orgId, accountId, chatId));
  if (!cached) return false;
  for (const page of cached.pages) {
    for (const m of page.messages) {
      if (m.id === serverId && !m.local && !m.id.startsWith("local-")) return true;
    }
  }
  return false;
}

function previewFromMessage(
  m: WhatsAppMessage,
): Pick<WhatsAppChat, "lastAt" | "lastText" | "lastKind" | "lastFromMe" | "lastStatus"> {
  return {
    lastAt: m.at,
    lastText: m.body.slice(0, 200),
    lastKind: m.kind,
    lastFromMe: m.fromMe,
    lastStatus: m.status,
  };
}

function syncLaneCaches(qc: QueryClient, store: WhatsAppSendStore, lane: ChatSendLane) {
  const msgKey = keys.whatsappMessages(lane.orgId, lane.accountId, lane.chatId);
  qc.setQueryData<InfiniteData<WhatsAppMessagePage, string | undefined>>(msgKey, (data) => {
    if (!data || data.pages.length === 0) return data;
    const first = data.pages[0] as WhatsAppMessagePage;
    const nextFirst = mergePage0(store, lane, first);
    if (nextFirst === first) return data;
    return { ...data, pages: [nextFirst, ...data.pages.slice(1)] };
  });

  // Update sidebar preview across all cached `whatsappChats` queries for this number.
  const latestAfter =
    lane.entries.length === 0
      ? qc.getQueryData<InfiniteData<WhatsAppMessagePage>>(msgKey)?.pages[0]?.messages[0]
      : undefined;
  qc.setQueriesData<InfiniteData<WhatsAppChatPage, string | undefined>>(
    {
      queryKey: keys.whatsappChats(lane.orgId, lane.accountId),
      predicate: (q) => isWhatsAppChatsListQueryKey(q.queryKey, lane.orgId, lane.accountId),
    },
    (data) => {
      if (!data) return data;
      let changed = false;
      const pages = data.pages.map((page) => {
        const idx = page.chats.findIndex((c) => c.id === lane.chatId);
        if (idx === -1) return page;
        const current = page.chats[idx] as WhatsAppChat;
        const next =
          lane.entries.length > 0
            ? patchChatWithLane(current, lane)
            : latestAfter
              ? { ...current, ...previewFromMessage(latestAfter) }
              : current;
        if (next === current) return page;
        changed = true;
        const nextChats = page.chats.slice();
        nextChats[idx] = next;
        return { ...page, chats: nextChats };
      });
      return changed ? { ...data, pages } : data;
    },
  );

  bumpLane(store, lane);
}

async function drainLane(qc: QueryClient, store: WhatsAppSendStore, lane: ChatSendLane) {
  if (lane.draining) return;
  lane.draining = true;
  try {
    while (lane.queue.length > 0) {
      const task = lane.queue.shift() as QueuedSendTask;
      const { entry, api, formatError } = task;
      const whatsapp = api.whatsapp;
      if (!whatsapp) {
        const err = new Error("This server has no WhatsApp");
        entry.phase = "failed";
        entry.serverFailed = false;
        entry.message = {
          ...entry.message,
          local: "failed",
          status: "failed",
          errorText: errorMessageOf(err, formatError),
        };
        syncLaneCaches(qc, store, lane);
        task.reject(err);
        continue;
      }
      try {
        const res = await whatsapp.send(lane.orgId, lane.accountId, entry.wireInput);
        // A request already sent may complete after logout. Do not touch the new session's data.
        if (stores.get(qc) !== store) {
          task.resolve(res);
          return;
        }
        if (res.messageId) rememberClientKey(store, res.messageId, entry.clientId);
        const alreadyInCache = Boolean(
          res.messageId && hasServerMessageInCache(qc, lane.orgId, lane.accountId, lane.chatId, res.messageId),
        );
        if (alreadyInCache) {
          // Webhook refetch beat the HTTP response: drop the local copy now so the server row takes over cleanly.
          lane.entries = lane.entries.filter((e) => e !== entry);
        } else if (res.failed) {
          entry.phase = "failed";
          entry.serverFailed = Boolean(res.messageId);
          entry.serverId = res.messageId ?? null;
          entry.sentAtEpoch = ++lane.epoch;
          entry.message = {
            ...entry.message,
            ...(res.messageId ? { id: res.messageId } : {}),
            local: res.messageId ? undefined : "failed",
            status: res.uncertain ? "uncertain" : "failed",
            errorText: res.error ?? null,
          };
        } else {
          entry.phase = "sent";
          entry.serverFailed = false;
          entry.serverId = res.messageId ?? null;
          entry.sentAtEpoch = ++lane.epoch;
          entry.message = {
            ...entry.message,
            ...(res.messageId ? { id: res.messageId } : {}),
            local: undefined,
            status: "sent",
            errorText: null,
          };
        }
        syncLaneCaches(qc, store, lane);
        invalidateWhatsAppChatSend(qc, lane.orgId, lane.accountId, lane.chatId);
        task.resolve(res);
      } catch (error) {
        if (stores.get(qc) !== store) {
          task.reject(error);
          return;
        }
        // A disconnected POST can still have reached WhatsApp. Refresh the chat and let the person
        // dismiss the local warning, but only offer a fresh POST on an explicit refusal.
        const refused =
          error instanceof ApiError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408 &&
          error.status !== 499;
        entry.phase = "failed";
        entry.serverFailed = false;
        entry.message = {
          ...entry.message,
          local: "failed",
          status: refused ? "failed" : "uncertain",
          errorText: refused ? errorMessageOf(error, formatError) : null,
        };
        syncLaneCaches(qc, store, lane);
        if (!refused) invalidateWhatsAppChatSend(qc, lane.orgId, lane.accountId, lane.chatId);
        task.reject(error);
      }
    }
  } finally {
    lane.draining = false;
    maybePruneLane(store, lane);
  }
}

/**
 * Synchronously inserts an optimistic WhatsApp message into the chat's cache & sidebar preview and enqueues its
 * HTTP send in the per-chat FIFO lane.
 */
export function enqueueWhatsAppChatSend(
  qc: QueryClient,
  api: ApiClient,
  orgId: string,
  accountId: string,
  input: WhatsAppSendVariables & { chatId: string },
  options?: { formatError?: (error: unknown) => string },
): Promise<WhatsAppSendResult> {
  const { quote: givenQuote, ...wireInput } = input;
  const chatId = wireInput.chatId;
  const store = storeFor(qc);
  const lane = laneFor(store, orgId, accountId, chatId);
  const clientId = newClientId();
  const localId = `local-${clientId}`;
  const currentUserId = qc.getQueryData<Me | null>(keys.me)?.user.id ?? null;
  const quote = givenQuote ?? lookupQuoteFromCache(qc, orgId, accountId, chatId, wireInput.replyToId);
  const body = wireInput.text.trim();
  const message: WhatsAppMessage = {
    id: localId,
    clientId,
    local: "pending",
    chatId,
    fromMe: true,
    senderName: "",
    senderPhone: null,
    kind: "text",
    body,
    replyToId: wireInput.replyToId ?? null,
    media: null,
    file: false,
    status: "sending",
    errorText: null,
    sentByUserId: currentUserId,
    sentByAgentId: null,
    at: new Date().toISOString(),
    ...(quote ? { quote } : {}),
  };
  const entry: LocalWhatsAppEntry = {
    clientId,
    localId,
    serverId: null,
    phase: "pending",
    serverFailed: false,
    sentAtEpoch: null,
    wireInput,
    message,
  };
  lane.entries.push(entry);
  syncLaneCaches(qc, store, lane);

  return new Promise<WhatsAppSendResult>((resolve, reject) => {
    lane.queue.push({ entry, api, formatError: options?.formatError, resolve, reject });
    void drainLane(qc, store, lane);
  });
}

/** Re-enqueues a local-failed message (`local: "failed"`, no server row) with its saved `WhatsAppSendInput`. */
export function retryLocalWhatsAppSend(
  qc: QueryClient,
  api: ApiClient,
  orgId: string,
  accountId: string,
  chatId: string,
  localId: string,
  options?: { formatError?: (error: unknown) => string },
): Promise<WhatsAppSendResult | undefined> {
  const store = stores.get(qc);
  const lane = store?.lanes.get(laneKey(orgId, accountId, chatId));
  if (!store || !lane) return Promise.resolve(undefined);
  const idx = lane.entries.findIndex(
    (e) =>
      (e.localId === localId || e.clientId === localId) &&
      e.phase === "failed" &&
      e.message.status === "failed" &&
      !e.serverFailed,
  );
  if (idx === -1) return Promise.resolve(undefined);
  const [entry] = lane.entries.splice(idx, 1) as [LocalWhatsAppEntry];
  entry.phase = "pending";
  entry.sentAtEpoch = null;
  entry.message = {
    ...entry.message,
    local: "pending",
    status: "sending",
    errorText: null,
    at: new Date().toISOString(),
  };
  lane.entries.push(entry);
  syncLaneCaches(qc, store, lane);

  return new Promise<WhatsAppSendResult>((resolve, reject) => {
    lane.queue.push({ entry, api, formatError: options?.formatError, resolve, reject });
    void drainLane(qc, store, lane);
  });
}

/** Removes a local-failed message (`local: "failed"`, no server row) from the conversation. */
export function dismissLocalWhatsAppSend(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  localId: string,
): boolean {
  const store = stores.get(qc);
  const lane = store?.lanes.get(laneKey(orgId, accountId, chatId));
  if (!store || !lane) return false;
  const before = lane.entries.length;
  lane.entries = lane.entries.filter(
    (e) => !((e.localId === localId || e.clientId === localId) && e.phase === "failed" && !e.serverFailed),
  );
  if (lane.entries.length === before) return false;
  syncLaneCaches(qc, store, lane);
  if (lane.entries.length === 0) {
    void qc.invalidateQueries({
      queryKey: keys.whatsappChats(orgId, accountId),
      predicate: (q) => isWhatsAppChatsListQueryKey(q.queryKey, orgId, accountId),
    });
  }
  return true;
}

/** Clears a `serverFailed` local entry once the server retry succeeds (avoids a stale frame before refetch). */
export function clearServerWhatsAppEntry(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  serverId: string,
) {
  const store = stores.get(qc);
  const lane = store?.lanes.get(laneKey(orgId, accountId, chatId));
  if (!store || !lane) return;
  const before = lane.entries.length;
  lane.entries = lane.entries.filter((e) => e.serverId !== serverId);
  if (lane.entries.length !== before) syncLaneCaches(qc, store, lane);
}

/** Marks the start of a page-0 server fetch for this chat so stale refetches never drop newly sent local entries. */
export function markWhatsAppFetchStart(qc: QueryClient, orgId: string, accountId: string, chatId: string): number {
  const store = stores.get(qc);
  const lane = store?.lanes.get(laneKey(orgId, accountId, chatId));
  if (!lane) return 0;
  return ++lane.epoch;
}

/**
 * Reconciles a freshly fetched server page 0 against active local entries, pruning confirmed server rows (and
 * post-send entries without `messageId` on older servers) while keeping every still-pending or local-failed bubble.
 */
export function reconcileWhatsAppPage0(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  serverPage: WhatsAppMessagePage,
  fetchStart: number,
  aborted: boolean,
): WhatsAppMessagePage {
  const store = stores.get(qc);
  if (!store) return serverPage;
  const lane = store.lanes.get(laneKey(orgId, accountId, chatId));
  if (lane && lane.entries.length > 0 && !aborted) {
    const serverIds = new Set(serverPage.messages.map((m) => m.id));
    const before = lane.entries.length;
    lane.entries = lane.entries.filter((entry) => {
      if (entry.serverId !== null && serverIds.has(entry.serverId)) return false;
      if (
        entry.phase === "sent" &&
        entry.serverId === null &&
        entry.sentAtEpoch !== null &&
        fetchStart > entry.sentAtEpoch
      ) {
        return false;
      }
      return true;
    });
    if (lane.entries.length !== before) maybePruneLane(store, lane);
  }
  return mergePage0(store, lane, serverPage);
}

/**
 * Idempotently merges active local entries into `InfiniteData<WhatsAppMessagePage>` (protects against multi-page
 * `useInfiniteQuery` refetches where a send arrives while page 1+ is fetching).
 */
export function mergeWhatsAppMessagesData(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  data: InfiniteData<WhatsAppMessagePage, string | undefined>,
): InfiniteData<WhatsAppMessagePage, string | undefined> {
  if (data.pages.length === 0) return data;
  const store = stores.get(qc);
  if (!store) return data;
  const lane = store.lanes.get(laneKey(orgId, accountId, chatId));
  if ((!lane || lane.entries.length === 0) && store.serverToClient.size === 0) return data;
  const first = data.pages[0] as WhatsAppMessagePage;
  const nextFirst = mergePage0(store, lane, first);
  if (nextFirst === first) return data;
  return { ...data, pages: [nextFirst, ...data.pages.slice(1)] };
}

/** Applies active optimistic chat previews onto a freshly fetched `whatsappChats` page. */
export function applyLocalChatPreviews(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  page: WhatsAppChatPage,
): WhatsAppChatPage {
  const store = stores.get(qc);
  if (!store || store.lanes.size === 0) return page;
  let changed = false;
  const nextChats = page.chats.map((chat) => {
    const lane = store.lanes.get(laneKey(orgId, accountId, chat.id));
    if (!lane || lane.entries.length === 0) return chat;
    const next = patchChatWithLane(chat, lane);
    if (next !== chat) changed = true;
    return next;
  });
  return changed ? { ...page, chats: nextChats } : page;
}

/** Subscribes to a chat lane's version counter (used by `useWhatsAppMessages` via `useSyncExternalStore`). */
export function subscribeWhatsAppLane(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  listener: () => void,
): () => void {
  if (!orgId || !accountId || !chatId) return () => {};
  const store = storeFor(qc);
  const lane = laneFor(store, orgId, accountId, chatId);
  lane.listeners.add(listener);
  return () => {
    lane.listeners.delete(listener);
    maybePruneLane(store, lane);
  };
}

export function getWhatsAppLaneVersion(qc: QueryClient, orgId: string, accountId: string, chatId: string): number {
  if (!orgId || !accountId || !chatId) return 0;
  return stores.get(qc)?.lanes.get(laneKey(orgId, accountId, chatId))?.version ?? 0;
}
