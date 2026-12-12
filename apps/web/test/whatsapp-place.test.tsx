import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import type { ApiClient, WhatsAppAccount, WhatsAppOverview } from "@talos/client";
import { cleanup } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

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
