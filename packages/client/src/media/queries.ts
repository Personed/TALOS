import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import { ApiError } from "../api/http";
import { walletKeys } from "../wallet/queries";
import type { MediaGenerateInput, MediaGenerationView, MediaQuoteInput } from "./types";

/** Media generation (ADR doug-0011): the wallet, the models and the generations, through the server only. */

export const mediaKeys = {
  all: (orgId: string) => ["org", orgId, "media"] as const,
  overview: (orgId: string) => ["org", orgId, "media", "overview"] as const,
  generations: (orgId: string, mine: boolean) => ["org", orgId, "media", "generations", mine] as const,
  generation: (orgId: string, id: string) => ["org", orgId, "media", "generation", id] as const,
  topup: (orgId: string, id: string) => ["org", orgId, "media", "topup", id] as const,
};

/** A worker or explicitly configured relay that may recover on retry. */
export const mediaUnreached = (error: unknown) =>
  error instanceof ApiError &&
  (error.code === "media.local_unavailable" ||
    error.code === "media.unavailable" ||
    (error.code === "media.off" && error.params?.reason === "unreached"));

/** While one runs, the list asks again this often: the server checks it with the service and saves the file. */
export const MEDIA_RUNNING_POLL_MS = 5_000;
/** A picture is done in well under a minute: looked at more often, so it shows as soon as it's ready. */
export const MEDIA_IMAGE_POLL_MS = 2_000;

const mediaOf = (api: ApiClient) => {
  if (!api.media) throw new ApiError(404, "media.off", "This server has no media generation");
  return api.media;
};

export const useMediaOverview = (orgId: string, enabled = true) => {
  const api = useApi();
  return useQuery({
    queryKey: mediaKeys.overview(orgId),
    queryFn: () => mediaOf(api).overview(orgId),
    enabled,
    retry: false,
  });
};

/** The latest generations, asked again while any is running; each running one is checked so its file lands. */
export const useMediaGenerations = (orgId: string, mine: boolean) => {
  const api = useApi();
  const qc = useQueryClient();
  return useQuery({
    queryKey: mediaKeys.generations(orgId, mine),
    queryFn: async () => {
      const list = await mediaOf(api).generations(orgId, mine);
      const running = list.filter((g) => g.status === "running").slice(0, 6);
      if (!running.length) return list;
      const fresh = await Promise.all(
        running.map((g) =>
          mediaOf(api)
            .generation(orgId, g.id)
            .catch(() => g),
        ),
      );
      const byId = new Map(fresh.map((g) => [g.id, g]));
      if (fresh.some((g) => g.status !== "running")) void qc.invalidateQueries({ queryKey: mediaKeys.overview(orgId) });
      return list.map((g) => byId.get(g.id) ?? g);
    },
    refetchInterval: (q) =>
      q.state.data?.some((g: MediaGenerationView) => g.status === "running" && g.kind === "image")
        ? MEDIA_IMAGE_POLL_MS
        : q.state.data?.some((g: MediaGenerationView) => g.status === "running")
          ? MEDIA_RUNNING_POLL_MS
          : false,
    meta: { quiet: true },
  });
};

/**
 * One generation a reply holds the place of (`meta.generations`): asked again while it runs, the server checking it with
 * the service and saving the file, then left alone.
 */
export const useMediaGeneration = (orgId: string, id: string) => {
  const api = useApi();
  return useQuery({
    queryKey: mediaKeys.generation(orgId, id),
    queryFn: () => mediaOf(api).generation(orgId, id),
    refetchInterval: (q) =>
      q.state.data?.status === "running"
        ? q.state.data.kind === "image"
          ? MEDIA_IMAGE_POLL_MS
          : MEDIA_RUNNING_POLL_MS
        : false,
    meta: { quiet: true },
  });
};

/**
 * Every generation one reply holds the place of, in its order (the reply's card shows them as one gallery, with their
 * credits summed): each asked again while it runs, as `useMediaGeneration`, sharing its cache.
 */
export const useMediaGenerationsOf = (orgId: string, ids: readonly string[]) => {
  const api = useApi();
  return useQueries({
    queries: ids.map((id) => ({
      queryKey: mediaKeys.generation(orgId, id),
      queryFn: () => mediaOf(api).generation(orgId, id),
      refetchInterval: (q: { state: { data?: MediaGenerationView } }) =>
        q.state.data?.status === "running"
          ? q.state.data.kind === "image"
            ? MEDIA_IMAGE_POLL_MS
            : MEDIA_RUNNING_POLL_MS
          : false,
      meta: { quiet: true },
    })),
    combine: (results) => results.map((r) => r.data),
  });
};

/** What a reply holds the place of while it is made (`meta.generations`), as the server wrote it. */
export function pendingGenerationsOf(meta: unknown): { id: string; kind: "image" | "video"; aspect?: string }[] {
  const list = meta && typeof meta === "object" ? (meta as { generations?: unknown }).generations : null;
  if (!Array.isArray(list)) return [];
  return list.flatMap((g) => {
    const x = g as { id?: unknown; kind?: unknown; aspect?: unknown };
    if (typeof x.id !== "string" || (x.kind !== "image" && x.kind !== "video")) return [];
    return [{ id: x.id, kind: x.kind, ...(typeof x.aspect === "string" ? { aspect: x.aspect } : {}) }];
  });
}

export const useUploadMediaRef = (orgId: string) => {
  const api = useApi();
  return useMutation({ mutationFn: (file: File) => mediaOf(api).uploadRef(orgId, file) });
};

/** A generation of the workspace (a Drive file) as a reference, sent to the service by the server. */
export const useDriveMediaRef = (orgId: string) => {
  const api = useApi();
  return useMutation({ mutationFn: (artifactId: string) => mediaOf(api).driveRef(orgId, artifactId) });
};

/**
 * The price the server quotes, asked only when the form can't work it out itself (a reference video is in it): the
 * service measures the video and applies the Studio's rule.
 */
export const useMediaQuote = (orgId: string, input: MediaQuoteInput, enabled: boolean) => {
  const api = useApi();
  return useQuery({
    queryKey: [...mediaKeys.all(orgId), "quote", input] as const,
    queryFn: () => mediaOf(api).quote(orgId, input),
    enabled,
    staleTime: 60_000,
    retry: false,
    meta: { quiet: true },
  });
};

export const useGenerateMedia = (orgId: string) => {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: MediaGenerateInput) => mediaOf(api).generate(orgId, input),
    // A generation spends the wallet's credits: Doug Wallet's balance (the rail's too) follows.
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: mediaKeys.all(orgId) }),
        qc.invalidateQueries({ queryKey: walletKeys.all(orgId) }),
      ]),
  });
};

/** A top-up: the pack, or the pack and the page of this workspace the checkout comes back to (Doug Wallet's). */
export const useMediaTopup = (orgId: string) => {
  const api = useApi();
  return useMutation({
    mutationFn: (input: string | { pack: string; returnTo?: string }) =>
      typeof input === "string"
        ? mediaOf(api).topup(orgId, input)
        : mediaOf(api).topup(orgId, input.pack, input.returnTo),
  });
};

const TOPUP_ASKS = (35 * 60_000) / 4_000;

/** A top-up back from Mercado Pago: checked until Mercado Pago says yes or no (the server asks it). */
export const useMediaTopupStatus = (orgId: string, id: string | null) => {
  const api = useApi();
  const qc = useQueryClient();
  return useQuery({
    queryKey: mediaKeys.topup(orgId, id ?? ""),
    queryFn: async () => {
      const r = await mediaOf(api).topupStatus(orgId, id ?? "");
      if (r.topup.status !== "pending") {
        void qc.invalidateQueries({ queryKey: mediaKeys.overview(orgId) });
        void qc.invalidateQueries({ queryKey: walletKeys.all(orgId) });
      }
      return r;
    },
    enabled: id !== null,
    // Every 4 s while pending, for as long as Mercado Pago's checkout lives (30 minutes) and a little more.
    refetchInterval: (q) =>
      q.state.data?.topup.status === "pending" && q.state.dataUpdateCount < TOPUP_ASKS ? 4_000 : false,
    retry: false,
  });
};
