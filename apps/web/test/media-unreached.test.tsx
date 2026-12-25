import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import type { MediaApi, MediaGenerationView, MediaModel } from "@talos/client";
import { ApiError } from "@talos/client";
import { ptBR } from "@talos/i18n";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

const video: MediaModel = {
  id: "talos-wan",
  kind: "video",
  label: "Wan 2.1",
  description: "",
  qualities: ["432p"],
  defaultQuality: "432p",
  aspects: ["16:9"],
  audio: "none",
  durations: { min: 2, max: 4, fixed: [2, 4], default: 2 },
  modesByQuality: { "432p": ["text_to_video"] },
  prices: { "432p": 0 },
};
const saved: MediaGenerationView = {
  id: "saved",
  kind: "image",
  model: "talos-sd",
  prompt: "Farol",
  status: "succeeded",
  artifactId: "existing",
  credits: 0,
  options: { aspect: "1:1" },
  agentId: null,
  userId: "me",
  createdAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  error: null,
};
const overview = { local: true, balance: 0, models: [video], packs: [], canTopUp: false };

afterEach(() => cleanup());

const mediaPage = async (error: ApiError, recover = false) => {
  const api = createFakeApi(seedState({ authConfig: { wallet: null, zimMedia: false, mediaLibrary: true } }));
  let asked = 0;
  api.media = {
    ...(api.media as MediaApi),
    generations: async () => (recover ? [saved] : []),
    overview: async () => {
      asked++;
      if (recover && asked > 1) return overview;
      throw error;
    },
  };
  await renderApp(`/org/${ORG_ID}/media`, { api });
  await settle(8);
  return { asked: () => asked };
};
const page = () => document.querySelector(".media-page")?.textContent ?? "";

describe("the Mídia page without media", () => {
  test("a legacy unavailable relay never asks the person to open an external port", async () => {
    const { asked } = await mediaPage(
      new ApiError(404, "media.off", "This server couldn't reach TALOS's wallet relay", { reason: "unreached" }),
    );
    expect(page()).toContain(ptBR.mediaGen.unreached.title);
    expect(page()).not.toContain("talos.app");
    expect(page()).not.toContain("443");
    expect(page()).not.toContain(ptBR.mediaGen.off.title);
    const before = asked();
    await act(async () => fireEvent.click(screen().getByRole("button", { name: ptBR.common.retry })));
    await settle(4);
    expect(asked()).toBeGreaterThan(before);
  });

  test("a server with no media still says it isn't set up", async () => {
    await mediaPage(new ApiError(404, "media.off", "This server has no media generation"));
    expect(page()).toContain(ptBR.mediaGen.off.title);
    expect(page()).not.toContain(ptBR.mediaGen.unreached.title);
  });
});

test("an offline worker keeps the gallery, then recovers with just video and no wallet", async () => {
  await mediaPage(new ApiError(502, "media.local_unavailable", "offline"), true);
  expect(page()).toContain(ptBR.mediaGen.unreached.title);
  expect(document.querySelector(".media-gallery .media-tile--ready")).toBeTruthy();
  await act(async () => fireEvent.click(screen().getByRole("button", { name: ptBR.common.retry })));
  await settle(8);
  expect(page()).toContain("Wan 2.1");
  expect(page()).not.toContain("crédito");
  expect(document.querySelector(".media-wallet")).toBeNull();
  expect(document.querySelector(".media-form")?.textContent).toContain(ptBR.mediaGen.generate);
  expect(document.querySelector(".media-form")?.textContent).not.toContain(ptBR.mediaGen.image);
});

test("a local image can be requested from text without calling the quote or reference routes", async () => {
  const api = createFakeApi(seedState({ authConfig: { mediaLibrary: true, zimMedia: false, wallet: null } }));
  const requests: unknown[] = [];
  const image: MediaModel = {
    id: "talos-sd",
    kind: "image",
    label: "Stable Diffusion",
    description: "",
    defaultQuality: "512px",
    qualities: ["512px"],
    maxRefs: 0,
    aspects: ["1:1", "16:9", "9:16"],
    prices: { "512px": 0 },
  };
  api.media = {
    ...(api.media as MediaApi),
    overview: async () => ({ ...overview, models: [image, video] }),
    generations: async () => [],
    generate: async (_, ask) => {
      requests.push(ask);
      return { balance: 0, generation: saved };
    },
  };
  await renderApp(`/org/${ORG_ID}/media`, { api });
  await settle(8);
  expect(document.querySelector(".media-form")?.textContent).toContain("Stable Diffusion");
  expect(page()).not.toContain("crédito");
  const prompt = document.querySelector(".media-form textarea");
  if (!prompt) throw new Error("Missing prompt");
  await act(async () => fireEvent.change(prompt, { target: { value: "Farol" } }));
  await act(async () => fireEvent.click(screen().getByRole("button", { name: ptBR.mediaGen.generate })));
  await settle(6);
  expect(requests).toMatchObject([{ model: "talos-sd", prompt: "Farol", aspect: "1:1", quality: "512px" }]);
});

test("a running worker without installed models only offers the library", async () => {
  const api = createFakeApi(seedState({ authConfig: { mediaLibrary: true, zimMedia: false } }));
  api.media = {
    ...(api.media as MediaApi),
    overview: async () => ({ ...overview, models: [] }),
    generations: async () => [saved],
  };
  await renderApp(`/org/${ORG_ID}/media`, { api });
  await settle(8);
  expect(page()).toContain(ptBR.mediaGen.off.title);
  expect(document.querySelector(".media-form")).toBeNull();
  expect(document.querySelector(".media-gallery .media-tile--ready")).toBeTruthy();
});
