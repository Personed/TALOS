import { isLocalWhatsAppMessage, type WhatsAppMessage, type WhatsAppQuote } from "@talos/client";
import { mediaKindOf } from "@talos/client/lib/whatsapp-media-kind";
import { whatsappSender } from "@talos/client/lib/whatsapp-runs";
import type { WhatsAppWords } from "./words";

/*
 * The conversation's media and gestures as WhatsApp's own app has them, pure so they are unit-tested
 * (docs/adr/doug-0034-whatsapp-files.md, addendum 2026-11-21): what a picked file goes as, albums, the viewer's order,
 * a picture's box, the long press's choices, and how many new messages wait below.
 */

/** WhatsApp's own limit for a file (as a document): what the server takes. */
export const SEND_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** The largest video WhatsApp sends as a video; past it the server sends it as a document, and the preview says so. */
export const VIDEO_AS_VIDEO_MAX_BYTES = 100 * 1024 * 1024;
/** How many photos and videos one pick may take, as WhatsApp's picker. */
export const PICK_MAX = 30;

/** What the phone's pickers hand over for one file (`expo-image-picker`'s asset, `expo-document-picker`'s). */
export interface PickedAsset {
  uri: string;
  fileName?: string | null;
  name?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  size?: number | null;
  /** The image picker's own word for it. */
  type?: string | null;
  /** A video's length, in milliseconds (the image picker's). */
  duration?: number | null;
  width?: number | null;
  height?: number | null;
}

/** One file ready to go: its address on the phone, the name and type the server reads, its size, and its kind. */
export interface OutgoingFile {
  uri: string;
  name: string;
  type: string;
  size: number | null;
  kind: "image" | "video" | "audio" | "document";
  /** A video's length in seconds; null: unknown. */
  seconds: number | null;
  width: number | null;
  height: number | null;
}

const BY_EXTENSION: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  gif: "image/gif",
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
  "3gp": "video/3gpp",
  webm: "video/webm",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  aac: "audio/aac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  pdf: "application/pdf",
};
const EXTENSION_OF: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/heic": "heic",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
};

const extensionOf = (name: string) => /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toLowerCase() ?? "";

/**
 * A picked file as it is sent: its real type (the picker's, else the name's ending, else what the picker called it),
 * and a name with the right ending. The type decides how WhatsApp shows it (`kind`), so a photo goes as a photo and a
 * video as a video; `asDocument` (the Document choice) sends anything as a file.
 */
export function outgoingOf(asset: PickedAsset, index = 0, asDocument = false): OutgoingFile {
  const given = (asset.fileName ?? asset.name ?? "").trim() || (/[^/]+$/.exec(asset.uri)?.[0] ?? "");
  const pickedAs = asset.type === "video" || asset.type === "pairedVideo" ? "video" : asset.type ? "image" : null;
  const type =
    asset.mimeType?.split(";")[0]?.trim().toLowerCase() ||
    BY_EXTENSION[extensionOf(given)] ||
    (pickedAs === "video" ? "video/mp4" : pickedAs === "image" ? "image/jpeg" : "application/octet-stream");
  const base =
    pickedAs === "video" || type.startsWith("video/") ? "video" : type.startsWith("image/") ? "photo" : "file";
  const name = given || `${base}-${index + 1}.${EXTENSION_OF[type] ?? type.split("/")[1] ?? "bin"}`;
  const kind = asDocument
    ? "document"
    : type.startsWith("image/")
      ? "image"
      : type.startsWith("video/")
        ? "video"
        : type.startsWith("audio/")
          ? "audio"
          : "document";
  return {
    uri: asset.uri,
    name,
    type,
    size: asset.fileSize ?? asset.size ?? null,
    kind,
    seconds: asset.duration ? Math.round(asset.duration / 1000) : null,
    width: asset.width ?? null,
    height: asset.height ?? null,
  };
}

/** What the preview says before sending: past WhatsApp's own limit; a video WhatsApp sends only as a document. */
export function outgoingNote(file: Pick<OutgoingFile, "kind" | "size">): "too_large" | "as_document" | null {
  const size = file.size ?? 0;
  if (size > SEND_MAX_BYTES) return "too_large";
  if (file.kind === "video" && size > VIDEO_AS_VIDEO_MAX_BYTES) return "as_document";
  return null;
}

/** "184 MB", "3,2 GB": a file's size in the person's numbers. */
export function sizeText(bytes: number | null | undefined, locale = "pt-BR"): string {
  const b = Math.max(0, bytes ?? 0);
  const format = (n: number, digits: number) =>
    new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(n);
  if (b >= 1024 ** 3) return `${format(b / 1024 ** 3, 1)} GB`;
  if (b >= 1024 ** 2) return `${format(b / 1024 ** 2, b >= 10 * 1024 ** 2 ? 0 : 1)} MB`;
  if (b >= 1024) return `${format(b / 1024, 0)} KB`;
  return `${b} B`;
}

/** A row of the conversation: one message, or an album of photos and videos sent together. */
export type ChatRow =
  | { type: "one"; id: string; message: WhatsAppMessage }
  | { type: "album"; id: string; messages: WhatsAppMessage[] };

/** Photos and videos this close together, from the same person, make an album (WhatsApp's own grouping). */
export const ALBUM_GAP_MS = 2 * 60_000;
/** WhatsApp groups four or more. */
export const ALBUM_MIN = 4;

/** A photo or video, sent as one or as a document (`mediaKindOf`). */
const pictureOrVideo = (m: WhatsAppMessage) => mediaKindOf(m) === "image" || mediaKindOf(m) === "video";
const albumable = (m: WhatsAppMessage) => pictureOrVideo(m) && m.file && !m.quote;

/**
 * The conversation's rows, the latest first (the inverted list's order): runs of four or more photos and videos from
 * the same person a moment apart become one album; only the latest of a run may carry a caption, under the grid.
 * An album's messages are oldest first, as the grid reads.
 *
 * `senderOf`: who a message is from, as the conversation tells its runs (`runSender`), so an album is one sender's
 * and stands under one name. Left out, every name and number is a sender, as a group reads them.
 */
export function rowsOf(
  messages: readonly WhatsAppMessage[],
  senderOf: (message: WhatsAppMessage) => string = (m) => whatsappSender(m, true),
): ChatRow[] {
  const sameSender = (a: WhatsAppMessage, b: WhatsAppMessage) => senderOf(a) === senderOf(b);
  const rows: ChatRow[] = [];
  let i = 0;
  while (i < messages.length) {
    const first = messages[i] as WhatsAppMessage;
    if (!albumable(first)) {
      rows.push({ type: "one", id: first.id, message: first });
      i += 1;
      continue;
    }
    // The run goes back in time from the latest: every older one without a caption.
    let j = i + 1;
    while (j < messages.length) {
      const older = messages[j] as WhatsAppMessage;
      const newer = messages[j - 1] as WhatsAppMessage;
      const gap = new Date(newer.at).getTime() - new Date(older.at).getTime();
      if (!albumable(older) || older.body || !sameSender(older, first) || gap > ALBUM_GAP_MS) break;
      j += 1;
    }
    if (j - i >= ALBUM_MIN) {
      const run = messages.slice(i, j).reverse();
      rows.push({ type: "album", id: `album:${first.id}`, messages: run });
      i = j;
    } else {
      rows.push({ type: "one", id: first.id, message: first });
      i += 1;
    }
  }
  return rows;
}

/** The newest message of a row: what its time, ticks and day read. */
export const rowMessage = (row: ChatRow): WhatsAppMessage =>
  row.type === "one" ? row.message : (row.messages.at(-1) as WhatsAppMessage);

/** The photos and videos the viewer swipes through, oldest first, from messages loaded latest first. */
export function viewerItems(messages: readonly WhatsAppMessage[]): WhatsAppMessage[] {
  return messages.filter((m) => pictureOrVideo(m) && m.file).reverse();
}

/**
 * Where the viewer opens, so it is always on the tapped photo or video, opened cold too (from a notification, with
 * nothing loaded yet, or a message from an older page): `wait` while the messages load, `older` to load the next page
 * when the item isn't in what's loaded, else the place to open on (the first when it was never found).
 */
export function viewerStart(
  items: readonly Pick<WhatsAppMessage, "id">[],
  messageId: string,
  state: { loading: boolean; hasOlder: boolean; fetchingOlder: boolean },
): { at: number } | "wait" | "older" {
  const found = items.findIndex((m) => m.id === messageId);
  if (found >= 0) return { at: found };
  if (state.loading || state.fetchingOlder) return "wait";
  if (state.hasOlder) return "older";
  return { at: 0 };
}

/**
 * A photo's or a video's box in a bubble: `width` wide, as tall as its own shape says within `minH` and `maxH`
 * (unknown: square).
 */
export function boxOf(
  size: { width: number; height: number } | null | undefined,
  width: number,
  minH = 120,
  maxH = 340,
): { width: number; height: number } {
  const ratio = size && size.width > 0 && size.height > 0 ? size.width / size.height : 1;
  return { width, height: Math.round(Math.min(maxH, Math.max(minH, width / ratio))) };
}

/** What a quoted message says in a bubble or above the field: its words, else its kind. */
export function quoteText(quote: Pick<WhatsAppQuote, "kind" | "body">, w: WhatsAppWords): string {
  if (quote.body) return quote.body;
  const kind = quote.kind in w.kind ? (quote.kind as keyof WhatsAppWords["kind"]) : "other";
  return w.kind[kind];
}

/** A message as the field's reply bar and a bubble quote it. */
export function quoteOf(m: WhatsAppMessage): WhatsAppQuote {
  return {
    id: m.id,
    fromMe: m.fromMe,
    senderName: m.senderName,
    senderPhone: m.senderPhone,
    kind: m.kind,
    body: m.body.slice(0, 300),
  };
}

/** How long WhatsApp deletes a message for everyone. */
export const DELETE_WINDOW_MS = 2 * 24 * 60 * 60_000;

/** What a long press offers on a message, in WhatsApp's order. */
export type MessageAction = "reply" | "copy" | "forward" | "delete";

export function actionsOf(m: WhatsAppMessage, now = Date.now(), options?: { allowDelete?: boolean }): MessageAction[] {
  if (m.kind === "deleted") return [];
  // Unsent/local bubbles have no server UUID yet: only copying their words is safe.
  if (isLocalWhatsAppMessage(m)) return m.body ? ["copy"] : [];
  const actions: MessageAction[] = ["reply"];
  if (m.body) actions.push("copy");
  if (m.body || m.file) actions.push("forward");
  if (options?.allowDelete !== false && m.fromMe && now - new Date(m.at).getTime() < DELETE_WINDOW_MS) {
    actions.push("delete");
  }
  return actions;
}

/** The reactions a long press offers first, as WhatsApp's row. */
export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"] as const;

/**
 * How many messages came below while the person read further up: the ones newer than the latest they had on screen
 * when they scrolled away (`seenId`), their own not counted. Null `seenId`: they are at the bottom.
 */
export function newBelow(messages: readonly WhatsAppMessage[], seenId: string | null): number {
  if (!seenId) return 0;
  let count = 0;
  for (const m of messages) {
    if (m.id === seenId) return count;
    if (!m.fromMe) count += 1;
  }
  return 0;
}

/** How far the finger drags a bubble to the side before letting go replies to it, as WhatsApp's swipe. */
export const SWIPE_REPLY = 56;

/** A drag of the bubble, eased past the point that replies (it moves less the further it goes). */
export function swipeAt(dx: number): number {
  "worklet";
  const x = Math.max(0, dx);
  return x <= SWIPE_REPLY ? x : SWIPE_REPLY + (x - SWIPE_REPLY) * 0.25;
}

/** An upload's share as a whole percent, never 100 before the server answered. */
export const percentOf = (sent: number) => Math.min(99, Math.max(0, Math.floor(sent * 100)));
