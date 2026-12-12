import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import type { ApiClient, Routine, TaskQueueMove, TeamAgenda, TeamAgendaTask, VideoReviewSummary } from "@talos/client";
import { localDay } from "@talos/client/lib/team-agenda";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import {
  ADA_ID,
  ATLAS_ID,
  createFakeApi,
  ENG_ID,
  fakePortalOf,
  GENERAL_ID,
  ORG_ID,
  seedDm,
  seedState,
  withChatPrefs,
} from "./fake-api";
import { notification } from "./fakes/notifications";
import { type FakePortal, portalCard, portalItem } from "./fakes/portal";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const click = async (el: Element, rounds = 4) => {
  await act(async () => fireEvent.click(el));
  await settle(rounds);
};

const day = (n: number) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return localDay(d);
};

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const task = (
  number: number,
  title: string,
  who: string,
  over: Partial<TeamAgendaTask> = {},
  type: "person" | "agent" = "person",
): TeamAgendaTask => ({
  id: `t-${number}`,
  number,
  title,
  status: "todo",
  priority: "normal",
  dueDate: null,
  assignee: { type, id: who },
  project: null,
  blocked: false,
  ...over,
});

function reviewPiece(over: Partial<VideoReviewSummary> = {}): VideoReviewSummary {
  return {
    id: crypto.randomUUID(),
    medium: "video",
    title: "Corte principal 30s",
    client: "acme",
    status: "in_review",
    version: 1,
    artifactId: null,
    cover: null,
    agent: { id: ADA_ID, name: "Ada", handle: "ada" },
    channelId: ENG_ID,
    threadId: null,
    openNotes: 0,
    updatedAt: ago(2),
    createdAt: ago(40),
    ...over,
  };
}

function todayRoutine(over: Partial<Routine> & Pick<Routine, "id" | "name">): Routine {
  return {
    agentId: ATLAS_ID,
    prompt: "Resumo diário das pendências.",
    target: { type: "channel", channelId: ENG_ID },
    trigger: {
      type: "schedule",
      phrase: null,
      rule: { freq: "daily", times: ["23:50"], timezone: "America/Sao_Paulo" },
      cron: "50 23 * * *",
      timezone: "America/Sao_Paulo",
      description: "Todos os dias, às 23:50",
    },
    active: true,
    nextRunAt: new Date().toISOString(),
    createdAt: ago(60 * 24),
    access: "read",
    report: "when_new",
    pausedReason: null,
    failuresInRow: 0,
    state: "active",
    waitingFor: null,
    brain: { kind: "model", machineName: null },
    health: { ok: 0, silent: 0, failed: 0, skipped: 0, missed: 0, total: 0 },
    canSeeDetails: true,
    canManage: true,
    lastRun: null,
    recentRuns: [],
    usage: { runs: 0, tokens: 0, costNanoUsd: 0, billedTo: "api" },
    ...over,
  };
}

describe("LabHome (Meu Mural Clean)", () => {
  test("hero team agenda renders side-by-side lanes defaulting to Hoje, filters, switches days, and reorders queue", async () => {
    const state = withChatPrefs(seedState(), {});
    let tasks: TeamAgendaTask[] = [
      task(10, "Aprovar roteiro da campanha", "u-walter", {
        dueDate: day(0),
        project: { name: "Acme", color: "blue" },
      }),
      task(14, "Editar vídeo da Norte", "u-joao", {
        dueDate: day(0),
        priority: "high",
        project: { name: "Norte", color: "green" },
      }),
      task(9, "Legendas atrasadas do episódio 4", "u-joao", {
        dueDate: day(-2),
      }),
      task(15, "Corte para amanhã", "u-joao", {
        dueDate: day(1),
      }),
      task(16, "Planejamento de sexta", "u-joao", {
        dueDate: day(3),
      }),
      task(30, "Revisar métricas do mês", ADA_ID, { status: "in_review", dueDate: day(0) }, "agent"),
    ];
    const moves: TaskQueueMove[] = [];
    const api = createFakeApi(state);
    api.issues.agenda = async (_orgId, query) => ({ from: query.from, to: day(6), tasks }) satisfies TeamAgenda;
    api.issues.moveInQueue = async (_orgId, move) => {
      moves.push(move);
      const lane = tasks.filter((t) => t.assignee.id === move.assignee.id);
      const moving = lane.find((t) => t.id === move.taskId) as TeamAgendaTask;
      const rest = lane.filter((t) => t.id !== move.taskId);
      rest.splice(move.afterId ? rest.findIndex((t) => t.id === move.afterId) + 1 : 0, 0, moving);
      let k = 0;
      tasks = tasks.map((t) => (t.assignee.id === move.assignee.id ? (rest[k++] as TeamAgendaTask) : t));
      return { order: rest.map((t) => t.id) };
    };

    await renderApp(`/org/${ORG_ID}/dashboards/home`, { api });
    await settle(8);

    expect(screen().getByRole("heading", { level: 1 }).textContent).toBe("TALOS Command Center");
    expect(screen().getByText("Forged for autonomy")).toBeTruthy();
    expect([...document.querySelectorAll(".command-center__item > span")].map((item) => item.textContent)).toEqual([
      "Operational Overview",
      "Agents",
      "Tasks",
      "Runtime",
      "Activity",
      "Settings",
    ]);

    const hero = screen().getByRole("region", { name: "Agenda da equipe" });
    expect(within(hero).getByRole("radio", { name: /^Hoje/ }).getAttribute("aria-checked")).toBe("true");

    // Owner lane comes first, then teammates with creation work (Ada's in_review task is excluded from today's creation lanes).
    const laneNames = [...hero.querySelectorAll(".lab-mural__lane-name")].map((el) => el.textContent);
    expect(laneNames).toEqual(["Walter", "João"]);

    const joaoQueue = within(hero).getByRole("list", { name: "Fila de João" });
    const joaoTitlesToday = () => [...joaoQueue.querySelectorAll(".lab-mural__task-title")].map((el) => el.textContent);
    expect(joaoTitlesToday()).toEqual(["Editar vídeo da Norte", "Legendas atrasadas do episódio 4"]);
    expect(joaoQueue.textContent).not.toContain("Corte para amanhã");

    // Reorder inside João's lane via ArrowDown.
    const handle = within(joaoQueue).getByRole("button", { name: /Mover a tarefa #14 na fila/ });
    await act(async () => fireEvent.keyDown(handle, { key: "ArrowDown" }));
    await settle(2);
    expect(moves).toEqual([{ assignee: { type: "person", id: "u-joao" }, taskId: "t-14", afterId: "t-9" }]);
    expect(joaoTitlesToday()).toEqual(["Legendas atrasadas do episódio 4", "Editar vídeo da Norte"]);
    expect(hero.querySelector("[aria-live]")?.textContent).toBe("A tarefa #14 agora está em 2 de 2.");

    // Switch to Amanhã and Esta semana.
    await click(within(hero).getByRole("radio", { name: /^Amanhã/ }), 2);
    expect(within(hero).getByText("Corte para amanhã")).toBeTruthy();

    await click(within(hero).getByRole("radio", { name: /^Esta semana/ }), 2);
    expect(within(hero).getByText("Planejamento de sexta")).toBeTruthy();

    // Filter to a single teammate using the Select combobox.
    await click(within(hero).getByRole("combobox", { name: "Agenda de quem" }), 2);
    await click(screen().getByRole("option", { name: "João" }), 2);
    expect([...hero.querySelectorAll(".lab-mural__lane-name")].map((el) => el.textContent)).toEqual(["João"]);
  });

  test("personal portal tasks tile renders Suas tarefas with late, today, next, and undated lanes", async () => {
    const state = withChatPrefs(seedState({ authConfig: { approvalPortal: true } }), {});
    const org = state.me?.organizations[0];
    if (org) org.role = "member";
    const api = createFakeApi(state);
    const portal = fakePortalOf.get(api) as FakePortal;
    portal.cards = [
      portalCard({ id: "c-1", client: "acme", title: "Roteiro atrasado", members: ["u-walter"], produceOn: day(-2) }),
      portalCard({ id: "c-2", client: "acme", title: "Gravar hoje", members: ["u-walter"], produceOn: day(0) }),
      portalCard({ id: "c-3", client: "zeta", title: "Editar depois", members: ["u-walter"], produceOn: day(3) }),
      portalCard({ id: "c-4", client: "zeta", title: "Sem data definida", members: ["u-walter"] }),
    ];

    await renderApp(`/org/${ORG_ID}/dashboards/home`, { api });
    await settle(8);

    const tasksTile = screen().getByRole("region", { name: "Suas tarefas" });
    expect([...tasksTile.querySelectorAll(".lab-mural__lane-name")].map((el) => el.textContent)).toEqual([
      "Atrasadas",
      "Hoje",
      "Próximas",
      "Sem data",
    ]);
    const todayLink = within(tasksTile).getByRole("link", { name: /Gravar hoje/ });
    expect(todayLink.getAttribute("href")).toBe(`/org/${ORG_ID}/portal?client=acme&tab=plan&card=c-2`);
  });

  test("waiting tile renders waiting asks, real DM/channel previews, and to-schedule portal items", async () => {
    const state = withChatPrefs(
      seedState({
        authConfig: { approvalPortal: true },
        notifications: [
          notification({
            id: "n-ask",
            kind: "agent_question",
            waiting: true,
            actors: [{ type: "agent", id: ADA_ID }],
            source: { channelId: ENG_ID, messageId: "m-ask" },
            latest: { text: "Qual versão da capa devo usar?" },
            createdAt: ago(15),
          }),
        ],
      }),
      {},
    );
    seedDm(state, { type: "agent", id: ATLAS_ID }, { unread: 2, body: "Corte final subiu no Drive." });
    const general = state.channels.find((c) => c.id === GENERAL_ID);
    if (general) {
      general.unreadCount = 3;
      general.lastMessage = {
        id: "m-gen-unread",
        authorType: "person",
        authorId: "u-joao",
        authorName: "João",
        preview: "Pauta de segunda-feira atualizada.",
        createdAt: ago(4),
      };
    }

    const api = createFakeApi(state);
    const portal = fakePortalOf.get(api) as FakePortal;
    portal.items.push(
      portalItem({
        id: "p-approved",
        client: "acme",
        title: "Antes e depois",
        type: "reel",
        status: "approved",
        released: false,
      }),
    );

    const { router } = await renderApp(`/org/${ORG_ID}/dashboards/home`, { api });
    await settle(8);

    const tile = screen().getByRole("region", { name: "Esperando você" });
    expect(within(tile).getByText("Qual versão da capa devo usar?")).toBeTruthy();
    expect(within(tile).getByText("Corte final subiu no Drive.")).toBeTruthy();
    expect(within(tile).getByText("Pauta de segunda-feira atualizada.")).toBeTruthy();

    // Scheduling button opens ScheduleDialog.
    const scheduleBtn = within(tile).getByRole("button", { name: "Agendar Antes e depois" });
    await click(scheduleBtn);
    expect(screen().getByRole("dialog", { name: "Agendar post" })).toBeTruthy();
    await click(
      within(screen().getByRole("dialog", { name: "Agendar post" })).getByRole("button", { name: "Cancelar" }),
    );

    // Clicking a waiting ask opens the conversation/channel.
    await click(within(tile).getByRole("button", { name: /Qual versão da capa devo usar/ }), 6);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${ENG_ID}`);
  });

  test("an agent's question with its conversation unread is one row of what waits, carrying the unread count", async () => {
    const state = withChatPrefs(
      seedState({
        notifications: [
          notification({
            id: "n-ask",
            kind: "agent_question",
            waiting: true,
            actors: [{ type: "agent", id: ATLAS_ID }],
            source: { channelId: `dm-${ATLAS_ID}`, dmId: `dm-${ATLAS_ID}`, messageId: "m-ask" },
            latest: { text: "Como deseja prosseguir?" },
            createdAt: ago(5),
          }),
        ],
      }),
      {},
    );
    seedDm(state, { type: "agent", id: ATLAS_ID }, { unread: 2, body: "Como deseja prosseguir?" });
    await renderApp(`/org/${ORG_ID}/dashboards/home`, { api: createFakeApi(state) });
    await settle(8);
    const tile = screen().getByRole("region", { name: "Esperando você" });
    const rows = within(tile).getAllByRole("button", { name: /Como deseja prosseguir/ });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("2");
    expect(tile.querySelector(".lab-mural__count")?.textContent).toBe("1");
  });

  test("a routine's alert (doug-0165) is a row of what waits, with why, by when, Feito and Amanhã", async () => {
    const due = new Date();
    due.setDate(due.getDate() + 1);
    const state = withChatPrefs(
      seedState({
        notifications: [
          notification({
            id: "n-alert",
            kind: "routine_alert",
            waiting: true,
            actors: [{ type: "agent", id: ATLAS_ID }],
            source: { routineId: "r-fila", label: "Conferência da fila", agentId: ATLAS_ID },
            latest: { title: "Semana sem posts", text: "Nada agendado de 15 a 19/12.", dueAt: due.toISOString() },
            createdAt: ago(30),
          }),
        ],
      }),
      {},
    );
    const api = createFakeApi(state);
    await renderApp(`/org/${ORG_ID}/dashboards/home`, { api });
    await settle(8);
    const tile = screen().getByRole("region", { name: "Esperando você" });
    const row = within(tile).getByRole("button", { name: /Semana sem posts/ });
    expect(row.textContent).toContain("Nada agendado de 15 a 19/12.");
    expect(row.textContent).toContain("Conferência da fila");
    await click(within(tile).getByRole("button", { name: "Feito" }), 8);
    expect(within(screen().getByRole("region", { name: "Esperando você" })).queryByText("Semana sem posts")).toBeNull();
  });

  test("review tile caps preview at 4 rows, shows total count, avoids redundant status text, and filters by client", async () => {
    const state = withChatPrefs(seedState(), {});
    const reviews: VideoReviewSummary[] = [
      reviewPiece({ id: "r-1", client: "acme", medium: "design", cover: "art-1", title: "Carrossel Acme 1" }),
      reviewPiece({ id: "r-2", client: "acme", medium: "video", artifactId: "vid-2", title: "Reel Acme 2" }),
      reviewPiece({ id: "r-3", client: "acme", medium: "video", title: "Reel Acme 3" }),
      reviewPiece({ id: "r-4", client: "acme", medium: "design", title: "Estático Acme 4" }),
      reviewPiece({ id: "r-5", client: "zeta", medium: "video", artifactId: "vid-5", title: "Reel Zeta 1" }),
      reviewPiece({ id: "r-6", client: "zeta", medium: "design", cover: "art-6", title: "Capa Zeta 2" }),
    ];
    const api = createFakeApi(state) as ApiClient;
    api.videoReviews = { ...api.videoReviews, list: async () => ({ reviews }) } as ApiClient["videoReviews"];

    await renderApp(`/org/${ORG_ID}/dashboards/home`, { api });
    await settle(8);

    const tile = screen().getByRole("region", { name: "Em revisão" });
    expect(tile.querySelector(".lab-mural__count")?.textContent).toBe("6");
    expect(within(tile).getAllByRole("listitem")).toHaveLength(4);
    expect(tile.querySelector("img")).toBeTruthy();
    expect(tile.querySelector("video")).toBeTruthy();
    expect(within(tile).getByRole("link", { name: "Ver tudo" }).getAttribute("href")).toBe(`/org/${ORG_ID}/review`);

    // Never duplicates "Em revisão" inside preview rows.
    for (const row of tile.querySelectorAll(".lab-mural__row")) {
      expect(row.textContent).not.toContain("Em revisão");
    }

    // Filter by Zeta pill.
    const clientFilters = within(tile).getByRole("group", { name: "Clientes" });
    await click(within(clientFilters).getByRole("button", { name: /Zeta/ }), 2);
    expect(within(tile).getByRole("button", { name: /Zeta/ }).getAttribute("aria-pressed")).toBe("true");
    expect(within(tile).getAllByRole("listitem")).toHaveLength(2);
    expect(within(tile).getByText("Reel Zeta 1")).toBeTruthy();
    expect(within(tile).getByText("Capa Zeta 2")).toBeTruthy();
  });

  test("agents & routines tile renders working agents and today's scheduled routines", async () => {
    const state = withChatPrefs(
      seedState({
        agentStatuses: [
          {
            agentId: ADA_ID,
            presence: "busy",
            status: null,
            activeAt: ago(0),
            work: {
              state: "working",
              ask: null,
              since: ago(3),
              runId: "run-1",
              channelId: ENG_ID,
              channelKind: "channel",
              channelName: "eng",
              threadId: null,
              messageId: null,
              forAgentId: null,
              routine: false,
              count: 1,
            },
          },
        ],
      }),
      {},
    );
    const api = createFakeApi(state);
    api.routines = {
      ...api.routines,
      list: async () => [todayRoutine({ id: "rt-today", name: "Conferência diária de clientes" })],
    };

    await renderApp(`/org/${ORG_ID}/dashboards/home`, { api });
    await settle(8);

    const tile = screen().getByRole("region", { name: "Agentes trabalhando" });
    expect(within(tile).getByText("Ada")).toBeTruthy();
    expect(within(tile).getByText("# eng")).toBeTruthy();
    expect(within(tile).getByText("Rotinas de hoje")).toBeTruthy();
    expect(within(tile).getByText("Conferência diária de clientes")).toBeTruthy();
  });

  test("Personalizar toggles section visibility and + Widget opens NewWidgetDialog", async () => {
    const state = withChatPrefs(seedState(), {});
    await renderApp(`/org/${ORG_ID}/dashboards/home`, { api: createFakeApi(state) });
    await settle(8);

    expect(screen().getByRole("region", { name: "Esperando você" })).toBeTruthy();

    const trigger = screen().getByRole("button", { name: "Personalizar" });
    trigger.focus();
    await act(async () => fireEvent.keyDown(trigger, { key: "Enter" }));
    const menu = screen().getByRole("menu");
    await click(within(menu).getByRole("menuitemcheckbox", { name: "Esperando você e Trabalhando agora" }), 2);

    expect(state.calls.find((c) => c.method === "orgs.setChatPrefs")?.args).toEqual([
      ORG_ID,
      { homeHidden: ["board"] },
    ]);
    expect(screen().queryByRole("region", { name: "Esperando você" })).toBeNull();

    await act(async () => fireEvent.keyDown(menu, { key: "Escape" }));
    await settle(2);
    await click(screen().getByRole("button", { name: "Adicionar widget" }));
    expect(screen().getByRole("dialog")).toBeTruthy();
  });
});
