import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import type {
  WhatsAppAccount,
  WhatsAppChat,
  WhatsAppMessage,
  WhatsAppSendInput,
  WhatsAppSendResult,
} from "@talos/client";
import { ApiError } from "@talos/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

/**
 * End-to-end UI regression tests for GitHub Issue #755:
 * typing & sending consecutively in WhatsApp while a previous message is still in-flight must never
 * concatenate text, ignore Enter, wipe newly typed text, or wipe another chat's composer.
 */

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const id = (n: number) => `0193e0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const ACCOUNT_ID = id(1);
const CHAT_A = id(2);
const CHAT_B = id(3);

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

const accountOf = (): WhatsAppAccount => ({
  id: ACCOUNT_ID,
  label: "Comercial",
  status: "connected",
  phone: "5511911112222",
  pushName: "Loja",
  qr: null,
  people: [],
  agentId: null,
  instructions: "",
  agentOn: false,
  agentMode: "auto",
  agentStyle: { waitSeconds: 8, pace: "natural", messages: 3, quietMinutes: 60 },
  provider: "evolution",
  autoReply: null,
  pixConfig: null,
  kanbanBoardId: null,
  unreadCount: 0,
  needsPersonCount: 0,
  suggestionsCount: 0,
  mine: true,
  manage: true,
  createdAt: "2026-11-20T10:00:00.000Z",
});

const chatOf = (chatId: string, name: string, over: Partial<WhatsAppChat> = {}): WhatsAppChat => ({
  id: chatId,
  phone: chatId === CHAT_A ? "5511988887777" : "5511977776666",
  name,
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
  member: null,
  client: null,
  tags: [],
  notes: "",
  checklist: [],
  dossier: null,
  kanbanCardId: null,
  pausedUntil: null,
  awaitingReply: false,
  needsPerson: false,
  suggestion: null,
  ...over,
});

const incomingMsg = (chatId: string, msgId: string, body: string): WhatsAppMessage => ({
  id: msgId,
  chatId,
  fromMe: false,
  senderName: chatId === CHAT_A ? "Ana" : "Beto",
  senderPhone: chatId === CHAT_A ? "5511988887777" : "5511977776666",
  kind: "text",
  body,
  replyToId: null,
  media: null,
  file: false,
  status: "received",
  sentByUserId: null,
  sentByAgentId: null,
  at: "2026-12-01T10:00:00.000Z",
});

interface PendingSend {
  input: WhatsAppSendInput;
  d: Deferred<WhatsAppSendResult>;
}

async function openWhatsApp(options: { manualSend?: boolean } = {}) {
  const state = seedState();
  const meId = state.me?.user.id ?? "";
  const api = createFakeApi(state);
  const account = accountOf();
  const chats: Record<string, WhatsAppChat> = {
    [CHAT_A]: chatOf(CHAT_A, "Ana"),
    [CHAT_B]: chatOf(CHAT_B, "Beto"),
  };
  const messagesByChat: Record<string, WhatsAppMessage[]> = {
    [CHAT_A]: [incomingMsg(CHAT_A, id(101), "oi, tudo bem?")],
    [CHAT_B]: [incomingMsg(CHAT_B, id(102), "fala comigo")],
  };
  const pendingSends: PendingSend[] = [];
  const retryCalls: string[] = [];
  let seq = 500;

  const commitServerMessage = (
    chatId: string,
    input: WhatsAppSendInput,
    failed?: { error?: string; uncertain?: boolean },
  ) => {
    const serverId = id(++seq);
    const created: WhatsAppMessage = {
      id: serverId,
      chatId,
      fromMe: true,
      senderName: "Loja",
      senderPhone: "5511911112222",
      kind: "text",
      body: input.text.trim(),
      replyToId: input.replyToId ?? null,
      media: null,
      file: false,
      status: failed?.uncertain ? "uncertain" : failed ? "failed" : "sent",
      errorText: failed?.error ?? null,
      sentByUserId: meId,
      sentByAgentId: null,
      at: new Date().toISOString(),
    };
    messagesByChat[chatId] = [...(messagesByChat[chatId] ?? []), created];
    const currentChat = chats[chatId] as WhatsAppChat;
    chats[chatId] = {
      ...currentChat,
      lastAt: created.at,
      lastText: created.body,
      lastKind: "text",
      lastFromMe: true,
      lastStatus: created.status,
    };
    return serverId;
  };

  (api as { whatsapp?: unknown }).whatsapp = {
    overview: async () => ({ on: true, qr: true, manage: true, accounts: [account] }),
    chats: async () => ({ chats: [chats[CHAT_A], chats[CHAT_B]], next: null }),
    messages: async (_o: string, _a: string, chatId: string) => ({
      chat: chats[chatId],
      messages: [...(messagesByChat[chatId] ?? [])].reverse(),
      next: null,
    }),
    stickers: async () => ({ stickers: [] }),
    clients: async () => ({ clients: [] }),
    read: async () => ({ read: 0 }),
    typing: async () => ({ told: true }),
    voices: async () => ({ on: false, default: "", voices: [] }),
    quickReplies: async () => ({ replies: [] }),
    brain: async () => {
      throw new Error("no brain");
    },
    send: async (_o: string, _a: string, input: WhatsAppSendInput) => {
      const chatId = input.chatId ?? CHAT_A;
      if (options.manualSend !== false) {
        const d = deferred<WhatsAppSendResult>();
        pendingSends.push({ input, d });
        return d.promise;
      }
      const messageId = commitServerMessage(chatId, input);
      return { chatId, messageId };
    },
    retryMessage: async (_o: string, _a: string, messageId: string) => {
      retryCalls.push(messageId);
      for (const chatId of Object.keys(messagesByChat)) {
        messagesByChat[chatId] = (messagesByChat[chatId] ?? []).map((m) =>
          m.id === messageId ? { ...m, status: "sent" as const, errorText: null } : m,
        );
      }
      return { id: messageId, chatId: CHAT_A, status: "sent" };
    },
  };

  const rendered = await renderApp(`/org/${ORG_ID}/whatsapp?account=${ACCOUNT_ID}&chat=${CHAT_A}`, { api });
  await settle(10);
  return { ...rendered, pendingSends, retryCalls, commitServerMessage, messagesByChat };
}

const composer = () => document.querySelector(".wa-conv__foot textarea") as HTMLTextAreaElement;
const bubbles = () => [...document.querySelectorAll<HTMLElement>(".wa-conv__list .wa-msg")];
const bubbleTexts = () => bubbles().map((el) => el.querySelector(".wa-bubble__text")?.textContent ?? "");
const rowOf = (name: string) =>
  [...document.querySelectorAll<HTMLElement>(".wa-chat")].find(
    (el) => el.querySelector(".wa-chat__name")?.textContent === name,
  ) as HTMLElement;

const type = async (el: HTMLElement, value: string) => {
  await act(async () => void fireEvent.change(el, { target: { value } }));
  await settle(2);
};
const pressEnter = async (el: HTMLElement) => {
  await act(async () => void fireEvent.keyDown(el, { key: "Enter" }));
  await settle(4);
};
const click = async (el: Element) => {
  await act(async () => void fireEvent.click(el));
  await settle(6);
};

describe("WhatsApp optimistic send queue and composer isolation", () => {
  test("typing and sending consecutive messages while previous sends are in-flight never drops, concatenates, or wipes text", async () => {
    const app = await openWhatsApp();

    // 1. Send "teste 2" while POST #1 is deferred.
    await type(composer(), "teste 2");
    await pressEnter(composer());

    // Composer clears IMMEDIATELY; optimistic bubble appears with clock icon ("Enviando"), no Reply button, no "Celular" tag.
    expect(composer().value).toBe("");
    expect(bubbleTexts()).toEqual(["oi, tudo bem?", "teste 2"]);
    const firstBubble = bubbles()[1] as HTMLElement;
    const firstItemNode = firstBubble.closest(".wa-conv__item");
    expect(firstBubble.dataset.msgId?.startsWith("local-")).toBe(true);
    expect(within(firstBubble).getByRole("status").textContent).toBe("Enviando");
    expect(firstBubble.querySelector(".wa-tick")?.getAttribute("data-status")).toBe("sending");
    expect(within(firstBubble).queryByRole("button", { name: "Responder" })).toBeNull();
    expect(firstBubble.textContent).not.toContain("Celular");

    // Sidebar chat row shows clock icon ("Enviando") and preview "teste 2".
    const anaRow = rowOf("Ana");
    expect(anaRow.querySelector(".wa-chat__words")?.textContent).toBe("teste 2");
    const rowTick = anaRow.querySelector(".wa-chat__tick");
    expect(rowTick?.getAttribute("data-status")).toBe("sending");
    expect(rowTick?.getAttribute("aria-label")).toBe("Enviando");

    // 2. While POST #1 is STILL in-flight, type "teste 3" and press Enter.
    expect(app.pendingSends).toHaveLength(1);
    await type(composer(), "teste 3");
    expect(composer().value).toBe("teste 3"); // Never "teste 2teste 3"!
    await pressEnter(composer());

    // Composer clears immediately; both bubbles appear in FIFO order; POST #2 waits for POST #1!
    expect(composer().value).toBe("");
    expect(bubbleTexts()).toEqual(["oi, tudo bem?", "teste 2", "teste 3"]);
    expect(app.pendingSends).toHaveLength(1);

    // 3. While POST #1 & #2 are in-flight, type a draft for message #3 ("teste 4") without pressing Enter.
    await type(composer(), "teste 4");
    expect(composer().value).toBe("teste 4");

    // 4. Resolve POST #1: composer draft "teste 4" MUST stay untouched, POST #2 starts, "teste 2" flips to "Enviada" without remounting!
    const send1 = app.pendingSends[0] as PendingSend;
    const srvId1 = app.commitServerMessage(CHAT_A, send1.input);
    await act(async () => {
      send1.d.resolve({ chatId: CHAT_A, messageId: srvId1 });
      await settle(10);
    });

    expect(composer().value).toBe("teste 4");
    expect(app.pendingSends).toHaveLength(2);
    expect(app.pendingSends[1]?.input.text).toBe("teste 3");
    expect(bubbleTexts()).toEqual(["oi, tudo bem?", "teste 2", "teste 3"]);

    const confirmedFirst = bubbles()[1] as HTMLElement;
    expect(confirmedFirst.dataset.msgId).toBe(srvId1);
    expect(confirmedFirst.closest(".wa-conv__item")).toBe(firstItemNode); // Stable React key: no DOM remount!
    expect(within(confirmedFirst).getByRole("img", { name: "Enviada" })).toBeTruthy();
    expect(within(confirmedFirst).getByRole("button", { name: "Responder" })).toBeTruthy();
    // "teste 3" survived refetch and still shows clock ("Enviando").
    expect(within(bubbles()[2] as HTMLElement).getByRole("status").textContent).toBe("Enviando");

    // 5. Resolve POST #2: composer STILL holds "teste 4", both bubbles confirmed in order.
    const send2 = app.pendingSends[1] as PendingSend;
    const srvId2 = app.commitServerMessage(CHAT_A, send2.input);
    await act(async () => {
      send2.d.resolve({ chatId: CHAT_A, messageId: srvId2 });
      await settle(10);
    });

    expect(composer().value).toBe("teste 4");
    expect(bubbleTexts()).toEqual(["oi, tudo bem?", "teste 2", "teste 3"]);
    expect(within(bubbles()[2] as HTMLElement).getByRole("status").textContent).toBe("Enviada");
  });

  test("switching chats mid-send never wipes the new chat's composer", async () => {
    const app = await openWhatsApp();

    await type(composer(), "mensagem lenta");
    await pressEnter(composer());
    expect(app.pendingSends).toHaveLength(1);

    // Switch to Beto and start typing while Ana's POST is still in-flight.
    await click(rowOf("Beto"));
    await type(composer(), "oi Beto");
    expect(composer().value).toBe("oi Beto");

    // Ana's POST finishes now: Beto's composer MUST stay intact!
    const send1 = app.pendingSends[0] as PendingSend;
    const srvId1 = app.commitServerMessage(CHAT_A, send1.input);
    await act(async () => {
      send1.d.resolve({ chatId: CHAT_A, messageId: srvId1 });
      await settle(10);
    });

    expect(composer().value).toBe("oi Beto");
    expect(rowOf("Ana").querySelector(".wa-chat__tick")?.getAttribute("data-status")).toBe("sent");
  });

  test("quote clears immediately on submit and renders on the optimistic bubble", async () => {
    await openWhatsApp();

    const incoming = bubbles()[0] as HTMLElement;
    await click(within(incoming).getByRole("button", { name: "Responder" }));
    expect(document.querySelector(".wa-quote")?.textContent).toContain("oi, tudo bem?");

    await type(composer(), "respondendo agora");
    await pressEnter(composer());

    // Quote bar clears immediately and appears on the optimistic bubble.
    expect(document.querySelector(".wa-quote")).toBeNull();
    const optimistic = bubbles()[1] as HTMLElement;
    expect(optimistic.querySelector(".wa-bubble__reply")?.textContent).toContain("oi, tudo bem?");
  });

  test("refused local bubble retries via local send (never retryMessage) and supports dismiss", async () => {
    const app = await openWhatsApp();

    await type(composer(), "vai falhar");
    await pressEnter(composer());
    expect(app.pendingSends).toHaveLength(1);

    // Reject first attempt (HTTP refusal, no server row).
    await act(async () => {
      app.pendingSends[0]?.d.reject(new ApiError(429, "rate_limited", "Aguarde"));
      await settle(10);
    });

    const failedBubble = bubbles()[1] as HTMLElement;
    expect(failedBubble.dataset.failed).toBe("true");
    expect(failedBubble.dataset.msgId?.startsWith("local-")).toBe(true);
    expect(within(failedBubble).queryByRole("button", { name: "Responder" })).toBeNull();

    // Click Retry -> re-queues via POST /messages (NOT retryMessage("local-...")).
    await click(within(failedBubble).getByRole("button", { name: "Tentar novamente" }));
    expect(app.retryCalls).toEqual([]);
    expect(app.pendingSends).toHaveLength(2);
    expect(app.pendingSends[1]?.input.text).toBe("vai falhar");
    expect(within(bubbles()[1] as HTMLElement).getByRole("status").textContent).toBe("Enviando");

    // Resolve retry -> confirmed!
    const send2 = app.pendingSends[1] as PendingSend;
    const srvId = app.commitServerMessage(CHAT_A, send2.input);
    await act(async () => {
      send2.d.resolve({ chatId: CHAT_A, messageId: srvId });
      await settle(10);
    });
    expect(bubbles()[1]?.dataset.msgId).toBe(srvId);

    // Send another that fails, then dismiss it cleanly.
    await type(composer(), "descartar esta");
    await pressEnter(composer());
    await act(async () => {
      app.pendingSends[2]?.d.reject(new Error("Offline"));
      await settle(10);
    });
    const toDismiss = bubbles()[2] as HTMLElement;
    await click(within(toDismiss).getByRole("button", { name: "Remover" }));
    expect(bubbleTexts()).toEqual(["oi, tudo bem?", "vai falhar"]);
  });

  test("an unconfirmed text warns the operator without offering another send", async () => {
    const app = await openWhatsApp();
    await type(composer(), "olá");
    await pressEnter(composer());
    const send = app.pendingSends[0] as PendingSend;
    const messageId = app.commitServerMessage(CHAT_A, send.input, { uncertain: true });
    await act(async () => {
      send.d.resolve({ chatId: CHAT_A, failed: true, uncertain: true, messageId });
      await settle(10);
    });
    const bubble = bubbles()[1] as HTMLElement;
    expect(bubble.dataset.msgId).toBe(messageId);
    expect(within(bubble).getByRole("alert").textContent).toContain("Confira no WhatsApp");
    expect(within(bubble).queryByRole("button", { name: "Tentar novamente" })).toBeNull();
    expect(app.pendingSends).toHaveLength(1);
    expect(app.retryCalls).toHaveLength(0);
  });

  test("server keepFailed bubble transitions to serverId and retries via retryMessage", async () => {
    const app = await openWhatsApp();

    await type(composer(), "falha no gateway");
    await pressEnter(composer());
    const send1 = app.pendingSends[0] as PendingSend;
    const srvFailedId = app.commitServerMessage(CHAT_A, send1.input, { error: "Recusada pelo WhatsApp" });

    await act(async () => {
      send1.d.resolve({ chatId: CHAT_A, failed: true, messageId: srvFailedId, error: "Recusada pelo WhatsApp" });
      await settle(10);
    });

    const failedBubble = bubbles()[1] as HTMLElement;
    expect(failedBubble.dataset.msgId).toBe(srvFailedId);
    expect(failedBubble.textContent).toContain("Recusada pelo WhatsApp");
    // No dismiss button on server-stored failed rows (only local-failed rows have dismiss).
    expect(within(failedBubble).queryByRole("button", { name: "Remover" })).toBeNull();

    await click(within(failedBubble).getByRole("button", { name: "Tentar novamente" }));
    expect(app.retryCalls).toEqual([srvFailedId]);
    expect(within(bubbles()[1] as HTMLElement).getByRole("status").textContent).toBe("Enviada");
  });
});
