import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import type { ApiClient, WhatsAppAccount, WhatsAppOverview } from "@talos/client";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/**
 * WhatsApp in sight in the full sidebar too (Modo Dev; issue #440): a place of its own just before Ferramentas, by the
 * same rule as the lab's rail (`whatsappShown`), where it was only a tile of Ferramentas.
 */

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const number = (over: Partial<WhatsAppAccount> = {}) =>
  ({ id: "0193e0a0-0000-7000-8000-00000000a001", label: "Comercial", status: "connected", ...over }) as WhatsAppAccount;

async function go(path: string, overview: WhatsAppOverview, hiddenTools: string[] = []) {
  const state = seedState();
  const org = state.me?.organizations.find((o) => o.id === ORG_ID);
  if (org) org.hiddenTools = hiddenTools;
  const api = createFakeApi(state);
  (api as { whatsapp?: unknown }).whatsapp = {
    overview: async () => overview,
    chats: async () => ({ chats: [], next: null }),
    stickers: async () => ({ stickers: [] }),
  } as unknown as ApiClient["whatsapp"];
  await renderApp(path, { api });
  await settle(8);
}

const places = () => [...document.querySelectorAll<HTMLElement>(".places__item")].map((a) => a.dataset.place);
const place = (id: string) => document.querySelector<HTMLElement>(`.places__item[data-place="${id}"]`);

describe("WhatsApp among the sidebar's places", () => {
  test("just before Ferramentas, with what waits in it", async () => {
    await go(`/org/${ORG_ID}/team`, {
      on: true,
      manage: false,
      accounts: [number({ unreadCount: 2, needsPersonCount: 1 })],
    });
    const order = places();
    expect(order.indexOf("whatsapp")).toBe(order.indexOf("tools") - 1);
    expect(place("whatsapp")?.getAttribute("href")).toBe(`/org/${ORG_ID}/whatsapp`);
    expect(place("whatsapp")?.getAttribute("aria-label")).toBe("WhatsApp · 3");
    expect(place("whatsapp")?.querySelector(".places__count")?.textContent).toBe("3");
  });

  test("lit on its page, Ferramentas not", async () => {
    await go(`/org/${ORG_ID}/whatsapp`, { on: true, manage: true, accounts: [] });
    expect(place("whatsapp")?.getAttribute("aria-current")).toBe("page");
    expect(place("tools")?.getAttribute("aria-current")).toBeNull();
  });

  test("absent with no number to see, no gateway, or taken out of the workspace", async () => {
    await go(`/org/${ORG_ID}/team`, { on: true, manage: false, accounts: [] });
    expect(place("whatsapp")).toBeNull();
    cleanup();
    await go(`/org/${ORG_ID}/team`, { on: false, manage: true, accounts: [number()] });
    expect(place("whatsapp")).toBeNull();
    cleanup();
    await go(`/org/${ORG_ID}/team`, { on: true, manage: true, accounts: [number()] }, ["whatsapp"]);
    expect(place("whatsapp")).toBeNull();
    expect(place("tools")).not.toBeNull();
  });
});

describe("connecting the first number", () => {
  const click = async (name: string) => {
    await act(async () => void fireEvent.click(screen().getByRole("button", { name })));
    await settle(8);
  };
  const type = async (name: string, value: string) => {
    await act(async () => void fireEvent.change(screen().getByRole("textbox", { name }), { target: { value } }));
    await settle(3);
  };

  async function empty(made: WhatsAppAccount) {
    const accounts: WhatsAppAccount[] = [];
    const asked: string[] = [];
    const api = createFakeApi(seedState());
    (api as { whatsapp?: unknown }).whatsapp = {
      overview: async () => ({ on: true, manage: true, accounts: [...accounts] }),
      chats: async () => ({ chats: [], next: null }),
      stickers: async () => ({ stickers: [] }),
      connect: async (_org: string, label: string) => {
        asked.push(label);
        accounts.push(made);
        return made;
      },
      connectMeta: async (_org: string, input: { label: string }) => {
        asked.push(input.label);
        accounts.push(made);
        return { account: made, webhookPath: "/api/webhooks/meta/x", verifyToken: "verify-me" };
      },
    } as unknown as ApiClient["whatsapp"];
    await renderApp(`/org/${ORG_ID}/whatsapp`, { api });
    await settle(8);
    await click("Conectar número");
    return asked;
  }

  // The number made turns the empty page into the numbers' one: the dialog stays where it was, on its code.
  test("one press shows the QR code and keeps it up once the page has its number", async () => {
    const asked = await empty(number({ status: "pending", mine: true, manage: true, qr: null, people: [] }));
    await type("Nome", "Comercial");
    await click("Mostrar QR code");
    expect(document.querySelector(".wa-side")).not.toBeNull();
    expect(screen().getAllByRole("dialog")).toHaveLength(1);
    expect(screen().queryByRole("dialog", { name: "Leia o QR code" })).not.toBeNull();
    expect(asked).toEqual(["Comercial"]);
  });

  // Told by the server only this once: losing the dialog would lose them for good.
  test("what Meta's console asks for stays up too", async () => {
    await empty(number({ mine: true, manage: true, qr: null, people: [] }));
    await act(async () => void fireEvent.click(screen().getByRole("radio", { name: "API Oficial Meta" })));
    await settle(3);
    await type("Nome", "Comercial");
    await type("Phone Number ID", "1234567890");
    await act(
      async () => void fireEvent.change(screen().getByLabelText("Token de acesso"), { target: { value: "token" } }),
    );
    await settle(3);
    await click("Conectar");
    expect(document.querySelector(".wa-side")).not.toBeNull();
    expect((screen().getByDisplayValue("verify-me") as HTMLInputElement).readOnly).toBe(true);
  });
});
