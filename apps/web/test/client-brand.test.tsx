import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import { setClientProductName } from "@talos/i18n/brand";
import { Logo } from "@talos/ui";
import { act, cleanup, render } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

/**
 * A server deployed for one client (ADR doug-0032): the name it sets at boot stays while `me` and the instance are
 * still being read (no flash of the build's own), the color it sets paints the highlight, and the signature follows
 * the name on its own (`subscribeBrand`), wherever it is drawn.
 */

afterEach(() => {
  cleanup();
  setClientProductName(null);
  document.documentElement.style.removeProperty("--client-accent");
  document.documentElement.removeAttribute("data-client-accent");
});

const EXAMPLE = { name: "Padaria Aurora", accent: "#C2410C" };
const styled = () => document.documentElement.style.getPropertyValue("--client-accent");
const marked = () => document.documentElement.hasAttribute("data-client-accent");
/** The product's name on top of the sidebar: the brand block's first line ("TALOS" over the workspace's name). */
const productLine = () => document.querySelector(".sidebar .vd-wspill .vd-wspill__text b")?.textContent ?? "";

describe("a client's name and color in the web app (ADR doug-0032)", () => {
  test("the name the boot set is not cleared before the answers arrive, and arrives with the color", async () => {
    const api = createFakeApi(seedState());
    // main.tsx sets the name at boot, from `/api/instance`; here it is the same call, before the first render.
    setClientProductName("Padaria Aurora");
    // The render's `useClientLook` reads `me` and the instance; the instance is the one that names a client here.
    const instance = await api.system.instance();
    await renderApp(`/org/${ORG_ID}/team`, {
      api: { ...api, system: { ...api.system, instance: async () => ({ ...instance, client: EXAMPLE }) } },
    });
    // The color reached the page's own highlight variable, and is marked as a client's, so a part of the page that
    // themes itself reads it too (doug.css).
    expect(styled()).toBe(EXAMPLE.accent);
    expect(marked()).toBe(true);
    // And the name reads as the client's, not the build's: the product's name over the workspace's on top of the
    // sidebar (docs/adr/doug-0055-redesign-vidro.md, the workspace switcher).
    expect(productLine()).toStartWith(EXAMPLE.name);
    expect(productLine()).not.toContain("TALOS");
  });

  test("a server with no client paints no color and keeps the build's name", async () => {
    const api = createFakeApi(seedState());
    await renderApp(`/org/${ORG_ID}/team`, { api });
    expect(styled()).toBe("");
    // No mark: a nested `[data-theme]` keeps the green of its own theme (doug.css).
    expect(marked()).toBe(false);
    expect(productLine()).toStartWith("TALOS");
  });
});

describe("the signature's markup (ADR doug-0032)", () => {
  test("with no client it is the identity's own: <b>TALOS</b>, not a name split at a space", () => {
    const { container } = render(<Logo />);
    expect(container.querySelector(".ac-logo__word")?.innerHTML).toBe("<b>TALOS</b>");
  });

  test("a client's name splits at its first space, the first word 800", () => {
    setClientProductName("Padaria Aurora");
    const { container } = render(<Logo />);
    expect(container.querySelector(".ac-logo__word")?.innerHTML).toBe("<b>Padaria</b> Aurora");
  });
});

describe("the signature follows the name (subscribeBrand)", () => {
  test("a Logo on screen redraws when the client's name arrives after it", async () => {
    const { getByRole } = render(<Logo />);
    expect(getByRole("img").getAttribute("aria-label")).toBe("TALOS");
    await act(async () => {
      setClientProductName("Café Sol");
      await settle();
    });
    expect(getByRole("img").getAttribute("aria-label")).toBe("Café Sol");
    // And back to the build's name, when the answers say there is no client.
    await act(async () => {
      setClientProductName(null);
      await settle();
    });
    expect(getByRole("img").getAttribute("aria-label")).toBe("TALOS");
  });
});
