import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { COMPACT_QUERY, PHONE_QUERY } from "@/components/NavDrawer";
import { createFakeApi, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { renderApp, screen, settle } from "./render";

let media: ReturnType<typeof spyOn> | null = null;
/** A phone: the narrow queries match. */
const phone = () => {
  media = spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches: q === COMPACT_QUERY || q === PHONE_QUERY || q.includes("max-width"),
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
};

afterEach(() => {
  cleanup();
  media?.mockRestore();
  media = null;
  localStorage.clear();
});

const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};

describe("the phone's account sheet (phone.html's conta)", () => {
  test("the face in the top bar opens it: me, my role and the workspace, my settings and the workspace's, Sair", async () => {
    phone();
    // Simple mode (Modo Dev off): Desenvolvedor is an entry only with the choice on, or on a server with no choice.
    const { router } = await renderApp(`/org/${ORG_ID}/team`, { api: createFakeApi(withChatPrefs(seedState())) });
    await settle(8);
    const face = screen().getByRole("button", { name: "Sua conta e o workspace" });
    expect(face.getAttribute("aria-haspopup")).toBe("dialog");
    // Not the sidebar: the drawer stays shut.
    await click(face);
    expect(document.getElementById("app-nav")?.getAttribute("data-open")).not.toBe("true");
    const sheet = screen().getByRole("dialog", { name: "Sua conta e o workspace" });
    expect(sheet.textContent).toContain("Walter");
    expect(sheet.textContent).toContain("Dono · Acme");
    expect(within(sheet).getByRole("button", { name: "Trocar" })).toBeTruthy();
    expect([...sheet.querySelectorAll(".vd-acct__label")].map((l) => l.textContent)).toEqual([
      "Sua conta",
      "Notificações",
      "Empresa",
      "Pessoas e agentes",
      "Apps conectados",
      "IA e plano",
    ]);
    expect(within(sheet).getByRole("button", { name: "Sair" })).toBeTruthy();
    // The mock's counts beside the workspace's rows: who is in it, the apps connected.
    const count = (row: RegExp) =>
      within(sheet).getByRole("button", { name: row }).querySelector(".vd-acct__count")?.textContent ?? null;
    expect(count(/Pessoas e agentes/)).toMatch(/^\d+$/);
    expect(count(/Apps conectados/)).toMatch(/^\d+$/);
    // Apps conectados counts what its page lists: the catalog's connections and the servers connected by address.
    const state = seedState();
    const active = state.connections.filter((c) => !c.revokedAt).length;
    expect(count(/Apps conectados/)).toBe(String(active));
    // A row opens its page in Ajustes, and the sheet closes.
    await click(within(sheet).getByRole("button", { name: /Pessoas e agentes/ }));
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/settings/members`);
    expect(screen().queryByRole("dialog", { name: "Sua conta e o workspace" })).toBeNull();
  });
});

test("Apps conectados counts a server connected by its address too, as its page and an agent's Pode usar do", async () => {
  phone();
  const state = seedState();
  const api = createFakeApi(state);
  await api.customConnectors.connect(ORG_ID, {
    serverUrl: "https://mcp.canva.com/mcp",
    apiKey: "k-1234567890",
    returnTo: "/settings/connectors",
  });
  await renderApp(`/org/${ORG_ID}/team`, { api });
  await settle(8);
  await click(screen().getByRole("button", { name: "Sua conta e o workspace" }));
  const sheet = screen().getByRole("dialog", { name: "Sua conta e o workspace" });
  const apps = within(sheet)
    .getByRole("button", { name: /Apps conectados/ })
    .querySelector(".vd-acct__count");
  expect(apps?.textContent).toBe(String(state.connections.filter((c) => !c.revokedAt).length + 1));
});
