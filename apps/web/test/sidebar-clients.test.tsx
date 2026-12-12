import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import { act, cleanup } from "@testing-library/react";
import { createFakeApi, fakePortalOf, ORG_ID, seedState } from "./fake-api";
import { type FakePortal, portalItem } from "./fakes/portal";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const nav = () => screen().getByRole("navigation", { name: "Navegação do workspace" });
/** The groups' part of the sidebar: its title and its rows' names, the "Grupos" line where it is. */
const part = () => {
  const head = nav().querySelector('[data-section="channels"]') as HTMLElement;
  const rows = [...head.querySelectorAll(".sidebar__item-label, .sidebar__subhead")].map((e) => e.textContent?.trim());
  return { title: head.querySelector(".sidebar__section-head")?.textContent ?? "", rows };
};

async function go(portal: boolean) {
  const state = seedState({ authConfig: { approvalPortal: portal } });
  const api = createFakeApi(state);
  // A portal client whose key is the #eng group's name: that group is its room.
  if (portal) (fakePortalOf.get(api) as FakePortal).items = [portalItem({ id: "p1", client: "eng", title: "Post" })];
  await renderApp(`/org/${ORG_ID}/team`, { api });
  await settle(10);
}

describe("the groups' part: Grupos, or the person's own word for it, with the clients' rooms first", () => {
  test("a workspace with no client rooms (a new one, #general and its HQs): the part is Grupos", async () => {
    await go(false);
    const { title, rows } = part();
    expect(title).toContain("Grupos");
    expect(title).not.toContain("Clientes");
    expect(rows).toContain("general");
    expect(rows).not.toContain("Grupos");
  });

  test("while the portal's clients load the part's title is a quiet bar, then Grupos: the clients lead it", async () => {
    const state = seedState({ authConfig: { approvalPortal: true } });
    const api = createFakeApi(state);
    (fakePortalOf.get(api) as FakePortal).items = [portalItem({ id: "p1", client: "eng", title: "Post" })];
    // The clients' read held until the test lets it go.
    const portal = api.portal as NonNullable<typeof api.portal>;
    const read = portal.overview.bind(portal);
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    portal.overview = async (orgId) => {
      await held;
      return read(orgId);
    };
    await renderApp(`/org/${ORG_ID}/team`, { api });
    await settle(10);
    const head = () => nav().querySelector('[data-section="channels"] .sidebar__section-head') as HTMLElement;
    expect(head().textContent).not.toContain("Grupos");
    expect(head().querySelector(".sidebar__label--wait")).not.toBeNull();
    await act(async () => release());
    await settle(10);
    expect(head().textContent).toContain("Grupos");
    expect(head().textContent).not.toContain("Clientes");
    expect(head().querySelector(".sidebar__label--wait")).toBeNull();
  });

  test("a clients' read that fails leaves the bar for Grupos at once", async () => {
    const state = seedState({ authConfig: { approvalPortal: true } });
    const api = createFakeApi(state);
    const portal = api.portal as NonNullable<typeof api.portal>;
    portal.overview = async () => {
      throw new Error("the portal didn't answer");
    };
    await renderApp(`/org/${ORG_ID}/team`, { api });
    await settle(10);
    const head = () => nav().querySelector('[data-section="channels"] .sidebar__section-head') as HTMLElement;
    expect(head().querySelector(".sidebar__label--wait")).toBeNull();
    expect(head().textContent).toContain("Grupos");
  });

  test("with a client's room under Grupos: it leads, the team's other groups follow with no second Grupos", async () => {
    await go(true);
    const { title, rows } = part();
    expect(title).toContain("Grupos");
    expect(rows.indexOf("general")).toBeGreaterThan(rows.indexOf("eng"));
    expect(rows).not.toContain("Grupos");
  });
});
