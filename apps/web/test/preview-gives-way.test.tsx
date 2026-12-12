import { afterEach, describe, expect, jest, test } from "bun:test";
import { setupDom } from "@talos/ui/testing/dom";

setupDom();

import { GROUP_MARK } from "@talos/client/lib/group-faces";
import { PREVIEW_WAIT_MS, usePreviewGivesWay } from "@talos/client/lib/preview-wait";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { ATLAS_ID, createFakeApi, ENG_ID, GENERAL_ID, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/*
 * A file's card whose preview fails or keeps loading gives way to the file's row, which opens the file (an iPhone QA of
 * 6 December 2026: a PDF card read "Carregando" for minutes and a tap did nothing), and a group shows its photo or the
 * "#", never one person's initial (#general read "B", Bia's).
 */

afterEach(() => {
  jest.useRealTimers();
  cleanup();
});

const wait = (ms: number) => act(() => void jest.advanceTimersByTime(ms));

function Probe({
  ms,
  id,
  initial = { waiting: true, failed: false },
}: {
  ms?: number;
  id?: string;
  initial?: { waiting: boolean; failed: boolean };
}) {
  const [state, setState] = useState(initial);
  const gaveWay = usePreviewGivesWay(state.waiting, state.failed, ms, id);
  return (
    <div>
      <output>{gaveWay ? "row" : "preview"}</output>
      <button type="button" onClick={() => setState({ waiting: false, failed: false })}>
        came
      </button>
      <button type="button" onClick={() => setState({ waiting: true, failed: true })}>
        fail
      </button>
    </div>
  );
}

describe("usePreviewGivesWay", () => {
  test("still waiting past its time: the row, and it stays the row when the preview comes late", async () => {
    jest.useFakeTimers();
    const r = render(<Probe />);
    const shown = () => r.container.querySelector("output")?.textContent;
    expect(shown()).toBe("preview");
    await wait(PREVIEW_WAIT_MS - 1);
    expect(shown()).toBe("preview");
    await wait(1);
    expect(shown()).toBe("row");
    await act(async () => fireEvent.click(r.getByText("came")));
    expect(shown()).toBe("row");
  });

  test("a list that draws the row again keeps counting from the first wait (by the file's key)", async () => {
    jest.useFakeTimers();
    const first = render(<Probe id="tile:f1" />);
    await wait(PREVIEW_WAIT_MS - 2000);
    first.unmount();
    const again = render(<Probe id="tile:f1" />);
    expect(again.container.querySelector("output")?.textContent).toBe("preview");
    await wait(2000);
    expect(again.container.querySelector("output")?.textContent).toBe("row");
    again.unmount();
    // Drawn again after its time: the row from its first frame.
    const late = render(<Probe id="tile:f1" />);
    expect(late.container.querySelector("output")?.textContent).toBe("row");
  });

  test("a failure gives way at once; a preview that came never does", async () => {
    jest.useFakeTimers();
    const r = render(<Probe />);
    const shown = () => r.container.querySelector("output")?.textContent;
    await act(async () => fireEvent.click(r.getByText("fail")));
    expect(shown()).toBe("row");
    cleanup();
    const done = render(<Probe initial={{ waiting: false, failed: false }} />);
    await wait(PREVIEW_WAIT_MS * 3);
    expect(done.container.querySelector("output")?.textContent).toBe("preview");
  });
});

describe("a file's card in the chat", () => {
  test("its details never come: clickable at once, then the file's tile with its extension", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    // The server stalls on this file's details (the QA server under load).
    const get = api.artifacts.get.bind(api.artifacts);
    api.artifacts.get = ((orgId: string, id: string, version?: number) =>
      id === "a-stalled" ? new Promise(() => {}) : get(orgId, id, version)) as typeof api.artifacts.get;
    state.messages.push({
      id: "m-stalled",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "agent", id: ATLAS_ID },
      body: "O relatório.",
      mentionedAgentIds: [],
      agentRunId: "r-stalled",
      meta: { artifacts: [{ id: "a-stalled", version: 1, title: "relatorio-qa.pdf" }] },
      createdAt: new Date().toISOString(),
    });
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(8);
    const open = screen().getByRole("button", { name: "Abrir relatorio-qa.pdf" });
    const tile = open.closest(".artifact-tile") as HTMLElement;
    expect(tile.getAttribute("aria-busy")).toBe("true");
    // The app's own timers run for real here: the card's wait is waited out.
    await act(() => new Promise((r) => setTimeout(r, PREVIEW_WAIT_MS + 100)));
    expect(tile.getAttribute("aria-busy")).toBe("false");
    expect(tile.dataset.gaveWay).toBe("true");
    expect(tile.classList.contains("artifact-tile--loading")).toBe(false);
    expect(tile.querySelector(".artifact-tile__meta")?.textContent).toBe("PDF");
    expect(tile.querySelector(".artifact-tile__type")?.textContent).toBe("PDF");
    // Still the same button, which opens the viewer.
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Abrir relatorio-qa.pdf" })));
    await settle(2);
    expect(screen().getByRole("dialog")).toBeTruthy();
  }, 20_000);
});

describe("a group's face", () => {
  test("#general with one other person shows the '#', never that person's initial", async () => {
    await renderApp(`/org/${ORG_ID}/team`, { api: createFakeApi(withChatPrefs(seedState(), {})) });
    await settle(8);
    const row = document.querySelector(`.lab-side__row[href$="/c/${GENERAL_ID}"]`) as HTMLElement;
    expect(row).toBeTruthy();
    const face = row.querySelector(".lab-side__group-face") as HTMLElement;
    expect(face.querySelector(".ac-avatar__initials")?.textContent).toBe(GROUP_MARK);
  });
});
