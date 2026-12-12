import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import { compactCredits } from "@talos/client";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { walletView, withWallet } from "./fakes/wallet";
import { renderApp, screen, settle } from "./render";

/*
 * Doug Wallet's balance on the rail (the owner's marked screenshot, 4 December 2026): right above the bottom pill and
 * outside it, a coin and a short number, the whole one in its labels; a click opens the wallet.
 */

afterEach(() => cleanup());

const lab = (wallet: "direct" | "relay" | null = "direct") => withChatPrefs(seedState({ authConfig: { wallet } }), {});
/** The language's own spaces (a no-break one in "1,2 mi") as plain ones. */
const plain = (s: string | null | undefined) => (s ?? "").replace(/\s/g, " ");
const balance = () => document.querySelector<HTMLAnchorElement>(".lab-rail-wallet");

describe("the balance on the rail", () => {
  test("a coin and the short number, above the pill and outside it, the whole number in its labels", async () => {
    const api = createFakeApi(lab());
    withWallet(api, walletView({ balance: 1_234_567 }));
    await renderApp(`/org/${ORG_ID}/team`, { api });
    await settle(8);
    const link = balance();
    expect(link).toBeTruthy();
    expect(link?.querySelector(".lab-rail-wallet__coin")).toBeTruthy();
    expect(plain(link?.querySelector(".lab-rail-wallet__count")?.textContent)).toBe("1,2 mi");
    expect(link?.getAttribute("aria-label")).toBe("Doug Wallet · 1.234.567 créditos");
    expect(link?.dataset.railLabel).toBe("Doug Wallet · 1.234.567 créditos");
    // Outside the pill, right before it.
    expect(link?.closest(".lab-rail__end")).toBeNull();
    expect(link?.nextElementSibling?.classList.contains("lab-rail__end")).toBe(true);
    expect(link?.getAttribute("href")).toBe(`/org/${ORG_ID}/wallet`);
  });

  test("0 shows: on a server with no credits yet it is the way in; a click opens the wallet", async () => {
    const api = createFakeApi(lab("relay"));
    withWallet(api, walletView({ balance: 0 }));
    const { router } = await renderApp(`/org/${ORG_ID}/team`, { api });
    await settle(8);
    expect(balance()?.querySelector(".lab-rail-wallet__count")?.textContent).toBe("0");
    await act(async () => fireEvent.click(balance() as HTMLElement));
    await settle(8);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/wallet`);
    expect(document.querySelector(".wallet-hero__number")?.textContent).toBe("0");
  });

  test("running low or out it says so, and takes who may add credits straight to the packs", async () => {
    const api = createFakeApi(lab());
    withWallet(api, walletView({ balance: 32, canTopUp: true }));
    await renderApp(`/org/${ORG_ID}/team`, { api });
    await settle(8);
    expect(balance()?.dataset.alert).toBe("low");
    expect(balance()?.getAttribute("aria-label")).toBe(
      "Doug Wallet · 32 créditos · Os créditos estão acabando · Recarregar",
    );
    expect(balance()?.getAttribute("href")).toBe(`/org/${ORG_ID}/wallet?add=1`);
    cleanup();
    const reader = createFakeApi(lab());
    withWallet(reader, walletView({ balance: 0, canTopUp: false }));
    await renderApp(`/org/${ORG_ID}/team`, { api: reader });
    await settle(8);
    expect(balance()?.dataset.alert).toBe("empty");
    expect(balance()?.getAttribute("aria-label")).toBe("Doug Wallet · 0 créditos · Os créditos acabaram");
    expect(balance()?.getAttribute("href")).toBe(`/org/${ORG_ID}/wallet`);
    cleanup();
    const plenty = createFakeApi(lab());
    withWallet(plenty, walletView({ balance: 500 }));
    await renderApp(`/org/${ORG_ID}/team`, { api: plenty });
    await settle(8);
    expect(balance()?.dataset.alert).toBeUndefined();
  });

  test("nothing with no wallet, nor while the wallet didn't answer", async () => {
    const none = createFakeApi(lab(null));
    withWallet(none);
    await renderApp(`/org/${ORG_ID}/team`, { api: none });
    await settle(8);
    expect(balance()).toBeNull();
    cleanup();
    const quiet = createFakeApi(lab());
    withWallet(quiet, walletView({ available: false, balance: null }));
    await renderApp(`/org/${ORG_ID}/team`, { api: quiet });
    await settle(8);
    expect(balance()).toBeNull();
  });

  test("the usage card's credits are the wallet's, by its name", async () => {
    const api = createFakeApi(lab());
    withWallet(api, walletView({ balance: 24_380 }));
    await renderApp(`/org/${ORG_ID}/team`, { api });
    await settle(8);
    const usage = document.querySelector<HTMLElement>(".lab-usage-one");
    await act(async () => {
      fireEvent.pointerEnter(usage as HTMLElement, { pointerType: "mouse" });
      await new Promise((r) => setTimeout(r, 300));
    });
    await settle(4);
    const card = screen().getByRole("dialog", { name: "Uso das IAs" });
    const credits = card.querySelector(".lab-usage__credits");
    expect(credits?.getAttribute("aria-label")).toBe("Doug Wallet");
    expect(credits?.querySelector(".lab-usage__name")?.textContent).toBe("Doug Wallet");
    expect(credits?.querySelector(".lab-usage__value")?.textContent).toBe("24.380");
  });
});

test("the short number fits the rail at any balance, in the person's language", () => {
  expect(["0", "999", "1,2 mil", "24 mil", "1 mi", "100 mi"]).toEqual(
    [0, 999, 1234, 24_380, 1_000_000, 99_999_999].map((n) => plain(compactCredits(n, "pt-BR"))),
  );
  expect(compactCredits(24_380, "en")).toBe("24K");
  for (const n of [0, 7, 999, 1234, 9_999, 24_380, 123_456, 9_876_543, 999_999_999]) {
    for (const lang of ["pt-BR", "en"]) expect(compactCredits(n, lang).length).toBeLessThanOrEqual(7);
  }
});
