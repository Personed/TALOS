import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type WhatsAppMessage, whatsappFileUrl, whatsappThumbUrl } from "@talos/client";
import { LOAD_WAIT_MS, loadOutcome } from "../../src/features/voice/playback-rules";
import {
  ALBUM_MIN,
  actionsOf,
  boxOf,
  newBelow,
  outgoingNote,
  outgoingOf,
  percentOf,
  quoteOf,
  rowsOf,
  SWIPE_REPLY,
  sizeText,
  swipeAt,
  VIDEO_AS_VIDEO_MAX_BYTES,
  viewerItems,
  viewerStart,
} from "../../src/features/whatsapp/media-rules";
import { fileShape, runSender } from "../../src/features/whatsapp/rules";
import { cancelUpload, retryUpload, startUpload, uploadsIn } from "../../src/features/whatsapp/uploads";

/** The phone's WhatsApp media and gestures (docs/adr/doug-0034-whatsapp-files.md, addendum 2026-11-21). */

const MB = 1024 * 1024;
let n = 0;
function message(over: Partial<WhatsAppMessage> = {}): WhatsAppMessage {
  n += 1;
  return {
    id: `m${n}`,
    chatId: "c",
    fromMe: false,
    senderName: "Ana",
    senderPhone: "5511999990000",
    kind: "text",
    body: "",
    replyToId: null,
    media: null,
    file: false,
    status: "received",
    sentByUserId: null,
    sentByAgentId: null,
    at: "2026-11-20T12:00:00Z",
    ...over,
  };
}
const photo = (at: string, over: Partial<WhatsAppMessage> = {}) =>
  message({ kind: "image", file: true, media: { mimeType: "image/jpeg", fileName: null, seconds: null }, at, ...over });

describe("a picked file goes as what it is", () => {
  test("an iPhone's video and photo keep their real type, so they go as a video and a photo", () => {
    const mov = outgoingOf({
      uri: "file:///a/IMG_0001.MOV",
      type: "video",
      mimeType: "video/quicktime",
      fileSize: 180 * MB,
      duration: 95_000,
    });
    expect(mov).toMatchObject({
      kind: "video",
      type: "video/quicktime",
      name: "IMG_0001.MOV",
      size: 180 * MB,
      seconds: 95,
    });
    const heic = outgoingOf({ uri: "file:///a/IMG_0002.HEIC", type: "image" });
    expect(heic).toMatchObject({ kind: "image", type: "image/heic" });
  });

  test("without a type or a name, what the picker said it is, and a name with the right ending", () => {
    expect(outgoingOf({ uri: "file:///cache/", type: "video" }, 2)).toMatchObject({
      kind: "video",
      type: "video/mp4",
      name: "video-3.mp4",
    });
    expect(outgoingOf({ uri: "file:///cache/x", type: "image" })).toMatchObject({ kind: "image", type: "image/jpeg" });
    expect(outgoingOf({ uri: "file:///d/nota.pdf", name: "nota.pdf", size: 10 })).toMatchObject({
      kind: "document",
      type: "application/pdf",
    });
  });

  test("the Document choice sends a photo or a video as a file", () => {
    expect(outgoingOf({ uri: "file:///a.mp4", mimeType: "video/mp4" }, 0, true).kind).toBe("document");
  });

  test("the preview says before sending what WhatsApp does with a big video, and refuses past 2 GB", () => {
    expect(outgoingNote({ kind: "video", size: 50 * MB })).toBeNull();
    expect(outgoingNote({ kind: "video", size: VIDEO_AS_VIDEO_MAX_BYTES + 1 })).toBe("as_document");
    expect(outgoingNote({ kind: "document", size: 3 * 1024 * MB })).toBe("too_large");
    expect(sizeText(184 * MB, "pt-BR")).toBe("184 MB");
    expect(sizeText(3.2 * 1024 * MB, "pt-BR")).toBe("3,2 GB");
  });
});

describe("the conversation's rows", () => {
  test("four or more photos from one person a moment apart are one album, oldest first, the caption on the latest", () => {
    const run = [
      photo("2026-11-20T12:00:04Z", { body: "a viagem" }),
      photo("2026-11-20T12:00:03Z"),
      photo("2026-11-20T12:00:02Z"),
      photo("2026-11-20T12:00:01Z"),
    ];
    const text = message({ body: "oi", at: "2026-11-20T11:00:00Z" });
    const rows = rowsOf([...run, text]);
    expect(rows.map((r) => r.type)).toEqual(["album", "one"]);
    const album = rows[0];
    expect(album?.type === "album" ? album.messages.map((m) => m.id) : []).toEqual(run.map((m) => m.id).reverse());
  });

  test("fewer than four, another sender, a caption in the middle or a gap stay single", () => {
    const three = [photo("2026-11-20T12:00:03Z"), photo("2026-11-20T12:00:02Z"), photo("2026-11-20T12:00:01Z")];
    expect(rowsOf(three).every((r) => r.type === "one")).toBe(true);
    expect(ALBUM_MIN).toBe(4);
    const mixed = [
      photo("2026-11-20T12:00:04Z"),
      photo("2026-11-20T12:00:03Z", { fromMe: true }),
      photo("2026-11-20T12:00:02Z"),
      photo("2026-11-20T12:00:01Z"),
    ];
    expect(rowsOf(mixed).every((r) => r.type === "one")).toBe(true);
    const gap = [
      photo("2026-11-20T13:00:00Z"),
      photo("2026-11-20T12:00:03Z"),
      photo("2026-11-20T12:00:02Z"),
      photo("2026-11-20T12:00:01Z"),
    ];
    expect(rowsOf(gap).every((r) => r.type === "one")).toBe(true);
  });

  test("an album is one sender's, as the conversation tells its senders", () => {
    const hidden = (name: string, at: string) => photo(at, { senderName: name, senderPhone: null });
    // Two group members whose numbers WhatsApp hides: their photos never stand as one album under one name.
    const two = [
      hidden("Davi", "2026-11-20T12:00:04Z"),
      hidden("Davi", "2026-11-20T12:00:03Z"),
      hidden("Carla", "2026-11-20T12:00:02Z"),
      hidden("Carla", "2026-11-20T12:00:01Z"),
    ];
    expect(rowsOf(two).every((r) => r.type === "one")).toBe(true);
    expect(rowsOf(two, (m) => runSender(m, true, null)).every((r) => r.type === "one")).toBe(true);
    // With one person every address is theirs.
    expect(rowsOf(two, (m) => runSender(m, false, null)).map((r) => r.type)).toEqual(["album"]);
    // An agent's photos and the reader's own are two senders': the album's name would speak for both.
    const ours = [
      photo("2026-11-20T12:00:04Z", { fromMe: true }),
      photo("2026-11-20T12:00:03Z", { fromMe: true }),
      photo("2026-11-20T12:00:02Z", { fromMe: true, sentByAgentId: "ada" }),
      photo("2026-11-20T12:00:01Z", { fromMe: true, sentByAgentId: "ada" }),
    ];
    expect(rowsOf(ours, (m) => runSender(m, false, "me")).every((r) => r.type === "one")).toBe(true);
    const mine = ours.map((m) => ({ ...m, sentByAgentId: null }));
    expect(rowsOf(mine, (m) => runSender(m, false, "me")).map((r) => r.type)).toEqual(["album"]);
  });

  test("the viewer swipes through photos and videos oldest first, nothing else", () => {
    const a = photo("2026-11-20T12:00:01Z");
    const v = message({ kind: "video", file: true, at: "2026-11-20T12:00:02Z" });
    const t = message({ body: "x" });
    expect(viewerItems([v, t, a]).map((m) => m.id)).toEqual([a.id, v.id]);
    // A photo or video sent as a document is one too; a PDF stays a file.
    const doc = (mimeType: string, at: string) =>
      message({ kind: "document", file: true, at, media: { mimeType, fileName: "IMG.X", seconds: null } });
    const mov = doc("video/quicktime", "2026-11-20T12:00:04Z");
    const jpg = doc("image/jpeg", "2026-11-20T12:00:03Z");
    const pdf = doc("application/pdf", "2026-11-20T12:00:05Z");
    expect(viewerItems([pdf, mov, jpg, v, a]).map((m) => m.id)).toEqual([a.id, v.id, jpg.id, mov.id]);
    expect([fileShape(jpg), fileShape(pdf), fileShape(doc("audio/mpeg", "2026-11-20T12:00:06Z"))]).toEqual([
      "picture",
      "row",
      "audio",
    ]);
  });

  test("the viewer opens on the tapped item, opened cold too: it waits, loads older pages, never lands on the first", () => {
    const items = [{ id: "a" }, { id: "b" }];
    const idle = { loading: false, hasOlder: false, fetchingOlder: false };
    expect(viewerStart(items, "b", idle)).toEqual({ at: 1 });
    expect(viewerStart([], "b", { ...idle, loading: true })).toBe("wait");
    expect(viewerStart(items, "z", { ...idle, hasOlder: true })).toBe("older");
    expect(viewerStart(items, "z", { ...idle, hasOlder: true, fetchingOlder: true })).toBe("wait");
    // Nowhere in the conversation (deleted meanwhile): the first, rather than nothing.
    expect(viewerStart(items, "z", idle)).toEqual({ at: 0 });
  });

  test("a picture's box follows its shape within bounds", () => {
    expect(boxOf({ width: 1080, height: 1920 }, 240)).toEqual({ width: 240, height: 340 });
    expect(boxOf({ width: 1920, height: 1080 }, 240)).toEqual({ width: 240, height: 135 });
    expect(boxOf(null, 240)).toEqual({ width: 240, height: 240 });
  });
});

describe("a long press and a swipe", () => {
  test("reply always; copy with words; forward with words or a file; delete only ours within two days", () => {
    const now = Date.parse("2026-11-21T12:00:00Z");
    expect(actionsOf(message({ body: "oi" }), now)).toEqual(["reply", "copy", "forward"]);
    expect(actionsOf(message({ fromMe: true, body: "oi", at: "2026-11-21T11:00:00Z" }), now)).toEqual([
      "reply",
      "copy",
      "forward",
      "delete",
    ]);
    expect(actionsOf(message({ fromMe: true, body: "oi", at: "2026-11-15T11:00:00Z" }), now)).not.toContain("delete");
    expect(
      actionsOf(message({ fromMe: true, body: "oi", at: "2026-11-21T11:00:00Z" }), now, { allowDelete: false }),
    ).toEqual(["reply", "copy", "forward"]);
    expect(actionsOf(photo("2026-11-21T11:00:00Z"), now)).toEqual(["reply", "forward"]);
    expect(actionsOf(message({ kind: "deleted" }), now)).toEqual([]);
    // Unsent/local optimistic bubbles disable reply, forward and delete (only copy when text exists).
    expect(
      actionsOf(message({ id: "local-1", fromMe: true, local: "pending", status: "sending", body: "oi" }), now),
    ).toEqual(["copy"]);
    expect(
      actionsOf(message({ id: "local-2", fromMe: true, local: "failed", status: "failed", body: "" }), now),
    ).toEqual([]);
  });

  test("the bubble follows the finger to the reply point, then slows", () => {
    expect(swipeAt(-20)).toBe(0);
    expect(swipeAt(30)).toBe(30);
    expect(swipeAt(SWIPE_REPLY + 40)).toBe(SWIPE_REPLY + 10);
  });

  test("a quote carries who and what", () => {
    expect(quoteOf(message({ body: "bom dia", fromMe: true }))).toMatchObject({ body: "bom dia", fromMe: true });
  });

  test("what came below while reading up is counted, never our own", () => {
    const seen = message();
    const newer = [message(), message({ fromMe: true }), message()];
    expect(newBelow([...newer, seen], seen.id)).toBe(2);
    expect(newBelow([...newer, seen], null)).toBe(0);
  });
});

describe("files on their way", () => {
  const file = outgoingOf({ uri: "file:///a/IMG.MOV", mimeType: "video/quicktime", fileSize: 180 * MB });
  const item = {
    accountId: "acc",
    chatId: "chat",
    file,
    caption: "",
    replyToId: null,
    asDocument: false,
    voice: false,
  };

  test("show with their progress, and leave the list once the server answered", async () => {
    let progress: ((share: number) => void) | null = null;
    let finish: (() => void) | null = null;
    const sentAs: unknown[] = [];
    startUpload(
      item,
      (_input, upload) => {
        progress = upload.onProgress;
        return new Promise((resolve) => {
          finish = () => resolve({ chatId: "chat", kind: "document", why: "too_large" });
        });
      },
      { onSent: (sent) => sentAs.push(sent) },
    );
    expect(uploadsIn("acc", "chat")).toHaveLength(1);
    (progress as unknown as (share: number) => void)(0.42);
    expect(uploadsIn("acc", "chat")[0]?.sent).toBe(0.42);
    // The same list while nothing changed: the screen doesn't redraw for nothing.
    expect(uploadsIn("acc", "chat")).toBe(uploadsIn("acc", "chat"));
    (finish as unknown as () => void)();
    await Bun.sleep(0);
    expect(uploadsIn("acc", "chat")).toHaveLength(0);
    expect(sentAs).toEqual([{ chatId: "chat", kind: "document", why: "too_large" }]);
  });

  test("the × stops it: the request is aborted and nothing stays", async () => {
    let signal: AbortSignal | null = null;
    const id = startUpload(item, (_input, upload) => {
      signal = upload.signal;
      return new Promise(() => {});
    });
    cancelUpload(id);
    expect((signal as unknown as AbortSignal).aborted).toBe(true);
    expect(uploadsIn("acc", "chat")).toHaveLength(0);
  });

  test("a failed one stays with Retry, and goes on the second try", async () => {
    let tries = 0;
    const id = startUpload(item, async () => {
      tries += 1;
      if (tries === 1) throw new Error("network");
      return { chatId: "chat", kind: "video" };
    });
    await Bun.sleep(0);
    expect(uploadsIn("acc", "chat")[0]?.state).toBe("failed");
    retryUpload(id);
    await Bun.sleep(0);
    expect(tries).toBe(2);
    expect(uploadsIn("acc", "chat")).toHaveLength(0);
  });

  test("a share is a whole percent, never 100 before the answer", () => {
    expect([percentOf(0.426), percentOf(1), percentOf(-1)]).toEqual([42, 99, 0]);
  });
});

describe("voice messages always play", () => {
  test("an iPhone gets the M4A the server makes of WhatsApp's Ogg Opus", () => {
    expect(whatsappFileUrl("o", "a", "m", "https://x.app", { as: "m4a" })).toBe(
      "https://x.app/api/app/organizations/o/whatsapp/accounts/a/messages/m/file?as=m4a",
    );
    const note = readFileSync(join(import.meta.dir, "../../src/features/whatsapp/VoiceNote.tsx"), "utf8");
    expect(note).toContain('{ as: "m4a" }');
    expect(whatsappThumbUrl("o", "a", "m")).toEndWith("/messages/m/thumb");
  });

  test("a seek waits for the load, a source that never loads fails with Retry, and a newer play wins", () => {
    expect(loadOutcome({ loaded: false, error: false, overtaken: false, waitedMs: 100 })).toBe("waiting");
    expect(loadOutcome({ loaded: true, error: false, overtaken: false, waitedMs: 100 })).toBe("loaded");
    expect(loadOutcome({ loaded: false, error: true, overtaken: false, waitedMs: 100 })).toBe("failed");
    expect(loadOutcome({ loaded: false, error: false, overtaken: false, waitedMs: LOAD_WAIT_MS })).toBe("failed");
    expect(loadOutcome({ loaded: true, error: false, overtaken: true, waitedMs: 0 })).toBe("overtaken");
  });

  test("the player keeps going with the screen locked", () => {
    const player = readFileSync(join(import.meta.dir, "../../src/features/voice/playback.ts"), "utf8");
    expect(player).toContain("shouldPlayInBackground: true");
  });
});

describe("TALOS's look, WhatsApp's behavior", () => {
  test("the conversation is the app's own: its stage, glass bubbles without tails, plain day lines, a glass field", () => {
    const screen = readFileSync(
      join(import.meta.dir, "../../src/features/whatsapp/WhatsAppConversationScreen.tsx"),
      "utf8",
    );
    expect(screen).toContain("<ChatBackdrop />");
    expect(screen).toContain("const glass = bubbleGlass(scheme, mine);");
    // A flat fill and its rim, no gradient per bubble (docs/adr/doug-0070-native-chrome.md).
    expect(screen).not.toContain("BubbleSheen");
    expect(screen).not.toMatch(/styles\.tail|WaWall|borderTopWidth: 9/);
    expect(screen).toContain('<Text variant="footnote" tone="faint" style={styles.day}>');
    // The recording strip is the app's: the live wave from the recorder's metering, its lock and glass buttons.
    expect(screen).toContain("<LiveWave levels={take.levels} />");
    expect(screen).toContain("<Glass liquid style={styles.pillGlass} />");
    const look = readFileSync(join(import.meta.dir, "../../src/features/whatsapp/look.tsx"), "utf8");
    expect(look).not.toContain("Pattern");
    // Pending/sending bubbles explicitly render the clock glyph instead of falling through to double-checks.
    expect(look).toContain('if (status === "sending") return <WaGlyph name="clock"');
    const words = readFileSync(join(import.meta.dir, "../../src/features/whatsapp/words.ts"), "utf8");
    expect(words).toContain('sending: "Sending"');
    expect(words).toContain('sending: "Enviando"');
    const list = readFileSync(join(import.meta.dir, "../../src/features/whatsapp/WhatsAppChatsScreen.tsx"), "utf8");
    expect(list).toContain("<Stage />");
  });

  test("no WhatsApp green, teal or blue in the WhatsApp screens' colors", () => {
    const look = readFileSync(join(import.meta.dir, "../../src/features/whatsapp/look.tsx"), "utf8");
    const palette = look.slice(look.indexOf("const DARK"), look.indexOf("/** The WhatsApp colors"));
    for (const theirs of ["#21C063", "#1DAA61", "#005C4B", "#D9FDD3", "#53BDEB", "#027EB5", "#0B141A", "#25D366"]) {
      expect(palette.toUpperCase()).not.toContain(theirs);
    }
  });
});
