import { describe, expect, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import { afterEach } from "bun:test";
import { act, cleanup, fireEvent } from "@testing-library/react";
import {
  ADA_ID,
  ATLAS_ID,
  createFakeApi,
  ENG_ID,
  GENERAL_ID,
  ORG_ID,
  seedDm,
  seedState,
  withRightHand,
} from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("route guards", () => {
  test("signed out: / shows the landing page only where LANDING_PAGE is on, sign-in elsewhere, sign-up on first run", async () => {
    // The fake server is on the Cloud by default (`instance.cloud`): TALOS's own site (`landingPage`) shows the
    // landing page; a company's own server opens sign-in.
    const signedOut = (authConfig: { firstRun?: boolean; landingPage?: boolean }, cloud = false) =>
      createFakeApi(seedState({ me: null, authConfig: { landingPage: true, ...authConfig }, instance: { cloud } }));
    const { router } = await renderApp("/", { api: signedOut({}) });
    expect(router.state.location.pathname).toBe("/");
    expect(screen().getAllByRole("heading", { name: /Seu braço direito/ }).length).toBeGreaterThan(0);
    cleanup();
    const own = await renderApp("/", { api: signedOut({ landingPage: false }) });
    expect(own.router.state.location.pathname).toBe("/login");
    cleanup();
    // The Cloud's public site (talos.app) shows it too when its server says so; another Cloud server, sign-in.
    const site = await renderApp("/", { api: signedOut({}, true) });
    expect(site.router.state.location.pathname).toBe("/");
    const cloud = await renderApp("/", { api: signedOut({ landingPage: false }, true) });
    expect(cloud.router.state.location.pathname).toBe("/login");
    expect(screen().getByRole("heading", { name: "Oi. Qual é o seu e-mail?" })).toBeTruthy();
    cleanup();
    const first = await renderApp("/", { api: signedOut({ firstRun: true }) });
    expect(first.router.state.location.pathname).toBe("/signup");
    cleanup();
    const open = await renderApp("/?open=jev", { api: signedOut({}) });
    expect(open.router.state.location.pathname).toBe("/login");
  });

  test("signed in without organizations: / goes to onboarding", async () => {
    const state = seedState();
    if (state.me) state.me.organizations = [];
    const { router } = await renderApp("/", { api: createFakeApi(state) });
    expect(router.state.location.pathname).toBe("/onboarding");
    await settle(6);
    expect(screen().getByRole("heading", { name: "Monte sua equipe de IA." })).toBeTruthy();
  });

  test("a workspace still being set up resumes in the onboarding for its owner, at its next step; never for someone invited", async () => {
    const as = (role: "owner" | "member") => {
      // Left at the older onboarding's agents step.
      const state = withRightHand(seedState({ agents: [] }));
      const onboarding = { step: "agents" as const, generalChannelId: GENERAL_ID };
      if (state.me) state.me.organizations = [{ id: ORG_ID, name: "Acme", role, onboarding }];
      return createFakeApi(state);
    };
    for (const path of ["/", `/org/${ORG_ID}`, `/org/${ORG_ID}/drive`]) {
      const { router } = await renderApp(path, { api: as("owner") });
      await settle(10);
      expect(router.state.location.pathname).toBe("/onboarding");
      // At its company, its next step: never the question that would make another workspace.
      expect(screen().getByRole("heading", { name: "Sua empresa." })).toBeTruthy();
      expect(screen().queryByRole("heading", { name: "Monte sua equipe de IA." })).toBeNull();
      cleanup();
    }
    const { router } = await renderApp(`/org/${ORG_ID}/drive`, { api: as("member") });
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/drive`);
  });

  test("signed in: / → the organization → Equipe", async () => {
    const { router } = await renderApp("/", { api: createFakeApi() });
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/team`);
    expect(screen().getByRole("heading", { level: 1 }).textContent).toBe("Seu time agora");
    expect(screen().getByRole("navigation", { name: "Navegação do workspace" })).toBeTruthy();
  });

  test("/login when already signed in goes to the redirect target", async () => {
    const { router } = await renderApp(`/login?redirect=/org/${ORG_ID}/drive`, { api: createFakeApi() });
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/drive`);
  });

  test("a redirect back to a deep link keeps its query, out of the last parameter", async () => {
    const target = `/org/${ORG_ID}/agents/${ADA_ID}?tab=settings&sec=budget`;
    const { router } = await renderApp(`/login?redirect=${encodeURIComponent(target)}`, { api: createFakeApi() });
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/agents/${ADA_ID}`);
    expect(router.state.location.search).toEqual({ tab: "settings", sec: "budget" });
  });

  test("an email's Connect your AI: Equipe with the dialog open, and the address drops the request", async () => {
    const { router } = await renderApp(`/org/${ORG_ID}?connect=ai`, { api: createFakeApi() });
    await settle();
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/team`);
    expect(screen().getByRole("dialog", { name: "Conectar uma IA" })).toBeTruthy();
    expect(router.state.location.search).toEqual({});
  });

  test("open redirects are dropped", async () => {
    const { router } = await renderApp("/login?redirect=//evil.example", {
      api: createFakeApi(seedState({ me: null })),
    });
    expect(router.state.location.search).toEqual({});
  });

  test("an organization you're not in shows a designed state, not a crash", async () => {
    await renderApp("/org/someone-else/drive", { api: createFakeApi() });
    expect(screen().getByRole("heading", { name: "Você não faz parte deste workspace" })).toBeTruthy();
  });

  test("Threads: a channel's page, and a thread that doesn't exist (designed states)", async () => {
    // A channel's threads (its header's "Threads (N)"): with no channel the address goes to Tarefas (ADR doug-0018).
    await renderApp(`/org/${ORG_ID}/threads?channel=${ENG_ID}`, { api: createFakeApi() });
    await settle();
    expect(screen().getByRole("heading", { level: 1, name: "Threads" })).toBeTruthy();
    expect(document.querySelector(".ac-pagehead__meta")?.textContent).toBe(
      "Conversas em thread. O que precisa ser feito fica em Tarefas.",
    );
    expect(screen().getByText("Cada assunto na sua própria conversa")).toBeTruthy();
    // All teaches how a thread starts; the other tabs only say they're empty and lead back to All.
    expect(document.querySelector(".ac-empty__text")?.textContent).toBe(
      "Responda a uma mensagem para abrir uma thread, e o grupo continua limpo.",
    );
    cleanup();
    for (const [tab, title] of [
      ["working", "Nenhum agente trabalhando agora"],
      ["closed", "Nada fechado por aqui"],
      ["archived", "Nenhuma thread arquivada"],
    ]) {
      await renderApp(`/org/${ORG_ID}/threads?channel=${ENG_ID}&tab=${tab}`, { api: createFakeApi() });
      await settle();
      const empty = document.querySelector(".ac-empty") as HTMLElement;
      expect(empty.querySelector(".ac-empty__title")?.textContent).toBe(title);
      expect(empty.querySelector(".ac-empty__text")).toBeNull();
      expect(screen().getByRole("button", { name: "Ver todas as threads" })).toBeTruthy();
      cleanup();
    }
    await renderApp(`/org/${ORG_ID}/threads/x`, { api: createFakeApi() });
    await settle();
    expect(screen().getByText("Thread não encontrada")).toBeTruthy();
    cleanup();
  });

  test("unknown paths show the not-found page", async () => {
    await renderApp("/nada/aqui", { api: createFakeApi() });
    expect(screen().getByRole("heading", { name: "Página não encontrada" })).toBeTruthy();
    // The dark office: the lamp is the label of a checkbox (no script), the product's name waits on the back wall and
    // the way home stays in reach.
    const light = screen().getByRole("checkbox", { name: "Acender a luz" }) as HTMLInputElement;
    expect(light.checked).toBe(false);
    await act(async () => fireEvent.click(screen().getByText("Acender a luz")));
    expect(light.checked).toBe(true);
    expect(document.querySelector(".nf__word")?.textContent).toBe("TALOS");
    expect(screen().getByRole("link", { name: "Voltar ao início" }).getAttribute("href")).toBe("/");
  });

  test("the sidebar's workspace line says where it lives: one's own server, not the Cloud", async () => {
    const state = seedState();
    state.instance = { cloud: false };
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
    await settle();
    // TALOS's head is the person, whose button opens the workspace's menu: where it lives is said there.
    await act(async () => fireEvent.click(screen().getByRole("button", { name: /^Conta: / })));
    await settle(3);
    expect(document.querySelector(".sidebar__org-where")?.textContent).toBe("Seu servidor");
  });

  test("the sidebar lists channels, DMs (people and agents) and the pending approvals count, proposals in it", async () => {
    const state = seedState();
    for (const id of [ADA_ID, ATLAS_ID]) seedDm(state, { type: "agent", id });
    seedDm(state, { type: "person", id: "u-joao" });
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
    await settle();
    const nav = screen().getByRole("navigation", { name: "Navegação do workspace" });
    // The head: the workspace, the product's name under it (docs/adr/doug-0055-redesign-vidro.md).
    expect(nav.textContent).toContain("Acme");
    // Two approvals and the two proposals waiting, on Decisões, the one place for what waits on me.
    expect(screen().getByLabelText("4 coisas esperando você").textContent).toBe("4");
    // The groups under Grupos (no client rooms here), the agents and people (DMs) under Time.
    for (const name of ["Grupos", "eng", "general", "Time", "Ada", "Atlas", "João"]) {
      expect(nav.textContent).toContain(name);
    }
    // Money never shows in the sidebar (US$ 15,40 of US$ 60); the budget's use is the account menu's.
    expect(nav.textContent).not.toContain("US$");
    // The workspace's menu, from my button: where it lives, before its counts.
    await act(async () => fireEvent.click(screen().getByRole("button", { name: /^Conta: / })));
    await settle(3);
    expect(document.querySelector(".sidebar__org-where")?.textContent).toBe("Cloud");
    expect(document.querySelector(".sidebar__org-where")?.parentElement?.textContent).toContain(
      "2 membros · 2 agentes",
    );
  });

  test("under the person's name only their status line: no budget bar (ADR 0084)", async () => {
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi() });
    await settle();
    // TALOS: the person is on top (the head), the workspace under the name; no budget bar there either.
    const me = document.querySelector(".sidebar__org-button--me");
    expect(me).not.toBeNull();
    expect(me?.querySelector(".sidebar__usage")).toBeNull();
    expect(me?.textContent).not.toContain("26%");
  });
});
