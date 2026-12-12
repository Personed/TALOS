import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import type { ApiClient, VideoReviewSummary } from "@talos/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { COMPACT_QUERY } from "@/components/NavDrawer";
import {
  countToSchedule,
  countUnreadConversations,
  countUnreadThreads,
  MOBILE_TABS,
  mobilePlaceOfPath,
  mobileTabBadge,
  phoneNotices,
} from "@/components/Places";
import { PRIMARY_TOOLS, toolsPageTiles } from "@/pages/ToolsPage";
import { ADA_ID, createFakeApi, ENG_ID, GENERAL_ID, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { notification } from "./fakes/notifications";
import { renderApp, settle } from "./render";

let restore: (() => void) | null = null;
function onPhone() {
  const real = window.matchMedia.bind(window);
  window.matchMedia = ((query: string) =>
    query === COMPACT_QUERY || query === "(max-width: 640px)"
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
  delete win.__agentesDesktop;
  restore = () => {
    window.matchMedia = real;
    if (prevDesktop !== undefined) win.__agentesDesktop = prevDesktop;
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  restore?.();
  restore = null;
});

const click = (el: Element) => act(async () => fireEvent.click(el));

describe("mobile web bottom tab bar — parity with iPhone app", () => {
  test("tab order and identifiers match apps/mobile/src/features/shell/places.ts exactly", async () => {
    const mobilePlaces = await Bun.file(
      new URL("../../mobile/src/features/shell/places.ts", import.meta.url).pathname,
    ).text();
    const match = /export const PLACES[^=]*=\s*\[([\s\S]*?)\];/.exec(mobilePlaces);
    expect(match).not.toBeNull();
    const mobileOrder = [...(match?.[1] ?? "").matchAll(/place:\s*"([^"]+)"/g)].map((m) => m[1] ?? "");
    const mobileGlyphs = [...(match?.[1] ?? "").matchAll(/glyph:\s*"([^"]+)"/g)].map((m) => m[1] ?? "");

    expect(MOBILE_TABS.map((t) => String(t.mobilePlace))).toEqual(mobileOrder);
    expect(MOBILE_TABS.map((t) => String(t.glyph))).toEqual(mobileGlyphs);
  });

  test("pure badge and path helpers match iPhone app rules", () => {
    expect(mobileTabBadge(0)).toBeUndefined();
    expect(mobileTabBadge(-3)).toBeUndefined();
    expect(mobileTabBadge(1)).toBe("1");
    expect(mobileTabBadge(99)).toBe("99");
    expect(mobileTabBadge(100)).toBe("99+");

    expect(
      countUnreadConversations({
        channels: [
          { isMember: true, unreadCount: 3, muted: false },
          { isMember: true, unreadCount: 5, muted: true },
          { isMember: false, unreadCount: 2, muted: false },
          { isMember: true, unreadCount: 0, muted: false },
        ],
        dms: [
          { unread: 2, with: { type: "agent", id: "a1" } },
          { unread: 1, with: { type: "agent", id: "hidden-a" } },
          { unread: 4, with: { type: "person", id: "p1" } },
        ],
        hiddenAgents: new Set(["hidden-a"]),
      }),
    ).toBe(3);

    expect(countUnreadThreads([{ unread: 0 }, { unread: 2 }, { unread: 1 }])).toBe(2);
    expect(
      countToSchedule([
        { status: "approved", released: false },
        { status: "approved", released: true },
        { status: "adjusting", released: false },
      ]),
    ).toBe(1);

    expect(mobilePlaceOfPath(`/org/${ORG_ID}/home`, true)).toBe("conversations");
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/portal`, true)).toBe("portal");
    // What waits on the person is the top bar's bell, as in the app: its page marks no tab.
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/notifications`, true)).toBeNull();
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/notifications`, false)).toBe("tools");
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/waiting`, false)).toBeNull();
    const t = ((key: string, o?: { count?: number }) =>
      key === "notifications.summaryWaiting" ? `${o?.count} esperando` : key) as never;
    expect(phoneNotices(t, ORG_ID, `/org/${ORG_ID}/home`, 2, true)).toEqual({
      href: `/org/${ORG_ID}/notifications`,
      icon: "bell",
      label: "notifications.title, 2 esperando",
      badge: "2",
      active: false,
    });
    expect(phoneNotices(t, ORG_ID, `/org/${ORG_ID}/waiting`, 0, false)).toEqual({
      href: `/org/${ORG_ID}/waiting`,
      icon: "decide",
      label: "places.decisions",
      active: true,
    });
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/review`, true)).toBe("review");
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/tools`, true)).toBe("tools");
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/settings/vault`, true)).toBe("tools");
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/settings/devices`, true)).toBe("tools");
  });

  test("navigates the four tabs and the top bar's bell, updates the active pill, and shows counts from @talos/client", async () => {
    onPhone();
    const now = new Date().toISOString();
    const state = withChatPrefs(
      seedState({
        authConfig: { approvalPortal: true, zimMedia: true },
        notifications: [
          notification({
            id: "n-1",
            kind: "agent_question",
            waiting: true,
            actors: [{ type: "agent", id: ADA_ID }],
            source: { channelId: ENG_ID, messageId: "m-1" },
            latest: { title: "Pergunta", text: "Posso seguir?" },
            createdAt: now,
          }),
          notification({
            id: "n-2",
            kind: "secret_request",
            waiting: true,
            actors: [{ type: "agent", id: ADA_ID }],
            source: { channelId: GENERAL_ID, messageId: "m-2" },
            latest: { title: "Senha", text: "Preciso da chave." },
            createdAt: now,
          }),
        ],
      }),
      {},
    );
    const general = state.channels.find((c) => c.id === GENERAL_ID);
    if (general) {
      general.unreadCount = 4;
      general.lastMessage = {
        id: "m-last",
        authorType: "person",
        authorId: null,
        authorName: "Ana",
        preview: "Oi!",
        createdAt: now,
      };
    }
    const api = createFakeApi(state) as ApiClient;
    const reviews: VideoReviewSummary[] = [
      {
        id: "r1",
        medium: "video",
        title: "Teaser",
        client: "aurora",
        status: "in_review",
        version: 1,
        artifactId: null,
        cover: null,
        agent: { id: ADA_ID, name: "Ada", handle: "ada" },
        channelId: ENG_ID,
        threadId: null,
        openNotes: 0,
        updatedAt: now,
        createdAt: now,
      },
    ];
    api.videoReviews = { ...api.videoReviews, list: async () => ({ reviews }) } as ApiClient["videoReviews"];

    const { router } = await renderApp(`/org/${ORG_ID}/conversations`, { api });
    await settle(10);

    const bar = () => document.querySelector(".vd-tabbar.ac-tabbar") as HTMLElement;
    const labels = () => [...bar().querySelectorAll(".ac-tabbar__label")].map((el) => el.textContent?.trim() ?? "");

    expect(labels()).toEqual(["Conversas", "Gestão", "Revisão", "Ferramentas"]);
    expect(
      within(bar())
        .getByRole("link", { name: /^Conversas/ })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(
      within(bar())
        .getByRole("link", { name: /^Conversas/ })
        .querySelector(".ac-tabbar__badge")?.textContent,
    ).toBe("1");
    // What waits on the person: the bell at the top with its count, as the app's (never a fifth tab).
    const top = () => document.querySelector(".shell__bar") as HTMLElement;
    const bell = () => within(top()).getByRole("link", { name: /^Notificações/ });
    expect(bell().querySelector(".shell__bar-count")?.textContent).toBe("2");
    expect(
      within(bar())
        .getByRole("link", { name: /^Revisão/ })
        .querySelector(".ac-tabbar__badge")?.textContent,
    ).toBe("1");
    // Conversas page renders the conversations roster directly on a phone browser.
    expect(document.querySelector(".vd-roster")).not.toBeNull();

    // Tap each remaining tab and verify route + active indicator index.
    await click(within(bar()).getByRole("link", { name: /^Gestão/ }));
    await settle(8);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/portal`);
    expect(
      within(bar())
        .getByRole("link", { name: /^Gestão/ })
        .getAttribute("aria-current"),
    ).toBe("page");

    await click(bell());
    await settle(8);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/notifications`);
    expect(bell().getAttribute("aria-current")).toBe("page");
    expect(bar().querySelector('[aria-current="page"]')).toBeNull();

    await click(within(bar()).getByRole("link", { name: /^Revisão/ }));
    await settle(8);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/review`);
    expect(
      within(bar())
        .getByRole("link", { name: /^Revisão/ })
        .getAttribute("aria-current"),
    ).toBe("page");

    await click(within(bar()).getByRole("link", { name: /^Ferramentas/ }));
    await settle(8);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/tools`);
    expect(
      within(bar())
        .getByRole("link", { name: /^Ferramentas/ })
        .getAttribute("aria-current"),
    ).toBe("page");

    // Ferramentas grid includes Senhas e acessos and Computador alongside the other primary tools.
    const toolsPage = document.querySelector(".tools-page") as HTMLElement;
    expect(
      within(toolsPage)
        .getByRole("link", { name: /^Senhas e acessos/ })
        .getAttribute("href"),
    ).toBe(`/org/${ORG_ID}/settings/vault`);
    expect(
      within(toolsPage)
        .getByRole("link", { name: /^Computador/ })
        .getAttribute("href"),
    ).toBe(`/org/${ORG_ID}/settings/devices`);
  });

  test("ToolsPage primary grid matches the 10 iPhone app tools in order", () => {
    expect(PRIMARY_TOOLS).toEqual([
      "issues",
      "routines",
      "drive",
      "calendar",
      "whatsapp",
      "dashboards",
      "media",
      "team",
      "vault",
      "computer",
    ]);
    const all = toolsPageTiles([], { media: true, whatsapp: true, member: true });
    expect(all.first).toEqual([...PRIMARY_TOOLS]);
  });

  test("top-right avatar opens AccountSheet and personal workspaces share the same tab bar", async () => {
    onPhone();
    const state = withChatPrefs(seedState(), {});
    const org = state.me?.organizations[0];
    if (org) org.mode = "personal";
    await renderApp(`/org/${ORG_ID}/team`, { api: createFakeApi(state) });
    await settle(8);

    expect(document.querySelector(".vd-tabbar.ac-tabbar")).not.toBeNull();
    const bar = document.querySelector(".shell__bar") as HTMLElement;
    expect(within(bar).queryByRole("button", { name: "Abrir menu" })).toBeNull();
    await click(within(bar).getByRole("button", { name: "Sua conta e o workspace" }));
    await settle(4);
    expect(document.querySelector(".vd-acct")).not.toBeNull();
  });

  test("desktop viewport keeps the sidebar and renders no mobile tab bar", async () => {
    const state = withChatPrefs(seedState(), {});
    await renderApp(`/org/${ORG_ID}/team`, { api: createFakeApi(state) });
    await settle(8);

    expect(document.querySelector(".vd-tabbar.ac-tabbar")).toBeNull();
    expect(document.querySelector(".sidebar")).not.toBeNull();
  });

  test("Liquid Glass CSS has backdrop-filter fallback, reduced-transparency, reduced-motion, keyboard hiding, and zero JS scroll listeners", async () => {
    const [vidroCss, placesTsx, tabBarTsx] = await Promise.all([
      Bun.file(new URL("../../../packages/ui/src/styles/vidro.css", import.meta.url).pathname).text(),
      Bun.file(new URL("../src/components/Places.tsx", import.meta.url).pathname).text(),
      Bun.file(new URL("../../../packages/ui/src/components/MobileTabBar.tsx", import.meta.url).pathname).text(),
    ]);

    expect(vidroCss).toMatch(/backdrop-filter:\s*var\(--dg-lens,\s*\)\s*blur\(/);
    expect(vidroCss).toContain("@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))");
    expect(vidroCss).toContain("prefers-reduced-transparency: reduce");
    expect(vidroCss).toContain("prefers-reduced-motion: reduce");
    expect(vidroCss).toContain("env(safe-area-inset-bottom");
    expect(vidroCss).toContain(":has(.ac-composer :focus)");

    // Zero JS scroll listeners for the tab bar.
    expect(placesTsx).not.toMatch(/addEventListener\(\s*["']scroll["']/);
    expect(tabBarTsx).not.toMatch(/addEventListener\(\s*["']scroll["']/);
  });
});
