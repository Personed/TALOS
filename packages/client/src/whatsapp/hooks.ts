import {
  type InfiniteData,
  mutationOptions,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useRef, useSyncExternalStore } from "react";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import type { UploadOptions } from "../api/http";
import { keys } from "../api/keys";
import {
  applyLocalChatPreviews,
  clearServerWhatsAppEntry,
  dismissLocalWhatsAppSend,
  enqueueWhatsAppChatSend,
  getWhatsAppLaneVersion,
  markWhatsAppFetchStart,
  mergeWhatsAppMessagesData,
  reconcileWhatsAppPage0,
  retryLocalWhatsAppSend,
  subscribeWhatsAppLane,
} from "./send-store";
import type {
  WhatsAppAccountPatch,
  WhatsAppBrainInput,
  WhatsAppChatChecklistItem,
  WhatsAppChatDetails,
  WhatsAppChatDossier,
  WhatsAppChatFilter,
  WhatsAppFileInput,
  WhatsAppGroupConfigInput,
  WhatsAppMediaTab,
  WhatsAppMessagePage,
  WhatsAppSendResult,
  WhatsAppSendVariables,
} from "./types";

/*
 * WhatsApp numbers in the apps. Everything a number's people see refetches on the user event `whatsapp.changed`
 * (the apps invalidate `keys.whatsapp`), so nothing here polls but the QR code, which WhatsApp renews by itself.
 */

type WhatsAppApi = NonNullable<ApiClient["whatsapp"]>;

/** The client's WhatsApp, or an error on a client without one (an older fake). */
function whatsappOf(api: ApiClient): WhatsAppApi {
  if (!api.whatsapp) throw new Error("This server has no WhatsApp");
  return api.whatsapp;
}

/** One optional method on the client's WhatsApp API, or an error on an older server or fake. */
function whatsappMethod<K extends keyof WhatsAppApi>(api: ApiClient, name: K): NonNullable<WhatsAppApi[K]> {
  const fn = whatsappOf(api)[name];
  if (!fn) throw new Error("Not supported on this server");
  return fn as NonNullable<WhatsAppApi[K]>;
}

function useWhatsAppRefresh(orgId: string) {
  const qc = useQueryClient();
  return useCallback(() => qc.invalidateQueries({ queryKey: keys.whatsapp(orgId) }), [qc, orgId]);
}

/** The numbers this person may use (every number for someone who manages connectors), and whether the server has a gateway. */
export function useWhatsApp(orgId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappOverview(orgId),
    queryFn: () => whatsappOf(api).overview(orgId),
    enabled: enabled && Boolean(orgId) && Boolean(api.whatsapp),
    // A number waiting for its code to be read is asked again while it waits: the code changes about every 20 s.
    refetchInterval: (query) =>
      query.state.data?.accounts.some((a) => a.manage && (a.status === "pending" || a.status === "qr")) ? 5_000 : false,
  });
}

/** A number's conversations, the latest first, a page at a time. */
export function useWhatsAppChats(
  orgId: string,
  accountId: string | null | undefined,
  options?: { q?: string; filter?: WhatsAppChatFilter },
) {
  const api = useApi();
  const qc = useQueryClient();
  const acc = accountId ?? "";
  const q = options?.q?.trim() || undefined;
  const filter = options?.filter && options.filter !== "all" ? options.filter : undefined;
  const queryOptions = q || filter ? { ...(q ? { q } : {}), ...(filter ? { filter } : {}) } : undefined;
  return useInfiniteQuery({
    queryKey: keys.whatsappChats(orgId, acc, queryOptions),
    queryFn: async ({ pageParam }) => {
      const page = await whatsappOf(api).chats(orgId, acc, pageParam, queryOptions);
      return applyLocalChatPreviews(qc, orgId, acc, page);
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
    enabled: Boolean(orgId) && Boolean(accountId) && Boolean(api.whatsapp),
  });
}

/** A conversation's messages, the latest first, a page at a time. Merges active optimistic/local messages into page 0. */
export function useWhatsAppMessages(
  orgId: string,
  accountId: string | null | undefined,
  chatId: string | null | undefined,
) {
  const api = useApi();
  const qc = useQueryClient();
  const acc = accountId ?? "";
  const chat = chatId ?? "";
  const subscribe = useCallback(
    (listener: () => void) => subscribeWhatsAppLane(qc, orgId, acc, chat, listener),
    [qc, orgId, acc, chat],
  );
  const getSnapshot = useCallback(() => getWhatsAppLaneVersion(qc, orgId, acc, chat), [qc, orgId, acc, chat]);
  const version = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const select = useCallback(
    (data: InfiniteData<WhatsAppMessagePage, string | undefined>) => {
      void version;
      return mergeWhatsAppMessagesData(qc, orgId, acc, chat, data);
    },
    [qc, orgId, acc, chat, version],
  );
  return useInfiniteQuery({
    queryKey: keys.whatsappMessages(orgId, acc, chat),
    queryFn: async ({ pageParam, signal }) => {
      const fetchStart = !pageParam ? markWhatsAppFetchStart(qc, orgId, acc, chat) : 0;
      const page = await whatsappOf(api).messages(orgId, acc, chat, pageParam);
      if (!pageParam) {
        return reconcileWhatsAppPage0(qc, orgId, acc, chat, page, fetchStart, signal?.aborted ?? false);
      }
      return page;
    },
    select,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
    enabled: Boolean(orgId) && Boolean(accountId) && Boolean(chatId) && Boolean(api.whatsapp),
  });
}

export function useConnectWhatsApp(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (label: string) => whatsappOf(api).connect(orgId, label),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

export function useReconnectWhatsApp(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (accountId: string) => whatsappOf(api).reconnect(orgId, accountId),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

export function useLogoutWhatsApp(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (accountId: string) => whatsappOf(api).logout(orgId, accountId),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

export function useUpdateWhatsApp(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: ({ accountId, ...patch }: WhatsAppAccountPatch & { accountId: string }) =>
      whatsappOf(api).update(orgId, accountId, patch),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

export function useRemoveWhatsApp(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (accountId: string) => whatsappOf(api).remove(orgId, accountId),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Maps each `useSendWhatsApp` mutation execution's context from synchronous `onMutate` to `mutationFn`. */
const pendingWhatsAppSends = new WeakMap<object, Promise<WhatsAppSendResult>>();

/** Options for `useSendWhatsApp` / `sendWhatsAppMutation`. */
export interface SendWhatsAppOptions {
  /** Formats an HTTP/network error into user-facing text for a local-failed bubble. */
  formatError?: (error: unknown) => string;
}

/** `useSendWhatsApp`'s mutation, usable outside React (tests) with `MutationObserver`. */
export function sendWhatsAppMutation(
  api: ApiClient,
  qc: QueryClient,
  orgId: string,
  accountId: string,
  options?: SendWhatsAppOptions,
) {
  return mutationOptions({
    meta: { silent: true },
    networkMode: "always",
    // A lost response may still mean delivery. Only a person can decide to send again.
    retry: false,
    onMutate: (input: WhatsAppSendVariables, ctx) => {
      if (!input.chatId) return undefined;
      const promise = enqueueWhatsAppChatSend(
        qc,
        api,
        orgId,
        accountId,
        input as WhatsAppSendVariables & { chatId: string },
        options,
      );
      // Avoid unhandledRejection before `mutationFn` attaches to `promise`.
      promise.catch(() => {});
      pendingWhatsAppSends.set(ctx, promise);
      return { chatId: input.chatId };
    },
    mutationFn: async (input: WhatsAppSendVariables, ctx): Promise<WhatsAppSendResult> => {
      const queued = pendingWhatsAppSends.get(ctx);
      if (queued) {
        pendingWhatsAppSends.delete(ctx);
        return queued;
      }
      if (input.chatId) {
        return enqueueWhatsAppChatSend(
          qc,
          api,
          orgId,
          accountId,
          input as WhatsAppSendVariables & { chatId: string },
          options,
        );
      }
      // Starting a conversation by phone (`NewChatDialog` / `WhatsAppNewChatScreen`): unchanged non-optimistic path.
      const { quote: _quote, ...wire } = input;
      const res = await whatsappOf(api).send(orgId, accountId, wire);
      void qc.invalidateQueries({ queryKey: keys.whatsapp(orgId) });
      return res;
    },
  });
}

export function useSendWhatsApp(orgId: string, accountId: string, options?: SendWhatsAppOptions) {
  const api = useApi();
  const qc = useQueryClient();
  const formatRef = useRef(options?.formatError);
  formatRef.current = options?.formatError;
  return useMutation(
    sendWhatsAppMutation(api, qc, orgId, accountId, {
      formatError: (error) => formatRef.current?.(error) ?? (error instanceof Error ? error.message : String(error)),
    }),
  );
}

/** Retries a local-failed WhatsApp message (`local: "failed"`, no server DB row) through the per-chat FIFO queue. */
export function useRetryLocalWhatsAppMessage(orgId: string, accountId: string, options?: SendWhatsAppOptions) {
  const api = useApi();
  const qc = useQueryClient();
  const formatRef = useRef(options?.formatError);
  formatRef.current = options?.formatError;
  return useCallback(
    (chatId: string, localId: string) =>
      retryLocalWhatsAppSend(qc, api, orgId, accountId, chatId, localId, {
        formatError: (error) => formatRef.current?.(error) ?? (error instanceof Error ? error.message : String(error)),
      }),
    [api, qc, orgId, accountId],
  );
}

/** Dismisses a local-failed WhatsApp message (`local: "failed"`, no server DB row) from the conversation. */
export function useDismissLocalWhatsAppMessage(orgId: string, accountId: string) {
  const qc = useQueryClient();
  return useCallback(
    (chatId: string, localId: string) => dismissLocalWhatsAppSend(qc, orgId, accountId, chatId, localId),
    [qc, orgId, accountId],
  );
}

/** The person opened the conversation: nothing in it is unread, and the other side sees it read. */
export function useReadWhatsAppChat(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (chatId: string) => whatsappOf(api).read(orgId, accountId, chatId),
    meta: { silent: true },
    onSuccess: (done) => {
      if (done.read > 0) void refresh();
    },
  });
}

/** Sends a file or a recording into a conversation. */
export function useSendWhatsAppFile(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (input: WhatsAppFileInput) => whatsappOf(api).sendFile(orgId, accountId, input),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/**
 * Sends a file with its progress and its cancel (`upload`): each send is its own call, as several go at once (an
 * album), so this is a function rather than one mutation's state.
 */
export function useWhatsAppUpload(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useCallback(
    async (input: WhatsAppFileInput, upload?: UploadOptions) => {
      const sent = await whatsappOf(api).sendFile(orgId, accountId, input, upload);
      void refresh();
      return sent;
    },
    [api, orgId, accountId, refresh],
  );
}

/** Reacts to a message as the number; an empty emoji takes it back. */
export function useReactWhatsApp(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (input: { messageId: string; emoji: string }) =>
      whatsappOf(api).react(orgId, accountId, input.messageId, input.emoji),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Deletes one of the number's own messages for everyone. */
export function useDeleteWhatsAppMessage(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (messageId: string) => whatsappOf(api).deleteMessage(orgId, accountId, messageId),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Forwards a message to some of the number's conversations. */
export function useForwardWhatsApp(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (input: { messageId: string; chatIds: string[] }) =>
      whatsappOf(api).forward(orgId, accountId, input.messageId, input.chatIds),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** The number's latest stickers, read when the picker's tab opens (`enabled`). */
export function useWhatsAppStickers(orgId: string, accountId: string, enabled: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappStickers(orgId, accountId),
    queryFn: () => whatsappOf(api).stickers(orgId, accountId),
    enabled,
  });
}

/** Sends a sticker the number already has. */
export function useSendWhatsAppSticker(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (input: { chatId: string; messageId: string }) => whatsappOf(api).sendSticker(orgId, accountId, input),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Asks the phone for a conversation's older messages; what comes arrives by itself (`whatsapp.changed`). */
export function useWhatsAppOlderHistory(orgId: string, accountId: string) {
  const api = useApi();
  return useMutation({
    mutationFn: (chatId: string) => whatsappOf(api).olderHistory(orgId, accountId, chatId),
    meta: { silent: true },
  });
}

/** The number's agent on or off in one conversation (with an optional timed pause). */
export function useWhatsAppChatAgent(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (input: { chatId: string; on: boolean; pauseMinutes?: number | null }) =>
      whatsappOf(api).chatAgent(orgId, accountId, input.chatId, input.on, input.pauseMinutes),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Who a contact is: a member of the workspace, a portal client, or neither. */
export function useWhatsAppChatContact(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (input: { chatId: string; member: string | null; client: string | null }) =>
      whatsappOf(api).chatContact(orgId, accountId, input.chatId, { member: input.member, client: input.client }),
    onSuccess: () => void refresh(),
  });
}

/** A group's autopilot settings (docs/adr/doug-0161-whatsapp-group-autopilot.md); off for a one-to-one chat. */
export function useWhatsAppGroupConfig(orgId: string, chatId: string | null, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappGroupConfig(orgId, chatId ?? ""),
    queryFn: () => whatsappMethod(api, "groupConfig")(orgId, chatId as string),
    enabled: enabled && !!chatId && !!api.whatsapp?.groupConfig,
  });
}

/** Sets a group's autopilot (who manages connectors). */
export function useSetWhatsAppGroupConfig(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { chatId: string } & WhatsAppGroupConfigInput) => {
      const { chatId, ...rest } = input;
      return whatsappMethod(api, "setGroupConfig")(orgId, chatId, rest);
    },
    onSuccess: (config) => {
      qc.setQueryData(keys.whatsappGroupConfig(orgId, config.chatId), config);
      void qc.invalidateQueries({ queryKey: keys.whatsappGroupInfo(orgId, config.chatId) });
    },
  });
}

/** The approval portal's clients a contact may be. */
export function useWhatsAppVoices(orgId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappVoices(orgId),
    queryFn: () => whatsappOf(api).voices(orgId),
    enabled,
    staleTime: 10 * 60_000,
  });
}

/** The approval portal's clients a contact may be. */
export function useWhatsAppClients(orgId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappClients(orgId),
    queryFn: () => whatsappOf(api).clients(orgId),
    enabled,
  });
}

/** How often "typing…" is told again while the person keeps writing: WhatsApp drops it after about 10 s. */
const TYPING_EVERY_MS = 5_000;

/**
 * "Typing…" for the other side while the person writes: `typing()` on every keystroke tells it at most every few
 * seconds, `stopped()` ends it (sent, cleared, left). Nothing waits on it and a failure says nothing.
 */
export function useWhatsAppTyping(orgId: string, accountId: string, chatId: string) {
  const api = useApi();
  const last = useRef(0);
  const tell = (on: boolean, recording = false) =>
    void api.whatsapp?.typing(orgId, accountId, chatId, on, recording || undefined).catch(() => {});
  return {
    typing: () => {
      const now = Date.now();
      if (now - last.current < TYPING_EVERY_MS) return;
      last.current = now;
      tell(true);
    },
    /** A voice message is being held: "recording audio…" on the other side, told again like typing. */
    recording: () => {
      const now = Date.now();
      if (now - last.current < TYPING_EVERY_MS) return;
      last.current = now;
      tell(true, true);
    },
    stopped: () => {
      if (last.current === 0) return;
      last.current = 0;
      tell(false);
    },
  };
}

/** What thinks on a number, for its settings (managers who may choose its agent's AI). */
export function useWhatsAppBrain(orgId: string, accountId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappBrain(orgId, accountId),
    queryFn: () => whatsappOf(api).brain(orgId, accountId),
    enabled: enabled && Boolean(orgId && accountId) && Boolean(api.whatsapp),
    retry: false,
  });
}

/** Gives the number an AI of its own (`input`), or back its agent's (`null`). */
export function useSetWhatsAppBrain(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (input: WhatsAppBrainInput | null) =>
      input ? whatsappOf(api).setBrain(orgId, accountId, input) : whatsappOf(api).clearBrain(orgId, accountId),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Rewrites the number's instructions with a direction typed or recorded; answers the draft, saving nothing. */
export function useDraftWhatsAppInstructions(orgId: string, accountId: string) {
  const api = useApi();
  return useMutation({
    mutationFn: (input: {
      text?: string;
      audio?: { file: Blob; fileName: string; seconds?: number };
      current?: string;
    }) => whatsappOf(api).draftInstructions(orgId, accountId, input),
    meta: { silent: true },
  });
}

/** Connects a number of Meta's WhatsApp Cloud API. */
export function useConnectMetaWhatsApp(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (input: {
      label: string;
      phoneNumberId: string;
      accessToken: string;
      verifyToken?: string;
      appSecret?: string;
    }) => whatsappMethod(api, "connectMeta")(orgId, input),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** A conversation's side panel: internal details, its portal client's work, its Kanban card and media counts. */
export function useWhatsAppChatDetails(
  orgId: string,
  accountId: string | null | undefined,
  chatId: string | null | undefined,
  enabled = true,
) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappChatDetails(orgId, accountId ?? "", chatId ?? ""),
    queryFn: () => whatsappMethod(api, "chatDetails")(orgId, accountId ?? "", chatId ?? ""),
    enabled: enabled && Boolean(orgId) && Boolean(accountId) && Boolean(chatId) && Boolean(api.whatsapp?.chatDetails),
  });
}

/**
 * Updates internal details kept on a conversation (tags, notes, checklist, dossier, Kanban card link). Tags, notes and
 * the checklist show at once: each is sent whole, so a second edit made before the first comes back builds on it.
 */
export function useUpdateWhatsAppChatMeta(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: ({
      chatId,
      ...patch
    }: {
      chatId: string;
      tags?: string[];
      notes?: string;
      checklist?: WhatsAppChatChecklistItem[];
      dossier?: WhatsAppChatDossier | null;
      kanbanCardId?: string | null;
    }) => whatsappMethod(api, "updateChatMeta")(orgId, accountId, chatId, patch),
    meta: { silent: true },
    onMutate: async ({ chatId, tags, notes, checklist }) => {
      const key = keys.whatsappChatDetails(orgId, accountId, chatId);
      await qc.cancelQueries({ queryKey: key, exact: true });
      const before = qc.getQueryData<WhatsAppChatDetails>(key);
      if (before) {
        const typed = {
          ...(tags ? { tags } : {}),
          ...(notes !== undefined ? { notes } : {}),
          ...(checklist ? { checklist } : {}),
        };
        qc.setQueryData<WhatsAppChatDetails>(key, { ...before, chat: { ...before.chat, ...typed } });
      }
      return { key, before };
    },
    onError: (_error, _input, context) => {
      if (context?.before) qc.setQueryData(context.key, context.before);
    },
    onSettled: () => void refresh(),
  });
}

/** A conversation's media, documents or links (latest 100, newest first). */
export function useWhatsAppChatMedia(
  orgId: string,
  accountId: string | null | undefined,
  chatId: string | null | undefined,
  tab: WhatsAppMediaTab,
  enabled = true,
) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappChatMedia(orgId, accountId ?? "", chatId ?? "", tab),
    queryFn: () => whatsappMethod(api, "chatMedia")(orgId, accountId ?? "", chatId ?? "", tab),
    enabled: enabled && Boolean(orgId) && Boolean(accountId) && Boolean(chatId) && Boolean(api.whatsapp?.chatMedia),
  });
}

/** Creates a Kanban card linked to a conversation and refreshes both WhatsApp and Kanban caches. */
export function useCreateKanbanCardFromWhatsApp(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: ({
      chatId,
      ...input
    }: {
      chatId: string;
      boardId: string;
      listId: string;
      title?: string;
      description?: string;
    }) => whatsappMethod(api, "createKanbanCard")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: () => {
      void refresh();
      void qc.invalidateQueries({ queryKey: ["org", orgId, "kanban"] });
    },
  });
}

/** Suggests a reply or follow-up message for a person to send (nothing is sent). */
export function useSuggestWhatsAppReply(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: ({
      chatId,
      ...input
    }: {
      chatId: string;
      kind: "reply" | "followup";
      direction?: string;
      save?: boolean;
    }) => whatsappMethod(api, "suggestReply")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: (res) => {
      if (res.suggestion) void refresh();
    },
  });
}

/** Sends the conversation's pending reply suggestion as the logged-in user and clears it. */
export function useSendWhatsAppSuggestion(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: ({
      chatId,
      ...input
    }: {
      chatId: string;
      suggestionId?: string;
      messages?: string[];
      asVoice?: boolean;
      voice?: string | null;
      keepFailed?: boolean;
    }) => whatsappMethod(api, "sendSuggestion")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSettled: () => void refresh(),
  });
}

/** Discards the conversation's pending reply suggestion without sending anything. */
export function useDismissWhatsAppSuggestion(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (chatId: string) => whatsappMethod(api, "dismissSuggestion")(orgId, accountId, chatId),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Generates and saves a contact's dossier from the conversation. */
export function useGenerateWhatsAppDossier(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (chatId: string) => whatsappMethod(api, "generateDossier")(orgId, accountId, chatId),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Sends a Pix charge ("copia e cola") into a conversation. */
export function useSendWhatsAppPix(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: ({
      chatId,
      ...input
    }: {
      chatId: string;
      amount: number;
      description?: string;
      key?: string;
      merchantName?: string;
      city?: string;
    }) => whatsappMethod(api, "sendPix")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Sends an existing Drive file into a conversation. */
export function useSendWhatsAppDriveFile(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: ({ chatId, ...input }: { chatId: string; artifactId: string; caption?: string }) =>
      whatsappMethod(api, "sendDriveFile")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Synthesizes text as a voice message and sends it into a conversation. */
export function useSendWhatsAppVoiceText(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: ({ chatId, ...input }: { chatId: string; text: string; voice?: string | null }) =>
      whatsappMethod(api, "sendVoiceText")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Retries sending a previously failed text message. */
export function useRetryWhatsAppMessage(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (messageId: string) => whatsappMethod(api, "retryMessage")(orgId, accountId, messageId),
    meta: { silent: true },
    onSuccess: (res) => {
      clearServerWhatsAppEntry(qc, orgId, accountId, res.chatId, res.id);
    },
    onSettled: () => void refresh(),
  });
}

/** Transcribes a voice message and stores its text on the message. */
export function useTranscribeWhatsAppMessage(orgId: string, accountId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (messageId: string) => whatsappMethod(api, "transcribeMessage")(orgId, accountId, messageId),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Simulates what the number (rules or agent) would answer to a sample message without sending or saving. */
export function useSimulateWhatsApp(orgId: string, accountId: string) {
  const api = useApi();
  return useMutation({
    mutationFn: (input: {
      text: string;
      contactName?: string;
      isNew?: boolean;
      portalClient?: string | null;
      simulateOutsideHours?: boolean;
    }) => whatsappMethod(api, "simulate")(orgId, accountId, input),
    meta: { silent: true },
  });
}

/** Lists the workspace's quick replies and optionally a specific number's quick replies. */
export function useWhatsAppQuickReplies(orgId: string, accountId?: string | null, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappQuickReplies(orgId, accountId),
    queryFn: () => whatsappMethod(api, "quickReplies")(orgId, accountId ?? undefined),
    enabled: enabled && Boolean(orgId) && Boolean(api.whatsapp?.quickReplies),
  });
}

/** Creates a quick reply for one number or the whole workspace. */
export function useCreateWhatsAppQuickReply(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (input: { accountId?: string | null; shortcut: string; title?: string; body: string }) =>
      whatsappMethod(api, "createQuickReply")(orgId, input),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Updates a quick reply. */
export function useUpdateWhatsAppQuickReply(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: ({ replyId, ...patch }: { replyId: string; shortcut?: string; title?: string; body?: string }) =>
      whatsappMethod(api, "updateQuickReply")(orgId, replyId, patch),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Deletes a quick reply. */
export function useDeleteWhatsAppQuickReply(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (replyId: string) => whatsappMethod(api, "deleteQuickReply")(orgId, replyId),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Workspaces a WhatsApp number is shared with and other workspaces the caller manages (`doug-0172`). */
export function useWhatsAppShares(orgId: string, accountId: string | null | undefined, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappShares(orgId, accountId ?? ""),
    queryFn: () => whatsappMethod(api, "shares")(orgId, accountId ?? ""),
    enabled: enabled && Boolean(orgId) && Boolean(accountId) && Boolean(api.whatsapp?.shares),
  });
}

/** Shares an owned WhatsApp number with another workspace managed by the caller. */
export function useShareWhatsAppAccount(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (targetOrgId: string) => whatsappMethod(api, "shareAccount")(orgId, accountId, targetOrgId),
    meta: { silent: true },
    onSuccess: (_, targetOrgId) => {
      void qc.invalidateQueries({ queryKey: keys.whatsappShares(orgId, accountId) });
      void qc.invalidateQueries({ queryKey: keys.whatsappOverview(targetOrgId) });
      void refresh();
    },
  });
}

/** Removes a workspace from a shared WhatsApp number. */
export function useUnshareWhatsAppAccount(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (targetOrgId: string) => whatsappMethod(api, "unshareAccount")(orgId, accountId, targetOrgId),
    meta: { silent: true },
    onSuccess: (_, targetOrgId) => {
      void qc.invalidateQueries({ queryKey: keys.whatsappShares(orgId, accountId) });
      void qc.invalidateQueries({ queryKey: keys.whatsappOverview(targetOrgId) });
      void refresh();
    },
  });
}

/** Binds a WhatsApp group on a shared number to a specific workspace. */
export function useSetWhatsAppGroupWorkspace(orgId: string, accountId: string, chatId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (targetOrgId: string) =>
      whatsappMethod(api, "setGroupWorkspace")(orgId, accountId, chatId, targetOrgId),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Generates a one-use code (`DOUG-XXXXXX`) to link the caller's WhatsApp phone to this workspace. */
export function useWhatsAppLinkCode(orgId: string) {
  const api = useApi();
  return useMutation({
    mutationFn: () => whatsappMethod(api, "linkCode")(orgId),
    meta: { silent: true },
  });
}
