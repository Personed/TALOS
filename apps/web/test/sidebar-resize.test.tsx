import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { DESKTOP_QUERY } from "@/components/NavDrawer";
import {
  clampWidth,
  dragTo,
  keyTo,
  loadSidebarWidths,
  parseWidth,
  setChosenWidth,
  widthLimits,
} from "@/lib/sidebar-width";
import { ADA_ID, createFakeApi, LODI_ID, ORG_ID, seedDm, seedState, withChatPrefs, withRightHand } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/*
 * The sidebar's width by its edge, and its rail of faces (the owner, 28 November 2026): the limits and the snap to the
 * rail, kept per device; on screen, the edge between the sidebar and the page and the conversations collapsed.
 */

const LAB_KEY = "agentes.sidebar.width.lab";

let media: { mockRestore: () => void } | null = null;
/** A desktop window with a mouse: only these queries match. */
const desktopWithMouse = () => {
  const on = new Set([DESKTOP_QUERY, "(hover: hover) and (pointer: fine)"]);
  media = spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches: on.has(q),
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
  loadSidebarWidths();
});

describe("the limits", () => {
  const lab = widthLimits("lab", 1280);
  test("the lab's list from 240 to 480 at 1280, 300 by default; never more than 40% of a narrower window", () => {
    expect(lab).toEqual({ min: 240, def: 300, max: 480, rail: 68 });
    expect(widthLimits("lab", 1000).max).toBe(400);
    // A window so narrow that 40% is under the narrowest list: the narrowest list still.
    expect(widthLimits("lab", 500).max).toBe(240);
    // The full sidebar only grows from its 272.
    expect(widthLimits("classic", 1280)).toEqual({ min: 272, def: 272, max: 480, rail: 68 });
  });
  test("a width is clamped and whole", () => {
    expect(clampWidth(100, lab)).toBe(240);
    expect(clampWidth(999, lab)).toBe(480);
    expect(clampWidth(321.6, lab)).toBe(322);
    expect(clampWidth(Number.NaN, lab)).toBe(300);
  });
  test("a drag nearer the rail than the narrowest list snaps to the rail", () => {
    // Halfway between the rail (68) and the narrowest list (240) is 154.
    expect(dragTo(153, lab)).toEqual({ width: 240, rail: true });
    expect(dragTo(154, lab)).toEqual({ width: 240, rail: false });
    expect(dragTo(200, lab)).toEqual({ width: 240, rail: false });
    expect(dragTo(350, lab)).toEqual({ width: 350, rail: false });
    expect(dragTo(900, lab)).toEqual({ width: 480, rail: false });
  });
  test("the keys: arrows by 16 (64 with Shift), past the narrowest to the rail and back; Home and End", () => {
    const open = (width: number) => ({ width, rail: false });
    expect(keyTo("ArrowRight", false, open(300), lab)).toEqual(open(316));
    expect(keyTo("ArrowRight", true, open(300), lab)).toEqual(open(364));
    expect(keyTo("ArrowLeft", false, open(250), lab)).toEqual(open(240));
    expect(keyTo("ArrowLeft", false, open(240), lab)).toEqual({ width: 240, rail: true });
    expect(keyTo("ArrowLeft", false, { width: 240, rail: true }, lab)).toBeNull();
    expect(keyTo("ArrowRight", false, { width: 300, rail: true }, lab)).toEqual(open(240));
    expect(keyTo("Home", false, open(400), lab)).toEqual(open(240));
    expect(keyTo("End", false, open(300), lab)).toEqual(open(480));
    expect(keyTo("a", false, open(300), lab)).toBeNull();
  });
  test("kept per device: a stored width read back, anything else ignored", () => {
    expect(parseWidth("320")).toBe(320);
    expect(parseWidth(null)).toBeNull();
    expect(parseWidth("wide")).toBeNull();
    expect(parseWidth("-5")).toBeNull();
    setChosenWidth("lab", 333);
    expect(localStorage.getItem(LAB_KEY)).toBe("333");
    setChosenWidth("lab", null);
    expect(localStorage.getItem(LAB_KEY)).toBeNull();
  });
});

const open = async (state = withChatPrefs(withRightHand(seedState()), {})) => {
  await renderApp(`/org/${ORG_ID}/team`, { api: createFakeApi(state) });
  await settle(8);
};
const edge = () => screen().getByRole("separator", { name: "Redimensionar barra lateral" });
const side = () => screen().getByRole("navigation", { name: "Navegação do workspace" });
const shellWidth = () => (document.querySelector(".shell") as HTMLElement).style.getPropertyValue("--side-w");
const key = async (k: string, init: Record<string, unknown> = {}) =>
  act(async () => {
    fireEvent.keyDown(edge(), { key: k, ...init });
  });

describe("the edge", () => {
  test("a separator between the sidebar and the page; the keys set the width, kept, and go to the rail and back", async () => {
    desktopWithMouse();
    await open();
    const e = edge();
    expect(e.getAttribute("aria-orientation")).toBe("vertical");
    expect(e.getAttribute("aria-valuenow")).toBe("300");
    expect(e.getAttribute("aria-valuemin")).toBe("68");
    expect(e.tabIndex).toBe(0);
    expect(shellWidth()).toBe("300px");

    await key("ArrowRight");
    expect(edge().getAttribute("aria-valuenow")).toBe("316");
    expect(shellWidth()).toBe("316px");
    expect(localStorage.getItem(LAB_KEY)).toBe("316");

    await key("Home");
    expect(edge().getAttribute("aria-valuenow")).toBe("240");
    await key("ArrowLeft");
    // Narrower than the narrowest list: the rail of faces.
    expect(side().classList.contains("lab-side--rail")).toBe(true);
    expect(edge().getAttribute("aria-valuenow")).toBe("68");
    await key("ArrowRight");
    expect(side().classList.contains("lab-side--rail")).toBe(false);
    expect(edge().getAttribute("aria-valuenow")).toBe("240");

    // A double click: the default again, forgotten.
    await act(async () => {
      fireEvent.doubleClick(edge());
    });
    expect(edge().getAttribute("aria-valuenow")).toBe("300");
    expect(localStorage.getItem(LAB_KEY)).toBeNull();
  });

  test("a width kept from before opens the sidebar at it", async () => {
    desktopWithMouse();
    localStorage.setItem(LAB_KEY, "360");
    loadSidebarWidths();
    await open();
    expect(edge().getAttribute("aria-valuenow")).toBe("360");
    expect(shellWidth()).toBe("360px");
  });

  test("a touch screen has no edge", async () => {
    media = spyOn(window, "matchMedia").mockImplementation(
      (q: string) =>
        ({
          matches: q === DESKTOP_QUERY,
          media: q,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    await open();
    expect(screen().queryByRole("separator")).toBeNull();
  });
});

describe("the rail of faces", () => {
  test("the toggle collapses the conversations to their faces, the Doug first; what is unread says its count", async () => {
    desktopWithMouse();
    const state = withChatPrefs(withRightHand(seedState()), {});
    seedDm(state, { type: "agent", id: ADA_ID }, { unread: 2 });
    await open(state);
    await act(async () => {
      fireEvent.click(within(side()).getByRole("button", { name: "Minimizar barra lateral" }));
    });
    const rail = side();
    expect(rail.classList.contains("lab-side--rail")).toBe(true);
    // No search, no tabs, no face of the person nor settings: the faces, the toggle and "+".
    expect(within(rail).queryByRole("searchbox")).toBeNull();
    expect(within(rail).queryByRole("tab")).toBeNull();
    const faces = [...rail.querySelectorAll<HTMLAnchorElement>(".lab-side__rail-face")];
    expect(faces[0]?.getAttribute("href")).toEndWith(`/dm/agent/${LODI_ID}`);
    // What is unread right after the Doug, its count on the face and in its name.
    expect(faces[1]?.getAttribute("href")).toEndWith(`/dm/agent/${ADA_ID}`);
    expect(faces[1]?.getAttribute("aria-label")).toMatch(/ · 2$/);
    expect(faces[1]?.querySelector(".lab-side__face-count")?.textContent).toBe("2");
    expect(within(rail).getByRole("button", { name: "Novo" })).toBeTruthy();

    // The arrows move between the faces.
    faces[0]?.focus();
    await act(async () => {
      fireEvent.keyDown(faces[0] as HTMLElement, { key: "ArrowDown" });
    });
    expect(document.activeElement).toBe(faces[1] as HTMLElement);

    // Remembered, and the toggle opens it again.
    expect(localStorage.getItem("agentes.sidebar.collapsed")).toBe("1");
    await act(async () => {
      fireEvent.click(within(side()).getByRole("button", { name: "Expandir barra lateral" }));
    });
    expect(side().classList.contains("lab-side--rail")).toBe(false);
  });
});
