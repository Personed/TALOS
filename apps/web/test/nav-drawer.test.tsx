import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import type { ApiClient, VideoReviewSummary } from "@talos/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { COMPACT_QUERY } from "@/components/NavDrawer";
import { ADA_ID, createFakeApi, ENG_ID, GENERAL_ID, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { notification } from "./fakes/notifications";
import { renderApp, screen, settle } from "./render";

/** Narrow viewport: only the compact query matches (the rest goes to the real `matchMedia`). */
let restore: (() => void) | null = null;
function onCompact(desktop = false) {
  const real = window.matchMedia.bind(window);
  window.matchMedia = ((query: string) =>
    query === COMPACT_QUERY
      ? ({
          matches: true,
          media: query,
          onchange: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        } as unknown as MediaQueryList)
      : real(query)) as typeof window.matchMedia;
  const win = window as { __agentesDesktop?: unknown };
  const prevDesktop = win.__agentesDesktop;
  if (desktop) win.__agentesDesktop = { platform: "mac", renderer: "gpu" };
  else delete win.__agentesDesktop;
  restore = () => {
    window.matchMedia = real;
    if (prevDesktop === undefined) delete win.__agentesDesktop;
    else win.__agentesDesktop = prevDesktop;
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  restore?.();
  restore = null;
});

const click = (el: Element) => act(async () => fireEvent.click(el));

const go = async (path: string, personal = true) => {
  const state = seedState();
  const org = state.me?.organizations[0];
  if (org && personal) org.mode = "personal";
  const r = await renderApp(`/org/${ORG_ID}/${path}`, { api: createFakeApi(state) });
  await settle(6);
  return r;
};
const nav = () => screen().getByRole("navigation", { name: "Navegação do workspace" });
const menuButton = () => document.querySelector(".nav-toggle[aria-controls]") as HTMLElement;

describe("the sidebar drawer in a narrow desktop window", () => {
  test("wide screens have no menu button: the sidebar is always there", async () => {
    await go(`c/${GENERAL_ID}`);
    expect(screen().queryByRole("button", { name: "Abrir menu" })).toBeNull();
    expect(nav().getAttribute("data-open")).toBe("false");
  });

  test("the menu button opens it; Esc closes it and focus goes back", async () => {
    onCompact(true);
    await go(`c/${GENERAL_ID}`);
    const button = menuButton();
    expect(button.getAttribute("aria-controls")).toBe(nav().id);
    expect(button.getAttribute("aria-expanded")).toBe("false");

    button.focus();
    await click(button);
    expect(nav().getAttribute("data-open")).toBe("true");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement === nav()).toBe(true);
    // The page behind can't be reached while it's open.
    const main = document.querySelector(".shell__work") as HTMLElement;
    expect(main.inert).toBe(true);

    await act(async () => {
      fireEvent.keyDown(nav(), { key: "Escape" });
    });
    expect(nav().getAttribute("data-open")).toBe("false");
    expect(main.inert).toBe(false);
    expect(document.activeElement === button).toBe(true);
  });

  test("a tap on the dimmed page closes it", async () => {
    onCompact(true);
    await go(`c/${GENERAL_ID}`);
    await click(menuButton());
    expect(nav().getAttribute("data-open")).toBe("true");
    await click(document.querySelector(".shell__scrim") as HTMLElement);
    expect(nav().getAttribute("data-open")).toBe("false");
    expect(document.querySelector(".shell__scrim")).toBeNull();
  });

  test("following a link closes it, and the new page has the menu in its top bar", async () => {
    onCompact(true);
    const { router } = await go(`c/${GENERAL_ID}`);
    await click(menuButton());
    await click(within(nav()).getByRole("link", { name: "Drive" }));
    await settle(6);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/drive`);
    expect(nav().getAttribute("data-open")).toBe("false");
    const bar = document.querySelector(".shell__bar") as HTMLElement;
    expect(within(bar).getByRole("button", { name: "Abrir menu" })).toBeTruthy();
  });

  test("a link to the page already open closes it too", async () => {
    onCompact(true);
    await go("drive");
    await click(menuButton());
    expect(nav().getAttribute("data-open")).toBe("true");
    await click(within(nav()).getByRole("link", { name: "Drive" }));
    await settle();
    expect(nav().getAttribute("data-open")).toBe("false");
  });
});

describe("phone browser navigation (single Liquid Glass tab bar + account sheet)", () => {
  test("a conversation's header has the back arrow to Conversas, not a menu button", async () => {
    onCompact(false);
    const { router } = await go(`c/${GENERAL_ID}`, false);
    const header = document.querySelector(".channel__header") as HTMLElement;
    expect(within(header).queryByRole("button", { name: "Abrir menu" })).toBeNull();
    await click(within(header).getByRole("button", { name: "Voltar" }));
    await settle(6);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/conversations`);
  });

  test("phone browser ShellBar omits duplicate NavToggle and exposes the top-right account avatar", async () => {
    onCompact(false);
    await go("conversations", false);
    const bar = document.querySelector(".shell__bar") as HTMLElement;
    expect(within(bar).queryByRole("button", { name: "Abrir menu" })).toBeNull();
    expect(within(bar).getByRole("button", { name: "Sua conta e o workspace" })).toBeTruthy();
  });

  test("labShape PlacesTabBar matches iPhone app tabs, routes, and badges (Conversas, Gestão, Revisão, Ferramentas; Notificações the top bar's bell)", async () => {
    onCompact(false);
    const state = withChatPrefs(
      seedState({
        notifications: [
          notification({
            id: "n-secret-mobile",
            kind: "secret_request",
            waiting: true,
            actors: [{ type: "agent", id: ADA_ID }],
            source: { channelId: ENG_ID, messageId: "m-1" },
            latest: { title: "Senha do painel", text: "Para publicar o pacote." },
            createdAt: new Date().toISOString(),
          }),
        ],
      }),
      {},
    );
    state.approvals = [];
    state.proposals = [];
    const api = createFakeApi(state) as ApiClient;
    const reviews: VideoReviewSummary[] = [
      {
        id: "rev-1",
        medium: "video",
        title: "Reel produto",
        client: "aurora",
        status: "in_review",
        version: 1,
        artifactId: null,
        cover: null,
        agent: { id: ADA_ID, name: "Ada", handle: "ada" },
        channelId: ENG_ID,
        threadId: null,
        openNotes: 0,
        updatedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      },
    ];
    api.videoReviews = { ...api.videoReviews, list: async () => ({ reviews }) } as ApiClient["videoReviews"];

    await renderApp(`/org/${ORG_ID}/conversations`, { api });
    await settle(8);

    const tabs = document.querySelector(".vd-tabbar.ac-tabbar") as HTMLElement;
    expect(tabs).toBeTruthy();
    const links = within(tabs).getAllByRole("link");
    expect(links.map((l) => l.getAttribute("href"))).toEqual([
      `/org/${ORG_ID}/conversations`,
      `/org/${ORG_ID}/portal`,
      `/org/${ORG_ID}/review`,
      `/org/${ORG_ID}/tools`,
    ]);
    expect(links.map((l) => l.querySelector(".ac-tabbar__label")?.textContent)).toEqual([
      "Conversas",
      "Gestão",
      "Revisão",
      "Ferramentas",
    ]);
    // Notificações is the top bar's bell with its count, as in the app (the owner, 4 December 2026).
    const top = document.querySelector(".shell__bar") as HTMLElement;
    const bell = within(top).getByRole("link", { name: /^Notificações/ });
    expect(bell.getAttribute("href")).toBe(`/org/${ORG_ID}/notifications`);
    expect(bell.querySelector(".shell__bar-count")?.textContent).toBe("1");
    const reviewTab = within(tabs).getByRole("link", { name: /^Revisão/ });
    expect(reviewTab.querySelector(".ac-tabbar__badge")?.textContent).toBe("1");
  });

  test("non-lab org has Decisões (/waiting) as the top bar's bell, never a tab", async () => {
    onCompact(false);
    await go("conversations", false);
    const tabs = document.querySelector(".vd-tabbar.ac-tabbar") as HTMLElement;
    const top = document.querySelector(".shell__bar") as HTMLElement;
    expect(
      within(top)
        .getByRole("link", { name: /^Decisões/ })
        .getAttribute("href"),
    ).toBe(`/org/${ORG_ID}/waiting`);
    expect(within(tabs).queryByRole("link", { name: /^Decisões/ })).toBeNull();
    expect(within(tabs).queryByRole("link", { name: /^Tarefas/ })).toBeNull();
  });

  test("Conversas badge counts waiting threads, never passive unread replies alone (PR #1842)", async () => {
    onCompact(false);
    const passive = seedState();
    passive.dms = [];
    for (const c of passive.channels) {
      c.unreadCount = 0;
      c.mentionCount = 0;
    }
    passive.unreadThreads = { count: 7, waiting: 0 };
    await renderApp(`/org/${ORG_ID}/conversations`, { api: createFakeApi(passive) });
    await settle(6);
    const conversas = () =>
      within(document.querySelector(".vd-tabbar.ac-tabbar") as HTMLElement).getByRole("link", { name: /^Conversas/ });
    expect(conversas().querySelector(".ac-tabbar__badge")).toBeNull();

    cleanup();
    const active = seedState();
    active.dms = [];
    for (const c of active.channels) {
      c.unreadCount = 0;
      c.mentionCount = 0;
    }
    active.unreadThreads = { count: 7, waiting: 2 };
    await renderApp(`/org/${ORG_ID}/conversations`, { api: createFakeApi(active) });
    await settle(6);
    expect(conversas().querySelector(".ac-tabbar__badge")?.textContent).toBe("2");
  });
});
