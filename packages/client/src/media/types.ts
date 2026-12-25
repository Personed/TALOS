/** Media generation from the workspace's credit wallet (ADR doug-0011): what the Mídia page reads. */

export type MediaGenKind = "image" | "video";

export type MediaPrice = number | { perSecond: boolean; credits: number; silentCredits: number };

export interface MediaModel {
  id: string;
  kind: MediaGenKind;
  label: string;
  description: string;
  /** What it's best at, a few words for the picker's line (the service's, when it says). */
  bestFor?: string;
  /** Just added to the catalog: the picker marks it, as the Zim Studio does. */
  isNew?: boolean;
  qualities: string[];
  defaultQuality: string;
  aspects: string[];
  maxRefs?: number;
  durations?: { min: number; max: number; fixed?: number[]; default: number };
  audio?: "optional" | "always" | "none";
  /** The older form of `inputs.firstFrame`. */
  firstFrame?: boolean;
  /** Only where the aspects change with the quality. */
  aspectsByQuality?: Record<string, string[]>;
  /** What a video model takes besides the prompt (read through `mediaInputs`). */
  inputs?: {
    images: number;
    videos: number;
    audios: number;
    firstFrame: boolean;
    lastFrame: boolean;
    imagesByQuality?: Record<string, number>;
    framesOrRefs?: boolean;
    firstFrameOnly?: boolean;
  };
  /** The Studio's modes per quality: text_to_video, multi_reference, first_n_last_frames, video_reference, edit, extend. */
  modesByQuality?: Record<string, string[]>;
  prices: Record<string, MediaPrice>;
  /**
   * Catalog v2 (docs/adr/doug-0168-media-catalog-in-the-cloud.md): the ways in per quality, read before `inputs` and
   * `modesByQuality`, so a mode added in the cloud shows here without an update.
   */
  modes?: Record<string, MediaModeEntry[]>;
  /** Catalog v2: whose model it is, for its logo. */
  brand?: string;
  /** Catalog v2: what reference pictures add per quality, each one past the first `free`. */
  refPrices?: Record<string, MediaRefPrice>;
}

/**
 * What reference pictures add at one quality (catalog v2): each past the first `free` costs `credits`; `base` is an
 * image's price before rounding, which the service rounds once with them.
 */
export interface MediaRefPrice {
  free: number;
  credits: number;
  base?: number;
}

/** One way in a video model offers at one quality (catalog v2): the slots the page draws and the service's name. */
export interface MediaModeEntry {
  /** The page's name (`MediaInputMode`). */
  id: string;
  /** The service's name, sent as the request's `mode`. */
  service: string;
  /** For a mode the apps have no words for: its name and a line about it, by language (`pt`, `en`). */
  label?: Record<string, string>;
  hint?: Record<string, string>;
  firstFrame: boolean;
  lastFrame: boolean;
  video: boolean;
  images: number;
  videos: number;
  audios: number;
  /** The modes to fall back on, nearest first. */
  near?: string[];
}

export type MediaRefKind = "image" | "video" | "audio";

/** The modes the service takes in a request, the Studio's names; a catalog v2 may name newer ones. */
export type MediaServiceMode =
  | "text_to_video"
  | "multi_reference"
  | "first_n_last_frames"
  | "video_reference"
  | "edit"
  | "extend"
  | (string & {});

/** A file sent to the service for a generation (kept a day); `seconds` for a video or an audio. */
export interface MediaRef {
  ref: string;
  kind: MediaRefKind;
  seconds?: number;
}

export interface MediaPack {
  id: string;
  brl: number;
  credits: number;
  highlight?: boolean;
}

export interface MediaOverview {
  local?: boolean;
  balance: number;
  models: MediaModel[];
  packs: MediaPack[];
  /** Who manages billing may top the wallet up. */
  canTopUp: boolean;
}

export interface MediaGenerationView {
  id: string;
  kind: MediaGenKind;
  model: string;
  prompt: string;
  options: { quality?: string; aspect?: string; seconds?: number; audio?: boolean };
  credits: number;
  status: "running" | "succeeded" | "failed";
  error: string | null;
  userId: string | null;
  agentId: string | null;
  /** The Drive file it became. */
  artifactId: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface MediaGenerateInput {
  model: string;
  prompt: string;
  quality?: string;
  aspect?: string;
  seconds?: number;
  audio?: boolean;
  /** Tokens from `uploadRef`: reference images. */
  refs?: string[];
  firstFrame?: string;
  /** Only with `firstFrame`. */
  lastFrame?: string;
  videoRefs?: string[];
  audioRefs?: string[];
  /** The Studio's mode the page chose (`mediaServiceMode`); left out, the service works it out from the files. */
  mode?: MediaServiceMode;
  /** This click's id: a retried request doesn't pay twice. */
  clientId: string;
}

/** What a price asks: a generation without its id, the words optional. */
export type MediaQuoteInput = Omit<MediaGenerateInput, "clientId" | "prompt"> & { prompt?: string };

export interface MediaTopup {
  id: string;
  pack: string;
  amountBrl: number;
  credits: number;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
  approvedAt: string | null;
}

export interface MediaApi {
  overview(orgId: string): Promise<MediaOverview>;
  generations(orgId: string, mine: boolean): Promise<MediaGenerationView[]>;
  generation(orgId: string, id: string): Promise<MediaGenerationView>;
  uploadRef(orgId: string, file: File | Blob): Promise<MediaRef>;
  /** A Drive file the person may read (a generation of the workspace) as a reference, without the round trip. */
  driveRef(orgId: string, artifactId: string): Promise<MediaRef & { name: string }>;
  /** The price from the server, the service's quote when a reference video is in it. */
  quote(orgId: string, input: MediaQuoteInput): Promise<number | null>;
  generate(orgId: string, input: MediaGenerateInput): Promise<{ generation: MediaGenerationView; balance: number }>;
  /** `returnTo`: the page of this workspace the checkout comes back to (`/org/{orgId}/…`); else the Mídia page. */
  topup(orgId: string, pack: string, returnTo?: string): Promise<{ topup: MediaTopup; checkoutUrl: string }>;
  topupStatus(orgId: string, id: string): Promise<{ topup: MediaTopup; balance: number }>;
}

/**
 * What a model's line in a picker says besides its name (the Zim Studio's): new or not, what it's best at, and its
 * price at its own defaults (a video's for its default length). Each app puts it in its words.
 */
export function mediaModelFacts(model: MediaModel): {
  isNew: boolean;
  bestFor: string | null;
  price: number | null;
  seconds: number | null;
} {
  return {
    isNew: model.isNew === true,
    bestFor: model.bestFor?.trim() || null,
    price: mediaPrice(model, {}),
    seconds: model.kind === "video" ? (model.durations?.default ?? 5) : null,
  };
}

/**
 * The price of a request, the service's arithmetic (half to even, at least 10); null when it doesn't fit the model,
 * when a reference video is in it (its own seconds can count: only the service's quote knows, `useMediaQuote`) and
 * when reference pictures are in it and the catalog doesn't say what they add (an older catalog: the quote again).
 */
export function mediaPrice(
  model: MediaModel | undefined,
  input: { quality?: string; seconds?: number; audio?: boolean; videoRefs?: string[]; refs?: string[] },
): number | null {
  if (!model || input.videoRefs?.length) return null;
  const quality = input.quality ?? model.defaultQuality;
  const price = model.prices[quality];
  if (price === undefined) return null;
  const extra = mediaRefsExtra(model, quality, input.refs?.length ?? 0);
  if (extra === null) return null;
  if (typeof price === "number")
    return extra ? roundCredits((model.refPrices?.[quality]?.base ?? price) + extra) : price;
  const silent = model.audio === "none" || (model.audio === "optional" && input.audio === false);
  const perUnit = silent ? price.silentCredits : price.credits;
  const d = model.durations;
  const asked = Math.round(input.seconds ?? d?.default ?? 5);
  const seconds = d?.fixed?.length ? (d.fixed.find((s) => s >= asked) ?? Math.max(...d.fixed)) : asked;
  return roundCredits((price.perSecond ? perUnit * seconds : perUnit) + extra);
}

/**
 * What `count` reference pictures add to a price at `quality` (catalog v2's `refPrices`): 0 with none or where they
 * cost nothing; null when there are some and the catalog is older than v2, so nobody shows a price that leaves them
 * out.
 */
export function mediaRefsExtra(model: MediaModel, quality: string, count: number): number | null {
  if (count <= 0) return 0;
  if (!model.refPrices) return null;
  const rule = model.refPrices[quality];
  return rule ? Math.max(0, count - rule.free) * rule.credits : 0;
}

/** The service's rounding of credits: half to even, at least 10. */
function roundCredits(value: number): number {
  const floor = Math.floor(value);
  const half = Math.abs(value - floor - 0.5) < 1e-8;
  return Math.max(10, half ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(value));
}
