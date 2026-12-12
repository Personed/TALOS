import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import { cleanup, within } from "@testing-library/react";
import { createFakeApi, fakePortalOf, ORG_ID, seedState } from "./fake-api";
import type { FakePortal } from "./fakes/portal";
import { portalItem } from "./fakes/portal";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/**
 * A server with the approval portal and a client who asked for a change. `here`: whether this workspace is the one
 * the portal belongs to (one per server, ADR 9001 §18; `portalHere`).
 */
async function go(path: string, here: boolean) {
  const state = seedState({ authConfig: { approvalPortal: true } });
  const org = state.me?.organizations[0];
  if (org) org.portal = here;
  const api = createFakeApi(state);
  const portal = fakePortalOf.get(api) as FakePortal;
  portal.items = [
    portalItem({
      id: "p1",
      client: "acme-foods",
      title: "Promoção de sexta",
      status: "adjusting",
      lastNote: { at: ago(60), by: "Joana", text: "Pode ser num verde mais claro?" },
    }),
  ];
  await renderApp(`/org/${ORG_ID}/${path}`, { api });
  await settle(10);
}

const portalPlace = () => document.querySelector<HTMLElement>('.places a[data-place="portal"]');
const widgets = () => [...document.querySelectorAll(".vd-widget")].map((w) => w.getAttribute("data-widget"));
const main = () => document.querySelector<HTMLElement>(".page") as HTMLElement;

describe("Portal where the workspace has no approval portal (ADR 9001 §18)", () => {
  test("the place stays, with no dot, and opens Em breve: its title, the Doug, one line, nothing to press", async () => {
    await go("portal", false);
    expect(portalPlace()?.textContent).toContain("Gestão");
    expect(portalPlace()?.querySelector(".places__dot, .places__count")).toBeNull();
    expect(screen().getByRole("heading", { level: 1 }).textContent).toBe("Gestão de projetos");
    const card = screen().getByRole("region", {
      name: "Aqui você vai organizar o trabalho de cada cliente e projeto: cronograma, tarefas e materiais.",
    });
    expect(within(card).getByText("Em breve")).toBeTruthy();
    expect(card.querySelector(".db-mark, svg, img")).not.toBeNull();
    expect(within(main()).queryAllByRole("button")).toHaveLength(0);
    expect(within(main()).queryAllByRole("link")).toHaveLength(0);
  });

  test("the home's widgets leave Alterações out, Decisões has no clients' changes", async () => {
    await go("dashboards/home", false);
    expect(widgets()).toEqual(["decisions", "working", "agenda", "tasks"]);
    cleanup();
    await go("waiting", false);
    expect(screen().queryByRole("region", { name: "Pedidos de alteração dos clientes" })).toBeNull();
  });
});

describe("Portal where the workspace has it", () => {
  test("the place opens the portal itself, the home starts with Alterações, Decisões lists the clients' changes", async () => {
    await go("portal", true);
    expect(screen().queryByText("Em breve")).toBeNull();
    expect(portalPlace()).not.toBeNull();
    cleanup();
    await go("dashboards/home", true);
    expect(widgets()).toEqual(["decisions", "changes", "working", "agenda"]);
    cleanup();
    await go("waiting", true);
    expect(screen().getByRole("region", { name: "Pedidos de alteração dos clientes" })).toBeTruthy();
  });
});
