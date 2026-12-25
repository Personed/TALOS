import { describe, expect, test } from "bun:test";
import { type InfiniteData, MutationObserver, QueryClient } from "@tanstack/react-query";
import type {
  ApiClient,
  Me,
  WhatsAppChat,
  WhatsAppChatPage,
  WhatsAppMessage,
  WhatsAppMessagePage,
  WhatsAppSendInput,
  WhatsAppSendResult,
} from "../src/index";
import {
  ApiError,
  applyLocalChatPreviews,
  dismissLocalWhatsAppSend,
  enqueueWhatsAppChatSend,
  isLocalWhatsAppMessage,
  isWhatsAppChatsListQueryKey,
  keys,
  markWhatsAppFetchStart,
  mergeWhatsAppMessagesData,
  reconcileWhatsAppPage0,
  retryLocalWhatsAppSend,
  sendWhatsAppMutation,
  whatsappMessageKey,
} from "../src/index";

const ORG_ID = "org-1";
const ACCOUNT_ID = "acc-1";
const CHAT_A = "0193e0a0-0000-7000-8000-000000000001";
const CHAT_B = "0193e0a0-0000-7000-8000-000000000002";
const USER_ID = "user-me";

const meData = (id = USER_ID) => ({ user: { id }, organizations: [] }) as unknown as Me;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeChat(id: string, over: Partial<WhatsAppChat> = {}): WhatsAppChat {
  return {
    id,
    phone: "5511988887777",
    name: id === CHAT_A ? "Ana" : "Beto",
    group: false,
    lastAt: "2026-12-01T10:00:00.000Z",
    lastText: "oi",
    lastKind: "text",
    lastFromMe: false,
    lastStatus: "received",
    unread: 0,
    agent: null,
    agentQuietUntil: null,
    agentNote: "",
    ...over,
  };
}

function makeMessage(id: string, over: Partial<WhatsAppMessage> = {}): WhatsAppMessage {
  return {
    id,
    chatId: CHAT_A,
    fromMe: false,
    senderName: "Ana",
    senderPhone: "5511988887777",
    kind: "text",
    body: "oi",
    replyToId: null,
    media: null,
    file: false,
    status: over.fromMe ? "sent" : "received",
    sentByUserId: null,
    sentByAgentId: null,
    at: "2026-12-01T10:00:00.000Z",
    ...over,
  };
}

function seedCaches(
  qc: QueryClient,
  options: {
    chats?: WhatsAppChat[];
    messagesByChat?: Record<string, WhatsAppMessage[]>;
    userId?: string;
  } = {},
) {
  qc.setQueryData(keys.me, meData(options.userId ?? USER_ID));
  const chats = options.chats ?? [makeChat(CHAT_A), makeChat(CHAT_B)];
  qc.setQueryData<InfiniteData<WhatsAppChatPage, string | undefined>>(keys.whatsappChats(ORG_ID, ACCOUNT_ID), {
    pages: [{ chats, next: null }],
    pageParams: [undefined],
  });
  for (const chat of chats) {
    const msgs = options.messagesByChat?.[chat.id] ?? [makeMessage(`init-${chat.id}`, { chatId: chat.id })];
    qc.setQueryData<InfiniteData<WhatsAppMessagePage, string | undefined>>(
      keys.whatsappMessages(ORG_ID, ACCOUNT_ID, chat.id),
      {
        pages: [{ chat, messages: msgs, next: null }],
        pageParams: [undefined],
      },
    );
  }
}

function cachedMessages(qc: QueryClient, chatId = CHAT_A): WhatsAppMessage[] {
  return (
    qc.getQueryData<InfiniteData<WhatsAppMessagePage>>(keys.whatsappMessages(ORG_ID, ACCOUNT_ID, chatId))?.pages[0]
      ?.messages ?? []
  );
}

function cachedChatRow(qc: QueryClient, chatId = CHAT_A): WhatsAppChat | undefined {
  return qc
    .getQueryData<InfiniteData<WhatsAppChatPage>>(keys.whatsappChats(ORG_ID, ACCOUNT_ID))
    ?.pages[0]?.chats.find((c) => c.id === chatId);
}

describe("WhatsApp optimistic send queue and refetch-safe store", () => {
  for (const exit of ["logout", "account switch"] as const) {
    test(`${exit} cancels unsent text and ignores a late response in the next session`, async () => {
      const qc = new QueryClient();
      seedCaches(qc);
      const gate = deferred<WhatsAppSendResult>();
      const calls: string[] = [];
      const api = {
        whatsapp: {
          send: async (_org: string, _number: string, input: WhatsAppSendInput) => {
            calls.push(input.text);
            return gate.promise;
          },
        },
      } as unknown as ApiClient;
      const send = (text: string) => enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text });
      const first = send("already started");
      const queued = send("private draft").then(
        () => "sent",
        () => "cancelled",
      );
      expect(calls).toEqual(["already started"]);
      if (exit === "logout") qc.clear();
      else qc.setQueryData(keys.me, meData("other"));
      seedCaches(qc, { userId: "other", messagesByChat: { [CHAT_A]: [] } });
      const page = { chats: [makeChat(CHAT_A)], next: null };
      expect(applyLocalChatPreviews(qc, ORG_ID, ACCOUNT_ID, page)).toBe(page);
      gate.resolve({ chatId: CHAT_A, messageId: "first" });
      await first;
      expect(await queued).toBe("cancelled");
      expect(calls).toEqual(["already started"]);
      expect(cachedMessages(qc)).toEqual([]);
      expect(cachedChatRow(qc)?.lastText).toBe("oi");
      expect(qc.getQueryState(keys.whatsappMessages(ORG_ID, ACCOUNT_ID, CHAT_A))?.isInvalidated).toBe(false);
    });
  }

  test("a webhook row arriving first is not duplicated by the acknowledgement", async () => {
    const qc = new QueryClient();
    seedCaches(qc, { messagesByChat: { [CHAT_A]: [] } });
    const gate = deferred<WhatsAppSendResult>();
    const api = { whatsapp: { send: () => gate.promise } } as unknown as ApiClient;
    const pending = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "ok" });
    const local = cachedMessages(qc)[0] as WhatsAppMessage;
    const server = makeMessage("confirmed", { body: "ok", fromMe: true, status: "delivered" });
    const page = reconcileWhatsAppPage0(
      qc,
      ORG_ID,
      ACCOUNT_ID,
      CHAT_A,
      { chat: makeChat(CHAT_A), messages: [server], next: null },
      markWhatsAppFetchStart(qc, ORG_ID, ACCOUNT_ID, CHAT_A),
      false,
    );
    qc.setQueryData(keys.whatsappMessages(ORG_ID, ACCOUNT_ID, CHAT_A), { pages: [page], pageParams: [undefined] });
    gate.resolve({ chatId: CHAT_A, messageId: server.id });
    await pending;
    const rows = cachedMessages(qc);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "confirmed", status: "delivered" });
    expect(whatsappMessageKey(rows[0] as WhatsAppMessage)).toBe(whatsappMessageKey(local));
  });

  test("inserts optimistic bubble synchronously with currentUserId, quote, and sidebar preview", async () => {
    const qc = new QueryClient();
    const incoming = makeMessage("srv-in-1", { body: "qual o preço?", senderName: "Ana" });
    seedCaches(qc, { messagesByChat: { [CHAT_A]: [incoming], [CHAT_B]: [] } });
    const d1 = deferred<WhatsAppSendResult>();
    const wireCalls: WhatsAppSendInput[] = [];
    const api = {
      whatsapp: {
        send: async (_orgId: string, _accId: string, input: WhatsAppSendInput) => {
          wireCalls.push(input);
          return d1.promise;
        },
      },
    } as unknown as ApiClient;

    const p1 = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, {
      chatId: CHAT_A,
      text: "  Custa R$ 100  ",
      replyToId: incoming.id,
      keepFailed: true,
    });

    // Synchronously visible before POST resolves.
    const list = cachedMessages(qc, CHAT_A);
    expect(list).toHaveLength(2);
    const optimistic = list[0] as WhatsAppMessage;
    expect(optimistic.id.startsWith("local-")).toBe(true);
    expect(isLocalWhatsAppMessage(optimistic)).toBe(true);
    expect(optimistic.local).toBe("pending");
    expect(optimistic.status).toBe("sending");
    expect(optimistic.fromMe).toBe(true);
    expect(optimistic.sentByUserId).toBe(USER_ID);
    expect(optimistic.body).toBe("Custa R$ 100");
    expect(optimistic.replyToId).toBe(incoming.id);
    expect(optimistic.quote).toMatchObject({ id: incoming.id, body: "qual o preço?" });

    // Sidebar preview patched synchronously.
    expect(cachedChatRow(qc, CHAT_A)).toMatchObject({
      lastText: "Custa R$ 100",
      lastFromMe: true,
      lastKind: "text",
      lastStatus: "sending",
    });

    // Wire payload never leaks client-only quote field.
    expect(wireCalls).toEqual([{ chatId: CHAT_A, text: "  Custa R$ 100  ", replyToId: incoming.id, keepFailed: true }]);

    const stableKeyBefore = whatsappMessageKey(optimistic);
    d1.resolve({ chatId: CHAT_A, messageId: "srv-out-1" });
    await p1;

    const after = cachedMessages(qc, CHAT_A)[0] as WhatsAppMessage;
    expect(after.id).toBe("srv-out-1");
    expect(after.status).toBe("sent");
    expect(after.local).toBeUndefined();
    expect(whatsappMessageKey(after)).toBe(stableKeyBefore);
    expect(cachedChatRow(qc, CHAT_A)?.lastStatus).toBe("sent");
  });

  test("executes rapid sends in strict per-chat FIFO order and survives concurrent refetches", async () => {
    const qc = new QueryClient();
    const initial = makeMessage("srv-0", { body: "oi" });
    seedCaches(qc, { messagesByChat: { [CHAT_A]: [initial], [CHAT_B]: [] } });

    const pending: { text: string; d: Deferred<WhatsAppSendResult> }[] = [];
    const api = {
      whatsapp: {
        send: (_orgId: string, _accId: string, input: WhatsAppSendInput) => {
          const d = deferred<WhatsAppSendResult>();
          pending.push({ text: input.text, d });
          return d.promise;
        },
      },
    } as unknown as ApiClient;

    const p1 = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "teste 2" });
    const p2 = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "teste 3" });
    const p3 = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "teste 4" });

    // Only #1 is in-flight; #2 and #3 wait in the FIFO lane.
    expect(pending.map((p) => p.text)).toEqual(["teste 2"]);
    // Page 0 is latest-first: newest at index 0 -> ["teste 4", "teste 3", "teste 2", "oi"].
    expect(cachedMessages(qc, CHAT_A).map((m) => m.body)).toEqual(["teste 4", "teste 3", "teste 2", "oi"]);
    expect(cachedChatRow(qc, CHAT_A)).toMatchObject({ lastText: "teste 4", lastStatus: "sending" });

    // Concurrent `whatsapp.changed` refetch arrives with a newer inbound message (even with future server clock!).
    const inbound = makeMessage("srv-in", { body: "tudo bem?", at: "2099-01-01T00:00:00.000Z" });
    const fetch1Start = markWhatsAppFetchStart(qc, ORG_ID, ACCOUNT_ID, CHAT_A);
    const reconciled1 = reconcileWhatsAppPage0(
      qc,
      ORG_ID,
      ACCOUNT_ID,
      CHAT_A,
      {
        chat: makeChat(CHAT_A, { lastText: "tudo bem?", lastFromMe: false }),
        messages: [inbound, initial],
        next: null,
      },
      fetch1Start,
      false,
    );
    // All 3 pending bubbles survive strictly ahead of confirmed server messages (immune to clock skew).
    expect(reconciled1.messages.map((m) => m.body)).toEqual(["teste 4", "teste 3", "teste 2", "tudo bem?", "oi"]);
    // Chat preview refetch also keeps pending preview.
    const previewPage = applyLocalChatPreviews(qc, ORG_ID, ACCOUNT_ID, {
      chats: [makeChat(CHAT_A, { lastText: "tudo bem?", lastFromMe: false, lastStatus: "received" })],
      next: null,
    });
    expect(previewPage.chats[0]).toMatchObject({ lastText: "teste 4", lastFromMe: true, lastStatus: "sending" });

    // Multi-page refetch protection: `mergeWhatsAppMessagesData` re-attaches local entries onto stale page 0.
    const mergedMulti = mergeWhatsAppMessagesData(qc, ORG_ID, ACCOUNT_ID, CHAT_A, {
      pages: [
        { chat: makeChat(CHAT_A), messages: [inbound, initial], next: "cursor-1" },
        { chat: makeChat(CHAT_A), messages: [makeMessage("srv-older", { body: "antiga" })], next: null },
      ],
      pageParams: [undefined, "cursor-1"],
    });
    expect(mergedMulti.pages[0]?.messages.map((m) => m.body)).toEqual([
      "teste 4",
      "teste 3",
      "teste 2",
      "tudo bem?",
      "oi",
    ]);

    // Resolve #1 with server messageId -> #2 immediately starts, key stays stable across refetch.
    const key1 = whatsappMessageKey(reconciled1.messages[2] as WhatsAppMessage);
    pending[0]?.d.resolve({ chatId: CHAT_A, messageId: "srv-out-1" });
    await p1;
    expect(pending.map((p) => p.text)).toEqual(["teste 2", "teste 3"]);

    // Refetch now includes srv-out-1 while #2 and #3 are still pending.
    const srvOut1 = makeMessage("srv-out-1", { fromMe: true, body: "teste 2", sentByUserId: USER_ID, status: "sent" });
    const fetch2Start = markWhatsAppFetchStart(qc, ORG_ID, ACCOUNT_ID, CHAT_A);
    const reconciled2 = reconcileWhatsAppPage0(
      qc,
      ORG_ID,
      ACCOUNT_ID,
      CHAT_A,
      { chat: makeChat(CHAT_A), messages: [srvOut1, inbound, initial], next: null },
      fetch2Start,
      false,
    );
    expect(reconciled2.messages.map((m) => m.id)).toEqual([
      expect.stringMatching(/^local-/),
      expect.stringMatching(/^local-/),
      "srv-out-1",
      "srv-in",
      "srv-0",
    ]);
    expect(reconciled2.messages.map((m) => m.body)).toEqual(["teste 4", "teste 3", "teste 2", "tudo bem?", "oi"]);
    // Server row srv-out-1 retains the exact React key from its optimistic copy.
    expect(whatsappMessageKey(reconciled2.messages[2] as WhatsAppMessage)).toBe(key1);

    pending[1]?.d.resolve({ chatId: CHAT_A, messageId: "srv-out-2" });
    await p2;
    expect(pending.map((p) => p.text)).toEqual(["teste 2", "teste 3", "teste 4"]);

    pending[2]?.d.resolve({ chatId: CHAT_A, messageId: "srv-out-3" });
    await p3;
  });

  test("never deduplicates identical text sent twice ('ok' twice renders two bubbles)", async () => {
    const qc = new QueryClient();
    seedCaches(qc, { messagesByChat: { [CHAT_A]: [], [CHAT_B]: [] } });
    const d1 = deferred<WhatsAppSendResult>();
    const d2 = deferred<WhatsAppSendResult>();
    let n = 0;
    const api = {
      whatsapp: {
        send: () => (++n === 1 ? d1.promise : d2.promise),
      },
    } as unknown as ApiClient;

    const p1 = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "ok" });
    const p2 = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "ok" });

    expect(cachedMessages(qc, CHAT_A).map((m) => m.body)).toEqual(["ok", "ok"]);
    expect(new Set(cachedMessages(qc, CHAT_A).map((m) => m.id)).size).toBe(2);

    d1.resolve({ chatId: CHAT_A, messageId: "srv-ok-1" });
    await p1;

    // Refetch contains only the first "ok"; second "ok" is still pending and must stay rendered!
    const srv1 = makeMessage("srv-ok-1", { fromMe: true, body: "ok", status: "sent", sentByUserId: USER_ID });
    const fetch1 = markWhatsAppFetchStart(qc, ORG_ID, ACCOUNT_ID, CHAT_A);
    const pageAfter1 = reconcileWhatsAppPage0(
      qc,
      ORG_ID,
      ACCOUNT_ID,
      CHAT_A,
      { chat: makeChat(CHAT_A), messages: [srv1], next: null },
      fetch1,
      false,
    );
    expect(pageAfter1.messages.map((m) => [m.body, m.status])).toEqual([
      ["ok", "sending"],
      ["ok", "sent"],
    ]);

    d2.resolve({ chatId: CHAT_A, messageId: "srv-ok-2" });
    await p2;

    const srv2 = makeMessage("srv-ok-2", { fromMe: true, body: "ok", status: "sent", sentByUserId: USER_ID });
    const fetch2 = markWhatsAppFetchStart(qc, ORG_ID, ACCOUNT_ID, CHAT_A);
    const pageAfter2 = reconcileWhatsAppPage0(
      qc,
      ORG_ID,
      ACCOUNT_ID,
      CHAT_A,
      { chat: makeChat(CHAT_A), messages: [srv2, srv1], next: null },
      fetch2,
      false,
    );
    expect(pageAfter2.messages.map((m) => m.id)).toEqual(["srv-ok-2", "srv-ok-1"]);
  });

  test("fallback dedup when older server omits messageId: ignores stale refetches and never drops pending/failed", async () => {
    const qc = new QueryClient();
    seedCaches(qc, { messagesByChat: { [CHAT_A]: [], [CHAT_B]: [] } });
    const d1 = deferred<WhatsAppSendResult>();
    const d2 = deferred<WhatsAppSendResult>();
    let n = 0;
    const api = {
      whatsapp: {
        send: () => (++n === 1 ? d1.promise : d2.promise),
      },
    } as unknown as ApiClient;

    const p1 = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "primeiro" });
    const p2 = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "segundo" });

    // Stale fetch started BEFORE #1 resolved.
    const staleFetchStart = markWhatsAppFetchStart(qc, ORG_ID, ACCOUNT_ID, CHAT_A);

    // Older server responds without messageId.
    d1.resolve({ chatId: CHAT_A });
    await p1;

    // Stale fetch settles without "primeiro": MUST keep both "primeiro" (sent) and "segundo" (sending).
    const afterStale = reconcileWhatsAppPage0(
      qc,
      ORG_ID,
      ACCOUNT_ID,
      CHAT_A,
      { chat: makeChat(CHAT_A), messages: [], next: null },
      staleFetchStart,
      false,
    );
    expect(afterStale.messages.map((m) => [m.body, m.status])).toEqual([
      ["segundo", "sending"],
      ["primeiro", "sent"],
    ]);

    // Post-send fetch started AFTER #1 resolved settles with server row for "primeiro":
    // clears "sent" #1 without dropping still-pending #2!
    const freshFetchStart = markWhatsAppFetchStart(qc, ORG_ID, ACCOUNT_ID, CHAT_A);
    const srv1 = makeMessage("srv-legacy-1", { fromMe: true, body: "primeiro", status: "sent", sentByUserId: USER_ID });
    const afterFresh = reconcileWhatsAppPage0(
      qc,
      ORG_ID,
      ACCOUNT_ID,
      CHAT_A,
      { chat: makeChat(CHAT_A), messages: [srv1], next: null },
      freshFetchStart,
      false,
    );
    expect(afterFresh.messages.map((m) => [m.body, m.status])).toEqual([
      ["segundo", "sending"],
      ["primeiro", "sent"],
    ]);
    expect(afterFresh.messages[1]?.id).toBe("srv-legacy-1");

    d2.resolve({ chatId: CHAT_A });
    await p2;
  });

  test("an uncertain delivery never becomes a retryable bubble while waiting for a refetch", async () => {
    const qc = new QueryClient();
    seedCaches(qc, { messagesByChat: { [CHAT_A]: [], [CHAT_B]: [] } });
    const api = {
      whatsapp: {
        send: async () => ({ chatId: CHAT_A, failed: true, uncertain: true, messageId: "srv-uncertain" }),
      },
    } as unknown as ApiClient;
    await enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "oi", keepFailed: true });
    const msg = cachedMessages(qc, CHAT_A)[0] as WhatsAppMessage;
    expect(isLocalWhatsAppMessage(msg)).toBe(false);
    expect(msg).toMatchObject({ id: "srv-uncertain", status: "uncertain" });
  });

  test("server keepFailed handoff transitions entry to serverId so server retryMessage handles it seamlessly", async () => {
    const qc = new QueryClient();
    seedCaches(qc, { messagesByChat: { [CHAT_A]: [], [CHAT_B]: [] } });
    const api = {
      whatsapp: {
        send: async () => ({
          chatId: CHAT_A,
          failed: true,
          messageId: "srv-failed-1",
          error: "Gateway refused",
        }),
      },
    } as unknown as ApiClient;

    const res = await enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, {
      chatId: CHAT_A,
      text: "oi",
      keepFailed: true,
    });
    expect(res).toMatchObject({ failed: true, messageId: "srv-failed-1" });

    const msg = cachedMessages(qc, CHAT_A)[0] as WhatsAppMessage;
    expect(msg.id).toBe("srv-failed-1");
    expect(isLocalWhatsAppMessage(msg)).toBe(false);
    expect(msg.status).toBe("failed");
    expect(msg.errorText).toBe("Gateway refused");

    // Refetch returns the server failed row: deduplicates cleanly by serverId.
    const srvRow = makeMessage("srv-failed-1", {
      fromMe: true,
      body: "oi",
      status: "failed",
      errorText: "Gateway refused",
      sentByUserId: USER_ID,
    });
    const fetchStart = markWhatsAppFetchStart(qc, ORG_ID, ACCOUNT_ID, CHAT_A);
    const reconciled = reconcileWhatsAppPage0(
      qc,
      ORG_ID,
      ACCOUNT_ID,
      CHAT_A,
      { chat: makeChat(CHAT_A), messages: [srvRow], next: null },
      fetchStart,
      false,
    );
    expect(reconciled.messages).toHaveLength(1);
    expect(reconciled.messages[0]?.id).toBe("srv-failed-1");
  });

  test.each([new Error("Network down"), new ApiError(504, "timeout", "Timeout")])(
    "a lost HTTP acknowledgement blocks even a direct local retry (%s)",
    async (error) => {
      const qc = new QueryClient();
      seedCaches(qc, { messagesByChat: { [CHAT_A]: [], [CHAT_B]: [] } });
      let attempts = 0;
      const api = {
        whatsapp: {
          send: async () => {
            attempts++;
            throw error;
          },
        },
      } as unknown as ApiClient;
      await expect(
        enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "oi" }),
      ).rejects.toThrow();
      const msg = cachedMessages(qc, CHAT_A)[0] as WhatsAppMessage;
      expect(msg.status).toBe("uncertain");
      expect(await retryLocalWhatsAppSend(qc, api, ORG_ID, ACCOUNT_ID, CHAT_A, msg.id)).toBeUndefined();
      expect(attempts).toBe(1);
      expect(dismissLocalWhatsAppSend(qc, ORG_ID, ACCOUNT_ID, CHAT_A, msg.id)).toBe(true);
    },
  );

  test("HTTP refusal marks entry local-failed, continues draining queue, and local retry preserves replyToId and failure handling", async () => {
    const qc = new QueryClient();
    const initial = makeMessage("srv-in-1", { body: "pergunta" });
    seedCaches(qc, { messagesByChat: { [CHAT_A]: [initial], [CHAT_B]: [] } });

    const calls: WhatsAppSendInput[] = [];
    let attempt = 0;
    const api = {
      whatsapp: {
        send: async (_orgId: string, _accId: string, input: WhatsAppSendInput) => {
          calls.push(input);
          attempt += 1;
          if (attempt === 1) throw new ApiError(429, "rate_limited", "Slow down");
          return { chatId: CHAT_A, messageId: `srv-${attempt}` };
        },
      },
    } as unknown as ApiClient;

    const p1 = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, {
      chatId: CHAT_A,
      text: "primeira",
      replyToId: initial.id,
      keepFailed: true,
    });
    const p2 = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, {
      chatId: CHAT_A,
      text: "segunda",
    });

    await expect(p1).rejects.toThrow("Slow down");
    const res2 = await p2;
    expect(res2).toEqual({ chatId: CHAT_A, messageId: "srv-2" });

    // #1 stays local-failed even after a server refetch containing #2!
    const srv2 = makeMessage("srv-2", { fromMe: true, body: "segunda", status: "sent", sentByUserId: USER_ID });
    const fetchStart = markWhatsAppFetchStart(qc, ORG_ID, ACCOUNT_ID, CHAT_A);
    const reconciled = reconcileWhatsAppPage0(
      qc,
      ORG_ID,
      ACCOUNT_ID,
      CHAT_A,
      { chat: makeChat(CHAT_A), messages: [srv2, initial], next: null },
      fetchStart,
      false,
    );
    const failedBubble = reconciled.messages.find((m) => m.body === "primeira") as WhatsAppMessage;
    expect(failedBubble).toBeTruthy();
    expect(isLocalWhatsAppMessage(failedBubble)).toBe(true);
    expect(failedBubble.local).toBe("failed");
    expect(failedBubble.status).toBe("failed");
    expect(failedBubble.errorText).toBe("Slow down");

    // Local retry re-sends exact saved input including replyToId and failure handling.
    const retryRes = await retryLocalWhatsAppSend(qc, api, ORG_ID, ACCOUNT_ID, CHAT_A, failedBubble.id);
    expect(retryRes).toEqual({ chatId: CHAT_A, messageId: "srv-3" });
    expect(calls[2]).toEqual({
      chatId: CHAT_A,
      text: "primeira",
      replyToId: initial.id,
      keepFailed: true,
    });

    // Test dismissing a local-failed message restores sidebar preview.
    const failApi = {
      whatsapp: {
        send: async () => {
          throw new Error("Offline");
        },
      },
    } as unknown as ApiClient;
    await expect(
      enqueueWhatsAppChatSend(qc, failApi, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "descartar" }),
    ).rejects.toThrow("Offline");
    const toDismiss = cachedMessages(qc, CHAT_A).find((m) => m.body === "descartar") as WhatsAppMessage;
    expect(dismissLocalWhatsAppSend(qc, ORG_ID, ACCOUNT_ID, CHAT_A, toDismiss.id)).toBe(true);
    expect(cachedMessages(qc, CHAT_A).some((m) => m.body === "descartar")).toBe(false);
  });

  test("selective invalidation refreshes only chat messages and chat lists (never details, media, or overview)", async () => {
    const qc = new QueryClient();
    seedCaches(qc);
    // Also populate filtered chats, details, media, overview, and chat B messages.
    qc.setQueryData(keys.whatsappChats(ORG_ID, ACCOUNT_ID, { filter: "unread" }), {
      pages: [{ chats: [], next: null }],
      pageParams: [undefined],
    });
    qc.setQueryData(keys.whatsappChatDetails(ORG_ID, ACCOUNT_ID, CHAT_A), { chat: makeChat(CHAT_A) });
    qc.setQueryData(keys.whatsappChatMedia(ORG_ID, ACCOUNT_ID, CHAT_A, "media"), { items: [] });
    qc.setQueryData(keys.whatsappOverview(ORG_ID), { on: true, manage: true, accounts: [] });

    // Verify predicate directly against the keys.ts prefix trap.
    expect(isWhatsAppChatsListQueryKey(keys.whatsappChats(ORG_ID, ACCOUNT_ID), ORG_ID, ACCOUNT_ID)).toBe(true);
    expect(isWhatsAppChatsListQueryKey(keys.whatsappChats(ORG_ID, ACCOUNT_ID, { q: "ana" }), ORG_ID, ACCOUNT_ID)).toBe(
      true,
    );
    expect(isWhatsAppChatsListQueryKey(keys.whatsappMessages(ORG_ID, ACCOUNT_ID, CHAT_A), ORG_ID, ACCOUNT_ID)).toBe(
      false,
    );
    expect(isWhatsAppChatsListQueryKey(keys.whatsappChatDetails(ORG_ID, ACCOUNT_ID, CHAT_A), ORG_ID, ACCOUNT_ID)).toBe(
      false,
    );
    expect(
      isWhatsAppChatsListQueryKey(keys.whatsappChatMedia(ORG_ID, ACCOUNT_ID, CHAT_A, "media"), ORG_ID, ACCOUNT_ID),
    ).toBe(false);

    const api = {
      whatsapp: {
        send: async () => ({ chatId: CHAT_A, messageId: "srv-1" }),
      },
    } as unknown as ApiClient;

    await enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "oi" });

    expect(qc.getQueryState(keys.whatsappMessages(ORG_ID, ACCOUNT_ID, CHAT_A))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.whatsappChats(ORG_ID, ACCOUNT_ID))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.whatsappChats(ORG_ID, ACCOUNT_ID, { filter: "unread" }))?.isInvalidated).toBe(true);
    // Must NOT be invalidated!
    expect(qc.getQueryState(keys.whatsappChatDetails(ORG_ID, ACCOUNT_ID, CHAT_A))?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.whatsappChatMedia(ORG_ID, ACCOUNT_ID, CHAT_A, "media"))?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.whatsappOverview(ORG_ID))?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.whatsappMessages(ORG_ID, ACCOUNT_ID, CHAT_B))?.isInvalidated).toBe(false);
  });

  test("lanes for different chats run independently and no-chatId ({ phone, text }) path is unchanged", async () => {
    const qc = new QueryClient();
    seedCaches(qc);
    const dA = deferred<WhatsAppSendResult>();
    const dB = deferred<WhatsAppSendResult>();
    const started: string[] = [];
    const api = {
      whatsapp: {
        send: (_orgId: string, _accId: string, input: WhatsAppSendInput) => {
          started.push(input.chatId ?? input.phone ?? "");
          if (input.chatId === CHAT_A) return dA.promise;
          if (input.chatId === CHAT_B) return dB.promise;
          return Promise.resolve({ chatId: "new-chat-id", messageId: "srv-new" });
        },
      },
    } as unknown as ApiClient;

    // Chat A and Chat B do not block each other.
    const pA = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_A, text: "em A" });
    const pB = enqueueWhatsAppChatSend(qc, api, ORG_ID, ACCOUNT_ID, { chatId: CHAT_B, text: "em B" });
    expect(started).toEqual([CHAT_A, CHAT_B]);

    dB.resolve({ chatId: CHAT_B, messageId: "srv-b" });
    await pB;
    expect(cachedChatRow(qc, CHAT_B)?.lastStatus).toBe("sent");
    expect(cachedChatRow(qc, CHAT_A)?.lastStatus).toBe("sending");

    dA.resolve({ chatId: CHAT_A, messageId: "srv-a" });
    await pA;
    expect(cachedChatRow(qc, CHAT_A)?.lastStatus).toBe("sent");

    // No-chatId ({ phone, text }) path via sendWhatsAppMutation: non-optimistic, invalidates whatsapp(orgId).
    qc.setQueryData(keys.whatsappOverview(ORG_ID), { on: true, manage: true, accounts: [] });
    const observer = new MutationObserver(qc, sendWhatsAppMutation(api, qc, ORG_ID, ACCOUNT_ID));
    const res = await observer.mutate({ phone: "5511977776666", text: "olá novo" });
    expect(res).toEqual({ chatId: "new-chat-id", messageId: "srv-new" });
    expect(qc.getQueryState(keys.whatsappOverview(ORG_ID))?.isInvalidated).toBe(true);
  });
});
